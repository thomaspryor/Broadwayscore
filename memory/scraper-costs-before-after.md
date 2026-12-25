# Scraper costs: before and after Nov/Dec 2026 work

As of 2026-12-25. Source: `data/audit/provider-spend-daily.jsonl`, latest recorded day 2026-12-23. Future cost decisions should compare provider billing and coverage together, rather than treat fewer requests or credits as dollars saved.

## Comparison

October is a pre-November baseline; December 14-20 is a seven-day recent window before the December 22 package. For each window, sum the recorded provider values and divide by the number of usable days; monthly estimates multiply the daily mean by 30. Browserbase's ledger cost includes an amortized base and modeled overage, not an invoice. October has 30 usable Browserbase cost days out of 31; Bright Data has all days in both windows. Prepaid plans do not have a per-request billed cost in this ledger.

| Provider | October daily average | Dec 14-20 daily average | Change |
| --- | ---: | ---: | ---: |
| Bright Data | $4.68 (31 days; $145.04 total) | $2.99 (7 days; $20.92 total) | -$1.69/day, about -36% |
| Browserbase | $0.78 (30 days; $23.44 total) | $1.00 (7 days; $6.98 total) | +$0.22/day, about +28% |
| Scrapingdog | 84,919 credits/day | 85,329 credits/day | +0.5%; prepaid, not a dollar saving |
| ScrapingBee | 23,787 credits/day | 113 credits/day | -99.5%; prepaid, not a dollar saving by itself |

Bright Data plus Browserbase therefore fell from approximately $5.46/day to $3.99/day, or $163.80 to $119.57 per 30-day month, about $44.23/month (27%). These are rounded estimates from $145.04/31 + $23.44/30 versus ($20.92 + $6.98)/7. Adding Scrapingdog's $200/month flat plan, documented in `scripts/lib/weekly-scraper-cost-email.js`, gives approximately $364 versus $320/month for these three providers. This excludes ScrapingBee's plan fee in both periods because its historical fee is not in the ledger; it is not a complete all-provider bill. ScrapingBee was cancelled with renewal on December 24 according to the existing cost report and ledger, but the ledger ends December 23, so neither cancellation billing nor subsequent usage is verified here. LLM scoring is excluded.

The December 22 package introduced same-run SERP memoization and limited Talkin' Broadway backoff. Its own effect cannot be separated from earlier changes or normal demand variation: the only two recorded days after the package date, Dec 22-23, average $2.00/day Bright Data versus $2.99/day Dec 14-20, but the deployment time, show mix and two-day sample prevent attribution. Scrapingdog's Dec 22-23 entries are retimed estimates, not clean daily measurements. Recheck at least 14 complete billed days after deployment, alongside opening-week review discovery and failed-fetch rates. The ledger's prepaid credit deltas can be retimed when reads are late; compare longer windows, and treat missing or baseline readings as unknown, not zero.

## Next savings opportunity

Investigate a shared, short-lived cache for successful identical Scrapingdog SERP queries across runs and shards. The Dec 21 card investigation reported 51% exact repeats within 2.5 days; this is a historical observation, not a fresh billing measurement. The shipped `scripts/lib/url-discovery.js` same-run memo already addresses some duplicates, so measure the remaining cross-run hit rate before estimating savings. At the present roughly 85,329 credits/day, a 30-day pace is about 2.56 million credits. The existing weekly report documents a $200/month, 3 million credit plan and a $90/month, 1 million credit lower plan. Reduced credits only save money if sustained demand and a safe margin fit a cheaper plan; the theoretical plan difference is $110/month, not a forecast or immediate saving.

Coverage risk: stale search results can hide newly published reviews or reuse a result for the wrong show or market. Do not share empty results; isolate keys by full query, market and all result-affecting options, use a short TTL, and bypass the cache for opening-week or time-critical discovery. Pilot in shadow mode against uncached results, measuring missed and delayed review discoveries by market and opening window, plus credit use. Roll back on material coverage loss; do not downgrade until a full billing cycle, peak demand and coverage checks support it. No new calls or cron jobs are introduced by this analysis.
