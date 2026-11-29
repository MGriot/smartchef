// ════════════════════════════════════════════════════════════════════════
// SmartChef — Editing a recipe's translations, one language at a time
//
// A recipe's translatable text lives in three places in the editor's
// draft: the recipe's own `translations` (title, description, storage,
// tips), each step's (title, description, notes) and each ingredient row's
// (notes, group header, amount in words). The
// editor used to show one free-text "lang" list per place, so editing the
// English version meant opening a dozen little lists and typing "en" into
// each. These helpers let the editor pick ONE language and read or write
// every field of it, creating the entries on first write.
//
// Pure — no React — so the bookkeeping is tested on its own.
// ════════════════════════════════════════════════════════════════════════

export interface TrEntry {
  lang: string;
  title?: string;
  description?: string;
  notes?: string;
  storageInstructions?: string;
  tips?: string;
  groupName?: string;
  quantityText?: string;
}

export type TrField = 'title' | 'description' | 'notes' | 'storageInstructions' | 'tips' | 'groupName' | 'quantityText';

const TR_FIELDS: TrField[] = ['title', 'description', 'notes', 'storageInstructions', 'tips', 'groupName', 'quantityText'];

/** Whether an entry still says anything. Every field counts: an entry kept
 *  alive only by its tips must not vanish when its title is cleared. */
function hasText(entry: Partial<TrEntry> | undefined): boolean {
  return TR_FIELDS.some((f) => !!entry?.[f]?.trim());
}

interface Translatable {
  translations?: TrEntry[] | null;
}

export interface TranslatableDraft extends Translatable {
  title?: string | null;
  description?: string | null;
  storage_instructions?: string | null;
  tips?: string | null;
  steps?: Array<Translatable & { title?: string | null; description?: string | null; notes?: string | null }>;
  ingredients?: Array<Translatable & { notes?: string | null; groupName?: string | null; quantityText?: string | null }>;
}

/** The entry for `lang` on one translatable thing, if there is one. */
export function entryFor(item: Translatable | null | undefined, lang: string): TrEntry | undefined {
  return (item?.translations ?? []).find((t) => t.lang === lang);
}

/** `item`'s translations with `field` of `lang` set to `value`, the entry
 *  created when missing. An entry left with no text at all is dropped, so
 *  clearing every field of a language really removes it. */
export function withField<T extends Translatable>(item: T, lang: string, field: TrField, value: string): T {
  const list = [...(item.translations ?? [])];
  const at = list.findIndex((t) => t.lang === lang);
  const next: TrEntry = { ...(at >= 0 ? list[at] : { lang }), [field]: value };
  const empty = !hasText(next);
  if (at >= 0) {
    if (empty) list.splice(at, 1);
    else list[at] = next;
  } else if (!empty) {
    list.push(next);
  }
  return { ...item, translations: list };
}

/** Every language the draft has at least one translated field in, in the
 *  order they first appear. */
export function languagesIn(draft: TranslatableDraft): string[] {
  const seen: string[] = [];
  const visit = (item?: Translatable | null) => {
    for (const t of item?.translations ?? []) {
      if (t.lang && !seen.includes(t.lang) && hasText(t)) seen.push(t.lang);
    }
  };
  visit(draft);
  draft.steps?.forEach(visit);
  draft.ingredients?.forEach(visit);
  return seen;
}

/** How much of `lang` is written: of the fields the original fills, how
 *  many have a translation. */
export function completeness(draft: TranslatableDraft, lang: string): { done: number; total: number } {
  let done = 0;
  let total = 0;
  const count = (original: string | null | undefined, item: Translatable, field: TrField) => {
    if (!original?.trim()) return;
    total++;
    if (entryFor(item, lang)?.[field]?.trim()) done++;
  };
  count(draft.title, draft, 'title');
  count(draft.description, draft, 'description');
  count(draft.storage_instructions, draft, 'storageInstructions');
  count(draft.tips, draft, 'tips');
  for (const s of draft.steps ?? []) {
    count(s.title, s, 'title');
    count(s.description, s, 'description');
    count(s.notes, s, 'notes');
  }
  const rows = draft.ingredients ?? [];
  rows.forEach((i, n) => {
    count(i.notes, i, 'notes');
    count(i.quantityText, i, 'quantityText');
    // A group header is one thing to translate, however many rows repeat it.
    if (groupStartsAt(rows, n)) count(i.groupName, i, 'groupName');
  });
  return { done, total };
}

/** The draft with `lang` taken out of every translatable thing. */
export function withoutLanguage<T extends TranslatableDraft>(draft: T, lang: string): T {
  const strip = <U extends Translatable>(item: U): U => ({ ...item, translations: (item.translations ?? []).filter((t) => t.lang !== lang) });
  return {
    ...strip(draft),
    ...(draft.steps ? { steps: draft.steps.map(strip) } : {}),
    ...(draft.ingredients ? { ingredients: draft.ingredients.map(strip) } : {}),
  };
}

/** Whether ingredient row `n` is where a group header is drawn: it has
 *  one, and the row before it has a different one (or none). */
export function groupStartsAt(rows: Array<{ groupName?: string | null }>, n: number): boolean {
  const name = rows[n]?.groupName?.trim();
  return !!name && (n === 0 || rows[n - 1]?.groupName?.trim() !== name);
}

/** The ingredient rows draft with `lang`'s group header `original` set to
 *  `value` on every row that carries that header. */
export function withGroupName<R extends Translatable & { groupName?: string | null }>(rows: R[], lang: string, original: string, value: string): R[] {
  return rows.map((row) => (row.groupName?.trim() === original.trim() ? withField(row, lang, 'groupName', value) : row));
}

export interface MachineTranslation {
  title: string;
  description: string | null;
  storageInstructions?: string | null;
  tips?: string | null;
  steps: Array<{ id: string; title: string | null; description: string; notes: string | null }>;
  ingredientNotes: Array<{ id: string; notes: string }>;
  /** Each distinct group header once, keyed "g1", "g2"… */
  ingredientGroups?: Array<{ id: string; name: string }>;
  /** Each distinct amount in words once ("q.b."), keyed "q1", "q2"… */
  quantityTexts?: Array<{ id: string; text: string }>;
}

function distinctQuantityTexts(draft: TranslatableDraft): string[] {
  return [...new Set((draft.ingredients ?? []).map((i) => i.quantityText?.trim()).filter((q): q is string => !!q))];
}

function distinctGroups(draft: TranslatableDraft): string[] {
  return [...new Set((draft.ingredients ?? []).map((i) => i.groupName?.trim()).filter((g): g is string => !!g))];
}

/** What to send for an AI translation of the draft: keys are positions
 *  ("s0", "i3"), since a step added in this edit has no id yet. */
export function machineTranslationInput(draft: TranslatableDraft): MachineTranslation {
  return {
    title: draft.title ?? '',
    description: draft.description ?? null,
    storageInstructions: draft.storage_instructions ?? null,
    tips: draft.tips ?? null,
    steps: (draft.steps ?? []).map((s, n) => ({ id: `s${n}`, title: s.title ?? null, description: s.description ?? '', notes: s.notes ?? null })),
    ingredientNotes: (draft.ingredients ?? []).flatMap((i, n) => (i.notes?.trim() ? [{ id: `i${n}`, notes: i.notes }] : [])),
    ingredientGroups: distinctGroups(draft).map((name, i) => ({ id: `g${i + 1}`, name })),
    quantityTexts: distinctQuantityTexts(draft).map((text, i) => ({ id: `q${i + 1}`, text })),
  };
}

/** Writes an AI translation into the draft — only into fields that are
 *  still empty for `lang`, so nothing the user already wrote is replaced. */
export function applyMachineTranslation<T extends TranslatableDraft>(draft: T, lang: string, tr: MachineTranslation): T {
  const fill = <U extends Translatable>(item: U, field: TrField, value: string | null | undefined): U =>
    value?.trim() && !entryFor(item, lang)?.[field]?.trim() ? withField(item, lang, field, value) : item;

  let next: T = fill(draft, 'title', tr.title);
  next = fill(next, 'description', tr.description);
  next = fill(next, 'storageInstructions', draft.storage_instructions?.trim() ? tr.storageInstructions : null);
  next = fill(next, 'tips', draft.tips?.trim() ? tr.tips : null);
  const groups = distinctGroups(draft);
  const groupBySource = new Map<string, string>();
  for (const g of tr.ingredientGroups ?? []) {
    const source = groups[Number(g.id.slice(1)) - 1];
    if (source && g.name?.trim()) groupBySource.set(source, g.name);
  }
  const amounts = distinctQuantityTexts(draft);
  const amountBySource = new Map<string, string>();
  for (const q of tr.quantityTexts ?? []) {
    const source = amounts[Number(q.id.slice(1)) - 1];
    if (source && q.text?.trim()) amountBySource.set(source, q.text);
  }
  const stepById = new Map(tr.steps.map((s) => [s.id, s]));
  const noteById = new Map(tr.ingredientNotes.map((n) => [n.id, n.notes]));
  if (draft.steps) {
    next = {
      ...next,
      steps: draft.steps.map((s, n) => {
        const t = stepById.get(`s${n}`);
        if (!t) return s;
        let out = fill(s, 'title', s.title?.trim() ? t.title : null);
        out = fill(out, 'description', t.description);
        return fill(out, 'notes', s.notes?.trim() ? t.notes : null);
      }),
    };
  }
  if (draft.ingredients) {
    next = {
      ...next,
      ingredients: draft.ingredients.map((i, n) => {
        let out = fill(i, 'notes', noteById.get(`i${n}`));
        out = fill(out, 'groupName', i.groupName?.trim() ? groupBySource.get(i.groupName.trim()) : null);
        return fill(out, 'quantityText', i.quantityText?.trim() ? amountBySource.get(i.quantityText.trim()) : null);
      }),
    };
  }
  return next;
}

/** A library entry's name in `lang`, from its `{lang, text}` translations —
 *  ingredient names live in the shared library, not on the recipe, so the
 *  translation panel can show them but not edit them. Matches the base
 *  language too ("it" finds "it-IT"); null when there is none. */
export function libraryNameIn(translations: Array<{ lang: string; text: string }> | null | undefined, lang: string): string | null {
  const base = (code: string) => code.trim().toLowerCase().split(/[-_]/)[0];
  const want = lang.trim().toLowerCase();
  const list = (translations ?? []).filter((t) => t.text?.trim());
  const hit = list.find((t) => t.lang.trim().toLowerCase() === want) ?? list.find((t) => base(t.lang) === base(want));
  return hit ? hit.text.trim() : null;
}
