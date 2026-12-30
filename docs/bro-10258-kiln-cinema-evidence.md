# BRO-10258: Kiln cinema retirement evidence

Checked Kiln's page content on 2026-12-30. These are film screenings, including a
recorded stage production, not live Off-West End runs. The descriptions below
summarize the pages; no classification was inferred from a URL.

All IDs below take the suffix `-off-west-end-2026`.

| ID prefix | Kiln evidence URL | Evidence from page content |
| --- | --- | --- |
| a-hard-days-night | [A Hard Day's Night](https://kilntheatre.com/whats-on/a-hard-days-night/) | Richard Lester film, 88 minutes; screening introduced by Tom Wright. |
| prick-up-your-ears | [Prick Up Your Ears](https://kilntheatre.com/whats-on/prick-up-your-ears/) | Stephen Frears film, 111 minutes; screening introduction. |
| michael | [Michael](https://kilntheatre.com/whats-on/michael/) | Antoine Fuqua film starring Jaafar Jackson, 127 minutes. |
| rockers | [Rockers](https://kilntheatre.com/whats-on/rockers/) | Film directed by Thedorous Bafaloukos, 100 minutes; restored cinema screening and discussion. |
| everybody-to-kenmure-street | [Everybody to Kenmure Street](https://kilntheatre.com/whats-on/everybody-to-kenmure-street/) | Felipe Bustos Sierra documentary, 99 minutes; screening followed by workshop. |
| the-last-vikings | [The Last Viking](https://kilntheatre.com/whats-on/the-last-vikings/) | Anders Thomas Jensen film starring Mads Mikkelsen, 116 minutes. |
| ish | [Ish](https://kilntheatre.com/whats-on/ish/) | Imran Perretta film, 89 minutes; discussion following screening. |
| babymother-3 | [Babymother](https://kilntheatre.com/whats-on/babymother-3/) | Julian Henriques film, 82 minutes; screening followed by actor discussion. |
| giant-the-play | [Giant](https://kilntheatre.com/whats-on/giant-the-play/) | Recorded West End production, 136 minutes; broadcast followed by playwright discussion. |
| the-invite | [The Invite](https://kilntheatre.com/whats-on/the-invite/) | Olivia Wilde film, 108 minutes; page describes shooting on 35mm. |
| the-odyssey | [The Odyssey](https://kilntheatre.com/whats-on/the-odyssey/) | Christopher Nolan film, 172 minutes; page describes IMAX filming. |
| babylon | [Babylon](https://kilntheatre.com/whats-on/babylon/) | Damien Chazelle feature film, 189 minutes. |

## Current state and required completion

The supplied catalog contains all 12 rows, each announced with no opening date.
The unattended worker cannot create or execute `retire-show` plans, or move or
delete private review files. No data was changed and no executable plan was added.

An authorized worker must use `retire-show` with `nonProduction: true`, the exact
current `expectTitle`, and each evidence URL above. Check reviews before applying:
the supplied snapshot has three collected review files under Michael, one under
Giant The Play and one under The Odyssey, although none has a scored review row.
The retirement writer counts collected files too. Investigate and resolve those
five files through approved operations first; do not bypass its zero-review guard.

A read-only rehearsal called the real `applyRetireShow` and `remainingReviewCount`
functions with the supplied catalog and an in-memory retirement callback. Nine
retirements succeeded in memory; Michael, Giant The Play and The Odyssey were
refused for their remaining reviews. Unrelated rows were unchanged. The catalog
on disk was checked byte-for-byte afterward and still contains all 12 rows.

The producer path is `scripts/discover-new-shows.js` into
`scripts/promote-owe-venue-candidates.js`. Existing protections are Kiln's
`attribute_Type: Theatre` filter in `scripts/lib/venue-listing-discover.js` and
the promoter's refusal of undated candidates from venues with dated readers.
Those protections prevent new promotion but do not remove existing rows.
Earlier applied plans `bro-4398` and `bro-4505` retired other Kiln films.

The new `tests/unit/kiln-cinema-rows-retired.test.mjs` checks actual catalog absence
for the exact 12 IDs, regardless of status. It belongs to the existing live-data
lane because core data changes independently of code. Run after retirement:

```sh
node --test tests/unit/kiln-cinema-rows-retired.test.mjs
```

It must not be treated as passing until the real catalog contains none of these
IDs. A pending plan alone is not evidence of retirement.
