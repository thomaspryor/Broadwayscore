// Commercial seasons before the first full post-shutdown season.
function isPreReopeningCommercialSeason(year) {
  return year >= 2017 && year <= 2020;
}

module.exports = { isPreReopeningCommercialSeason };
