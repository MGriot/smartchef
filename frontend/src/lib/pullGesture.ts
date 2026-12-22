// ════════════════════════════════════════════════════════════════════════
// SmartChef — pulling a page down past its top
//
// The arithmetic and the "is this really a pull of the page" question,
// apart from the component (components/PullToSync.tsx) so both are tested
// without a DOM.
// ════════════════════════════════════════════════════════════════════════

/** How far the badge has to come down before letting go syncs. */
export const PULL_THRESHOLD = 72;
const MAX_PULL = 110;

/** Badge travel for a finger that moved this far: it follows at half speed
 *  and never leaves the top of the screen. */
export function pullDistance(dx: number, dy: number): number {
  if (dy <= 0 || dy < Math.abs(dx)) return 0;
  return Math.min(MAX_PULL, dy / 2);
}

export interface TouchedElement {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  parentElement: TouchedElement | null;
}

/** Whether a touch starting on `target` can pull the page. Not when it is
 *  on something with a scroll or a drag of its own, or on something laid
 *  over the page (a dialog, the menu, the header). */
export function canPull<E extends TouchedElement>(
  target: E | null, root: E, styleOf: (el: E) => Pick<CSSStyleDeclaration, 'position' | 'overflowY' | 'touchAction'>,
): boolean {
  for (let el = target; el; el = el.parentElement as E | null) {
    if (el === root) return true;
    const style = styleOf(el);
    if (style.position === 'fixed' || style.touchAction === 'none') return false;
    if (/auto|scroll/.test(style.overflowY) && el.scrollHeight > el.clientHeight) return false;
  }
  return false; // outside the page: a dialog hung off <body>
}
