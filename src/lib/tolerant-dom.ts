// Keeps React alive when something outside React moved one of its text nodes (Sentry 7917580598).
//
// Browser page translation, reading extensions and some phone keyboards swap React's text nodes for
// their own elements. React still holds the old node, so its next removeChild/insertBefore throws
// NotFoundError and the whole page is replaced by the error screen. Carrying on can leave the
// swapped-in text on screen beside the new text, which beats losing the page. So when (and only
// when) the node is no longer a child of the parent React names, the call becomes harmless and one
// console warning per page says so. Every other DOM error still throws.
// This is the workaround the React team points to (facebook/react#11538).

const INSTALLED = Symbol.for('bsc.tolerant-dom');

/** Installs the guard on a window's Node.prototype. Safe to call twice. Returns true when it installed. */
export function installTolerantDom(win: { Node?: typeof Node } | undefined = typeof window === 'undefined' ? undefined : window): boolean {
  const proto = win?.Node?.prototype as (Node & { [INSTALLED]?: boolean }) | undefined;
  if (!proto || proto[INSTALLED]) return false;
  const { removeChild, insertBefore } = proto;
  let warned = false;
  const warnOnce = () => {
    if (warned) return;
    warned = true;
    console.warn('[tolerant-dom] a page element was moved by something outside React; kept the page running');
  };

  proto.removeChild = function <T extends Node>(this: Node, child: T): T {
    if (child && child.nodeType && child.parentNode !== this) {
      warnOnce();
      return child;
    }
    return removeChild.call(this, child) as T;
  };

  proto.insertBefore = function <T extends Node>(this: Node, node: T, before: Node | null): T {
    let anchor = before;
    if (before && before.nodeType && before.parentNode !== this) {
      warnOnce();
      // Wrapped in a new element: insert before the wrapper. Gone altogether: the end of the parent.
      while (anchor && anchor.parentNode !== this) anchor = anchor.parentNode;
    }
    return insertBefore.call(this, node, anchor) as T;
  };

  Object.defineProperty(proto, INSTALLED, { value: true, configurable: true });
  return true;
}
