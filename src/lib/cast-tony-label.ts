/**
 * Tony chip text for a cast row ("Nom: Actor (Musical)"), shared by the
 * website's CastSection and the iOS app's per-show detail feed (BRO-9111), so
 * both say the same thing.
 */
export function abbreviateTonyCategory(categories: string[]): string {
  // Prefer acting categories in cast context (more relevant than "Book" or "Score")
  const actingCats = categories.filter(c =>
    c.includes('Actor') || c.includes('Actress')
  );
  const cat = (actingCats.length > 0 ? actingCats[0] : categories[0]) || '';
  const s = cat.replace('Best ', '');
  if (s.includes(' in a Musical')) return s.replace(' in a Musical', '') + ' (Musical)';
  if (s.includes(' in a Play')) return s.replace(' in a Play', '') + ' (Play)';
  if (s.includes(' of a Musical')) return s.replace(' of a Musical', '') + ' (Musical)';
  if (s.includes(' of a Play')) return s.replace(' of a Play', '') + ' (Play)';
  return s;
}
