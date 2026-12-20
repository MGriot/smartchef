// ════════════════════════════════════════════════════════════════════════
// SmartChef — Raw-text recipe draft coercion
// The recipe editors' "Testo grezzo" (raw JSON) mode originally only
// accepted its own exact internal draft shape (ingredients keyed by a real
// library ingredientId, steps as full objects, tools as {id,name,...}).
// A user pasting the same loose recipe JSON the AI import pipeline itself
// produces/accepts — steps as plain sentences, tools as plain names,
// ingredients as {name, quantity, unit, note} — crashed the form instead
// (every .map()/.includes() below assumed the internal shape). These
// coerce either shape into the internal one, and linkDraftIngredients()
// then settles each ingredient row against the library BY NAME: a name the
// library knows gets its id, and one it doesn't stays on the row with a null
// id. The editor shows those rows as new, and saving adds them to the
// library (components/NewIngredientsDialog.tsx). A row saved with neither id
// nor sub-recipe has nowhere to keep its name, so it must never get that far.
// ════════════════════════════════════════════════════════════════════════

import { parseQuantityStrict } from './ingredientAmount';
import { resolveUnit } from './recipeCheck';
import { normalizeName } from './stepRefs';
import { parseIngredientLine } from '../services/recipeStructuredData';

function newId(): string {
  return crypto.randomUUID();
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

const textOf = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');

/** An amount as JSON carries it: a number, or text holding one ("200",
 *  "1/2"). Text that is not an amount ("q.b.") comes back as that text. */
function readAmount(v: unknown): { quantity: number | null; quantityText?: string } {
  if (typeof v === 'number') return { quantity: Number.isFinite(v) ? v : null };
  const text = textOf(v);
  const parsed = parseQuantityStrict(text);
  return typeof parsed === 'number' ? { quantity: parsed } : { quantity: null, quantityText: text || undefined };
}

export function coerceIngredients(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item, i) => {
    // "200 g farina 00": a line, as a person (or a model) writes it.
    const r = typeof item === 'string' ? asRecord(parseIngredientLine(item) ?? { name: item }) : asRecord(item);
    // The name under any of the keys it is written with. Reading only one of
    // them per shape is what turned { ingredientId: null, name: "…" } into a
    // blank row.
    const ingredientName = textOf(r.ingredientName) || textOf(r.name) || textOf(r.ingredient);
    const unitSymbol = textOf(r.unitSymbol) || textOf(r.unit) || undefined;
    const notes = textOf(r.notes) || textOf(r.note) || null;
    const amount = readAmount(r.quantity);
    const quantityText = textOf(r.quantityText) || amount.quantityText;
    // Already (close to) the internal shape — pass through, just backfill
    // the couple of fields every row needs to render without crashing.
    if (r.ingredientId !== undefined || r.subRecipeId !== undefined || typeof r.ingredientName === 'string') {
      const { name: _name, ingredient: _ingredient, unit: _unit, note: _note, ...rest } = r;
      return {
        sortOrder: i, isOptional: false, ...rest,
        ingredientId: textOf(r.ingredientId) || null, ingredientName, unitSymbol, notes, quantity: amount.quantity, quantityText,
      };
    }
    return {
      sortOrder: i,
      ingredientId: null,
      ingredientName,
      quantity: amount.quantity,
      quantityText,
      unitId: null,
      unitSymbol,
      isOptional: r.isOptional === true || r.optional === true,
      notes,
      groupName: typeof r.groupName === 'string' ? r.groupName : null,
    };
  });
}

// ── Ingredient rows against the library ────────────────────────────────

/** An ingredient of the library, with every name it answers to. */
export interface LibraryIngredientNames {
  id: string;
  name: string;
  translated_name?: string | null;
  plural_name?: string | null;
  synonyms?: string[];
  translations?: Array<{ text: string }>;
}

interface DraftIngredientRow {
  ingredientId?: string | null;
  ingredientName?: string | null;
  ingredientPluralName?: string | null;
  subRecipeId?: string | null;
  unitId?: string | null;
  unitSymbol?: string | null;
  notes?: string | null;
}

/** normalizeName() drops what is in brackets; here it counts, so "Farina
 *  (manitoba)" is not taken for "Farina". */
const nameKey = (name: string | null | undefined): string => normalizeName((name ?? '').replace(/[()]/g, ' '));

const labelOf = (i: LibraryIngredientNames): string => i.translated_name || i.name;

export function findIngredientByName<T extends LibraryIngredientNames>(library: T[], name: string): T | undefined {
  const key = nameKey(name);
  if (!key) return undefined;
  const answers = (names: Array<string | null | undefined>) => names.some((n) => nameKey(n) === key);
  // A row's own name before another row's synonym for the same word.
  return library.find((i) => answers([i.translated_name, i.name]))
    ?? library.find((i) => answers([i.plural_name, ...(i.synonyms ?? []), ...(i.translations ?? []).map((tr) => tr.text)]));
}

/** Settles rows that came out of the JSON text against the library.
 *
 *  The name decides. People (and AIs) edit the name and leave the id they
 *  copied or made one up, and following the id would show, and save, the old
 *  ingredient in place of the one that was typed. `previous` is the draft as
 *  it was before the text was edited: a row still carrying the same id and
 *  name as there was not touched, and is left alone even when the library no
 *  longer lists it. The unit works the same way, by its symbol. */
export function linkDraftIngredients<T extends DraftIngredientRow>(
  rows: T[], previous: DraftIngredientRow[], library: LibraryIngredientNames[], units: Array<{ id: string; symbol: string; name: string }>,
): T[] {
  return rows.map((row) => linkUnit(linkName(row, previous, library), previous, units));
}

function linkName<T extends DraftIngredientRow>(row: T, previous: DraftIngredientRow[], library: LibraryIngredientNames[]): T {
  const name = (row.ingredientName ?? '').trim();
  if (row.subRecipeId || !name) return row;
  if (row.ingredientId) {
    // Nothing to compare with until the library has loaded.
    if (library.length === 0) return row;
    if (previous.some((p) => p.ingredientId === row.ingredientId && nameKey(p.ingredientName) === nameKey(name))) return row;
    const current = library.find((i) => i.id === row.ingredientId);
    if (current && findIngredientByName([current], name)) return row;
  }
  const match = findIngredientByName(library, name);
  return { ...row, ingredientId: match?.id ?? null, ingredientName: match ? labelOf(match) : name, ingredientPluralName: match?.plural_name ?? null };
}

function linkUnit<T extends DraftIngredientRow>(row: T, previous: DraftIngredientRow[], units: Array<{ id: string; symbol: string; name: string }>): T {
  const text = (row.unitSymbol ?? '').trim();
  if (!text || units.length === 0) return row;
  if (row.unitId && previous.some((p) => p.unitId === row.unitId && (p.unitSymbol ?? '').trim() === text)) return row;
  const unit = resolveUnit(text, units);
  if (unit) return { ...row, unitId: unit.id, unitSymbol: unit.symbol };
  // A unit the library doesn't have ("spicchi") cannot be saved as one: it
  // goes in the notes rather than nowhere.
  const notes = (row.notes ?? '').trim();
  return { ...row, unitId: null, unitSymbol: null, notes: notes.includes(text) ? notes : [text, notes].filter(Boolean).join(', ') };
}

/** Whether a row names an ingredient the library doesn't have yet. */
export const isNewIngredient = (row: DraftIngredientRow): boolean =>
  !row.ingredientId && !row.subRecipeId && !!row.ingredientName?.trim();

/** The names to add to the library before the rows can be saved, once each. */
export function newIngredientNames(rows: DraftIngredientRow[]): string[] {
  const byKey = new Map<string, string>();
  for (const row of rows) {
    if (!isNewIngredient(row)) continue;
    const name = row.ingredientName!.trim();
    const key = nameKey(name) || name;
    if (!byKey.has(key)) byKey.set(key, name);
  }
  return [...byKey.values()];
}

/** Points every new row at the ingredient its name was added (or matched)
 *  as. `resolved` is keyed by the names newIngredientNames() gave. */
export function applyNewIngredients<T extends DraftIngredientRow>(rows: T[], resolved: Map<string, { id: string; name: string }>): T[] {
  const byKey = new Map([...resolved].map(([name, i]) => [nameKey(name) || name, i]));
  return rows.map((row) => {
    if (!isNewIngredient(row)) return row;
    const name = row.ingredientName!.trim();
    const found = byKey.get(nameKey(name) || name);
    return found ? { ...row, ingredientId: found.id, ingredientName: found.name } : row;
  });
}

export function coerceSteps(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item, i) => {
    if (typeof item === 'string') {
      return {
        id: '', stepNumber: i + 1, title: null, description: item, durationMin: null,
        toolIds: [], techniqueIds: [], notes: null, imageUrl: null, stepIngredients: [], translations: [],
      };
    }
    const r = asRecord(item);
    return {
      id: typeof r.id === 'string' ? r.id : '',
      stepNumber: typeof r.stepNumber === 'number' ? r.stepNumber : i + 1,
      title: typeof r.title === 'string' ? r.title : null,
      description: typeof r.description === 'string' ? r.description : '',
      durationMin: typeof r.durationMin === 'number' ? r.durationMin : null,
      toolIds: Array.isArray(r.toolIds) ? r.toolIds : [],
      techniqueIds: Array.isArray(r.techniqueIds) ? r.techniqueIds : [],
      notes: typeof r.notes === 'string' ? r.notes : null,
      imageUrl: typeof r.imageUrl === 'string' ? r.imageUrl : null,
      stepIngredients: Array.isArray(r.stepIngredients) ? r.stepIngredients : [],
      translations: Array.isArray(r.translations) ? r.translations : [],
    };
  });
}

/** Tools and techniques share the same {id, name, icon} shape. */
export function coerceNamedEntities(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    if (typeof item === 'string') {
      return { id: newId(), name: item, icon: null };
    }
    const r = asRecord(item);
    return { icon: null, ...r, id: typeof r.id === 'string' ? r.id : newId(), name: typeof r.name === 'string' ? r.name : String(r.name ?? '') };
  });
}
