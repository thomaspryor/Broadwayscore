// Validate a sentence's opening market label against the shows it names.
function marketScopeProblems(sentence, hits, markets) {
  const masked = hits.reduce((s, h) => s.slice(0, h.at) + ' '.repeat(h.end - h.at) + s.slice(h.end), sentence);
  const label = /\b(off[- ]broadway|broadway|off[- ]west end|west end)\b/gi;
  const first = /^\s*(?:on\s+|in\s+)?(off[- ]broadway|broadway|off[- ]west end|west end)\s*[, :]/i.exec(masked);
  if (!first) return [];
  const normalize = s => s.toLowerCase().replace(/-/g, ' ');
  let current = normalize(first[1]);
  const labels = [...masked.matchAll(label)].filter(m => m.index >= first[0].length);
  const wrong = [];
  for (const hit of hits) {
    while (labels.length && labels[0].index < hit.at) current = normalize(labels.shift()[1]);
    const known = markets.get(hit.title);
    if (known && known.size && !known.has(current)) wrong.push(hit.title);
  }
  return [...new Set(wrong)];
}
module.exports = { marketScopeProblems };
