// ════════════════════════════════════════════════════════════════════════
// SmartChef — a recipe inside a recipe: cook it too, or is it ready already?
//
// The answer is a list of the recipes that are ready. `null` means nobody
// has asked yet, `[]` means everything is cooked. What is ready is left out
// of kitchen mode, the menu's schedule and its shopping list, along with
// whatever that recipe is itself made of.
//
// Pure: no React, no i18n, no I/O.
// ════════════════════════════════════════════════════════════════════════

/** One recipe of a cook sequence. */
export interface NestedSection {
  recipeId: string;
  /** The recipes it is part of, outermost first; empty for the dish itself. */
  via?: string[];
}

export function parseReadyIds(raw: unknown): string[] | null {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { return null; }
  }
  if (!Array.isArray(value)) return null;
  return [...new Set(value.filter((v): v is string => typeof v === 'string' && v !== ''))];
}

/** The same answer as a database value. */
export function storedReadyIds(raw: unknown): string | null {
  const ids = parseReadyIds(raw);
  return ids && JSON.stringify(ids);
}

const isSub = (s: NestedSection) => (s.via?.length ?? 0) > 0;
const insideReady = (s: NestedSection, ready: string[]) => (s.via ?? []).some((id) => ready.includes(id));

/** The sections left to cook. */
export function sectionsToCook<T extends NestedSection>(sections: T[], ready: string[] | null): T[] {
  if (!ready?.length) return sections;
  return sections.filter((s) => !isSub(s) || (!ready.includes(s.recipeId) && !insideReady(s, ready)));
}

/** The recipes to ask about, once each. One that is only part of something
 *  already ready is not worth a question, and comes after it, so that
 *  answering never moves what is above. */
export function subRecipesToAsk<T extends NestedSection>(sections: T[], ready: string[] | null): T[] {
  const seen = new Set<string>();
  return sections.filter((s) => {
    if (!isSub(s) || insideReady(s, ready ?? []) || seen.has(s.recipeId)) return false;
    seen.add(s.recipeId);
    return true;
  }).sort((a, b) => a.via!.length - b.via!.length);
}

const NONE = 'none';

/** The answer in the recipe page's address, and back. */
export const readyToParam = (ready: string[]): string => ready.join(',') || NONE;
export function readyFromParam(raw: string | null): string[] | null {
  if (!raw) return null;
  return raw === NONE ? [] : raw.split(',').filter(Boolean);
}
