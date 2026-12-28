// Next.js runs this file in the browser before React hydrates the page, so the guard is in place
// for the first render. Keep it tiny: it ships on every page.
import { installTolerantDom } from '@/lib/tolerant-dom';

try {
  installTolerantDom();
} catch {
  /* a locked-down browser that refuses the patch keeps its normal behaviour */
}
