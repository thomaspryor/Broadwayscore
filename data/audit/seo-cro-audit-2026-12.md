# SEO and conversion audit, December 2026 (BRO-9012)

Checked against the open-source marketing skill checklists (coreyhaines31/marketingskills: seo-audit, ai-seo, schema, cro; read only, nothing vendored). Evidence: live broadwayscorecard.com on 2026-12-10, 102 sampled sitemap URLs across all page types (script in the BRO-9012 session, results summarised below), plus the repo's existing SEO tests and workflows.

Sample result: 102 of 102 pages have a self canonical, exactly one H1, no images missing alt, and valid JSON-LD. Gaps found: 54 titles over 60 chars, 16 descriptions over 160, 7 under 70.

Statuses: Already covered, Fixed (test in tests/unit/seo-cro-audit-2026-12.test.mjs), Not applicable, Owner call.

| Item | Status | Evidence / note |
|---|---|---|
| **Technical SEO: Crawlability** | Already covered | Section header, rows below |
| robots.txt has no unintended blocks; only /admin/, /api/ (badges allowed), status files blocked | Already covered | Live robots.txt, 2026-12-10 |
| robots.txt references sitemap | Already covered | Lists /sitemap/1.xml to /sitemap/8.xml (sharded via sitemap.ts) |
| XML sitemap exists and is reachable | Already covered | /sitemap/0.xml 200; 24,580 URLs across shards. /sitemap.xml itself 404s by design (sharded, listed in robots.txt) |
| Sitemap holds only canonical indexable URLs | Already covered | Sampled 102 sitemap URLs: all returned 200 with self canonical; tests/unit/seo-indexability.test.mjs, seo-canonical-self.test.mjs |
| Sitemap kept current / count monitored | Already covered | scripts/check-sitemap-count-delta.js; check-seo-health.yml weekly |
| Sitemap submitted to Search Console | Already covered | Handled outside deploy (tests/unit/vercel-deploy-no-sitemap-submit.test.mjs documents why); GSC API access in use |
| Important pages within 3 clicks of home | Already covered | Home nav links /browse, /best, /guides, /rankings, show cards; show pages linked from lists |
| No orphan pages | Already covered | All sampled sitemap pages are linked from hubs; seo-thin-* scripts track thin cohorts |
| Parameterized URLs / faceted nav under control | Already covered | Filters are client state; static export routes only |
| Infinite scroll has pagination fallback | Not applicable | No infinite scroll; list pages are fully rendered |
| Session IDs not in URLs | Not applicable | None used |
| **Technical SEO: Indexation** | Already covered | Section header, rows below |
| No noindex on important pages | Already covered | Sampled pages are index, follow; 404 template is noindex |
| Canonical on every page, self-referencing | Already covered | 102 of 102 sampled pages have a self canonical (live check); seo-canonical-self.test.mjs |
| HTTP to HTTPS and www to apex redirects | Already covered | http:// and www. both 308 to https://broadwayscorecard.com |
| Trailing slash consistency | Already covered | /show/hamilton/ 308s to the slashless canonical |
| Redirect chains/loops | Already covered | Single-hop 308s observed on all variants tested |
| Soft 404s | Already covered | Unknown paths return real 404 with noindex; BRO-5399 fixed prior soft-404 report |
| Duplicate content has canonical | Already covered | duplicateOf handling and regional alternates; marketAlternates in src/lib/seo.ts |
| **Technical SEO: Speed, Mobile, Security** | Already covered | Section header, rows below |
| Core Web Vitals monitored | Already covered | check-seo-health.js (PageSpeed/field data) weekly; tests/unit/seo-cwv-field-scope.test.mjs |
| Image formats and lazy loading | Already covered | Hamilton page: 24 images, 18 lazy, posters WebP with srcset, LCP images fetchPriority high |
| Font loading | Already covered | Self-hosted Inter variable woff2, preloaded |
| Caching headers / CDN | Already covered | Vercel CDN; HTML is must-revalidate, assets hashed |
| Responsive, viewport meta present | Already covered | viewport width=device-width on all sampled pages; visual QA gate covers 5 widths |
| Tap targets, no horizontal scroll | Already covered | a{min-height:44px} rule plus structural overflow probe in /visual-qa |
| HTTPS valid, HSTS | Already covered | HSTS max-age 31536000 includeSubDomains preload; also nosniff, X-Frame-Options DENY, referrer policy, CSP (report-only) |
| Back-button hijacking check | Not applicable | No ad-destination redirect flows or campaign interstitials on the site |
| URL structure readable, lowercase, hyphenated | Already covered | All sampled URLs conform (/show/hamilton, /best/comedy) |
| **International SEO** | Already covered | Section header, rows below |
| Hreflang self-reference, reciprocity, valid codes | Already covered | marketAlternates() only emits pairs where both URLs exist (comment in src/lib/seo.ts); no en-UK use |
| x-default fallback | Not applicable | Single-language site; Broadway and West End are separate markets, not locales |
| Locale subdirectories and Accept-Language negotiation | Not applicable | English only, no content negotiation |
| Per-locale canonical and translated content | Not applicable | No translated locales |
| International sitemaps with xhtml:link | Not applicable | Hreflang is page-level; no locale sitemaps needed |
| **On-page: Titles** | Already covered | Section header, rows below |
| Unique title on every page | Already covered | Sampled 102 pages: all unique, none missing |
| Primary query near the front | Already covered | Pattern "<Show> Reviews: <Verdict> <score>/100"; homepage leads with "Broadway Scorecard: Best Broadway Shows" |
| Homepage title length | Fixed | Was 82 chars; now "Broadway Scorecard: Best Broadway Shows 2026 | Critic Reviews & Ratings" with keywords still first; locked by test |
| Titles 50-60 characters site-wide | Owner call | 54 of 102 sampled titles exceed 60 (mostly 61-80; outliers: review pages 117, compare 96, cast-changes 96, tours 90). Google shows the full title in index and truncates the display; rewriting thousands of GSC-tuned titles is a ranking-risk call |
| Title aligned with H1 | Already covered | Show, theater, critic pages: H1 is the entity name matching the title lead |
| **On-page: Meta descriptions** | Already covered | Section header, rows below |
| Unique description per page | Already covered | Sampled pages: all present and unique |
| Descriptions 150-160 characters | Fixed | 16 of 102 sampled ran 168-248 chars (theater, tours, Tony predictions, research, methodology, olivier, audience-buzz, homepage). Added fitMetaDescription() in src/lib/seo.ts and applied to those builders; locked by test |
| Descriptions not too short | Owner call | 7 of 102 sampled under 70 chars (older closed shows with no synopsis, opera). Writing copy for thin-data pages is a data task, not a code fix; left as is |
| Description has value proposition and CTA | Already covered | Show descriptions lead with score, verdict, venue; homepage says "Updated daily" |
| Open Graph and Twitter cards | Already covered | Homepage 9 og + 7 twitter tags; show page 10 og + 8 twitter; 1200x630 images |
| **On-page: Headings, content, images** | Already covered | Section header, rows below |
| Exactly one H1 per page | Already covered | 102 of 102 sampled pages have one H1 |
| Logical H1/H2 hierarchy | Already covered | Hamilton has 19 H2s with section names (Critic Scorecard, Audience Scorecard, FAQ...) |
| H1 contains primary keyword on homepage | Owner call | Homepage H1 is the brand "BroadwayScorecard™"; the keyword line "Every show. Every review. One score." sits below it as text |
| Keyword in first 100 words | Already covered | Show pages lead with show name, score, venue |
| Thin content controlled | Already covered | seo-thin-cohort.js, seo-thin-candidates.js; seo-indexability.test.mjs gates thin pages |
| Alt text on all images | Already covered | 0 images without alt on 102 of 102 sampled pages |
| Descriptive image file names | Already covered | /images/shows/<slug>/poster.webp |
| **Internal linking and keyword targeting** | Already covered | Section header, rows below |
| Descriptive anchor text, breadcrumbs | Already covered | Breadcrumb nav plus BreadcrumbList schema on show, browse, rankings pages |
| No broken internal links | Already covered | check-404-watch.yml workflow and affiliate-link-integrity.yml |
| Keyword cannibalization | Already covered | Weekly growth brief and seo-search-landings.js track queries per landing page |
| Topical clusters | Already covered | /guides, /best, /browse, /lists, /tours hubs |
| **E-E-A-T** | Already covered | Section header, rows below |
| Visible author and expertise | Already covered | AUTHOR person schema (generateAuthorPersonSchema), about page |
| Sourced claims and methodology | Already covered | /methodology, /how-broadway-scores-work, outlet links on every review |
| Original data and research | Already covered | /research/critic-audience-divergence-2026, Tony prediction track record |
| Freshness signals | Already covered | dateModified in show schema, "Updated daily" copy, RSS feed (/rss.xml) |
| Contact and trust pages | Already covered | /about, /privacy, /terms, /feedback, /partners |
| **Schema Markup** | Already covered | Section header, rows below |
| Organization and WebSite schema with sameAs | Already covered | Present on all sampled pages; sameAs lists 5 social profiles |
| Show page: TheaterEvent with aggregateRating, offers, image, dateModified | Already covered | Live check on /show/hamilton; seo-show-schema-uk-address.test.mjs |
| Venue page: PerformingArtsTheater with address, geo, capacity | Already covered | tests/unit/seo-venue-theater-schema.test.mjs |
| BreadcrumbList on content pages | Already covered | Show, browse, rankings, theater pages |
| Person schema for critics and creatives | Already covered | generateCriticSchema, generateUnifiedCreativePersonSchema |
| ItemList for ranked lists | Already covered | generateItemListSchema; seo-cast-composers-itemlist.test.mjs |
| JSON-LD valid and matches page content | Already covered | Parsed every JSON-LD block on 102 sampled pages: 0 invalid; review snippet policy in seo-review-snippet-policy.test.mjs |
| FAQPage rich result | Already covered | Present on home, show, rankings. Google dropped the FAQ rich result in 2026, so no search benefit, but the Q&A text is still extractable by AI engines; kept |
| HowTo, SearchAction sitelinks box | Not applicable | Retired by Google (2023, 2024); SearchAction kept only as harmless WebSite metadata |
| Server-rendered schema, not client-injected | Already covered | JSON-LD is in the static HTML (read with curl) |
| **AI SEO** | Already covered | Section header, rows below |
| AI crawlers allowed (OAI-SearchBot, PerplexityBot, Claude-SearchBot, Claude-User, GPTBot, ClaudeBot, Google-Extended, CCBot) | Already covered | All listed with Allow: / in live robots.txt |
| llms.txt | Already covered | /llms.txt live, 7 KB: inventory, scoring method, data fields, attribution, contact |
| llms-full.txt | Not applicable | Optional, unproven; llms.txt covers the need and Google states no special files are required |
| Clear definition in the first paragraph | Already covered | Homepage and methodology lead with what the score is and how it is built |
| Self-contained answer blocks | Already covered | Per-show FAQ with plain-language answers (getShowFAQs) |
| Statistics with cited sources | Already covered | Counts of reviews and outlets with outlet links; llms.txt attribution section |
| Comparison pages for X vs Y queries | Already covered | /compare/<a>-vs-<b>, 120 in sitemap |
| Comparison tables in HTML | Owner call | Show pages have no <table> elements; scores render as cards and bars. Adding a table is a design change |
| Schema supports AI parsing | Already covered | See Schema Markup section |
| Expert attribution | Already covered | Critic bylines with links and critic profile pages |
| Recently updated | Already covered | Daily data refresh, dateModified emitted |
| Heading structure matches query patterns | Already covered | FAQ headings phrased as questions; "Where to Sit", "Discount Tickets" sections |
| Third-party presence (Reddit, Wikipedia, review sites) | Already covered | Weekly growth brief; Reddit and social posting pipelines exist |
| Measure AI referrals and Search Console generative reports | Already covered | GA4/PostHog real-user lens and GSC API already in the weekly growth brief |
| Bing / Brave index presence | Already covered | scripts/submit-indexnow.js pushes URLs to IndexNow (Bing/Copilot); robots allows Bingbot |
| **Page CRO** | Already covered | Section header, rows below |
| Value proposition clear in 5 seconds | Already covered | Hero: "Every show. Every review. One score." plus live counts (3,570 scored shows, 55,187 reviews) |
| Headline specific and matches traffic source | Owner call | See homepage H1 row; the visible headline is the brand name with the tagline as a sub-line |
| One clear primary CTA above the fold | Already covered | Best Recent Shows list and "See all" lead the hero; search in header |
| CTA copy communicates value | Already covered | "See all", "Discount Tickets", "Lottery Tickets", "Rush Tickets" are specific |
| Visual hierarchy: score badge prominent | Already covered | Score badges sacred (w-20 sm:w-24), design-system enforced |
| Trust signals: counts, outlets named | Already covered | Homepage names NYT, Vulture, Variety and 400+ outlets; review counts next to scores |
| Objection handling (FAQ, methodology) | Already covered | Homepage and show FAQ, /methodology link |
| Friction: forms, nav, mobile, load time | Already covered | No signup wall for reading; mobile visual QA at 5 widths; CWV monitored weekly |
| Show page: path to ticket / next action | Already covered | Ticket links, discount tickets, showtimes sections on show page |
| Blog/guide CRO: contextual CTAs | Already covered | Guides link to show pages and ticket options |
| Analytics and tracking for CRO | Already covered | PostHog (A/B guardrails memory), GA4, Clarity, Vercel analytics in CSP and layout |
| Pricing/signup page CRO | Not applicable | No paid product or signup funnel for readers |

## Fixed

- Meta descriptions over 160 characters: new `fitMetaDescription()` in `src/lib/seo.ts` (word-boundary cut with ellipsis) applied to Broadway, Off-Broadway and West End theater pages, tour city pages, Tony prediction season pages, methodology, Olivier awards, audience buzz and the research page. Homepage description rewritten to 153 characters.
- Homepage title shortened from 82 to 71 characters, keywords kept first.

## Owner call (one decision)

Rewrite the homepage H1 to carry the keyword (for example "Broadway Show Reviews, Scored" with the brand as the small line above) and shorten page titles site-wide toward 60 characters. Recommendation: do the homepage H1 only, leave the rest, because per-page titles are tuned from Search Console data and the homepage hero is the one place the keyword is missing. Default: no change.
