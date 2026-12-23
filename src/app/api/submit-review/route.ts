import { NextRequest, NextResponse } from 'next/server';
import { createRequire } from 'module';

const cjsRequire = createRequire(import.meta.url);
// BRO-4454: the submitter's email is sealed before it goes into the PUBLIC
// issue tracker; process-review-submission.yml decrypts it to send the outcome.
const { formatContactSection } = cjsRequire('../../../../scripts/lib/submitter-contact') as {
  formatContactSection: (email: string, secret: string | undefined) => string[];
};

// The issue body is parsed by section heading and read by models, so each field is one bounded line.
const { oneLine } = cjsRequire('../../../../scripts/lib/untrusted-text') as {
  oneLine: (value: unknown, max?: number) => string;
};
const { redactEmails } = cjsRequire('../../../../scripts/lib/pii-scan') as { redactEmails: (s: string) => string };
const { parseIssueBody } = cjsRequire('../../../../scripts/lib/review-submission-issue') as {
  parseIssueBody: (body: string) => { reviewUrl?: string };
};

// The issue is public and posted with the owner's account: no @mentions, no #cross-references.
const publicField = (value: unknown, max: number) =>
  redactEmails(oneLine(value, max)).replace(/@(?=[\w-])/g, '@ ').replace(/#(?=\d)/g, '# ');

export const runtime = 'nodejs';

const GITHUB_REPO = process.env.GITHUB_REPO || 'thomaspryor/Broadwayscore';
const GH_DISPATCH_TOKEN = process.env.GH_DISPATCH_TOKEN || '';

// In-memory rate limiting: 5 requests per minute per IP
const rateLimitMap = new Map<string, { count: number; windowStart: number }>();
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 60_000;

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  if (!entry || now - entry.windowStart > RATE_WINDOW_MS) {
    rateLimitMap.set(ip, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= RATE_LIMIT) return false;
  entry.count++;
  return true;
}

function getClientIp(req: NextRequest): string {
  return (
    req.headers.get('x-forwarded-for')?.split(',')[0].trim() ||
    req.headers.get('x-real-ip') ||
    'unknown'
  );
}

function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'unknown-source';
  }
}

function formatIssueTitle(reviewUrl: string, showName: string, outletName: string): string {
  const outlet = outletName || extractDomain(reviewUrl);
  const show = showName || 'Unknown Show';
  return `[Review Submission] ${outlet} review of ${show}`;
}

function formatIssueBody(
  reviewUrl: string,
  showName: string,
  outletName: string,
  criticName: string,
  notes: string,
  submitterEmail: string
): string {
  return [
    '### Review URL',
    reviewUrl,
    '',
    '### Show Name',
    showName || '_No response_',
    '',
    '### Outlet Name',
    outletName || '_No response_',
    '',
    '### Critic Name',
    criticName || '_No response_',
    '',
    '### Additional Notes',
    notes || '_No response_',
    '',
    ...formatContactSection(submitterEmail, process.env.APPROVAL_HMAC_SECRET),
    '',
    '---',
    '*Submitted via [broadwayscorecard.com/submit-review](https://broadwayscorecard.com/submit-review)*',
  ].join('\n');
}

async function isDuplicate(reviewUrl: string): Promise<boolean> {
  const [owner, repo] = GITHUB_REPO.split('/');
  const query = `repo:${owner}/${repo} label:review-submission "${reviewUrl}" in:body`;
  const res = await fetch(
    `https://api.github.com/search/issues?q=${encodeURIComponent(query)}`,
    {
      headers: {
        Authorization: `Bearer ${GH_DISPATCH_TOKEN}`,
        Accept: 'application/vnd.github+json',
      },
    }
  );
  if (!res.ok) return false; // fail open — let the issue be created
  const data = await res.json();
  // The search also matches a link someone typed in another field, or an issue closed as not valid.
  return ((data.items ?? []) as { body?: string; state_reason?: string | null; labels?: { name?: string }[] }[]).some(
    (i) =>
      i.state_reason !== 'not_planned' &&
      !(i.labels ?? []).some((l) => l.name === 'invalid') &&
      parseIssueBody(i.body || '').reviewUrl === reviewUrl
  );
}

// Each issue starts a paid run. The in-memory limit above is per server instance, so the shared count is
// GitHub's own. Real use is a few a day.
const MAX_ISSUES_PER_HOUR = 30;
async function overHourlyLimit(): Promise<boolean> {
  const [owner, repo] = GITHUB_REPO.split('/');
  const since = Date.now() - 60 * 60 * 1000;
  try {
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/issues?labels=review-submission&state=all&sort=created&direction=desc&per_page=${MAX_ISSUES_PER_HOUR}`,
      {
        headers: { Authorization: `Bearer ${GH_DISPATCH_TOKEN}`, Accept: 'application/vnd.github+json' },
        cache: 'no-store',
      }
    );
    if (!res.ok) return false; // a GitHub hiccup must not lose a real submission
    const issues = (await res.json()) as { created_at: string }[];
    return issues.length >= MAX_ISSUES_PER_HOUR && issues.every((i) => Date.parse(i.created_at) > since);
  } catch {
    return false;
  }
}

async function createGitHubIssue(title: string, body: string): Promise<number | null> {
  const [owner, repo] = GITHUB_REPO.split('/');
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/issues`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${GH_DISPATCH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ title, body, labels: ['review-submission', 'needs-validation'] }),
  });
  if (!res.ok) {
    const err = await res.text();
    console.error(`GitHub issue creation failed: ${res.status} — ${err}`);
    return null;
  }
  const data = await res.json();
  return data.number as number;
}


export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();

    const honeypot = (formData.get('_gotcha') as string) || '';
    if (honeypot) {
      return NextResponse.json({ ok: true }); // Silent for bots
    }

    const ip = getClientIp(req);
    if (!checkRateLimit(ip)) {
      return NextResponse.json(
        { errors: [{ message: 'Too many submissions. Please wait a minute and try again.' }] },
        { status: 429, headers: { 'Retry-After': '60' } }
      );
    }

    let reviewUrl = ((formData.get('review_url') as string) || '').trim();
    if (!reviewUrl) {
      return NextResponse.json(
        { errors: [{ message: 'Review URL is required.' }] },
        { status: 400 }
      );
    }
    try {
      // new URL() drops line breaks, so check the raw text too.
      if (/\s/.test(reviewUrl) || reviewUrl.length > 2000) throw new Error('Not one URL');
      const parsed = new URL(reviewUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('Non-HTTP URL');
      }
      reviewUrl = reviewUrl.replace(/["<>`]/g, (c) => encodeURIComponent(c));
    } catch {
      return NextResponse.json(
        { errors: [{ message: 'Please enter a valid URL (e.g. https://www.nytimes.com/...).' }] },
        { status: 400 }
      );
    }

    if (!GH_DISPATCH_TOKEN) {
      console.error('GH_DISPATCH_TOKEN not configured');
      return NextResponse.json(
        { errors: [{ message: 'Submission service unavailable. Please try again later.' }] },
        { status: 503 }
      );
    }

    if (await overHourlyLimit()) {
      return NextResponse.json(
        { errors: [{ message: 'We are getting a lot of submissions right now. Please try again in an hour.' }] },
        { status: 429, headers: { 'Retry-After': '3600' } }
      );
    }

    // Silently deduplicate — same URL already queued, no need to create another issue
    const duplicate = await isDuplicate(reviewUrl);
    if (duplicate) {
      return NextResponse.json({ ok: true });
    }

    const showName = publicField(formData.get('show_name'), 200);
    const outletName = publicField(formData.get('outlet_name'), 150);
    const criticName = publicField(formData.get('critic_name'), 150);
    const notes = publicField(formData.get('notes'), 1500).replace(/\[/g, '(').replace(/\]/g, ')');
    const submitterEmail = ((formData.get('submitter_email') as string) || '').trim();
    if (submitterEmail && !process.env.APPROVAL_HMAC_SECRET) {
      console.error('submit-review: APPROVAL_HMAC_SECRET not set; submitter email dropped (BRO-4454)');
    }

    const title = formatIssueTitle(reviewUrl, showName, outletName);
    const body = formatIssueBody(reviewUrl, showName, outletName, criticName, notes, submitterEmail);

    const issueNumber = await createGitHubIssue(title, body);
    if (!issueNumber) {
      return NextResponse.json(
        { errors: [{ message: 'Failed to queue submission. Please try again.' }] },
        { status: 500 }
      );
    }

    // GH_DISPATCH_TOKEN is a PAT, so creating the issue fires the `issues` event
    // which triggers process-review-submission.yml directly — no manual dispatch needed.
    // (GITHUB_TOKEN would suppress the event, requiring explicit dispatch; PATs do not.)

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error('submit-review error:', err);
    return NextResponse.json(
      { errors: [{ message: 'Something went wrong. Please try again.' }] },
      { status: 500 }
    );
  }
}
