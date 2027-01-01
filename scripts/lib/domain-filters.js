/**
 * Shared domain filtering for review collection pipeline.
 * Single source of truth for blocked domains across all scrapers.
 *
 * Usage:
 *   const { isBlockedReviewUrl, isSocialMediaUrl, SOCIAL_DOMAINS, NON_REVIEW_DOMAINS } = require('./lib/domain-filters');
 *   if (isBlockedReviewUrl(url)) skip;
 */

// Social media platforms — never valid review URLs
const SOCIAL_DOMAINS = new Set([
  'facebook.com', 'instagram.com', 'twitter.com', 'x.com',
  'youtube.com', 'youtu.be', 'tiktok.com', 'threads.net',
  // threads.com is the same site; Google now returns it (BRO-4656 tour-stop
  // discovery tried to ingest a threads.com post as a review).
  'threads.com', 'bsky.app',
  'reddit.com', 'linkedin.com', 'tumblr.com', 'pinterest.com',
  'vimeo.com', 'spotify.com', 'music.amazon.com', 'apple.com',
]);

// Ticket/booking platforms — never valid review URLs
const TICKET_DOMAINS = new Set([
  'todaytix.com', 'telecharge.com', 'ticketmaster.com', 'broadwaydirect.com',
  'seatgeek.com', 'stubhub.com', 'vividseats.com', 'broadwaybox.com',
  'goldstar.com', 'headout.com', 'rush.app', 'bwayrush.com',
  'luckyseat.com', 'broadwayroulette.com',
  // Event/ticket listings that arrived through /submit-review on 2026-09-27
  // (BRO-4185): an eventsfy "Get Tickets Today" page passed every guard.
  'eventsfy.com', 'theatreaccess.nyc',
  // UK/WE ticketing + listing platforms (2026-08-02: gather saved a
  // bookitplease.com booking page as a Dog Man "review" stub under a
  // misattributed outlet).
  // NOTE: london-theatreland.co.uk deliberately NOT here — it publishes
  // original editorial reviews at /reviews/our/<show> (adversarial review
  // 2026-08-02); its listing pages are caught by the path-based checks.
  'bookitplease.com', 'showpass.com', 'atgtickets.com', 'lovetheatre.com',
  // BRO-2774: ticket resellers and event-listing platforms that reached the
  // outlet-registry gate as "missing outlets". Both were read at the file
  // level before being blocked, not pattern-matched:
  //   ents24.com  — /london-events/donmar-warehouse/a-month-in-the-country/
  //     is a listing page ("View tickets ... Official ticket link provided by
  //     the event organiser or venue ... About the show"), producer blurb only.
  //   tickpick.com — /buy-the-family-album-tickets-.../ is reseller copy
  //     ("Get your tickets for this spectacular show and enjoy world-class
  //     entertainment"), and it landed at contentTier:'complete', so nothing
  //     structural was holding it back from scoring.
  // Domain exclusion rather than an outlet-registry baseline entry: that
  // baseline is a SNAPSHOT of currently-missing outletIds and
  // --update-baseline rewrites it wholesale from present state, so an entry
  // silently drops the moment its file is removed or renamed and reds the
  // gate again when a file from the same domain returns. tickpick was
  // baselined by an earlier cycle and had already vanished from the list.
  'ents24.com', 'tickpick.com',
  // thelondoner.com — /exclusive-offers/<show> is a ticket-offer page carrying
  // the producer's own show blurb. Its A Month in the Country page was ingested
  // via submit-review-form, criticName Unknown, and landed at
  // contentTier:'complete' (3790 chars of well-formed prose), so it was a live
  // scoring candidate held back only by having no score yet. Same shape as the
  // BRO-2712 southbankcentre finding.
  'thelondoner.com',
  // US resellers stored as "reviews" via submit-review-form (2026-09-25):
  // disruption-off-broadway-2026 scorebig/boxofficeticketsales event pages and
  // the-gin-game-2026 stuborder. Content-level backstop for resellers not on
  // this list: RESELLER_BOILERPLATE in content-quality.js.
  'scorebig.com', 'boxofficeticketsales.com', 'stuborder.com',
  'ticketsource.co.uk', 'fromtheboxoffice.com', 'encoretickets.co.uk',
  'ticketek.co.uk', 'seetickets.com',
  // ticketline.co.uk (2026-09-01): same class as the UK sellers above and the
  // only reason it was missing is that nothing had ingested it before. It had
  // been parked in data/audit/outlet-registry-baseline.json as a "known
  // missing outlet", i.e. masked rather than excluded; blocking the domain is
  // the same remedy BRO-2712 applied to the venue/PR-firm hosts.
  'ticketline.co.uk',
  // 2026-08-16 (task #766 re-triage): skiddle.com is a UK gigs/events ticketing
  // and listings platform, not a review outlet — it was the majority host in
  // click-liverpool's own review-texts archive (2 of the outlet's real domain's
  // 1), which would have made it the auto-inferred "domain" for that outlet had
  // the domain-hint heuristic run unblocked. Verified zero hits across every
  // scored review URL in reviews.json before adding.
  'skiddle.com',
  // 2026-08-09: both were counted as MISSING REVIEWS for
  // disruption-off-broadway-2026 by the SERP census. Two of the three openings
  // the newsletter gate deleted from the 2026-08-03 issue were dropped over
  // gaps that did not exist, and these two hosts are one of them. Verified
  // zero hits across every scored review URL in reviews.json before adding
  // (a deny-list entry that matches a real review is worse than the phantom
  // gap it removes).
  'ticketluck.com', 'etickets.com',
  // BRO-3909 (main-red incident, 31 consecutive pushes): grabyourgroupandgo.com
  // is a Broadway/Off-Broadway GROUP ticket sales business, not a review
  // outlet. Its "review" of The Cherry Orchard (Park Avenue Armory) is group-
  // rate marketing copy ("Your ticket price includes our favorable group
  // ticket pricing of $178 plus a $32 service fee ... To update attendee
  // information for one of your events, please submit the information
  // below."), ingested via submit-review-form under a domainless outletId
  // derived from the host. Same class as ticketline.co.uk above — nothing had
  // ingested this host before, so it reddened audit-outlet-registry.js
  // --strict as a NEW unregistered outlet rather than showing up in the
  // pre-existing baseline.
  'grabyourgroupandgo.com',
  // BRO-5906: staybook.in is an activity/ticket booking site. Its Jeeves Takes
  // Charge listing ("Get your booking confirmed instantly") came in through
  // submit-review-form and was LLM-scored 78. The outlet is registered (with
  // this domain), so the domain check passed; blocking the host is the only
  // gate that sees it before the text is fetched.
  'staybook.in',
]);

// Aggregator/listing sites — not direct review sources
const AGGREGATOR_DOMAINS = new Set([
  'show-score.com', 'showscore.com',
  // vocaleyes.co.uk — audio-description access LISTINGS ("Audio-described
  // performance, Touch tour, Date: Saturday 12 September 2026"), not criticism.
  // Excellent cause, wrong corpus. It sells nothing, it lists, so it belongs
  // here and not in TICKET_DOMAINS — where a previous commit's comment claimed
  // it had been moved while the entry itself never left. Mirrored into
  // NAMED_NON_REVIEW_URL_PATTERNS so the discovery path agrees; without that
  // mirror the write path blocks it while a SERP census still counts it as an
  // uncovered gap.
  'vocaleyes.co.uk',
  // NOTE: playbill.com removed from blanket block — Playbill publishes original articles (/article/ paths).
  // Listing pages (/production/, /show/) are caught by the path-based check below.
  // NOTE: broadwayworld.com NOT here — BWW publishes original reviews; roundups use isRoundupArticle flag
  'ibdb.com', 'broadway.com', 'broadway.org',
  // NOTE: newyorktheatreguide.com and newyorktheaterguide.com both removed —
  // NYTG publishes original reviews (Kyle Turner, Allison Considine, etc.).
  // Was blocking Becky Shaw NYTG review despite passing all other guards
  // (2026-04-07). The US spelling ("theater") was kept briefly on the theory
  // that it redirects to the UK spelling, but isBlockedReviewUrl operates on
  // the literal URL and will block before any redirect is followed — so any
  // review we ingest whose source URL happens to be the US spelling also gets
  // silently dropped. Bucket A, Tier 2 Fix 9.
  // lovelondonloveculture.com is NOT here: it publishes its own reviews
  // (/review-<show>/) as well as round-ups of other critics
  // (/review-round-up-<show>/). The round-ups are blocked by path below.
  'westendtheatre.com',
  'newyorkcitytheatre.com', 'broadwayacrossamerica.com',
  'broadwayscorecard.com', 'broadway.org.uk', 'londonsbroadwaybuzz.ca',
  'stagedoor.com', // WE aggregator — critic-reviews pages are not outlet reviews
  // Not a registered outlet under any outletId — surfaced twice as a wrong-host
  // review filed under a domainless outlet (daily-echo, western-mail), the
  // exact failure mode task #766 exists to close (data/audit re-triage,
  // 2026-08-16). Block outright rather than let a domainless outlet's SERP
  // guard or domain-hint inference ever accept it.
  'theatreandartreviews.com',
  // BRO-3092: culturecity.london/event/man-to-man is an event LISTING page —
  // producer blurb ("In 1930s Germany, a woman puts on her dead husband's
  // trousers ... Tilda Swinton makes a long-awaited return") with no critic,
  // no byline and no assessment. Ingested via /submit-review, it landed as a
  // 109-word "truncated" review under a domainless outlet id `culturecity`
  // and reddened the outlet-registry gate as a NEW unregistered outlet. It
  // lists what is on; it does not review it, so it belongs here rather than
  // in TICKET_DOMAINS.
  'culturecity.london',
  // BRO-3794 (main-red incident): southasianheritage.org.uk/events/... is a
  // South Asian Heritage Month campaign site's events calendar, aggregating
  // OTHER venues' listings ("Organiser Actors Touring Company ... Location
  // Bush Theatre ... Next Event ... Date Sep 18 2026"), not a critic outlet.
  // Ingested via /submit-review for darkling-off-west-end-2026 with 0 show
  // mentions in the text (content-quality already flagged it
  // incompleteReason=url_content_mismatch) and reddened
  // audit-outlet-registry.js --strict as a new unregistered outlet. Its host
  // slipped past NON_REVIEW_HOST_PATTERNS' `/\.org$/` rule because .org.uk is
  // a UK second-level domain, not a bare .org TLD — that regex only ever
  // matched exact .org hosts.
  'southasianheritage.org.uk',
]);

// Reference sites — not reviews
const REFERENCE_DOMAINS = new Set([
  'wikipedia.org', 'wikidata.org', 'imdb.com',
  'yelp.com', 'tripadvisor.com', 'google.com', 'amazon.com',
  'iloveny.com',
  // BRO-3515: rexfeatures.com is a UK stock-photo/wire agency. Its
  // in-honor-of-jean-michel-basquiat-off-broadway-2026 "livefeed" URL was a
  // Shutterstock Editorial photo caption (323 chars, no critic, no
  // assessment), not a review — ingested as outletId `rexfeatures` and
  // reddened audit-outlet-registry.js --strict as a new unregistered
  // outlet. Domain-blocked rather than registered so the same photo-agency
  // livefeed can't be re-ingested for a future opening night.
  'rexfeatures.com',
  // BRO-5065: Theatricalia is a production database (cast/crew listings and
  // play descriptions). Its production page for Night of January 16th was
  // ingested as a review credited to the playwright. 0 of 23,068 scored
  // review URLs are on it.
  'theatricalia.com',
  // BRO-3230: the Royal Literary Fund publishes writers' and directors'
  // essays, not criticism. Its Stephen Unwin essay on Man to Man came in via
  // /submit-review credited to the submitter and was rejected not_a_review.
  // Not a registered outlet; 0 scored review URLs on it.
  'rlf.org.uk',
]);

// Venue/producer own-site listing pages — box-office "what's on" copy, never
// criticism (BRO-2712: southbank.london's Electra/Persona page was "Home
// What's On ... Save this Dates ... Ticket Information ... Location Info",
// ingested via /submit-review and scored as a "truncated" review).
const VENUE_DOMAINS = new Set([
  'southbank.london',
  // hampsteadtheatre.com/whats-on/2026/<show>/ is Hampstead Theatre's own
  // box-office page, submitted via /submit-review for The Urmetazoan and
  // Kimberly Akimbo (2026-09-26); its unregistered outletId turned the
  // outlet-registry gate red. Same shape and remedy as the venues below.
  'hampsteadtheatre.com',
  // Same venue family, different domain — southbankcentre.co.uk's own
  // /whats-on/ listing pages are the identical "Toggle caption ... Dates &
  // tickets ... Access ... Ticket Office" box-office copy (BRO-2712
  // adversarial-review finding: dog-man-the-musical-west-end-2026's
  // southbankcentre--unknown.json was ingested via the same /submit-review
  // path and only excluded by luck — the LLM ensemble check happened to catch
  // it, the same check that MISSED southbank.london's Electra/Persona page).
  'southbankcentre.co.uk',
  // BRO-2774: the venue's own show page. studioseaview.com/show/well-ill-let-you-go/
  // is award-laurel and pull-quote marketing copy ("5 Drama Desk Award
  // Nominations ... Winner - 2 Obie Awards"), i.e. quotations OF other
  // outlets' reviews rather than criticism of its own — the shape most likely
  // to be misread as a favourable review by a score extractor.
  'studioseaview.com',
  // BRO-3092: the Oxford venue's own what's-on page. schwarzmancentre.ox.ac.uk/
  // whats-on/sarah-jones-america-who-hurt-you-live-4ww3 is the identical
  // box-office shape as the two southbank hosts above ("22 May 2026 - 23 May
  // 2026 Comedy Past event ... Schwarzman Centre, Oxford Theatre"), and
  // arrived by the same /submit-review path. Its outletId was derived from the
  // host as `ox`, which is not an outlet at all — registering it (the only
  // other way to green the outlet-registry gate) would have put an Oxford
  // venue in the critic-outlet registry under a two-letter id.
  'schwarzmancentre.ox.ac.uk',
  // BRO-3374: stratfordeast.com/whats-on/all-shows/<show> is Theatre Royal
  // Stratford East's own box-office listing ("Running Time ... Content
  // warning ... Access performances ... Members Offer"), identical shape to
  // the southbank/schwarzmancentre hosts above. Arrived via /submit-review
  // for bloodsport-after-helen-of-troy-off-west-end-2026, outletId
  // `stratfordeast`, and tripped audit-outlet-registry.js --strict as a new
  // unregistered outlet before contentVerification caught it on rebuild.
  'stratfordeast.com',
  // BRO-3374 what-else sweep: same shape found alongside the stratfordeast
  // fix, both currently reddening audit-outlet-registry.js --strict as NEW
  // unregistered outlets (neither had a rejectionReason/wrongShow flag yet,
  // unlike a sibling royalcourttheatre--unknown.json file that ensemble-
  // scoreability-check had already rejected as not_a_review).
  // ntlive.com/plays/<show> is National Theatre Live's own marketing copy
  // for its streaming service ("Join over 2,500 venues worldwide offering
  // ... immersive experience of filmed theatre"), not a critic review.
  'ntlive.com',
  // royalcourttheatre.com/ and /events/<show> are the venue's own event
  // pages ("Current tab: The show / The company / Booking information /
  // Access / Dates & times"). Reached the corpus twice under two different
  // outletIds (`royalcourttheatre` and the URL-mangled
  // `httpsroyalcourttheatrecom`) via /submit-review.
  'royalcourttheatre.com',
  // BRO-3719: St. Ann's Warehouse's own show page. stannswarehouse.org/show/
  // kramer-fauci/ came in from a Playbill Verdict link as outletId
  // `stannswarehouseorg` and sat as an "uncollected live review strand" for
  // 10 days. It is the venue's box-office page, not criticism; 0 scored review
  // URLs are on this host. Venue SHOW discovery (venue-listing-discover.js)
  // does not read this list, so St. Ann's listings are still crawled.
  'stannswarehouse.org',
  // BRO-5823: Fox Cities Performing Arts Center's own site. Its "Opening Night
  // Patron Review: Maybe Happy Ending" is a guest write-up on the presenter's
  // marketing pages, not criticism; it sat as an undecided provisional outlet.
  'foxcitiespac.com',
]);

// Theatre PR firms AND institutional press offices — announcements, not
// criticism, but they read as well-formed prose (byline, dateline, plot
// summary) so structural heuristics like isJunkOutlet() never catch them
// (BRO-2712: spincyclenyc.com filed a 4300-char SparkPlug Productions press
// release for The Bathroom Attendant with a "critic" name of "Ron" and
// contentTier=complete — a live candidate for scoring as a critic review
// before this was caught).
const PR_FIRM_DOMAINS = new Set([
  'spincyclenyc.com',
  // BRO-2774: talent-agency credit pages. anthearepresents.com/credit/<show>
  // is a client's CV entry — it summarises the production ("Sophie Okonedo
  // played the lead, Natalya Petrovna") in neutral prose with no critical
  // assessment, which is exactly the shape isJunkOutlet()'s structural
  // heuristics do not catch.
  'anthearepresents.com',
  // University department news pages. tisch.nyu.edu announced an alum's
  // production ("Lukas T. Woodyard (PS MA '20) along with their collective ...
  // is producing the new work") and was ingested via submit-review-form as a
  // masticate-off-broadway-2026 review. A previous crown cycle baselined this
  // outletId and recorded "do NOT register these as real outlets if they
  // recur". It recurred. Blocking the host is what ends it — a baseline
  // silences one outletId, and the next alum announcement arrives under a new
  // one. Whole-domain, so *.nyu.edu is covered; the department subdomain is
  // incidental. NOTE this is a wildcard: a student paper hosted on an nyu.edu
  // subdomain would be blocked silently. Zero such hits in the corpus today.
  'nyu.edu',
]);

// User-generated publishing platforms — anyone can post, there is no editorial
// desk and no critic of record, so a post here is not criticism even when it is
// long, well-formed and topically a review. Structural heuristics cannot catch
// them for the same reason PR-firm copy slips through (BRO-2712): the prose is
// fine, the source is not.
//
// vocal.media (2026-09-01, this made main red): vocal.media/critique/bathroom-attendant
// was ingested for the-bathroom-attendant-off-broadway-2026 at contentTier=complete
// with no byline and no publishDate, and turned up as a NEW unregistered outlet in
// `audit-outlet-registry.js --strict`. Note the same show also produced the
// spincyclenyc.com press release — one under-covered off-Broadway title pulls in
// whatever the SERP will give it, so this set should be expected to grow.
const UGC_PLATFORM_DOMAINS = new Set([
  'vocal.media',
  // Customer-review platforms: a Trustpilot review of a ticket seller was
  // submitted as an Affluenza "review" (BRO-4838, 2026-10-07).
  'trustpilot.com', 'reviews.io', 'feefo.com', 'sitejabber.com',
  // Edinburgh Fringe audience-review app: festies.co.uk/@<user>/events/... pages
  // are fan posts. Five of them alerted as "missing cited reviews" for the NY
  // run of Elf Lyons: The Woman on the Edge (BRO-5132).
  'festies.co.uk',
]);

// Content-farm look-alikes (BRO-4419): hosts whose name imitates a real outlet
// and were filed under the imitated outlet's id. Defined next to the detector
// in outlet-lookalike-guard.js (pure, no deps) so both share one list.
const { LOOKALIKE_CONTENT_FARM_DOMAINS } = require('./outlet-lookalike-guard');

// Census auto-ingest junk hosts (BRO-4419): hosts the SERP census / discovery
// path ingested that are not review sources — ticket sellers, event listings,
// venue and show marketing pages, retail, link trackers, forums, podcasts.
// Measured 2026-09-30 over data/review-texts: every host here has 0
// complete-tier files and 0 rows in reviews.json, and each sampled file is a
// listing/marketing page. Real (if unregistered) review outlets such as
// berkeleyside.com or culturebot.org are deliberately NOT here.
const CENSUS_JUNK_DOMAINS = new Set([
  // ticket sellers / event listings / link trackers
  'enjoy.ly', 'criterionticketing.com', 'ticketed.com', 'london-theater-tickets.com',
  'lwtickets.co.uk', 'showify.us', 'recast.show', 'inyougo.com', 'todolist.london',
  'todoweekend.com', 'makeitmarylebone.co.uk', 'productionlist.com', 'datathistle.com',
  'events.newyorkfamily.com', 'tickets.mothdays.com', 'theatertickets.my.salesforce-sites.com',
  'nycitycenter.queue-it.net', 'click.icptrack.com', 'r20.rs6.net', 'us.cisionone.cision.com',
  'pr-optout.com', 'da.feedsportal.com', 'terripaddock.com', 'everythingimmersive.com',
  'localwineevents.com', 'broadwaystars.com', 'paddingtonthemusical.lnk.to',
  // BRO-4455 (creation stories census gap): ticket resellers, event listings and the
  // LCT3 press-release PR firm that the SERP census counted as 'uncovered reviews'.
  'topstartickets.com', 'ticketsales.com', 'tennesseetickets.com', 'viagogo.com', 'viagogo.dk',
  'nyc-shows.brooklynvegan.com', 'omdkc.com',
  // venue / production marketing pages
  'nationaltheatre.org', 'signaturetheatre.org', 'noelcowardtheatre.co.uk', 'bushtheatre.co.uk',
  'atctheatre.com', 'lyric.co.uk', 'parktheatre.co.uk', 'southwarkplayhouse.co.uk',
  'unicorntheatre.com', 'traverse.co.uk', 'nytw.org', 'darylroththeatre.com',
  'mischiefcomedy.com', 'draculawestend.com', 'thehungergamesonstage.com',
  'andrewlloydwebber.com', 'allegraplay.com', 'americanpsychothemusical.com',
  'roalddahl.com', 'sting.com', 'broadwayrecords.com', 'wembleypark.com',
  // retail / reference / SEO
  'waterstones.com', 'exclusivebooks.co.za', 'britannica.com', 'foodandwine.com',
  'content.lovetovisit.net', 'theschooltrip.co.uk', 'rottentomatoes.com',
  // forums / podcasts / archives / bare IP
  'zeno.fm', 'podcastrex.com', 'oocities.org', 'classical.net', 'talkclassical.com',
  'travelaol.yuku.com', 'opera.hu', 'opera-online.com', '205.229.215.203',
  // BRO-4190 / BRO-4540 / BRO-4583 gap-alert cluster (2026-10-11): show
  // databases, ticket and fundraiser pages and an artist agency's press page
  // the census counted as missing reviews. 0 files in
  // review-texts and 0 rows in reviews.json for each.
  'theatricalindex.com', 'broadwaylog.app', 'operabase.com', 'ticketswap.com',
  'zeffy.com', 'askonasholt.com',
  // BRO-5489: FullHouse, a show-diary app ("Track every show you see"). Its
  // /dc-production/<show> pages are production listings; one (Antigone Exits,
  // now 404) held the opening-window gap alert open. 0 files, 0 reviews.json rows.
  'fullhouse.me',
  // A novelist's blog: its "My Favorite Bit" author interviews share titles
  // with plays (A Thousand Natural Shocks, BRO-4540).
  'maryrobinettekowal.com',
  // BRO-4540 re-audit (2026-10-12): ticket resellers, event calendars, a licensing
  // house and venue/producer sites the census counted as missing reviews across
  // 20 shows. 0 rows in reviews.json for each; the only review-texts files on
  // these hosts are ticket and production pages.
  'eventbrite.com', 'eventbrite.co.uk', 'barrystickets.com', 'stub.com', 'ticketgenie.com',
  'ticketsmate.com', 'expedia.com', 'eventslist.co.uk', 'visitsoutheastengland.com',
  'overlookmaps.com', 'musicofourdesire.com', 'mtishows.com', 'audiblexminetta.com',
  'secrettheatre.com', 'arsnovanyc.com', 'brixtonhouse.co.uk', 'cleanbreak.org.uk',
  'headlong.co.uk', 'spitnvigor.com', 'sydneydramaturgical.com',
  // BRO-6716 (2026-10-31): unregistered hosts cited by the slow-market gap audit.
  // A sample page from each was read; none is a theatre review source. Grouped by reason:
  // music, games, film, food, watches and medical sites (not theatre reviews)
  'rateyourmusic.com', 'musicboard.app', 'metacritic.com', 'nintendolife.com',
  'nintendoworldreport.com', 'ioncinema.com', 'metaltalk.net', 'mainspring.watch',
  'luxurygoodsmediaa.com', '68wim-vi.com', 'cureus.com', 'f6s.com', 'randisadventures.com',
  'theinfatuation.com', 'rixx.de', 'fathomentertainment.com',
  // content scrapers and syndicators (the original outlet owns the review)
  'ustimespost.com', 'noypiarticlesph.blogspot.com', 'voiceofalexandria.com', 'paperblog.com',
  'aol.co.uk', 'aol.ca', 'inkl.com',
  // ticket sellers and event listings
  'capitalcitytickets.com', 'tickettailor.com', 'londontheatres.com', 'theatrebreaks.co.uk',
  'designmynight.com', 'paramounttheatreseattle.net', 'playtoomuch.com', 'tinyout.com',
  'everout.com', 'chicagoplays.com', 'encoreplus.app',
  // BRO-10370: an event-listing app. 23 files by 2027-01-01, every one a listing, 0 rows in
  // reviews.json. The only unblocked listing host with 5 or more files and no counted review.
  'oazis.app',
  // venues, producing companies and schools (marketing pages)
  'donmarwarehouse.com', 'openairtheatre.com', 'pinecrestplayers.com', 'bitteater.no',
  'uglybuckettheatre.co.uk', 'jigsaw-arts.co.uk',
  // roundup pages and link trackers
  'stagefaves.com', 'list-manage.com',
  // ticket-network sites showing customer reviews
  'liverpool-theatre.co.uk', 'southendtheatre.co.uk', 'san-francisco-theater.com',
  'washington-theater.com', 'brooklyn-theater.com',
  // aggregator listing pages
  'theatreinchicago.com', 'theatreindc.com', 'theatreinla.com', 'theatreinboston.com', // the same listing sites, city by city (BRO-10446)
]);

/**
 * Check if a hostname matches any domain in a set (exact or subdomain match).
 * e.g., "m.facebook.com" matches "facebook.com"
 */
function matchesDomainSet(hostname, domainSet) {
  const h = hostname.replace(/^www\./, '').toLowerCase();
  if (domainSet.has(h)) return true;
  for (const d of domainSet) {
    if (h.endsWith('.' + d)) return true;
  }
  return false;
}

// Social platforms that give each user a blog on its own subdomain
// (name.tumblr.com). The bare platform and every subdomain no outlet declares
// stay blocked. A subdomain that a data/outlet-registry.json outlet declares as
// its `domain` or in its `domainAliases` is that outlet's own site: Dan Dwyer's
// dandwyeroffscript.tumblr.com (off-script-with-dan-dwyer) had 36 review files
// dropped as blockedReviewUrl because the whole tumblr.com host was blocked
// (BRO-5273).
const USER_BLOG_SOCIAL_DOMAINS = new Set(['tumblr.com']);

const OUTLET_REGISTRY_PATH = require('path').join(__dirname, '..', '..', 'data', 'outlet-registry.json');
let registryDeclaredHostsCache = null;

/** Lower-cased, www-stripped hosts every registry outlet declares (`domain` + `domainAliases`). */
function declaredHostsFromRegistry(registry) {
  const hosts = new Set();
  const outlets = (registry && registry.outlets) || {};
  for (const o of Object.values(outlets)) {
    if (!o || typeof o !== 'object') continue;
    const list = [o.domain, ...(Array.isArray(o.domainAliases) ? o.domainAliases : [])];
    for (const d of list) {
      if (typeof d === 'string' && d.trim()) hosts.add(d.trim().toLowerCase().replace(/^www\./, ''));
    }
  }
  return hosts;
}

/** Cached declared-host set from data/outlet-registry.json; empty (so nothing is exempted) when unreadable. */
function getRegistryDeclaredHosts() {
  if (registryDeclaredHostsCache) return registryDeclaredHostsCache;
  try {
    registryDeclaredHostsCache = declaredHostsFromRegistry(JSON.parse(require('fs').readFileSync(OUTLET_REGISTRY_PATH, 'utf8')));
  } catch (err) {
    console.warn(`[domain-filters] outlet registry unreadable, no blog-host exemptions applied: ${err.message}`);
    registryDeclaredHostsCache = new Set();
  }
  return registryDeclaredHostsCache;
}

/**
 * True when `hostname` is a strict subdomain of a USER_BLOG_SOCIAL_DOMAINS
 * platform (not the platform itself, not www.) and a registry outlet declares
 * that exact host. `declaredHosts` defaults to the live registry.
 */
function isRegistryDeclaredBlogSubdomain(hostname, declaredHosts = getRegistryDeclaredHosts()) {
  const h = String(hostname || '').replace(/^www\./, '').toLowerCase();
  if (!declaredHosts.has(h)) return false;
  for (const d of USER_BLOG_SOCIAL_DOMAINS) {
    if (h.endsWith('.' + d)) return true;
  }
  return false;
}

/** SOCIAL_DOMAINS match, minus registry-declared per-user blog subdomains. */
function isBlockedSocialHost(hostname, declaredHosts) {
  return matchesDomainSet(hostname, SOCIAL_DOMAINS)
    && !isRegistryDeclaredBlogSubdomain(hostname, declaredHosts);
}

/** Pulls an injected declared-host Set out of an options bag; ignores anything else (e.g. an Array.filter index). */
function declaredHostsOpt(opts) {
  return opts && opts.declaredHosts instanceof Set ? opts.declaredHosts : undefined;
}

/**
 * Check if a URL points to a social media platform.
 */
function isSocialMediaUrl(url, opts) {
  try {
    const hostname = new URL(url).hostname;
    return isBlockedSocialHost(hostname, declaredHostsOpt(opts));
  } catch { return false; }
}

/**
 * Check if a URL is a non-review URL (social, ticket, aggregator, or reference site).
 * Use this to filter URLs that should never be treated as review sources.
 */
// A singular whole-word "review"/"reviewed" anywhere in the (lowercased) path.
function pathNamesReview(lowerPath) {
  return /(^|[^a-z])review(ed)?([^a-z]|$)/.test(String(lowerPath || '').toLowerCase());
}

// A /features/ (or /feature/) section page that is a review: its path names a review and is not a round-up. The
// Independent files its Broadway reviews under /theatre-dance/features/ (BRO-6585). Shared with the opening-night
// lane's path rule (scripts/lib/opening-night-lane/discovery.js, BRO-6066) so the two never drift apart.
function isFeatureSectionReviewPath(lowerPath) {
  const p = String(lowerPath || '').toLowerCase();
  return pathNamesReview(p) && !/round-?up/.test(p);
}

// Owner-approved one-off exceptions to the blocked-domain rule (BRO-9223). Each entry is one exact post
// (host + path, no query, no trailing slash), never a domain: every other URL on the same host stays blocked.
// Instagram is blocked because a post cannot be verified or archived; the owner chose to count this single
// review for Tango After Dark (the-mo-must-go-on) as a favour to its director, not as a policy change.
const OWNER_APPROVED_BLOCKED_URLS = new Set([
  'instagram.com/p/dfwmeP0keaI'.toLowerCase(),
]);

function isOwnerApprovedBlockedUrl(url) {
  try {
    const u = new URL(url);
    const key = (u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/+$/, '')).toLowerCase();
    return OWNER_APPROVED_BLOCKED_URLS.has(key);
  } catch { return false; }
}

/**
 * True for a news agency's own article as hosted by Google (google.com/hostednews/ap/article/<id>, 2007 to about 2013;
 * also AFP, the Canadian Press and the Press Association). google.com is blocked because a search or profile page is
 * never a review, but these pages were the agency's published copy: the block hid five scored AP Broadway reviews
 * (Fences, Lend Me a Tenor, Collected Stories, BRO-10115). Google has since removed every one of them, so
 * review-url-dead.js publishes the review without the link.
 */
function isGoogleHostedWireArticle(url) {
  try {
    const u = new URL(url);
    return /^(?:www\.)?google\.com$/i.test(u.hostname) && /^\/hostednews\/(?:ap|afp|canadianpress|ukpress)\/article\/[^/]+\/?$/i.test(u.pathname);
  } catch { return false; }
}

/**
 * newyorkcitytheatre.com sells tickets, but /reviews/NNNN is one named critic's review (Nicola Quinn on Burn This 2019).
 * The submission gate already kept those while the scorer's block hid them (BRO-10128). Everything else on the host,
 * its /news/reviews/ round-ups included, stays blocked.
 */
const NYC_THEATRE_REVIEW_PATH_RE = /^\/reviews\/\d+\/?$/;
function isNycTheatreReviewUrl(url) {
  try {
    const u = new URL(url);
    return /^(?:www\.)?newyorkcitytheatre\.com$/i.test(u.hostname) && NYC_THEATRE_REVIEW_PATH_RE.test(u.pathname);
  } catch { return false; }
}

function isBlockedReviewUrl(url, opts) {
  try {
    if (isOwnerApprovedBlockedUrl(url) || isGoogleHostedWireArticle(url) || isNycTheatreReviewUrl(url)
      || require('./deadline-season-page').isDeadlineSeasonPage(url)) return false; // BRO-10427: a season of full reviews under /feature/
    const parsed = new URL(url);
    const hostname = parsed.hostname;
    if (isBlockedSocialHost(hostname, declaredHostsOpt(opts))
      || matchesDomainSet(hostname, TICKET_DOMAINS)
      || matchesDomainSet(hostname, AGGREGATOR_DOMAINS)
      || matchesDomainSet(hostname, REFERENCE_DOMAINS)
      || matchesDomainSet(hostname, VENUE_DOMAINS)
      || matchesDomainSet(hostname, PR_FIRM_DOMAINS)
      || matchesDomainSet(hostname, UGC_PLATFORM_DOMAINS)
      || matchesDomainSet(hostname, LOOKALIKE_CONTENT_FARM_DOMAINS)
      || matchesDomainSet(hostname, CENSUS_JUNK_DOMAINS)) return true;
    // Path-based blocking for sites that publish BOTH reviews and listings
    const lowerPath = parsed.pathname.toLowerCase();
    // Topic and people index pages (topics.nytimes.com/.../ricky-martin/) are not
    // reviews. A BWW roundup that linked one got "Ricky Martin" registered as an
    // outlet and counted at 45 on Evita 2012 (BRO-4886).
    if (/^topics\./.test(hostname.toLowerCase()) || lowerPath.includes('/timestopics/')) return true;
    // Playbill: /article/ paths are reviews/content (allow), /production/ and /show/ are listings (block)
    if (matchesDomainSet(hostname, new Set(['playbill.com']))) {
      if (lowerPath.startsWith('/article/')) return false; // allow articles
      return true; // block everything else (listings, production pages)
    }
    // Lortel Archives (the Internet Off-Broadway Database): production and
    // people records, never criticism (BRO-5065). lortel.org's other pages
    // (awards news) are left alone.
    if (matchesDomainSet(hostname, new Set(['lortel.org'])) && lowerPath.startsWith('/archives/')) return true;
        // Path-based ticket/listing detection — catches ticket pages on news sites
    // (e.g., standard.co.uk/go/london/mamma-mia-musical-theatre-tickets-in-london)
    // radiotimes.com/going-out/tickets/hercules-musical-review/ is a review whose
    // section is /tickets/ (BRO-5876): a singular whole-word review/reviewed in the
    // path exempts the bare /tickets/ section only; /buy-tickets, /book-tickets and
    // tickets-in-london stay blocked (same rule as isEvergreenListingUrl).
    const pathSaysReview = pathNamesReview(lowerPath);
    if ((!pathSaysReview && lowerPath.includes('/tickets/')) || lowerPath.includes('/buy-tickets')
      || lowerPath.includes('/book-tickets') || lowerPath.includes('tickets-in-london')) return true;
    // Feature articles and interviews — not reviews
    // Matches exact path segments: /features/, /feature/, /interviews/, /interview/
    // Does NOT match /featured-review/ or /review-features-xyz/ (substring matches)
    // A /features/ section whose slug says "review" is a review: The Independent
    // files its Broadway reviews under /theatre-dance/features/ (A Few Good Men
    // 2026, Every Brilliant Thing 2026 were dropped, BRO-6585). Interviews stay blocked.
    const pathParts = lowerPath.split('/').filter(Boolean);
    const featureReviewExempt = isFeatureSectionReviewPath(lowerPath);
    if (pathParts.some(p => p === 'interviews' || p === 'interview')) return true;
    if (!featureReviewExempt && pathParts.some(p => p === 'features' || p === 'feature')) return true;
    // The Stage publishes reviews only under /reviews/ and /long-reviews/.
    // Its /news/, /opinion/ (incl. its "--review-round-up" compilations),
    // /promoted-content/ and /review-round-ups/ pages carry sidebar star
    // ratings from OTHER reviews, which is how a news item on a Curve revival
    // scored 80 on kiss-of-the-spider-woman-1993 and an opinion column on AI
    // scored 60 on proof-2026 (2026-09-26). non-review-url-patterns.js has the
    // /news/ rule but it only applies to unvetted-SERP sources; these paths
    // are never a review, whatever the source.
    if (matchesDomainSet(hostname, new Set(['thestage.co.uk']))
      && ['news', 'opinion', 'promoted-content', 'review-round-ups'].includes(pathParts[0])) return true;
    // Love London Love Culture: its round-ups quote other critics (task #1036,
    // the-car-man-west-end-2026). Its /review-<show>/ posts are original reviews;
    // the whole domain used to be blocked, which dropped The Last Ship's
    // (BRO-4185, 2026-09-27).
    if (matchesDomainSet(hostname, new Set(['lovelondonloveculture.com']))
      && !/\/review-(?!round-up)[^/]+\/?$/.test(lowerPath)) return true;
    // A /whats-on/ listing is a venue box-office or ticketing page, never a
    // review: hampsteadtheatre.com, kilntheatre.com, stratfordeast.com,
    // almeida.co.uk, skiddle.com, afridiziak.com/whatson/ all arrived this way,
    // mostly via /submit-review, and each new venue host turned the outlet-
    // registry gate red until it was added to VENUE_DOMAINS one by one
    // (2026-09-26). The shape blocks the whole class. News outlets that file
    // real reviews under /whats-on/ (manchestereveningnews.co.uk/whats-on/
    // theatre-news/review-..., chroniclelive, londonmumsmagazine) keep "review"
    // in the path, so they pass. "review" must be a whole word: a bare
    // substring test let londonmumsmagazine's ".../million-dollar-quartet-
    // preview-your-cheat-sheet..." through.
    if ((pathParts[0] === 'whats-on' || pathParts[0] === 'whatson')
      && !/(^|[^a-z])review(s|ed)?([^a-z]|$)/.test(lowerPath)) return true;
    // Malformed URLs (e.g., "http://Here We Are review — ...")
    if (parsed.hostname.includes(' ') || !parsed.hostname.includes('.')) return true;
    return false;
  } catch { return false; }
}

/**
 * The review-file form of isBlockedReviewUrl: true when a review-text record
 * carries a blocked url. rebuild-all-reviews.js's "skippedBlockedUrl" gate (the
 * real inclusion decision) and review-guards explainExclusion's
 * 'blockedReviewUrl' mirror both call this, so an exemption (BRO-5273) lands in
 * both at once.
 */
function isBlockedReviewRecord(data, opts) {
  return !!(data && data.url && isBlockedReviewUrl(data.url, opts));
}

/**
 * Check a raw domain string against all blocked sets.
 */
function isBlockedDomain(domain) {
  const d = domain.replace(/^www\./, '').toLowerCase();
  return SOCIAL_DOMAINS.has(d) || TICKET_DOMAINS.has(d)
    || AGGREGATOR_DOMAINS.has(d) || REFERENCE_DOMAINS.has(d)
    || VENUE_DOMAINS.has(d) || PR_FIRM_DOMAINS.has(d) || UGC_PLATFORM_DOMAINS.has(d)
    || LOOKALIKE_CONTENT_FARM_DOMAINS.has(d) || CENSUS_JUNK_DOMAINS.has(d);
}

// Overseas country domains (BRO-4656). Tours here play the US, Canada and
// Mexico only (every stop in data/tour-schedules.json), so a tour review on one
// of these is another production: tour-stop discovery ingested Spamalot's
// Melbourne season onto the US tour. Used by tourCandidateIsTour and the tour
// sweep. Generic-use ccTLDs (.co .tv .io .fm .me) are not listed; a North
// American outlet on a listed one (.in .is .it .my .no) needs an exception.
const OVERSEAS_CCTLDS = new Set([
  'uk', 'ie', 'au', 'nz', 'za', 'at', 'de', 'ch', 'fr', 'be', 'nl', 'lu', 'es', 'pt', 'it',
  'se', 'dk', 'no', 'fi', 'is', 'pl', 'cz', 'hu', 'gr', 'jp', 'kr', 'cn', 'hk', 'tw', 'sg',
  'ph', 'my', 'in', 'il', 'ae', 'br', 'ar', 'cl',
]);
function isOverseasHost(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return OVERSEAS_CCTLDS.has(host.split('.').pop());
}

module.exports = {
  isGoogleHostedWireArticle,
  isNycTheatreReviewUrl,
  OWNER_APPROVED_BLOCKED_URLS,
  isOwnerApprovedBlockedUrl,
  pathNamesReview,
  isFeatureSectionReviewPath,
  SOCIAL_DOMAINS,
  OVERSEAS_CCTLDS,
  isOverseasHost,
  TICKET_DOMAINS,
  AGGREGATOR_DOMAINS,
  REFERENCE_DOMAINS,
  VENUE_DOMAINS,
  PR_FIRM_DOMAINS,
  UGC_PLATFORM_DOMAINS,
  LOOKALIKE_CONTENT_FARM_DOMAINS,
  CENSUS_JUNK_DOMAINS,
  USER_BLOG_SOCIAL_DOMAINS,
  isSocialMediaUrl,
  isBlockedReviewUrl,
  isBlockedReviewRecord,
  isBlockedDomain,
  matchesDomainSet,
  declaredHostsFromRegistry,
  getRegistryDeclaredHosts,
  isRegistryDeclaredBlogSubdomain,
};
