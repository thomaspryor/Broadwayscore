import { type Page, type Route } from '@playwright/test';

/**
 * In-memory stand-in for Supabase (auth + PostgREST) for signed-in UGC specs
 * (BRO-9790). Every request to NEXT_PUBLIC_SUPABASE_URL is answered here, so a
 * spec can sign in a fake reader, act, then read exactly what the page wrote.
 * Nothing reaches the real database.
 *
 * Mirrors the real constraints that matter for duplicate bugs:
 *   - reviews: NO unique key (repeat viewings are allowed), primary key `id`.
 *   - watchlist, seen_unrated: unique (user_id, show_id) -> 409 / 23505.
 *
 * Fault knobs, for edge-case specs:
 *   - failNext[table] = n     next n inserts fail with a 500 (nothing stored)
 *   - dropResponse[table] = n next n inserts are STORED, then the response is
 *                             lost (the connection aborts), as on a phone that
 *                             loses signal right after the server commits
 *   - holdInserts[table]      inserts into the table wait until release()
 */

export const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
export const USER_ID = '11111111-1111-4111-8111-111111111111';

function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

const NOW = Math.floor(Date.now() / 1000);
export const ACCESS_TOKEN = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({
  sub: USER_ID, aud: 'authenticated', role: 'authenticated', exp: NOW + 86400, iat: NOW,
  email: 'edge-test@example.com',
})}.sig`;

export const AUTH_USER = {
  id: USER_ID, aud: 'authenticated', role: 'authenticated', email: 'edge-test@example.com',
  app_metadata: { provider: 'email' }, user_metadata: { full_name: 'Edge Tester' },
  created_at: '2026-01-01T00:00:00.000Z',
};

export type Row = Record<string, unknown>;

export interface FakeBackend {
  tables: Record<string, Row[]>;
  writes: { method: string; table: string; body: unknown; query: string }[];
  failNext: Record<string, number>;
  dropResponse: Record<string, number>;
  holdInserts: Record<string, boolean>;
  /** Resolves every held insert. */
  release(): void;
  held: (() => void)[];
}

export function newFakeBackend(): FakeBackend {
  const be: FakeBackend = {
    tables: {
      profiles: [{
        id: USER_ID, display_name: 'Edge Tester', avatar_url: null,
        created_at: '2026-01-01T00:00:00.000Z', onboarding_seen_at: '2026-01-01T00:00:00.000Z',
      }],
      reviews: [], watchlist: [], seen_unrated: [],
    },
    writes: [], failNext: {}, dropResponse: {}, holdInserts: {}, held: [],
    release() { const h = be.held.splice(0); h.forEach(fn => fn()); },
  };
  return be;
}

function matchesFilter(row: Row, params: URLSearchParams): boolean {
  for (const [key, value] of params.entries()) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(key)) continue;
    if (value.startsWith('eq.')) {
      if (String(row[key]) !== value.slice(3)) return false;
    } else if (value.startsWith('in.(')) {
      const ids = value.slice(4, -1).split(',').map(s => s.replace(/^"|"$/g, ''));
      if (!ids.includes(String(row[key]))) return false;
    } else if (value === 'is.null') {
      if (row[key] !== null && row[key] !== undefined) return false;
    }
  }
  return true;
}

let idSeq = 0;
function newId(): string {
  idSeq++;
  return `00000000-0000-4000-8000-${String(idSeq).padStart(12, '0')}`;
}

/** Answers every Supabase request on `page` from `be`. Call once per page (tabs share one backend). */
export async function installFakeSupabase(page: Page, be: FakeBackend): Promise<void> {
  const cors = { 'access-control-allow-origin': '*', 'access-control-expose-headers': '*' };
  const json = (route: Route, status: number, body: unknown, headers: Record<string, string> = {}) =>
    route.fulfill({ status, contentType: 'application/json', headers: { ...cors, ...headers }, body: JSON.stringify(body) });

  await page.route(`${SUPABASE_URL}/**`, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    if (method === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } });
    }
    if (url.pathname.startsWith('/auth/v1/user')) return json(route, 200, AUTH_USER);
    if (url.pathname.startsWith('/auth/v1/token')) {
      return json(route, 200, { access_token: ACCESS_TOKEN, token_type: 'bearer', expires_in: 86400, refresh_token: 'r', user: AUTH_USER });
    }
    if (url.pathname.startsWith('/auth/v1/')) return json(route, 200, {});
    if (url.pathname.startsWith('/storage/v1/')) return json(route, 200, []);
    if (url.pathname.startsWith('/functions/v1/')) return json(route, 200, {});
    if (/^\/rest\/v1\/rpc\//.test(url.pathname)) return json(route, 200, null);

    const m = url.pathname.match(/^\/rest\/v1\/([a-z_]+)$/);
    if (!m) return json(route, 200, []);
    const table = m[1];
    const rows = (be.tables[table] ||= []);
    const body = (() => { try { return req.postDataJSON(); } catch { return null; } })();
    const accept = req.headers()['accept'] || '';
    const singleObject = accept.includes('vnd.pgrst.object');

    if (method === 'GET' || method === 'HEAD') {
      const found = rows.filter(r => matchesFilter(r, url.searchParams));
      if (singleObject) return found.length ? json(route, 200, found[0]) : json(route, 406, { code: 'PGRST116', message: 'no rows' });
      return json(route, 200, found, { 'content-range': `0-${Math.max(found.length - 1, 0)}/${found.length}` });
    }

    be.writes.push({ method, table, body, query: url.search });

    if (method === 'POST') {
      if (be.holdInserts[table]) await new Promise<void>(res => be.held.push(res));
      if ((be.failNext[table] || 0) > 0) {
        be.failNext[table]--;
        return json(route, 500, { code: 'XX000', message: 'simulated failure' });
      }
      const incoming = (Array.isArray(body) ? body : [body]) as Row[];
      const uniqueByShow = table === 'watchlist' || table === 'seen_unrated';
      const stored: Row[] = [];
      for (const row of incoming) {
        if (uniqueByShow && rows.some(r => r.user_id === row.user_id && r.show_id === row.show_id)) {
          return json(route, 409, { code: '23505', message: 'duplicate key value violates unique constraint' });
        }
        if (row.id !== undefined && rows.some(r => r.id === row.id)) {
          return json(route, 409, { code: '23505', message: `duplicate key value violates unique constraint "${table}_pkey"` });
        }
        stored.push({ id: newId(), created_at: new Date().toISOString(), ...row });
      }
      rows.push(...stored);
      if ((be.dropResponse[table] || 0) > 0) {
        be.dropResponse[table]--;
        return route.abort('connectionreset');
      }
      return json(route, 201, stored);
    }
    if (method === 'DELETE') {
      be.tables[table] = rows.filter(r => !matchesFilter(r, url.searchParams));
      return json(route, 200, []);
    }
    if (method === 'PATCH') {
      const hit = rows.filter(r => matchesFilter(r, url.searchParams));
      hit.forEach(r => Object.assign(r, body));
      return json(route, 200, hit);
    }
    return json(route, 200, []);
  });
}

/** Stores a signed-in session before any page script runs. */
export async function signInFake(page: Page): Promise<void> {
  await page.addInitScript(({ token, user }) => {
    try {
      localStorage.setItem('bsc_auth', JSON.stringify({
        access_token: token, refresh_token: 'r', token_type: 'bearer', expires_in: 86400,
        expires_at: Math.floor(Date.now() / 1000) + 86400, user,
      }));
    } catch { /* storage blocked */ }
  }, { token: ACCESS_TOKEN, user: AUTH_USER });
}
