/**
 * Theater Venue Address Lookup
 *
 * Canonical mapping of theater venues to their street addresses: the 43
 * Broadway houses, plus known UK regional feeder venues (data/uk-regional-
 * venues.json — RSC Stratford, Chichester Festival Theatre) so
 * generateShowSchema's schema.org output can emit a real UK address (and
 * therefore addressCountry: GB via toPostalAddress in src/lib/seo.ts,
 * card #1451) instead of falling back to no address at all.
 * Used by discover-new-shows.js (auto-fill on discovery) and backfill scripts.
 *
 * Source of truth for theater addresses. When adding a new venue, add it here first.
 */

const VENUE_ADDRESSES = {
  'Al Hirschfeld Theatre': '302 W 45th St, New York, NY 10036',
  'Ambassador Theatre': '219 W 49th St, New York, NY 10019',
  'August Wilson Theatre': '245 W 52nd St, New York, NY 10019',
  'Belasco Theatre': '111 W 44th St, New York, NY 10036',
  'Bernard B. Jacobs Theatre': '242 W 45th St, New York, NY 10036',
  'Booth Theatre': '222 W 45th St, New York, NY 10036',
  'Broadhurst Theatre': '235 W 44th St, New York, NY 10036',
  'Broadway Theatre': '1681 Broadway, New York, NY 10019',
  'Brooks Atkinson Theatre': '256 W 47th St, New York, NY 10036',
  'Circle in the Square Theatre': '235 W 50th St, New York, NY 10019',
  'Ethel Barrymore Theatre': '243 W 47th St, New York, NY 10036',
  'Eugene O\'Neill Theatre': '230 W 49th St, New York, NY 10019',
  'Gerald Schoenfeld Theatre': '236 W 45th St, New York, NY 10036',
  'Gershwin Theatre': '222 W 51st St, New York, NY 10019',
  'Harold and Miriam Steinberg Center for Theatre': '111 W 46th St, New York, NY 10036',
  'Helen Hayes Theater': '240 W 44th St, New York, NY 10036',
  'Hudson Theatre': '141 W 44th St, New York, NY 10036',
  'Imperial Theatre': '249 W 45th St, New York, NY 10036',
  'James Earl Jones Theatre': '138 W 48th St, New York, NY 10036',
  'John Golden Theatre': '252 W 45th St, New York, NY 10036',
  'Lena Horne Theatre': '256 W 47th St, New York, NY 10036',
  'Longacre Theatre': '220 W 48th St, New York, NY 10036',
  'Lunt-Fontanne Theatre': '205 W 46th St, New York, NY 10036',
  'Lyceum Theatre': '149 W 45th St, New York, NY 10036',
  'Lyric Theatre': '214 W 43rd St, New York, NY 10036',
  'Majestic Theatre': '245 W 44th St, New York, NY 10036',
  'Marquis Theatre': '210 W 46th St, New York, NY 10036',
  'Minskoff Theatre': '200 W 45th St, New York, NY 10036',
  'Music Box Theatre': '239 W 45th St, New York, NY 10036',
  'Nederlander Theatre': '208 W 41st St, New York, NY 10036',
  'Neil Simon Theatre': '250 W 52nd St, New York, NY 10019',
  'New Amsterdam Theatre': '214 W 42nd St, New York, NY 10036',
  'Palace Theatre': '1568 Broadway, New York, NY 10036',
  'Richard Rodgers Theatre': '226 W 46th St, New York, NY 10036',
  'Samuel J. Friedman Theatre': '261 W 47th St, New York, NY 10036',
  'Shubert Theatre': '225 W 44th St, New York, NY 10036',
  'St. James Theatre': '246 W 44th St, New York, NY 10036',
  'Stephen Sondheim Theatre': '124 W 43rd St, New York, NY 10036',
  'Studio 54': '254 W 54th St, New York, NY 10019',
  'Todd Haimes Theatre': '227 W 42nd St, New York, NY 10036',
  'Vivian Beaumont Theater': '150 W 65th St, New York, NY 10023',
  'Walter Kerr Theatre': '219 W 48th St, New York, NY 10036',
  'Winter Garden Theatre': '1634 Broadway, New York, NY 10019',

  // UK regional feeder venues (data/uk-regional-venues.json). Two keys per
  // venue since show.venue's exact format varies by discovery source — the
  // bare name, and the "name, city" form already live in shows.json for
  // game-of-thrones-the-mad-king-regional-2026.
  'Royal Shakespeare Theatre': 'Royal Shakespeare Theatre, Waterside, Stratford-upon-Avon, Warwickshire CV37 6BB',
  'Royal Shakespeare Theatre, Stratford-upon-Avon': 'Royal Shakespeare Theatre, Waterside, Stratford-upon-Avon, Warwickshire CV37 6BB',
  'Swan Theatre, Stratford-upon-Avon': 'Swan Theatre, Waterside, Stratford-upon-Avon, Warwickshire CV37 6BB',
  'The Other Place, Stratford-upon-Avon': 'The Other Place, Southern Lane, Stratford-upon-Avon, Warwickshire CV37 6BH',
  'Minerva Theatre, Chichester': 'Minerva Theatre, Oaklands Park, Chichester, West Sussex PO19 6AP',
  'Chichester Festival Theatre': 'Chichester Festival Theatre, Oaklands Park, Chichester, West Sussex PO19 6AP',
  'Chichester Festival Theatre, Chichester': 'Chichester Festival Theatre, Oaklands Park, Chichester, West Sussex PO19 6AP',
  'Royal Exchange Theatre': 'Royal Exchange Theatre, St Ann\'s Square, Manchester M2 7DH',
  'Royal Exchange Theatre, Manchester': 'Royal Exchange Theatre, St Ann\'s Square, Manchester M2 7DH',
  // ATG venue information: https://www.atgtickets.com/venues/opera-house-manchester/venue-info/
  'Manchester Opera House': 'Manchester Opera House, 3 Quay Street, Manchester M3 3HP',
  'Manchester Opera House, Manchester': 'Manchester Opera House, 3 Quay Street, Manchester M3 3HP',
  // ATG venue information: https://help.atgtickets.com/hc/en-gb/articles/13539305179666
  'Palace Theatre, Manchester': 'Palace Theatre, 97 Oxford Street, Manchester M1 6FT',
  'Palace Theatre, Manchester, Manchester': 'Palace Theatre, 97 Oxford Street, Manchester M1 6FT',
  'Crucible Theatre': 'Crucible Theatre, 55 Norfolk Street, Sheffield S1 1DA',
  'Crucible Theatre, Sheffield': 'Crucible Theatre, 55 Norfolk Street, Sheffield S1 1DA',
  'Leeds Playhouse': 'Leeds Playhouse, Playhouse Square, Quarry Hill, Leeds LS2 7UP',
  'Leeds Playhouse, Leeds': 'Leeds Playhouse, Playhouse Square, Quarry Hill, Leeds LS2 7UP',
  'Bristol Old Vic': 'Bristol Old Vic, King Street, Bristol BS1 4ED',
  'Bristol Old Vic, Bristol': 'Bristol Old Vic, King Street, Bristol BS1 4ED',
  'Birmingham Rep': 'Birmingham Rep, Centenary Square, Broad Street, Birmingham B1 2EP',
  'Birmingham Rep, Birmingham': 'Birmingham Rep, Centenary Square, Broad Street, Birmingham B1 2EP',
  'Nottingham Playhouse': 'Nottingham Playhouse, Wellington Circus, Nottingham NG1 5AF',
  'Nottingham Playhouse, Nottingham': 'Nottingham Playhouse, Wellington Circus, Nottingham NG1 5AF',
  'Liverpool Everyman': 'Liverpool Everyman, 5-9 Hope Street, Liverpool L1 9BH',
  'Liverpool Everyman, Liverpool': 'Liverpool Everyman, 5-9 Hope Street, Liverpool L1 9BH',
  'Birmingham Hippodrome': 'Birmingham Hippodrome, Hurst Street, Birmingham B5 4TB',
  'Birmingham Hippodrome, Birmingham': 'Birmingham Hippodrome, Hurst Street, Birmingham B5 4TB',
  'Liverpool Royal Court': 'Liverpool Royal Court, 1 Roe Street, Liverpool L1 1HL',
  'Liverpool Royal Court, Liverpool': 'Liverpool Royal Court, 1 Roe Street, Liverpool L1 1HL',
  'Liverpool Unity Theatre': 'Unity Theatre, 1 Hope Place, Liverpool L1 9BG',
  'Liverpool Unity Theatre, Liverpool': 'Unity Theatre, 1 Hope Place, Liverpool L1 9BG',
  'Curve, Leicester': 'Curve, 60 Rutland Street, Leicester LE1 1SB',
  'Curve, Leicester, Leicester': 'Curve, 60 Rutland Street, Leicester LE1 1SB',
  'The Mill at Sonning': 'The Mill at Sonning, Sonning Eye, Reading RG4 6TY',
  'The Mill at Sonning, Sonning': 'The Mill at Sonning, Sonning Eye, Reading RG4 6TY',
  'Northern Stage, Newcastle': 'Northern Stage, Barras Bridge, Newcastle upon Tyne NE1 7RH',
  'Northern Stage, Newcastle, Newcastle': 'Northern Stage, Barras Bridge, Newcastle upon Tyne NE1 7RH',
  'Oxford Playhouse': 'Oxford Playhouse, 11-12 Beaumont Street, Oxford OX1 2LW',
  'Oxford Playhouse, Oxford': 'Oxford Playhouse, 11-12 Beaumont Street, Oxford OX1 2LW',
  'Watermill Theatre, Newbury': 'Watermill Theatre, Bagnor, Newbury RG20 8AE',
  'Watermill Theatre, Newbury, Newbury': 'Watermill Theatre, Bagnor, Newbury RG20 8AE',
  'New Vic Theatre, Newcastle-under-Lyme': 'New Vic Theatre, Etruria Road, Newcastle-under-Lyme ST5 0JG',
  'New Vic Theatre, Newcastle-under-Lyme, Newcastle-under-Lyme': 'New Vic Theatre, Etruria Road, Newcastle-under-Lyme ST5 0JG',
  'SEC Armadillo, Glasgow': 'SEC Armadillo, Exhibition Way, Glasgow G3 8YW',
  'SEC Armadillo, Glasgow, Glasgow': 'SEC Armadillo, Exhibition Way, Glasgow G3 8YW',
  'Live Theatre, Newcastle': 'Live Theatre, Broad Chare, Quayside, Newcastle upon Tyne NE1 3DQ',
  'Live Theatre, Newcastle, Newcastle': 'Live Theatre, Broad Chare, Quayside, Newcastle upon Tyne NE1 3DQ',
  'Barn Theatre, Cirencester': 'Barn Theatre, 5 Beeches Road, Cirencester GL7 1BN',
  'Barn Theatre, Cirencester, Cirencester': 'Barn Theatre, 5 Beeches Road, Cirencester GL7 1BN',
  'Reading Rep Theatre': 'Reading Rep Theatre, Kingsgate Street, Reading RG1 4LY',
  'Reading Rep Theatre, Reading': 'Reading Rep Theatre, Kingsgate Street, Reading RG1 4LY',
  'King\'s Theatre, Glasgow': 'King\'s Theatre, 297 Bath Street, Glasgow G2 4JN',
  'King\'s Theatre, Glasgow, Glasgow': 'King\'s Theatre, 297 Bath Street, Glasgow G2 4JN',
  'Pavilion Theatre, Glasgow': 'Pavilion Theatre, 121 Renfield Street, Glasgow G2 3AX',
  'Pavilion Theatre, Glasgow, Glasgow': 'Pavilion Theatre, 121 Renfield Street, Glasgow G2 3AX',
  'Royal & Derngate, Northampton': 'Royal & Derngate, 19-21 Guildhall Road, Northampton NN1 1DP',
  'Royal & Derngate, Northampton, Northampton': 'Royal & Derngate, 19-21 Guildhall Road, Northampton NN1 1DP',
  'Waterside Arts, Sale': 'Waterside Arts, 1 Waterside Plaza, Sale M33 7ZF',
  'Waterside Arts, Sale, Sale': 'Waterside Arts, 1 Waterside Plaza, Sale M33 7ZF',
  'Wolverhampton Grand Theatre': 'Wolverhampton Grand Theatre, Lichfield Street, Wolverhampton WV1 1DE',
  'Wolverhampton Grand Theatre, Wolverhampton': 'Wolverhampton Grand Theatre, Lichfield Street, Wolverhampton WV1 1DE',
  'Lyceum Theatre, Sheffield': 'Lyceum Theatre, 55 Norfolk Street, Sheffield S1 1DA',
  'Lyceum Theatre, Sheffield, Sheffield': 'Lyceum Theatre, 55 Norfolk Street, Sheffield S1 1DA',
  'Montgomery Theatre, Sheffield': 'Montgomery Theatre, Surrey Street, Sheffield S1 2LG',
  'Montgomery Theatre, Sheffield, Sheffield': 'Montgomery Theatre, Surrey Street, Sheffield S1 2LG',
  'Yvonne Arnaud Theatre, Guildford': 'Yvonne Arnaud Theatre, Millbrook, Guildford GU1 3UX',
  'Yvonne Arnaud Theatre, Guildford, Guildford': 'Yvonne Arnaud Theatre, Millbrook, Guildford GU1 3UX',
  'Wycombe Swan, High Wycombe': 'Wycombe Swan, St Mary Street, High Wycombe HP11 2XE',
  'Wycombe Swan, High Wycombe, High Wycombe': 'Wycombe Swan, St Mary Street, High Wycombe HP11 2XE',
  'Wales Millennium Centre, Cardiff': 'Wales Millennium Centre, Bute Place, Cardiff Bay, Cardiff CF10 5AL',
  'Wales Millennium Centre, Cardiff, Cardiff': 'Wales Millennium Centre, Bute Place, Cardiff Bay, Cardiff CF10 5AL',
  'Shakespeare North Playhouse, Prescot': 'Shakespeare North Playhouse, Prospero Place, Prescot L34 3AB',
  'Shakespeare North Playhouse, Prescot, Prescot': 'Shakespeare North Playhouse, Prospero Place, Prescot L34 3AB',
  'Theatre by the Lake, Keswick': 'Theatre by the Lake, Lakeside, Keswick CA12 5DJ',
  'Theatre by the Lake, Keswick, Keswick': 'Theatre by the Lake, Lakeside, Keswick CA12 5DJ',
  'Newcastle Theatre Royal, Newcastle': 'Theatre Royal, 100 Grey Street, Newcastle upon Tyne NE1 6BR',
  'Newcastle Theatre Royal, Newcastle, Newcastle': 'Theatre Royal, 100 Grey Street, Newcastle upon Tyne NE1 6BR',
  'Mercury Theatre, Colchester': 'Mercury Theatre, Balkerne Gate, Colchester CO1 1PT',
  'Mercury Theatre, Colchester, Colchester': 'Mercury Theatre, Balkerne Gate, Colchester CO1 1PT',
  'Lyric Theatre, Belfast': 'Lyric Theatre, 55 Ridgeway Street, Belfast BT9 5FB',
  'Lyric Theatre, Belfast, Belfast': 'Lyric Theatre, 55 Ridgeway Street, Belfast BT9 5FB',
  'Sherman Theatre, Cardiff': 'Sherman Theatre, Senghennydd Road, Cardiff CF24 4YE',
  'Sherman Theatre, Cardiff, Cardiff': 'Sherman Theatre, Senghennydd Road, Cardiff CF24 4YE',
  'Swansea Grand Theatre, Swansea': 'Swansea Grand Theatre, Singleton Street, Swansea SA1 3QJ',
  'Swansea Grand Theatre, Swansea, Swansea': 'Swansea Grand Theatre, Singleton Street, Swansea SA1 3QJ',
  'The MAC, Belfast': 'The MAC, 10 Exchange Street West, Belfast BT1 2NJ',
  'The MAC, Belfast, Belfast': 'The MAC, 10 Exchange Street West, Belfast BT1 2NJ',
  'Theatre Royal Windsor, Windsor': 'Theatre Royal Windsor, 32 Thames Street, Windsor SL4 1PS',
  'Theatre Royal Windsor, Windsor, Windsor': 'Theatre Royal Windsor, 32 Thames Street, Windsor SL4 1PS',
  'Carriageworks Theatre, Leeds': 'Carriageworks Theatre, 3 Millennium Square, Leeds LS2 3AD',
  'Carriageworks Theatre, Leeds, Leeds': 'Carriageworks Theatre, 3 Millennium Square, Leeds LS2 3AD',
  'Corn Exchange, Newbury': 'Corn Exchange, Market Place, Newbury RG14 5BD',
  'Corn Exchange, Newbury, Newbury': 'Corn Exchange, Market Place, Newbury RG14 5BD',
  'Derby Arena, Derby': 'Derby Arena, Royal Way, Pride Park, Derby DE24 8JB',
  'Derby Arena, Derby, Derby': 'Derby Arena, Royal Way, Pride Park, Derby DE24 8JB',
  'New Victoria Theatre, Woking': 'New Victoria Theatre, Peacocks Centre, Woking GU21 6GQ',
  'New Victoria Theatre, Woking, Woking': 'New Victoria Theatre, Peacocks Centre, Woking GU21 6GQ',
  'Norwich Theatre Royal, Norwich': 'Norwich Theatre Royal, Theatre Street, Norwich NR2 1RL',
  'Norwich Theatre Royal, Norwich, Norwich': 'Norwich Theatre Royal, Theatre Street, Norwich NR2 1RL',
  'Sunderland Empire, Sunderland': 'Sunderland Empire, High Street West, Sunderland SR1 3EX',
  'Sunderland Empire, Sunderland, Sunderland': 'Sunderland Empire, High Street West, Sunderland SR1 3EX',
  'Social, Hull': 'Social, 63 Humber Street, Hull HU1 1TU',
  'Social, Hull, Hull': 'Social, 63 Humber Street, Hull HU1 1TU',
  'New Theatre, Cardiff': 'New Theatre, Park Place, Cardiff CF10 3LN',
  'Bristol Hippodrome, Bristol': 'Bristol Hippodrome, St Augustine\'s Parade, Bristol BS1 4UZ',
  'Milton Keynes Theatre, Milton Keynes': 'Milton Keynes Theatre, 500 Marlborough Gate, Milton Keynes MK9 3NZ',
  'King\'s Theatre, Edinburgh': 'King\'s Theatre, 2 Leven Street, Edinburgh EH3 9LQ',
  'Storyhouse, Chester': 'Storyhouse, Hunter Street, Chester CH1 2AR',
  'City Varieties Music Hall, Leeds': 'City Varieties Music Hall, Swan Street, Leeds LS1 6LW',
  'Lighthouse, Poole': 'Lighthouse, 21 Kingland Road, Poole BH15 1UG',
  'Salisbury Playhouse, Salisbury': 'Salisbury Playhouse, Malthouse Lane, Salisbury SP2 7RA',
  'Mayflower Theatre, Southampton': 'Mayflower Theatre, Empire Lane, Southampton SO15 1AP',
  'Theatre Royal, Nottingham': 'Theatre Royal, Theatre Square, Nottingham NG1 5ND',
  'Orchard Theatre, Dartford': 'Orchard Theatre, Home Gardens, Dartford DA1 1ED',
  'Watford Palace Theatre, Watford': 'Watford Palace Theatre, 20 Clarendon Road, Watford WD17 1JZ',
  'The Marlowe Theatre, Canterbury': 'The Marlowe Theatre, The Friars, Canterbury CT1 2AS',
  'Derby Theatre, Derby': 'Derby Theatre, 15 Theatre Walk, St Peter\'s Quarter, Derby DE1 2NF',
  'Theatr Clwyd, Mold': 'Theatr Clwyd, Raikes Lane, Mold CH7 1YA',
  'Regent Theatre, Stoke-on-Trent': 'Regent Theatre, Piccadilly, Stoke-on-Trent ST1 1AP',
  'Blackpool Grand Theatre, Blackpool': 'Grand Theatre, 33 Church Street, Blackpool FY1 1HT',
  'The Hexagon, Reading': 'The Hexagon, Queens Walk, Reading RG1 7UA',
  'Lichfield Garrick, Lichfield': 'Lichfield Garrick, Castle Dyke, Lichfield WS13 6HR',
  'Exeter Northcott Theatre, Exeter': 'Exeter Northcott Theatre, Stocker Road, Exeter EX4 4QB',
  'Belgrade Theatre, Coventry': 'Belgrade Theatre, Belgrade Square, Coventry CV1 1GS',
  'De Montfort Hall, Leicester': 'De Montfort Hall, Granville Road, Leicester LE1 7RU',
  'New Wolsey Theatre, Ipswich': 'New Wolsey Theatre, Civic Drive, Ipswich IP1 2AS',
  'Darlington Hippodrome, Darlington': 'Darlington Hippodrome, Parkgate, Darlington DL1 1RR',
  'Perth Theatre, Perth': 'Perth Theatre, 185 High Street, Perth PH1 5UW',
  'Everyman Theatre, Cheltenham': 'Everyman Theatre, 7 Regent Street, Cheltenham GL50 1HQ',
  'Cast, Doncaster': 'Cast, Waterdale, Doncaster DN1 3BU',
  'Hull New Theatre, Hull': 'Hull New Theatre, Kingston Square, Hull HU1 3HF',
  'Alhambra Theatre, Bradford': 'Alhambra Theatre, Morley Street, Bradford BD7 1AJ',
  'Harrogate Theatre, Harrogate': 'Harrogate Theatre, 6 Oxford Street, Harrogate HG1 1QF',
  'New Theatre, Cardiff, Cardiff': 'New Theatre, Park Place, Cardiff CF10 3LN',
  'Bristol Hippodrome, Bristol, Bristol': 'Bristol Hippodrome, St Augustine\'s Parade, Bristol BS1 4UZ',
  'Milton Keynes Theatre, Milton Keynes, Milton Keynes': 'Milton Keynes Theatre, 500 Marlborough Gate, Milton Keynes MK9 3NZ',
  'King\'s Theatre, Edinburgh, Edinburgh': 'King\'s Theatre, 2 Leven Street, Edinburgh EH3 9LQ',
  'Storyhouse, Chester, Chester': 'Storyhouse, Hunter Street, Chester CH1 2AR',
  'City Varieties Music Hall, Leeds, Leeds': 'City Varieties Music Hall, Swan Street, Leeds LS1 6LW',
  'Lighthouse, Poole, Poole': 'Lighthouse, 21 Kingland Road, Poole BH15 1UG',
  'Salisbury Playhouse, Salisbury, Salisbury': 'Salisbury Playhouse, Malthouse Lane, Salisbury SP2 7RA',
  'Mayflower Theatre, Southampton, Southampton': 'Mayflower Theatre, Empire Lane, Southampton SO15 1AP',
  'Theatre Royal, Nottingham, Nottingham': 'Theatre Royal, Theatre Square, Nottingham NG1 5ND',
  'Orchard Theatre, Dartford, Dartford': 'Orchard Theatre, Home Gardens, Dartford DA1 1ED',
  'Watford Palace Theatre, Watford, Watford': 'Watford Palace Theatre, 20 Clarendon Road, Watford WD17 1JZ',
  'The Marlowe Theatre, Canterbury, Canterbury': 'The Marlowe Theatre, The Friars, Canterbury CT1 2AS',
  'Derby Theatre, Derby, Derby': 'Derby Theatre, 15 Theatre Walk, St Peter\'s Quarter, Derby DE1 2NF',
  'Theatr Clwyd, Mold, Mold': 'Theatr Clwyd, Raikes Lane, Mold CH7 1YA',
  'Regent Theatre, Stoke-on-Trent, Stoke-on-Trent': 'Regent Theatre, Piccadilly, Stoke-on-Trent ST1 1AP',
  'Blackpool Grand Theatre, Blackpool, Blackpool': 'Grand Theatre, 33 Church Street, Blackpool FY1 1HT',
  'The Hexagon, Reading, Reading': 'The Hexagon, Queens Walk, Reading RG1 7UA',
  'Lichfield Garrick, Lichfield, Lichfield': 'Lichfield Garrick, Castle Dyke, Lichfield WS13 6HR',
  'Exeter Northcott Theatre, Exeter, Exeter': 'Exeter Northcott Theatre, Stocker Road, Exeter EX4 4QB',
  'Belgrade Theatre, Coventry, Coventry': 'Belgrade Theatre, Belgrade Square, Coventry CV1 1GS',
  'De Montfort Hall, Leicester, Leicester': 'De Montfort Hall, Granville Road, Leicester LE1 7RU',
  'New Wolsey Theatre, Ipswich, Ipswich': 'New Wolsey Theatre, Civic Drive, Ipswich IP1 2AS',
  'Darlington Hippodrome, Darlington, Darlington': 'Darlington Hippodrome, Parkgate, Darlington DL1 1RR',
  'Perth Theatre, Perth, Perth': 'Perth Theatre, 185 High Street, Perth PH1 5UW',
  'Everyman Theatre, Cheltenham, Cheltenham': 'Everyman Theatre, 7 Regent Street, Cheltenham GL50 1HQ',
  'Cast, Doncaster, Doncaster': 'Cast, Waterdale, Doncaster DN1 3BU',
  'Hull New Theatre, Hull, Hull': 'Hull New Theatre, Kingston Square, Hull HU1 3HF',
  'Alhambra Theatre, Bradford, Bradford': 'Alhambra Theatre, Morley Street, Bradford BD7 1AJ',
  'Harrogate Theatre, Harrogate, Harrogate': 'Harrogate Theatre, 6 Oxford Street, Harrogate HG1 1QF',
  'Cambridge Arts Theatre, Cambridge': 'Cambridge Arts Theatre, 6 St Edward’s Passage, Cambridge CB2 3PJ',
  'Cambridge Arts Theatre, Cambridge, Cambridge': 'Cambridge Arts Theatre, 6 St Edward’s Passage, Cambridge CB2 3PJ',
  'Grand Opera House York, York': 'Grand Opera House York, Cumberland Street, York YO1 9SW',
  'Grand Opera House York, York, York': 'Grand Opera House York, Cumberland Street, York YO1 9SW',
  'Grand Opera House, Belfast': 'Grand Opera House, 2-4 Great Victoria Street, Belfast BT2 7HR',
  'Grand Opera House, Belfast, Belfast': 'Grand Opera House, 2-4 Great Victoria Street, Belfast BT2 7HR',
  'Royal Court Liverpool, Liverpool': 'Liverpool Royal Court, 1 Roe Street, Liverpool L1 1HL',
  'Royal Lyceum Theatre': 'Royal Lyceum Theatre, 30B Grindlay Street, Edinburgh EH3 9AX',
  'Royal Lyceum Theatre, Edinburgh': 'Royal Lyceum Theatre, 30B Grindlay Street, Edinburgh EH3 9AX',
  'Citizens Theatre': 'Citizens Theatre, 119 Gorbals Street, Glasgow G5 9DS',
  'Citizens Theatre, Glasgow': 'Citizens Theatre, 119 Gorbals Street, Glasgow G5 9DS',
  // BRO-6516 hub houses (addresses from each venue's own site; HOME and the
  // Lowry street lines from Wikipedia, postcode unconfirmed so omitted).
  'HOME Manchester': 'HOME, First Street, Manchester',
  'HOME Manchester, Manchester': 'HOME, First Street, Manchester',
  'The Lowry': 'The Lowry, Salford Quays, Salford',
  'The Lowry, Salford': 'The Lowry, Salford Quays, Salford',
  'Octagon Theatre, Bolton': 'Octagon Theatre, Howell Croft South, Bolton BL1 1SB',
  'Octagon Theatre Bolton': 'Octagon Theatre, Howell Croft South, Bolton BL1 1SB',
  'Octagon Theatre Bolton, Bolton': 'Octagon Theatre, Howell Croft South, Bolton BL1 1SB',
  'Hope Mill Theatre': 'Hope Mill Theatre, 113 Pollard Street, Manchester M4 7JA',
  'Hope Mill Theatre, Manchester': 'Hope Mill Theatre, 113 Pollard Street, Manchester M4 7JA',
  'Sheffield Lyceum Theatre': 'Lyceum Theatre, 55 Norfolk Street, Sheffield S1 1DA',
  'Sheffield Lyceum Theatre, Sheffield': 'Lyceum Theatre, 55 Norfolk Street, Sheffield S1 1DA',
  'Sheffield Playhouse': 'Sheffield Playhouse, 55 Norfolk Street, Sheffield S1 1DA',
  'Sheffield Playhouse, Sheffield': 'Sheffield Playhouse, 55 Norfolk Street, Sheffield S1 1DA',
  'York Theatre Royal': 'York Theatre Royal, St Leonard\'s Place, York YO1 7HD',
  'York Theatre Royal, York': 'York Theatre Royal, St Leonard\'s Place, York YO1 7HD',
  'Stephen Joseph Theatre': 'Stephen Joseph Theatre, Westborough, Scarborough, North Yorkshire YO11 1JW',
  'Stephen Joseph Theatre, Scarborough': 'Stephen Joseph Theatre, Westborough, Scarborough, North Yorkshire YO11 1JW',
  'Hull Truck Theatre': 'Hull Truck Theatre, 50 Ferensway, Hull HU2 8LB',
  'Hull Truck Theatre, Hull': 'Hull Truck Theatre, 50 Ferensway, Hull HU2 8LB',
  'Tobacco Factory Theatres': 'Tobacco Factory Theatres, Raleigh Road, Southville, Bristol BS3 1TF',
  'Tobacco Factory Theatres, Bristol': 'Tobacco Factory Theatres, Raleigh Road, Southville, Bristol BS3 1TF',
  'Theatre Royal Bath': 'Theatre Royal Bath, Sawclose, Bath BA1 1ET',
  'Theatre Royal Bath, Bath': 'Theatre Royal Bath, Sawclose, Bath BA1 1ET',
  'Tron Theatre': 'Tron Theatre, 63 Trongate, Glasgow G1 5HB',
  'Tron Theatre, Glasgow': 'Tron Theatre, 63 Trongate, Glasgow G1 5HB',
  'Aviva Studios': 'Aviva Studios, Water Street, Manchester M3 4JQ',
  'Aviva Studios, Manchester': 'Aviva Studios, Water Street, Manchester M3 4JQ',
  'Òran Mór': 'Òran Mór, 731-735 Great Western Road, Glasgow G12 8QX',
  'Òran Mór, Glasgow': 'Òran Mór, 731-735 Great Western Road, Glasgow G12 8QX',
  'Tramway': 'Tramway, 25 Albert Drive, Glasgow G41 2PE',
  'Tramway, Glasgow': 'Tramway, 25 Albert Drive, Glasgow G41 2PE',
  'The Wardrobe Theatre': 'The Wardrobe Theatre, The Old Market Assembly, 25 West Street, Old Market, Bristol BS2 0DF',
  'The Wardrobe Theatre, Bristol': 'The Wardrobe Theatre, The Old Market Assembly, 25 West Street, Old Market, Bristol BS2 0DF',
  'Wardrobe Theatre, Bristol': 'The Wardrobe Theatre, The Old Market Assembly, 25 West Street, Old Market, Bristol BS2 0DF',
  // Theatre Royal Bath's studios: the Ustinov's door is on Monmouth Street, the Egg's on St John's Place (theatreroyal.org.uk getting-here).
  'Ustinov, Bath': 'Ustinov Studio, Theatre Royal Bath, Monmouth Street, Bath BA1 1ET',
  'Ustinov Studio, Bath': 'Ustinov Studio, Theatre Royal Bath, Monmouth Street, Bath BA1 1ET',
  'Egg Theatre, Bath': "The Egg, Theatre Royal Bath, St John's Place, Bath BA1 1ET",
  '53two': '53two, Arch 19, Watson Street, Manchester M3 4LP',
  '53two, Manchester': '53two, Arch 19, Watson Street, Manchester M3 4LP',
  'Dundee Rep': 'Dundee Rep, Tay Square, Dundee DD1 1PB',
  'Dundee Rep, Dundee': 'Dundee Rep, Tay Square, Dundee DD1 1PB',
  'Pitlochry Festival Theatre': 'Pitlochry Festival Theatre, Port-Na-Craig, Pitlochry PH16 5DR',
  'Pitlochry Festival Theatre, Pitlochry': 'Pitlochry Festival Theatre, Port-Na-Craig, Pitlochry PH16 5DR',
  'Liverpool Playhouse': 'Liverpool Playhouse, Williamson Square, Liverpool L1 1EL',
  'Liverpool Playhouse, Liverpool': 'Liverpool Playhouse, Williamson Square, Liverpool L1 1EL',
};

/**
 * Look up the street address for a Broadway theater venue.
 *
 * @param {string} venueName - The venue name exactly as it appears in shows.json
 * @returns {string|null} The address, or null if the venue is not in the map
 */
function getTheaterAddress(venueName) {
  if (!venueName) return null;
  return VENUE_ADDRESSES[venueName] || null;
}

/**
 * The registry address for a show's venue, only when it belongs to the show's market. The registry
 * holds New York and UK-regional houses keyed by bare name, so a London "Lyric Theatre" would
 * otherwise get the Broadway Lyric's New York address. London has no registry entries.
 * @param {string} venueName
 * @param {string} market shows.json market: 'broadway' (all NYC), 'west-end', 'regional', 'tour'
 * @returns {string|null}
 */
function registryAddressFor(venueName, market) {
  const addr = getTheaterAddress(venueName);
  const area = marketArea(market);
  if (!addr || !area) return null;
  return (area === 'nyc') === isNycAddress(addr) ? addr : null;
}

/** Any New York City address: "New York, NY" or a borough line like "Brooklyn, NY 11201". */
function isNycAddress(address) {
  return /New York, NY|,\s*NY\s+1[01]\d{3}\b/.test(String(address || ''));
}

/**
 * Which registry half a market may use: 'nyc' (Broadway, and Off-Broadway if a category slips
 * in as a market), 'uk-regional', or null (West End, tour, missing or unknown: no registry use).
 */
function marketArea(market) {
  if (market === 'broadway' || market === 'off-broadway') return 'nyc';
  if (market === 'regional') return 'uk-regional';
  return null;
}

module.exports = { VENUE_ADDRESSES, getTheaterAddress, registryAddressFor, isNycAddress, marketArea };
