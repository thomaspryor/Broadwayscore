# Owner digest inventory and improvement plan

Inventory as of December 25, 2026, from the senders and workflow callers in this checkout. This covers recurring owner reports and their folded inputs, not one-off alerts, reader broadcasts, or draft approvals. Switch positions below are from the December 23 card comment, not a live variable read. Existing digest changes wait until the traffic and social email threads finish; opportunities below are proposals, not approved changes.

| Report | Current delivery and source | Improvement opportunity |
| --- | --- | --- |
| Morning digest | Daily; `morning-digest-action.yml` calls `send-morning-digest.js`, combining owner actions and snapshots. | Make each action and its next step immediately clear; suppress repeated resolved items. |
| Opening digest | Daily; `opening-digest.yml` calls `send-opening-digest.js` for opening-night readiness. | Make urgency and the next opening date clearer, and distinguish missing data from a problem. |
| Daily Digest | Score and show changes are produced by `send-daily-digest.js` on `daily-digest.yml` and folded into the morning digest, not a separate email. | Explain material score changes and prevent stale or duplicate snapshot items. |
| Traffic | Weekly; `analyze-traffic-sources.yml` calls `email-traffic-report.js`. | Make comparisons and missing analytics clear; align the final design with the ongoing traffic thread before changing it. |
| Social | Weekly; `analyze-traffic-sources.yml` calls `email-social-report.js`, unless disabled. | Highlight meaningful changes and data gaps; wait for the social thread before changing it. |
| Ticket revenue | Weekly dashboard email; `ceo-dashboard.yml` calls `send-owner-dashboard-email.js` with revenue when `AFFILIATE_EMAIL_V2` is true. The legacy weekly affiliate report stands aside under that switch. | Improve the link between ticket funnel, new versus existing customers and commission, while making incomplete data explicit. |
| iPhone app | Weekly dashboard email; `ceo-dashboard.yml` calls `send-owner-dashboard-email.js` with app when `APP_EMAIL_ENABLED` is true. | Add useful retention and quality context as reliable history accumulates, and keep stale data out. |
| Weekly expenses | Monday check; `finance-ingest.yml` calls `send-expense-report.js --auto` when `EXPENSE_EMAIL_ENABLED` is true. It flags unusual spend, renewals and scraping usage. | Make gaps in receipt and provider coverage prominent and tune unusual-spend signals against actual weeks. |
| Monthly expenses | First weekday of the month, same caller and switch; detailed prior-month profit and loss, movement and subscriptions. | Reconcile coverage and recurring charges against the ledgers, and explain incomplete revenue or missing receipts. |
| Predict the Score weekly | Fridays from noon ET; `account-metrics.yml` (job `predict-weekly`) calls `predict-the-score-weekly.js`, counts only, to `OWNER_EMAIL`. | Show the change from the previous week and say plainly when nobody has used the feature. |
| Brand mentions | Daily check; `brand-mention-monitor.yml` calls `monitor-brand-mentions.js`, which emails when it has new mentions to report. | Separate mentions worth a reply from routine ones. |
| Owner decisions | `owner-decision-emails.yml` calls `send-owner-decision-emails.js`: each new question, plus a roundup of those still waiting every third day of the month. | Keep every question plain enough to answer from the email alone and drop answered ones quickly. |

The expense scheduler defines business day as Monday through Friday, without a holiday calendar. Thus January 2027's first scheduled monthly date is January 1, although the December 22 comment anticipated January 4. Confirm the actual first deliveries rather than assuming either date. The December 23 comment says traffic, social and cost emails still need to move onto the dashboard; this inventory does not claim that migration is complete.

Other recurring owner-facing notices include Reddit post drafts and fantasy draft notices; these are action notices rather than the business performance digests above. The old standalone scraper-cost email is retired while the expense email is enabled, with its own rollback switch. Legacy affiliate delivery resumes if its replacement switch is off.
