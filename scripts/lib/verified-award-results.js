/**
 * Award results no reference page lists completely, read by hand from the announcement
 * named beside each year (BRO-10106). The winner comes first in every list. A new ceremony needs no line here unless its scraper misses
 * it, which scripts/audit-award-category-coverage.js reports.
 */

/**
 * Evening Standard Theatre Awards. No ceremony was held for 2020, 2021 or 2024.
 * Wikipedia's category pages number these three ceremonies without years, and its
 * overview article is missing most of 2023 and 2025.
 */
const EVENING_STANDARD = {
  // https://en.wikipedia.org/wiki/Evening_Standard_Theatre_Awards (11 Dec 2022)
  2022: {
    'Best Play': ['Best of Enemies', 'Indecent', 'Red Pitch', 'The Father and the Assassin', 'The Mirror and the Light'],
    'Best Actress': ['Prima Facie'],
  },
  // https://www.whatsonstage.com/news/evening-standard-theatre-awards-winners-announced-including-andrew-scott-nicole-scherzinger-patsy-ferran-and-anjana-vasan_1549900
  // https://www.westendbestfriend.co.uk/news/67th-evening-standard-theatre-awards-23-winners-announced
  2023: {
    'Best Play': ['The Motive and the Cue', 'Dear England', 'A Mirror', 'Retrograde'],
    'Best Musical': ['Guys and Dolls', "Standing at the Sky's Edge", 'A Strange Loop', 'Tammy Faye'],
    'Best Actor': ['Vanya', 'The Effect', 'The Motive and the Cue', 'A Streetcar Named Desire'],
    'Best Actress': ['A Streetcar Named Desire', 'Medea', 'Private Lives'],
    'Best Musical Performance': ['Sunset Boulevard', 'A Strange Loop', 'Crazy For You', 'Guys and Dolls'],
    'Best Director': ['Sunset Boulevard', 'A Streetcar Named Desire', 'Dear England', 'Guys and Dolls'],
    'Best Designer': ['The Good Person of Szechwan', 'Guys and Dolls', 'Dancing at Lughnasa', 'My Neighbour Totoro'],
    'Most Promising Playwright': ['The Swell', 'Sleepova', 'Untitled F*ck M*ss S**gon Play', 'Elephant'],
  },
  // https://www.westendtheatre.com/345960/news/winners-announced-for-the-london-standard-theatre-awards-2025/
  2025: {
    'Best Play': ['Punch', 'Till the Stars Come Down', 'Stereophonic', 'Romans: A Novel', 'The Brightening Air'],
    'Best Musical': ['Evita', 'The Producers', 'Here We Are', 'Oliver!', 'Shucked'],
    'Best Actor': ['The Weir', 'Richard II', 'Much Ado About Nothing', 'A Moon for the Misbegotten', 'Punch'],
    'Best Actress': ['Much Ado About Nothing', 'The Seagull', 'The Importance of Being Earnest', 'Inter Alia', 'A Moon for the Misbegotten'],
    'Best Musical Performance': ['Evita', 'The Producers', 'Oliver!', 'Here We Are', 'The Devil Wears Prada'],
    'Best Director': ['Rhinoceros', 'Much Ado About Nothing', 'The Seagull', 'Cat on a Hot Tin Roof', 'Richard II'],
    'Best Designer': ['Stereophonic', 'Much Ado About Nothing', 'The Seagull', 'Ballet Shoes', 'The Maids'],
    'Most Promising Playwright': ['1536', 'Women of Llanrumney', 'Ragdoll'],
  },
};

/** Off Broadway Alliance Awards, for years whose Playbill article our parser cannot read. */
const OFF_BROADWAY_ALLIANCE = {
  // https://playbill.com/article/newsical-hello-again-freuds-last-session-merchant-win-off-broadway-alliance-awards-com-178659
  2011: {
    'Best New Musical': ['NEWSical the Musical: Full Spin Ahead', 'Dietrich and Chevalier: The Musical', 'The Burnt Part Boys', 'The Kid', 'Tomorrow Morning'],
    'Best New Play': ["Freud's Last Session", 'Devil Boys from Beyond', 'Peter and the Starcatcher', 'The Divine Sister', 'The Whipping Man'],
    'Best Unique Theatrical Experience': ['Sleep No More', 'Colin Quinn Long Story Short', 'Gatz', "Miss Abigail's Guide to Dating, Mating, and Marriage", 'Play Dead'],
    'Best Musical Revival': ['Hello Again', 'A Tree Grows in Brooklyn', 'Dear Edwina', 'Imaginocean', 'Nunsense'],
  },
  // https://newyorktheater.me/2014/05/27/2014-off-broadway-alliance-award-winners-fun-home-hand-to-god/
  2014: {
    'Best New Musical': ['Fun Home', 'Disaster!', 'Heathers: The Musical', 'Murder for Two', "What's It All About? Bacharach Reimagined"],
    'Best New Play': ['Hand to God', 'Bad Jews', 'Breakfast With Mugabe', 'The Heir Apparent', 'Regular Singing'],
    'Best Revival': ['Saint Joan', 'I Remember Mama', 'Measure for Measure', 'The Model Apartment', 'The Mystery of Irma Vep'],
    'Best Unique Theatrical Experience': ['La Soirée', 'Eager to Lose', 'Cirkopolis', 'Queen of the Night', 'Shut Up, Sit Down & Eat'],
    'Best Family Show': ['The Wong Kids in the Secret of the Space Chupacabra Go!', 'Dear Albert Einstein', 'The Civil War', "Mr. Chickee's Funny Money", 'The Greatest Pirate Story Never Told!'],
  },
  // https://www.theatermania.com/news/between-riverside-and-crazy-and-hamilton-win-off-broadway-alliance-awards_72947/
  2015: {
    'Best New Play': ['Between Riverside and Crazy', 'Dry Land', 'Father Comes Home From the Wars (Parts 1, 2 & 3)', 'The Nether', 'Punk Rock'],
    'Best Play Revival': ['Abundance', "Agatha Christie's The Unexpected Guest", 'Fashions for Men', 'Tamburlaine the Great', 'A Walk in the Woods'],
    'Best Family Show': ['A Band of Angels', 'Camp Kappawanna', 'The Lightning Thief', 'The Little Prince', 'Swamp Juice'],
  },
  // https://playbill.com/article/exit-strategy-futurity-robber-bridegroom-among-winners-of-off-broadway-alliance-awards
  2016: {
    'Best New Musical': ['Futurity', 'Cagney', 'Daddy Long Legs', 'Dear Evan Hansen', "Who's Your Baghdaddy?"],
    'Best New Play': ['Exit Strategy', 'Gloria', 'John', 'O, Earth', 'The Qualms'],
    'Best Musical Revival': ['The Robber Bridegroom', 'Once Upon a Mattress', 'Rothschild & Sons', 'Ruthless!', 'Sayonara'],
    'Best Play Revival': ['The School for Scandal', 'Incident at Vichy', 'Two Gentlemen of Verona', "Widowers' Houses", 'Women Without Men'],
    'Best Unique Theatrical Experience': ['Sense & Sensibility', 'Angel Reapers', 'Preludes', 'Shear Madness', 'Standard Time'],
    'Best Solo Performance': ['The Absolute Brightness of Leonard Pelkey', 'Thank God for Jokes', 'Motherstruck', 'Kick', 'Youarenowhere'],
    'Best Family Show': ['The Pirate La Dee Da', 'The Commedia Rapunzel', 'The Velveteen Rabbit', 'The Very Hungry Caterpillar Show', 'Young Charles Dickens'],
  },
  // https://playbill.com/article/indecent-sweeney-todd-among-2017-off-broadway-alliance-award-winners
  2017: {
    'Best New Musical': ['Ernest Shackleton Loves Me'],
    'Best New Play': ['Indecent'],
    'Best Musical Revival': ['Sweeney Todd: The Demon Barber of Fleet Street'],
    'Best Play Revival': ['The Emperor Jones'],
    'Best Unique Theatrical Experience': ['Spamilton'],
    'Best Solo Performance': ['Turn Me Loose'],
    'Best Family Show': ['The Commedia Cinderella'],
  },
  // https://playbill.com/article/check-out-the-2020-off-broadway-alliance-award-winners
  2020: {
    'Best New Musical': ['A Strange Loop', 'Cambodian Rock Band', 'Emojiland', 'Romeo & Bernadette: A Musical Tale of Verona and Brooklyn', 'Sing Street', 'The Secret Life of Bees'],
    'Best New Play': ['Life Sucks', "Ain't No Mo'", 'Halfway Bitches Go Straight to Heaven', 'Make Believe', 'The Confession of Lily Dare'],
    'Best Play Revival': ['The Woman in Black', 'For Colored Girls Who Have Considered Suicide / When the Rainbow is Enuf', 'Much Ado About Nothing', 'Timon of Athens'],
    'Best Musical Revival': ['The Unsinkable Molly Brown', 'Baby', 'Enter Laughing', 'Little Shop of Horrors', 'Rock of Ages'],
    'Best Unique Theatrical Experience': ['Dana H.', 'Midsummer: A Banquet', 'Novenas for a Lost Hospital', 'Playing Hot', "Katsura Sunshine's Rakugo"],
    'Best Solo Performance': ['The Day I Became Black', 'A Woman of the World', 'American Moor', 'Bella Bella', 'Gospel of John', 'Yes! Reflections of Molly Bloom'],
    'Best Family Show': ['She Persisted, The Musical', 'Dog Man: The Musical', 'Paddington Gets in a Jam', 'Taste the Clouds', 'The Big One-Oh!'],
  },
  // https://www.dramatistsguild.com/thedramatist/2022-broadway-alliance-award-winners-announced (winners only)
  2022: {
    'Best New Musical': ['Harmony'],
    'Best New Play': ['Sanctuary City'],
    'Best Revival': ['Assassins'],
    'Best Unique Theatrical Experience': ['Oratorio for Living Things'],
    'Best Solo Performance': ['Little Girl Blue'],
  },
  // https://playbill.com/article/all-the-worlds-a-stage-becoming-eve-more-win-2025-off-broadway-alliance-awards
  2025: {
    'Best New Musical': ["All the World's a Stage", 'Drag the Musical', 'Forbidden Broadway', 'Music City', 'The Big Gay Jamboree'],
    'Best New Play': ['Becoming Eve', 'Here There Are Blueberries', 'Table 17', 'The Light and the Dark', 'The Welkin'],
    'Best Revival': ['Hold On to Me Darling', 'Cats: The Jellicle Ball', 'Ceremonies in Dark Old Men', 'Ghosts', 'Orlando'],
    'Best Solo Performance': ["I'm Assuming You Know David Greenspan", '300 Paintings', 'Grandiloquent', 'Hold Me in the Water', 'Vanya'],
    'Best Unique Theatrical Experience': ['Odd Man Out', "Ain't Done Bad", "Mama, I'm A Big Girl Now!", 'Mindplay', 'My First Ex-Husband'],
  },
  // https://www.offbroadwayalliance.com/2025-oba-awards-photos-video/ (page titled "2026 OBA Awards - Winners Announced")
  2026: {
    'Best New Musical': ['Mexodus', 'Beau', 'Bigfoot', 'Night Side Songs', 'The Porch on Windy Hill'],
    'Best New Play': ['Cold War Choir Practice', 'The Honey Trap', 'Kyoto', 'The Reservoir', 'This Much I Know'],
    'Best Revival': ['The 25th Annual Putnam County Spelling Bee', "The Baker's Wife", 'Gruesome Playground Injuries', 'Titus Andronicus', 'You Got Older'],
    'Best Solo Performance': ['Can I Be Frank?', 'Kenrex', 'The Least Problematic Woman in the World', 'Other', 'ta-da!'],
    'Best Unique Theatrical Experience': ['Masquerade', '11 To Midnight', 'Amaze', 'Burnout Paradise', 'Gotta Dance'],
  },
};

/** Scraped { category: entries } with every verified year put in place of what was scraped. */
function withVerifiedResults(scraped, verified, minYear = 0) {
  const out = Object.fromEntries(Object.entries(scraped).map(([c, list]) => [c, [...(list || [])]]));
  for (const [y, categories] of Object.entries(verified)) {
    const year = Number(y);
    if (year < minYear) continue;
    for (const [category, nominees] of Object.entries(categories)) {
      out[category] = (out[category] || []).filter((e) => e.year !== year);
      out[category].push({ year, winner: nominees[0], nominees: [...nominees] });
    }
  }
  for (const list of Object.values(out)) list.sort((a, b) => a.year - b.year);
  return out;
}

/** Should a yearly award read write nothing? A nominations article is a page read correctly with no winners in it, so it
 *  is not a failure (BRO-10182: four of them held back every Monday refresh). No year at all with winners is: the page changed. */
function mostYearsUnread({ years, okYears, failYears }) {
  return years > 0 && (failYears > years / 2 || (years >= 3 && okYears === 0));
}

module.exports = { EVENING_STANDARD, OFF_BROADWAY_ALLIANCE, withVerifiedResults, mostYearsUnread };
