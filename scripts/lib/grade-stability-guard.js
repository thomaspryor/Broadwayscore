// BRO-9169: use the same grade steps as the site/newsletter, including +/-.
// Only public letter grades are retained, in the lanes' existing committed ledgers.
const { BANDS, getAudienceGrade, totalAudienceReviews, MIN_AUDIENCE_REVIEWS } = require('./audience-grade');
const GRADES = [...BANDS.map(([, grade]) => grade), 'F'];
const WINDOW_MS = 48 * 3600e3;
// The slower lane observes every 3h. Allow one missed run at the 48h boundary.
const MAX_GAP_MS = 6 * 3600e3;

function publicGrade(pub) {
  const au = pub && pub.au;
  return Number.isFinite(au && au.score) && totalAudienceReviews(au) >= MIN_AUDIENCE_REVIEWS
    ? getAudienceGrade(au.score).grade : null;
}

function observations(rows, now) {
  return (Array.isArray(rows) ? rows : []).filter(r => r && GRADES.includes(r.grade)
    && Number.isFinite(r.at) && Number.isFinite(r.through) && r.at <= r.through
    && r.through <= now && r.through >= now - WINDOW_MS - MAX_GAP_MS);
}

/** Coalesce consecutive equal observations, retaining the 48h boundary and recent changes.
 * The video --check persists idle samples; text samples ride existing post/verification writes.
 * Never persist private source scores, counts, review text, or future/preview observations.
 */
function recordAudienceGrades(ledger, shows, slim, now) {
  if (!Number.isFinite(now)) throw new Error('Invalid audience grade observation time');
  const previous = ledger._meta && ledger._meta.audienceGradeHistory || {};
  const history = {};
  for (const show of shows) {
    const grade = publicGrade(slim[show.id]);
    const rows = observations(previous[show.id], now).map(r => ({ ...r }));
    const last = rows[rows.length - 1];
    if (grade) {
      if (last && last.grade === grade && now - last.through <= MAX_GAP_MS) last.through = now;
      else rows.push({ at: now, through: now, grade });
    }
    if (rows.length) history[show.id] = rows;
  }
  ledger._meta = { ...ledger._meta, audienceGradeHistory: history };
  return history;
}

/** Compare to the grade at the 48h boundary AND intervening observations, so a
 * drop followed by a recovery is still held. Missing/stale history is explicit,
 * not a fabricated comparison; new shows can post while observations accumulate.
 */
function gradeStability(grade, history, now) {
  if (!GRADES.includes(grade)) return { skip: false, status: 'no-grade' };
  const rows = observations(history, now);
  const cutoff = now - WINDOW_MS;
  const anchor = rows.filter(r => r.at <= cutoff)
    .sort((a, b) => Math.min(b.through, cutoff) - Math.min(a.through, cutoff))[0];
  const recent = rows.filter(r => r.through > cutoff && r.at < now);
  const compared = [...(anchor ? [anchor] : []), ...recent];
  for (const r of compared) {
    const steps = Math.abs(GRADES.indexOf(grade) - GRADES.indexOf(r.grade));
    if (steps >= 2) return { skip: true, status: 'unstable', steps,
      reason: `audience grade ${r.grade} -> ${grade}: ${steps} grade steps within 48h (previous observation ${new Date(Math.min(r.through, now)).toISOString()})` };
  }
  return { skip: false, status: compared.length ? 'stable' : 'no-history' };
}

/** Shared pre-render/pre-caption gate. Reads both ledgers, but each lane writes only its own. */
function unstableAudienceReason(ids, ctx, now, log = console.log) {
  const ledgers = ctx.gradeLedgers || [ctx.ledger];
  for (const id of new Set(ids.filter(Boolean))) {
    const history = ledgers.flatMap(l => l && l._meta && l._meta.audienceGradeHistory && l._meta.audienceGradeHistory[id] || []);
    const result = gradeStability(publicGrade(ctx.slim[id]), history, now);
    if (result.skip) {
      const reason = `${id}: ${result.reason}`;
      log(`[grade-stability] skipped ${reason}`);
      return reason;
    }
    if (result.status === 'no-history') log(`[grade-stability] ${id}: no recent audience grade history; comparison unavailable`);
  }
  return null;
}

module.exports = { recordAudienceGrades, gradeStability, unstableAudienceReason, WINDOW_MS, MAX_GAP_MS };
