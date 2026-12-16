# BRO-9233: Penelope press night, 2026-12-11

The record remains UNKNOWN. It is not evidence of a clean night or of a failed publish-to-live SLA.

- The probe captured 78 successful samples. Its +2h reference at 2026-12-12 05:00 UTC and end reference at 09:00 UTC both recorded `no-census-yet` and `no BWW roundup found`. An archive-only reference rebuild still finds no census. A later listing alone would not establish what an aggregator listed at +2h; a dated snapshot or other contemporaneous evidence is needed.
- The Culture Sauce review has only a date for publication. Its review file was first seen at 07:46:47 UTC, the last probe before its first live sighting was 08:09:45, and the first live sighting was 08:14:46. First seen is an upper bound on publication, not the actual publication time. These observations do not establish whether the publish-to-live delay exceeded 30 minutes. Recover a timestamped publication or lane discovery to measure it.
- Same-night completeness cannot be checked against +2h aggregator listings without that census. The record reports the review file live within its file-based window, and no observed drop.
- End coverage has the same missing-census limitation. The final successful probe sample was 08:59:53 UTC, just before +6h; +24h was not measured.

Search results for the Classic Stage production included a TheaterMania interview dated December 10, not a review of this production. The production site's TheaterMania quotation does not establish a listing at +2h. Earlier Edinburgh reviews concern a different run and cannot be used as this census. Sources: [TheaterMania interview](https://www.theatermania.com/news/interview-grace-mclean-on-giving-penelope-a-midlife-odyssey_1861375/), [production site](https://penelopemusical.com/).

## Re-audit, 2026-12-16

The local core-data copy now lists five reviews for this production: Culture Sauce, New York Stage Review, New York Theatre Guide, TheaterMania, and Times Square Chronicles. The latter four are dated December 13 or 15, after the probe ended. A [December 16 roundup](https://news.frombroadway.com/post/review-roundup-penelope-classic-stage-company) lists additional outlets, but is not a snapshot of either historical checkpoint.

[Talkin' Broadway's December 14 review by Howard Miller](https://cpcontacts.talkinbroadway.com/page/ob/12_14_26c.html) covers the Classic Stage production and is absent from those five core rows. The existing Talkin' Broadway review file in this show's directory is by Richard T. Green and refers to a different production; it is not the Miller review. Recovering the missing review requires the private review ingestion workflow. The roundup also attributes a New York Times review to Helen Shaw; verify the original article and production before ingesting it, since a roundup alone does not establish that attribution.

These later reviews do not establish what was listed at +2h or probe end, or when Culture Sauce first published. The historical verdict remains UNKNOWN.
