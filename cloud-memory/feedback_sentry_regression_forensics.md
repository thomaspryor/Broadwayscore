---
name: feedback_sentry_regression_forensics
description: "How to diagnose a \"Sentry regression\" card when the Sentry page is inaccessible — real event via cloud-run, the exact old bundle via Vercel deployment URLs, live Supabase FK targets via PostgREST hint embeds"
metadata:
  node_type: memory
  type: feedback
  originSessionId: ffcb0a4e-24b2-47de-94c8-cf7696d54079
  modified: 2026-12-12T18:57:40.761Z
---

When a Sentry card "regresses" after a fix, prove which code produced the event before patching again (BRO-9247: three workers closed "UGC insert watchlist failed (23503)" as "already fixed" because they could not see Sentry).

1. Real event: `node scripts/cloud-run-script.js scripts/sentry-issue-report.js --issue=<id>` (prints stack, chunk names, and since BRO-9247 the UgcError server message + per-issue tally).
2. Exact old bundle: list prod deployments around the event time (Vercel API v6/deployments, projectId in scripts/check-prod-deploy.js, team thomaspryors-projects) and fetch `https://broadwayscore-<id>-thomaspryors-projects.vercel.app/_next/static/chunks/<chunk from stack>.js`; read the stack's column offsets to see what code actually ran.
3. Live Supabase FK target without service keys: anon `GET /rest/v1/<table>?select=user_id,profiles!<constraint>(id)&limit=0` — `[]` means that constraint references profiles; PGRST200 means it doesn't. Anon key is in the public bundle.

**Why:** "already fixed on main" was claimed three times while the deployed code already had the fix and still fired.
**How to apply:** any Sentry regression card; do step 2 before concluding "old cached bundle".
