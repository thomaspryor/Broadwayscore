// Edge-clip probe (BRO-10287): content cut off by the edge of the screen.
//
// <main> hides sideways overflow, so when a Compare page's second show ran past
// a phone screen the document never got wider and every scrollWidth check on the
// page passed. The per-element probe in visual-qa.mjs named only the outer card,
// as one advisory line among harmless ones. This probe asks what a reader would:
// is some text, picture or button drawn past the screen edge, and cut there?
//
// Skipped on purpose: sideways scrollers (the reader can scroll to the rest),
// fixed or transformed layers (drawers, marquees), hidden and aria-hidden
// decoration, and anything already cropped by its own box inside the page
// (ellipsis, cover images).

// Runs in the page.
export function edgeClipScan() {
  const vw = document.documentElement.clientWidth;
  const PAD = 1; // sub-pixel rounding
  const clips = (cs) => cs.overflowX === 'hidden' || cs.overflowX === 'clip';
  const name = (el) => {
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '';
    return el.tagName.toLowerCase() + (cls ? `.${cls}` : '');
  };
  const out = [];
  for (const el of document.body.querySelectorAll('*')) {
    const textNodes = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim());
    const solid = /^(IMG|BUTTON|INPUT|SELECT|TEXTAREA|VIDEO)$/.test(el.tagName) || (el.tagName === 'A' && getComputedStyle(el).display !== 'inline');
    if (!solid && !textNodes.length) continue;
    const rects = solid ? [el.getBoundingClientRect()] : [];
    for (const n of textNodes) { const r = document.createRange(); r.selectNodeContents(n); rects.push(...r.getClientRects()); }
    const past = rects.filter((r) => r.width > 4 && r.height > 4 && (r.right > vw + PAD || r.left < -PAD));
    if (!past.length) continue;
    const worst = past.reduce((a, b) => (Math.max(b.right - vw, -b.left) > Math.max(a.right - vw, -a.left) ? b : a));
    const right = worst.right - vw >= -worst.left;
    let clippedBy = null;
    let skip = false;
    for (let p = el; p && !skip; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) skip = true;
      else if (cs.position === 'fixed' || cs.transform !== 'none' || p.getAttribute('aria-hidden') === 'true') skip = true;
      else if ((cs.clip && cs.clip !== 'auto') || (cs.clipPath && cs.clipPath !== 'none')) skip = true; // sr-only
      else if (cs.overflowX === 'auto' || cs.overflowX === 'scroll') skip = true;
      else if (clips(cs) && !clippedBy) {
        const b = p.getBoundingClientRect();
        // Its own box ends inside the page: a deliberate crop, not the screen edge.
        if (right ? b.right < vw - PAD : b.left > PAD) skip = true;
        else clippedBy = name(p);
      }
    }
    if (skip || !clippedBy) continue;
    out.push({
      selector: `${el.parentElement ? `${name(el.parentElement)} > ` : ''}${name(el)}`,
      edge: right ? 'right' : 'left',
      cutPx: Math.round(right ? worst.right - vw : -worst.left),
      clippedBy,
      textPreview: (el.textContent || el.getAttribute('alt') || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 60),
    });
    if (out.length >= 25) break;
  }
  return out;
}

export async function probeEdgeClips(page, { path, viewport }) {
  return (await page.evaluate(edgeClipScan)).map((f) => ({ path, viewport, ...f }));
}

export function edgeClipLine(f) {
  return `${f.viewport}px ${f.path} ${f.selector} runs ${f.cutPx}px past the ${f.edge} edge, cut by ${f.clippedBy} text="${f.textPreview}"`;
}
