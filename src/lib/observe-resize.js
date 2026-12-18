/** Observe element sizes, falling back to viewport resize on older browsers. */
function observeResize(elements, callback) {
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(callback);
    elements.forEach((element) => observer.observe(element));
    return () => observer.disconnect();
  }
  window.addEventListener('resize', callback);
  return () => window.removeEventListener('resize', callback);
}

module.exports = { observeResize };
