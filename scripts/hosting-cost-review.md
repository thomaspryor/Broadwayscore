# Hosting and small-tools cost review (BRO-8281)

Dollar figures live on the Linear card only (BRO-8281), never in this public repo.
This file records the usage drivers, the evidence and how to re-measure.

## How to re-measure

    node scripts/vercel-cost-by-day.js --days=21 [--qty]

Daily cost per Vercel service (from `GET /v1/billing/charges`, FOCUS JSONL) next to
READY / CANCELED / ERROR production deploys per day. `/v1/usage` rejects every
date format and `/v1/invoices/upcoming` goes stale mid-cycle, so the charges
endpoint is the one live per-day source. This account's billing period starts on the 21st (observed); the
Pro plan's included allowances are used up first, so a service shows zero billed cost for
the first days of a period without its usage dropping (use `--qty`). Deploy
counts older than about 30 days are incomplete: Vercel's deployment retention
has already removed most of them (verified 2026-12-02, late October shows almost none).

## Vercel usage drivers (period 2026-10-21 to 2026-11-21, then daily to 11-30)

| Line | Period quantity | Driver | Deploy-driven? |
|---|---|---|---|
| CDN (edge) requests | 40.1M (prior periods 20.9M, 12.9M) | Site traffic, incl. crawlers. 0.7M-2.2M/day | Partly: 1.7-2.2M/day on heavy deploy days, 0.7-0.9M after deploys fell |
| Build CPU | 51.7k min (prior 20.0k) | Scales with production deploys: about 8 CPU-min per READY deploy in both windows below, although the site is built in CI and uploaded prebuilt (`vercel-deploy.yml`), so this is Vercel-side deploy processing | Yes |
| Fluid active CPU | 227 h (prior 81 h) | ISR renders and API routes | Partly |
| ISR writes | 6.6M | First visit to each page after a deploy, plus revalidate timers (12h cast/critic, 24h show) | Weakly: fell ~25% when deploys fell ~85%. Hypothesis (no log drain to confirm): mostly first-visit renders of long-tail pages by crawlers |
| Fast origin transfer | 358 GB | ISR/function responses | Partly |
| ISR reads, function invocations, Web Analytics, image optimization | small | | |

## Change landed on this card (2026-11-25, commit d781610d3)

Only Broadway shows keep "ship now" deploys on a review reveal. Off-Broadway,
West End, off-West-End, regional and tour changes ride the routine deploy lane
(45-min interval, 3h backstop), inside the 6-8h allowance. Kill switch:
repo variable `DEPLOY_REVEAL_ALL_CATEGORIES=true`. Test:
`node scripts/lib/deploy-reveal.test.mjs`.

Together with BRO-8236 (urgent deploys only on reveal) and BRO-8238 (git
integration off), measured with the tool above:

| Window | READY prod deploys/day | CANCELED/day | Build CPU min/day |
|---|---|---|---|
| 2026-11-18 to 11-20 (press nights) | 316-415 | 1,508-2,199 | 2,620-3,444 |
| 2026-11-26 to 11-30 | 43-75 | 0 | 356-660 (quiet week 11-13/14 before any change: ~1,200) |

Broadway path untouched: the replay at landing showed 0 Broadway verdict
changes across 4,438 ranges.

## Small tools (repo audit, 2026-12-02)

| Tool | Still used? | Evidence |
|---|---|---|
| Resend (two plans) | Yes, both | Transactional (alerts, opening-night sends) + Marketing (newsletter, fantasy, opening-night broadcasts; 6 audiences). Settled on BRO-3021: two plans on one account, not duplicate accounts. One verified domain |
| Expo | Yes | iOS app (`BroadwayScorecard-app`, `eas.json`) under active development, last commit 2026-12-01; EAS builds and push |
| ImprovMX | Yes | `dig MX broadwayscorecard.com` returns mx1/mx2.improvmx.com: it is the domain's inbound mail |
| X Premium | Not by code | Only X use in the repo is `scripts/lib/social-pulse-sources.js`, a grandfathered developer API token (`X_BEARER_TOKEN`), unrelated to Premium. Posting goes through Buffer. Owner call |
| Browserbase | n/a | Covered by the scraping cost card |

## Open, owner calls (on the card with figures)

1. CDN requests are now the largest Vercel line and doubled each of the last two
   periods. No log drain exists, so per-path / per-bot attribution needs the
   Vercel dashboard (Observability, Firewall bot view). Blocking AI crawlers via
   the firewall is a possible fix but risks search/AI visibility.
2. Vercel Web Analytics duplicated PostHog: removed from the site (BRO-8705, owner chose option A on 2026-12-11).
3. X Premium has no code dependency.
