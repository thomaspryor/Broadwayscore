#!/usr/bin/env node
/**
 * fantasy-weekly-email.js — Generate the weekly BFL score update email
 *
 * Reads fantasy-scores.json + leaderboard from Supabase,
 * generates an HTML email with top 10 shows + leaderboard standings.
 *
 * Usage:
 *   node scripts/fantasy-weekly-email.js --dry-run     # preview HTML, send nothing
 *   node scripts/fantasy-weekly-email.js --preview     # send to Tom only (Resend transactional)
 *   node scripts/fantasy-weekly-email.js --draft       # create Resend broadcast draft for review
 *
 * SAFETY:
 *   - Only Resend is used (no Buttondown).
 *   - --draft creates a Resend broadcast in draft state. Code never calls
 *     POST /broadcasts/{id}/send. Tom reviews and hits send in the Resend UI.
 *   - Before creating the broadcast, player emails are synced to the fantasy
 *     audience (add-only, idempotent). Anyone who drafted a team gets the email.
 *
 * Required env (for --draft):
 *   RESEND_API_KEY
 *   RESEND_FANTASY_AUDIENCE_ID   — dedicated Resend audience for BFL players
 *                                  (optional: unset, the audience named
 *                                  FANTASY_AUDIENCE_NAME is found or created)
 *   NEXT_PUBLIC_SUPABASE_URL + NEXT_PUBLIC_SUPABASE_ANON_KEY (for entries)
 */

const fs = require('fs');
const path = require('path');
const { postJSON, buildReplyToAddress, buildPreferenceLinksHtml } = require('./lib/email-templates');
const { applyUtm } = require('./lib/email-utm');
const { buildAppStoreBadgeHtml } = require('./lib/app-store-email');
const { acquireSendLock, releaseSendLock } = require('./lib/send-lock');
const { upsertBroadcastDraft, makeResendRequest } = require('./lib/resend-draft-upsert');
const { fetchFantasyEntries, computeLeaderboard, computeWeeklyMovers, rankCatalogShows, isValidLeaderboardEntry } = require('./lib/fantasy-helpers');

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const { topicIdFor } = require('../src/lib/email-topics.js');
const RESEND_FANTASY_AUDIENCE_ID = process.env.RESEND_FANTASY_AUDIENCE_ID;
const OWNER_EMAIL = process.env.OWNER_EMAIL || 'tom@broadwayscorecard.com';
const FROM_EMAIL = 'Broadway Fantasy League <fantasy@broadwayscorecard.com>';

// ── Parse args ──────────────────────────────────────────────────────
const args = process.argv.slice(2);
const isDryRun = args.includes('--dry-run') || (!args.includes('--preview') && !args.includes('--draft'));
const isPreview = args.includes('--preview');
const isDraft = args.includes('--draft');

if (isPreview && !RESEND_API_KEY) {
  console.error('ERROR: RESEND_API_KEY required for --preview');
  process.exit(1);
}
if (isDraft && !RESEND_API_KEY) {
  console.error('ERROR: RESEND_API_KEY required for --draft');
  process.exit(1);
}
// The secret was never set, so every in-season --draft run exited 1 here
// (runs 37699201771, 38640350581). The audience is now found by name, or
// created once, when the secret is absent.
const FANTASY_AUDIENCE_NAME = 'Broadway Fantasy League players';

// ── Load data ───────────────────────────────────────────────────────
const dataDir = path.join(__dirname, '..', 'data');
const scoresData = JSON.parse(fs.readFileSync(path.join(dataDir, 'fantasy-scores.json'), 'utf8'));
const leagueData = JSON.parse(fs.readFileSync(path.join(dataDir, 'fantasy-league.json'), 'utf8'));

// The week is the Resend dedup key ("BFL weekly <week>") and the subject. A
// missing one would mail "BFL Week undefined" and, once sent, block every
// later run that also lacks it (BRO-3494 retro-review, BRO-5261).
if (!/^\d{4}-\d{2}-\d{2}$/.test(String(scoresData._meta && scoresData._meta.weekEnding))) {
  console.error(`ERROR: fantasy-scores.json _meta.weekEnding is ${JSON.stringify(scoresData._meta && scoresData._meta.weekEnding)}, not a YYYY-MM-DD date. Re-run the scorer.`);
  process.exit(1);
}
const prevScoresPath = path.join(dataDir, 'fantasy-scores-prev.json');
const prevScoresDataRaw = fs.existsSync(prevScoresPath)
  ? JSON.parse(fs.readFileSync(prevScoresPath, 'utf8'))
  : null;
// A season boundary (e.g. the 2026-2027 draft's first scored week) must not
// diff against the prior season's final snapshot — that would report last
// season's finale as "this week's movers." Treat a cross-season snapshot as
// absent, same as no snapshot at all.
const prevScoresData = prevScoresDataRaw?._meta?.season === scoresData._meta.season ? prevScoresDataRaw : null;

// ── Build email content ─────────────────────────────────────────────
function buildEmailHtml(leaderboard) {
  const weekEnding = scoresData._meta.weekEnding;
  const shows = rankCatalogShows(scoresData.showScores, leagueData.shows);

  const top10Shows = shows.slice(0, 10);

  // Biggest movers + this week's point-earning events (needs a prior-week
  // snapshot — absent on the first scored week of a season).
  const { movers, events } = computeWeeklyMovers(
    prevScoresData?.showScores ?? null,
    scoresData.showScores,
    leagueData.shows
  );

  let moversHtml = '';
  if (movers.length > 0) {
    moversHtml = `
  <h2 style="color:white;font-size:18px;border-bottom:1px solid #27272a;padding-bottom:8px;margin-top:32px;">Biggest Movers This Week</h2>
  <table style="width:100%;border-collapse:collapse;font-size:14px;">
    ${movers.map(m => `
    <tr style="border-top:1px solid #18181b;">
      <td style="padding:8px 0;color:white;">${escapeHtml(m.title)}</td>
      <td style="text-align:right;color:${m.deltaPoints >= 0 ? '#6ee7b7' : '#f87171'};font-weight:bold;">${m.deltaPoints >= 0 ? '+' : ''}${m.deltaPoints.toFixed(1)} pts</td>
    </tr>`).join('')}
  </table>`;
  }

  let eventsHtml = '';
  if (events.length > 0) {
    eventsHtml = `
  <h2 style="color:white;font-size:18px;border-bottom:1px solid #27272a;padding-bottom:8px;margin-top:32px;">What Happened This Week</h2>
  <ul style="font-size:14px;color:#e4e4e7;padding-left:20px;margin:8px 0;">
    ${events.map(e => `<li style="margin-bottom:4px;"><strong style="color:white;">${escapeHtml(e.title)}</strong>: ${escapeHtml(e.reason)}</li>`).join('')}
  </ul>`;
  }

  // Leaderboard section (only if entries exist)
  let leaderboardHtml = '';
  if (leaderboard && leaderboard.length > 0) {
    const top10Teams = leaderboard.slice(0, 10);
    leaderboardHtml = `
  <h2 style="color:white;font-size:18px;border-bottom:1px solid #27272a;padding-bottom:8px;margin-top:32px;">Leaderboard Standings</h2>
  <table style="width:100%;border-collapse:collapse;font-size:14px;">
    <tr style="color:#71717a;text-align:left;">
      <th style="padding:6px 0;">#</th>
      <th>Team</th>
      <th style="text-align:right;">Points</th>
    </tr>
    ${top10Teams.map(entry => `
    <tr style="border-top:1px solid #18181b;">
      <td style="padding:8px 0;color:#71717a;">${entry.rank}</td>
      <td style="color:white;">${escapeHtml(entry.displayName)}</td>
      <td style="text-align:right;color:#d4a574;font-weight:bold;">${entry.totalPoints.toFixed(1)}</td>
    </tr>`).join('')}
  </table>
  <p style="color:#71717a;font-size:12px;margin-top:8px;">${leaderboard.length} teams total</p>`;
  }

  // Resend unsubscribe variable (substituted by Resend at send time for broadcasts)
  const unsubscribeHtml = isDraft
    ? `<p style="text-align:center;color:#3f3f46;font-size:11px;margin-top:8px;">${buildPreferenceLinksHtml('color:#71717a;')}</p>`
    : '';

  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="background:#09090b;color:#e4e4e7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:24px;max-width:600px;margin:0 auto;">
  <div style="text-align:center;margin-bottom:24px;">
    <h1 style="margin:0;"><img src="https://broadwayscorecard.com/images/fantasy/marquee-wide.png" width="280" height="74" alt="Broadway Fantasy League" style="display:inline-block;border:0;width:280px;height:auto;"></h1>
    <p style="color:#71717a;font-size:14px;">Weekly standings &middot; Week ending ${formatWeekEnding(weekEnding)}</p>
  </div>

  <h2 style="color:white;font-size:18px;border-bottom:1px solid #27272a;padding-bottom:8px;">Top Shows by Fantasy Points</h2>
  <table style="width:100%;border-collapse:collapse;font-size:14px;">
    <tr style="color:#71717a;text-align:left;">
      <th style="padding:6px 0;">#</th>
      <th>Show</th>
      <th style="text-align:right;">Price</th>
      <th style="text-align:right;">Points</th>
    </tr>
    ${top10Shows.map((show, i) => `
    <tr style="border-top:1px solid #18181b;">
      <td style="padding:8px 0;color:#71717a;">${i + 1}</td>
      <td style="color:white;">${escapeHtml(show.title)}</td>
      <td style="text-align:right;color:#6ee7b7;">$${show.price}</td>
      <td style="text-align:right;color:#d4a574;font-weight:bold;">${show.totalPoints.toFixed(1)}</td>
    </tr>`).join('')}
  </table>

  ${moversHtml}
  ${eventsHtml}
  ${leaderboardHtml}

  <div style="margin-top:24px;padding:16px;background:#18181b;border-radius:8px;">
    <p style="color:#71717a;font-size:12px;margin:0;">
      Shows earn points from critic reviews, audience grades, box office and awards.<br>
      Scores update every week. Final standings come on Tony night.
    </p>
  </div>

  <div style="text-align:center;margin-top:24px;">
    <a href="https://broadwayscorecard.com/fantasy/leaderboard"
       style="display:inline-block;padding:12px 24px;background:#d4a574;color:#09090b;border-radius:8px;text-decoration:none;font-weight:600;">
      View Full Leaderboard
    </a>
  </div>

  <div style="text-align:center;margin-top:28px;"><div style="font-size:13px;color:#9ca3af;margin:0 0 8px;">Broadway Scorecard is on iPhone.</div>${buildAppStoreBadgeHtml('fantasy')}</div>
  <p style="text-align:center;color:#3f3f46;font-size:11px;margin-top:24px;">
    Broadway Fantasy League by Broadway Scorecard<br>
    <a href="https://broadwayscorecard.com/fantasy" style="color:#3f3f46;">broadwayscorecard.com/fantasy</a>
  </p>
  ${unsubscribeHtml}
</body>
</html>`;
}

// "2026-12-13" -> "Sunday, Dec 13" (weekEnding is the Sunday that closes the
// box-office week). Players saw the raw ISO date before (Dec 2026 BFL check).
function formatWeekEnding(iso, { withWeekday = true } = {}) {
  const d = new Date(`${iso}T12:00:00Z`);
  const opts = { month: 'short', day: 'numeric', timeZone: 'UTC' };
  if (withWeekday) opts.weekday = 'long';
  return d.toLocaleDateString('en-US', opts);
}

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── Main ────────────────────────────────────────────────────────────
async function main() {
  // The site hides picks and standings until the draft closes (the game is guessing),
  // so no standings email goes out before then. Dry runs and --preview still work.
  if (isDraft && Date.now() <= Date.parse(leagueData._meta.draftDeadline)) {
    console.error('Draft still open: standings stay hidden until it closes, so no weekly standings email.');
    return;
  }
  // Fetch leaderboard entries (for all modes — dry-run shows what email would look like)
  let leaderboard = [];
  let entriesFetched = false;
  try {
    const entries = await fetchFantasyEntries({ season: leagueData._meta.season });
    if (entries.length > 0) {
      leaderboard = computeLeaderboard(entries, scoresData.showScores, leagueData.shows);
    }
    entriesFetched = true;
  } catch (err) {
    console.error(`Warning: Could not fetch leaderboard: ${err.message}`);
    // Continue without leaderboard — top shows section is still valuable
  }

  const weekEnding = scoresData._meta.weekEnding;
  // Tag first-party links for GA4/PostHog attribution (idempotent — see scripts/lib/email-utm.js).
  const html = applyUtm(buildEmailHtml(leaderboard), { source: 'fantasy', campaign: `fantasy-${weekEnding}` });
  const subject = `Your Broadway Fantasy League standings, week ending ${formatWeekEnding(weekEnding, { withWeekday: false })}`;

  if (isDryRun) {
    console.log(html);
    console.error(`\n--dry-run: HTML output only. No emails sent.`);
    console.error(`Leaderboard entries: ${leaderboard.length}`);
    return;
  }

  if (isPreview) {
    console.error(`Sending preview to: ${OWNER_EMAIL}`);
    const res = await fetch('https://api.resend.com/emails', {
      signal: AbortSignal.timeout(60000),
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: FROM_EMAIL,
        to: [OWNER_EMAIL],
        subject: `[Preview] ${subject}`,
        html,
      }),
    });

    const result = await res.json();
    if (res.ok) {
      console.error(`Preview sent: ${result.id}`);
    } else {
      console.error('Preview send failed:', result);
      process.exit(1);
    }
    return;
  }

  if (isDraft) {
    // Create a Resend broadcast in draft state. Tom reviews in the Resend UI
    // and clicks Send there. This script never calls POST /broadcasts/{id}/send.
    console.error(`Creating Resend broadcast draft: "${subject}"`);
    console.error(`Leaderboard entries: ${leaderboard.length}`);
    // Resolve the audience first so a broken lookup fails the run even in
    // weeks with no players (it first runs before launch, not with players).
    const audienceId = RESEND_FANTASY_AUDIENCE_ID || await resolveFantasyAudienceId(RESEND_API_KEY);
    console.error(`  Audience: ${audienceId}${RESEND_FANTASY_AUDIENCE_ID ? '' : ` ("${FANTASY_AUDIENCE_NAME}", found by name)`}`);
    if (!entriesFetched) {
      console.error('ERROR: could not read the entries, so no draft (a draft without the standings would mislead players).');
      process.exit(1);
    }
    if (leaderboard.length === 0) {
      console.error('  No players yet: no draft this week.');
      return;
    }

    const lock = acquireSendLock({
      purpose: `fantasy-weekly-${weekEnding}`,
    });
    if (!lock.acquired) {
      console.error(`\nSEND LOCK REFUSED: ${lock.reason}`);
      console.error('Another session is creating a draft right now.');
      process.exit(1);
    }
    console.error(`  Send lock acquired: ${lock.sessionId.slice(0, 8)}`);

    try {
      // Step 1: sync player emails into the fantasy audience (add-only, idempotent).
      // Requires SUPABASE_SERVICE_ROLE_KEY — the public view masks emails which
      // would make Resend contacts undeliverable. Skip sync if not configured.
      let syncSummary = 'skipped (no service role)';
      if (process.env.SUPABASE_SERVICE_ROLE_KEY) {
        const entries = await fetchFantasyEntries({ admin: true, season: leagueData._meta.season });
        // Only entries the standings count: a row inserted straight into
        // Supabase with the public anon key must not put an address on the list.
        const valid = entries.filter(e => isValidLeaderboardEntry(e, leagueData.shows));
        const playerEmails = [...new Set(valid.map(e => (e.email || '').toLowerCase().trim()).filter(Boolean))];
        const syncResult = await syncAudienceContacts(playerEmails, audienceId, RESEND_API_KEY);
        syncSummary = `${syncResult.added} added, ${syncResult.existing} existing, ${syncResult.errors} errors`;
      } else {
        console.warn('  SUPABASE_SERVICE_ROLE_KEY not set — skipping Resend audience sync (add this secret to re-enable)');
      }
      console.error(`  Audience sync: ${syncSummary}`);

      // Step 2: create (or update) the broadcast draft. The name is
      // deterministic per week, so Resend itself is the dedup record
      // (BRO-3494): a retry or second dispatch the same week PATCHes the
      // existing draft, and a week already sent is refused instead of
      // getting a confusing post-send draft. The send-lock above only covers
      // truly concurrent runs.
      // fantasy@ is a Resend-verified sender only (same shape as updates@ for the
      // weekly round-up, 2026-08-10 incident) — without reply_to, a fantasy-league
      // player hitting Reply would bounce instead of reaching the owner.
      const upsert = await upsertBroadcastDraft({
        payload: {
          audience_id: audienceId,
          topic_id: topicIdFor('fantasy'), // BRO-9315: unsubscribe drops only fantasy

          from: FROM_EMAIL,
          reply_to: buildReplyToAddress(),
          subject,
          html,
          name: `BFL weekly ${weekEnding}`,
        },
        request: makeResendRequest(RESEND_API_KEY),
      });
      if (upsert.action === 'skipped-sent') {
        console.error(`  Broadcast "BFL weekly ${weekEnding}" is already ${upsert.sentStatus} (not a draft). Skipping, refusing to re-draft a week that already went out.`);
        return;
      }

      const draftId = upsert.id;
      const draftUrl = `https://resend.com/broadcasts/${draftId}`;
      console.error(`  Draft ${upsert.action === 'updated' ? 'updated (existing draft for this week)' : 'created'}: ${draftId}`);
      console.error(`  Review at: ${draftUrl}`);

      // Step 3: notify owner via Resend transactional email. Scorer warnings
      // (e.g. a running show with no grosses row for its slug, which would
      // silently score $0 box office all season) ride along so they are seen
      // weekly instead of only in the Actions log.
      const scorerWarnings = Array.isArray(scoresData._meta?.warnings) ? scoresData._meta.warnings : [];
      const warningsHtml = scorerWarnings.length
        ? `<p style="color:#b45309;font-weight:bold;margin-top:16px;">Scorer warnings (${scorerWarnings.length}):</p><ul style="color:#92400e;font-size:13px;">${scorerWarnings.map(w => `<li>${escapeHtml(String(w))}</li>`).join('')}</ul>`
        : '';
      const notificationHtml = `
<p>A weekly fantasy league email draft is ready for your review in Resend.</p>
<table style="margin:16px 0;border-collapse:collapse;">
  <tr><td style="padding:4px 12px 4px 0;color:#666">Week</td><td><strong>${weekEnding}</strong></td></tr>
  <tr><td style="padding:4px 12px 4px 0;color:#666">Teams</td><td><strong>${leaderboard.length}</strong></td></tr>
  <tr><td style="padding:4px 12px 4px 0;color:#666">Audience sync</td><td>${syncSummary}</td></tr>
  <tr><td style="padding:4px 12px 4px 0;color:#666">Subject</td><td>${subject}</td></tr>
</table>
${warningsHtml}
<p><a href="${draftUrl}" style="background:#d4a574;color:#0f0f14;padding:12px 24px;border-radius:8px;text-decoration:none;display:inline-block;font-weight:bold;">Review &amp; Send Draft in Resend &rarr;</a></p>
<p style="color:#888;font-size:12px;margin-top:16px;">Direct link: ${draftUrl}</p>`;

      await postJSON('https://api.resend.com/emails', {
        from: `Broadway Scorecard <${OWNER_EMAIL}>`,
        to: [OWNER_EMAIL],
        subject: `[Action Required] Fantasy weekly draft ready — ${weekEnding}`,
        html: notificationHtml,
      }, { 'Authorization': `Bearer ${RESEND_API_KEY}` });
      console.error(`  Owner notification sent to ${OWNER_EMAIL}`);

      console.error(`\nDraft ready — log into Resend to send: ${draftUrl}`);
    } finally {
      const rel = releaseSendLock(lock);
      if (!rel.released) console.error(`  WARNING: lock release failed: ${rel.reason}`);
      else console.error(`  Send lock released`);
    }
  }
}

// ── Resend audience sync ────────────────────────────────────────────

/**
 * The players' audience id when RESEND_FANTASY_AUDIENCE_ID is not set: the
 * audience named FANTASY_AUDIENCE_NAME, created on first use. Creating an
 * audience sends nothing; contacts only ever receive the broadcast the owner
 * sends by hand from the Resend UI.
 */
async function resolveFantasyAudienceId(apiKey) {
  const auth = { 'Authorization': `Bearer ${apiKey}` };
  // A failed list throws (fetchJSON rejects on non-2xx), so an outage can
  // never lead to creating a duplicate audience. Same one-match rule as
  // splitBroadcastsByName in scripts/lib/resend-draft-upsert.js.
  const list = await fetchJSON('https://api.resend.com/audiences', auth);
  if (!list || !Array.isArray(list.data)) throw new Error('Unexpected response listing Resend audiences');
  const matches = list.data.filter(a => a && a.name === FANTASY_AUDIENCE_NAME);
  if (matches.length > 1) throw new Error(`${matches.length} Resend audiences are named "${FANTASY_AUDIENCE_NAME}"; set RESEND_FANTASY_AUDIENCE_ID to the right one`);
  if (matches.length === 1) return matches[0].id;
  const created = await postJSON('https://api.resend.com/audiences', { name: FANTASY_AUDIENCE_NAME }, auth);
  if (!created?.id) throw new Error(`Resend did not return an id for the new "${FANTASY_AUDIENCE_NAME}" audience`);
  console.error(`  Created Resend audience "${FANTASY_AUDIENCE_NAME}": ${created.id}`);
  return created.id;
}

/**
 * Add-only sync of emails into a Resend audience. Idempotent.
 * Returns { added, existing, errors }.
 */
async function syncAudienceContacts(emails, audienceId, apiKey) {
  if (!emails.length) return { added: 0, existing: 0, errors: 0 };

  // Fetch existing contacts to avoid redundant POSTs
  const existing = new Set();
  try {
    const list = await fetchJSON(
      `https://api.resend.com/audiences/${audienceId}/contacts`,
      { 'Authorization': `Bearer ${apiKey}` },
    );
    for (const c of (list.data || list || [])) {
      if (c.email) existing.add(c.email.toLowerCase());
    }
  } catch (err) {
    console.error(`  Warning: could not list audience contacts: ${err.message}`);
    // Fall through — we'll try to add all emails, Resend will reject duplicates
  }

  let added = 0, errors = 0, alreadyExisting = 0;
  for (const email of emails) {
    if (existing.has(email)) { alreadyExisting++; continue; }
    try {
      await postJSON(
        `https://api.resend.com/audiences/${audienceId}/contacts`,
        { email, unsubscribed: false },
        { 'Authorization': `Bearer ${apiKey}` },
      );
      added++;
    } catch (err) {
      // Treat "already exists" as existing, not an error
      if (/already|exist|409/i.test(err.message)) alreadyExisting++;
      else errors++;
    }
  }
  return { added, existing: alreadyExisting, errors };
}

/** GET + JSON parse helper (postJSON in email-templates only handles POST) */
function fetchJSON(url, headers) {
  const https = require('https');
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const req = https.request({
      hostname: urlObj.hostname,
      path: urlObj.pathname + urlObj.search,
      method: 'GET',
      headers,
    }, (res) => {
      let body = '';
      res.on('data', (c) => body += c);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(JSON.parse(body)); } catch { resolve(body); }
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 300)}`));
        }
      });
    });
    req.setTimeout(60000, () => req.destroy(new Error('request timed out after 60s idle')));
    req.on('error', reject);
    req.end();
  });
}

main().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
