'use strict';
const fs = require('fs');
const { findDisposition } = require('./catalog-gap-promote');
const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const showRows = (j) => (Array.isArray(j) ? j : (j && j.shows) || []);

/** --verify: every candidate in the committed weekly file is held in shows.json or has a disposition. */
function verifyHandled(o) {
  const plan = readJson(o.out, null);
  if (!plan) return { ok: false, open: ['weekly file missing'] };
  // A blind week can list zero titles; that is not "every title handled".
  if (!plan.health || !plan.health.ok) return { ok: false, open: [`weekly file unhealthy: ${((plan.health || {}).problems || ['no health verdict']).join('; ')}`] };
  const shows = showRows(readJson(o.shows, []));
  const dispositions = (readJson(o.dispositions, {}) || {}).titles || {};
  const open = (plan.candidates || []).filter((c) => !findDisposition(dispositions, c.phrase) && !heldNow(c, shows)).map((c) => c.title);
  // Titles over the weekly cap are still unhandled, including ones an earlier week listed and newer ones pushed out.
  open.push(...(plan.capped || []).filter((c) => !findDisposition(dispositions, c.phrase || '') && !heldNow({ ...c, phrase: c.phrase || c.title }, shows)).map((c) => `${c.title} (over this week's cap)`));
  return { ok: open.length === 0, open };
}

function heldNow(c, shows) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(c.firstReview || '')) || !Number.isFinite(Date.parse(c.firstReview))) return false;
  const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const words = (s) => norm(s).split(' ').filter((w) => w.length >= 3);
  // A trailing headline article ("... the review") is not part of the title (same rule as findDisposition).
  const pw = words(String(c.phrase || '').replace(/ the$/, ''));
  // Opened this calendar year, or up to 90 days before the first review (a December opening reviewed in January).
  const jan1 = `${c.firstReview.slice(0, 4)}-01-01`;
  const lead = new Date(Date.parse(c.firstReview) - 90 * 86400000).toISOString().slice(0, 10);
  const earliest = lead < jan1 ? lead : jan1;
  return shows.some((sh) => {
    const sw = new Set(words(sh.title));
    return pw.length > 0 && pw.every((w) => sw.has(w)) && String(sh.openingDate || '9999') >= earliest;
  });
}

module.exports = { verifyHandled, heldNow };
