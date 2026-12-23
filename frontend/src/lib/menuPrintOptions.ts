// ════════════════════════════════════════════════════════════════════════
// SmartChef — Paper, text size and "one page" for the printed menus
//
// The menu card and the weekly plan each remember their own choice: a card
// for the table on A5 should not turn the next weekly plan, or the next
// recipe, into an A5 one.
//
// Fitting to one page is a search, not a division: smaller text also wraps
// into fewer lines, so the height does not shrink in proportion. The page
// (hooks/useFitScale.ts) measures the content at a candidate size and
// `fitScale` picks the candidates.
// ════════════════════════════════════════════════════════════════════════

import { contentSize, isPaperSize, loadPaperSize, type Orientation, type PaperSize } from './paperSize';

export type MenuPrintKind = 'card' | 'week';

export interface MenuPrintOptions {
  paper: PaperSize;
  /** Text size, 1 = as designed. With `onePage` it is the largest allowed. */
  scale: number;
  onePage: boolean;
}

export const MIN_SCALE = 0.5;
export const MAX_SCALE = 1.5;
/** How far "one page" may shrink the text before it gives up. */
export const MIN_FIT_SCALE = 0.35;
/** Under this the smallest lines are around 5pt: worth a warning. */
export const SMALL_TEXT_SCALE = 0.6;

/** Electron's Save PDF keeps 0.7in at the foot for the page number, more
 *  than @page's own margin, and a millimetre covers rounding. */
const FOOTER_RESERVE_MM = 5;

const storageKey = (kind: MenuPrintKind) => `smartchef.print.menu.${kind}`;

export function parseMenuPrintOptions(raw: string | null, fallbackPaper: PaperSize): MenuPrintOptions {
  let saved: Partial<Record<keyof MenuPrintOptions, unknown>> = {};
  try { saved = JSON.parse(raw || '{}') || {}; } catch { /* corrupt: defaults */ }
  const scale = typeof saved.scale === 'number' && saved.scale >= MIN_SCALE && saved.scale <= MAX_SCALE ? saved.scale : 1;
  return {
    paper: isPaperSize(saved.paper) ? saved.paper : fallbackPaper,
    scale,
    onePage: saved.onePage === true,
  };
}

export function loadMenuPrintOptions(kind: MenuPrintKind): MenuPrintOptions {
  let raw: string | null = null;
  try { raw = localStorage.getItem(storageKey(kind)); } catch { /* private mode */ }
  return parseMenuPrintOptions(raw, loadPaperSize());
}

export function saveMenuPrintOptions(kind: MenuPrintKind, options: MenuPrintOptions): void {
  try { localStorage.setItem(storageKey(kind), JSON.stringify(options)); } catch { /* ignore */ }
}

/** The next 10% step from the size in use, which "one page" can leave
 *  between two steps. */
export function stepScale(current: number, direction: 1 | -1): number {
  const tenths = current * 10;
  const next = direction > 0 ? Math.floor(tenths + 1.001) : Math.ceil(tenths - 1.001);
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, next / 10));
}

/** The area one page offers its content, in mm. */
export function onePageArea(paper: PaperSize, orientation: Orientation): { width: number; height: number } {
  const { width, height } = contentSize(paper, orientation);
  return { width, height: height - FOOTER_RESERVE_MM };
}

/** How much of the menu card's white space "one page" keeps at a text size:
 *  the gaps close faster than the text shrinks, so the text stays larger. */
export function gapForScale(scale: number): number {
  return Math.min(1, Math.max(0.4, 1 - 2 * (1 - scale)));
}

/** The largest scale up to `max` at which `fits` holds, or null when not
 *  even MIN_FIT_SCALE does. Always returns a scale that was seen to fit. */
export function fitScale(fits: (scale: number) => boolean, max: number): number | null {
  if (fits(max)) return max;
  if (!fits(MIN_FIT_SCALE)) return null;
  let low = MIN_FIT_SCALE;
  let high = max;
  while (high - low > 0.005) {
    const mid = (low + high) / 2;
    if (fits(mid)) low = mid;
    else high = mid;
  }
  return low;
}
