// ════════════════════════════════════════════════════════════════════════
// SmartChef — one shopping line per ingredient
//
// Recipes ask for the same thing in different units: half a lemon and a
// third "pz", butter in grams and butter to taste, sugar in grams and in
// cups. Each used to be its own line. Here they become one, summed where
// the units allow it and joined ("2 + 70 g") where they do not.
//
// backend/src/services/shoppingMerge.ts is a copy of this file, kept
// identical by shoppingMerge.test.ts, so it imports nothing.
// ════════════════════════════════════════════════════════════════════════

export interface MergeInput {
  /** 0 when the recipe gives no number. */
  quantity: number;
  quantityText?: string | null;
  unitId: string;
  unitSymbol: string;
}

export interface MergedAmount {
  totalQuantity: number | null;
  quantityText: string | null;
  unitId: string | null;
}

const WEIGHT: Record<string, number> = { g: 1, kg: 1000, oz: 28.3495, lb: 453.592 };
const VOLUME: Record<string, number> = { ml: 1, cl: 10, dl: 100, l: 1000, tsp: 5, tbsp: 15, cup: 236.588, 'fl oz': 29.5735,
  bicchiere: 200, mestolo: 120, tazzina: 80, bicchierino: 60, pugnetto: 35, pizzico: 3.5 };
/** Which of the units in use the sum is given in, first match wins. */
const PREFERRED = ['g', 'kg', 'oz', 'lb', 'ml', 'cl', 'dl', 'l', 'cup', 'fl oz',
  'bicchiere', 'mestolo', 'tazzina', 'bicchierino', 'pugnetto', 'tbsp', 'tsp', 'pizzico'];

const TO_TASTE = /^q\.?\s*b\.?$/i;
/** Words that repeat the amount or qualify it, rather than naming what is counted. */
const NOT_A_MEASURE = /^(mezz|circa|a piacere|q\.?\s*b)/i;

interface Part { quantity: number; unitId: string; symbol: string; words: string }

/** Adds up what every recipe asks for of one ingredient. `format` writes a
 *  number the way the reader's list does. */
export function mergeAmounts(
  lines: MergeInput[],
  densityGPerMl: number | null | undefined,
  format: (quantity: number, unitSymbol: string) => string,
): MergedAmount {
  const weights: Part[] = [];
  const volumes: Part[] = [];
  const others = new Map<string, Part>();
  const texts = new Set<string>();

  for (const line of lines) {
    const symbol = line.unitId ? line.unitSymbol.trim() : '';
    const text = (line.quantityText ?? '').trim();
    if (!(line.quantity > 0) || TO_TASTE.test(symbol)) {
      // "q.b." adds nothing to a line that has an amount, and is what a line
      // without one says anyway.
      if (text && !TO_TASTE.test(text)) texts.add(text);
      continue;
    }
    const key = symbol.toLowerCase();
    // "12" + "foglie grandi". Text with a number in it repeats the
    // unscaled amount, so it is not used.
    const words = !symbol && text && !/[\d¼-¾⅐-⅞]/.test(text) && !NOT_A_MEASURE.test(text) ? text : '';
    const part: Part = { quantity: line.quantity, unitId: line.unitId, symbol, words };
    if (WEIGHT[key]) weights.push(part);
    else if (VOLUME[key]) volumes.push(part);
    else {
      // A lemon and a "pz" of lemon are the same thing.
      const group = words ? `words:${words.toLowerCase()}` : key === 'pz' || !key ? 'count' : `unit:${key}`;
      const same = others.get(group);
      if (!same) others.set(group, part);
      else {
        same.quantity += part.quantity;
        if (!same.unitId) { same.unitId = part.unitId; same.symbol = part.symbol; }
      }
    }
  }

  const sum = (parts: Part[], factors: Record<string, number>, extraBase = 0): Part[] => {
    if (!parts.length) return [];
    const total = parts.reduce((acc, p) => acc + p.quantity * factors[p.symbol.toLowerCase()], extraBase);
    const rank = (p: Part) => PREFERRED.indexOf(p.symbol.toLowerCase());
    const unit = parts.reduce((best, p) => (rank(p) < rank(best) ? p : best));
    // Same unit throughout: add the numbers themselves, with no rounding
    // error from a trip through the base unit.
    const alike = !extraBase && parts.every((p) => p.symbol === unit.symbol);
    const quantity = alike ? parts.reduce((acc, p) => acc + p.quantity, 0) : total / factors[unit.symbol.toLowerCase()];
    return [{ ...unit, quantity }];
  };

  const density = densityGPerMl && densityGPerMl > 0 ? densityGPerMl : null;
  const measured = weights.length && volumes.length && density
    ? sum(weights, WEIGHT, volumes.reduce((acc, p) => acc + p.quantity * VOLUME[p.symbol.toLowerCase()] * density, 0))
    : [...sum(weights, WEIGHT), ...sum(volumes, VOLUME)];
  const parts = [...others.values(), ...measured];

  // Without a number of its own, "8 slices" is still an amount to buy; "a
  // pinch" only matters when nothing else is asked for.
  const loose = [...texts].filter((text) => !parts.length || /\d/.test(text));

  if (parts.length === 1 && !loose.length) {
    const [only] = parts;
    return {
      totalQuantity: only.quantity,
      quantityText: only.words ? `${format(only.quantity, '')} ${only.words}` : null,
      unitId: only.unitId || null,
    };
  }
  const written = parts.map((p) => `${format(p.quantity, p.symbol)} ${p.words || p.symbol}`.trim());
  if (!written.length && !loose.length) {
    return { totalQuantity: null, quantityText: null, unitId: lines.find((l) => l.unitId)?.unitId ?? null };
  }
  return { totalQuantity: null, quantityText: [...written, ...loose].join(' + '), unitId: null };
}

// ── Bringing a list up to date ──────────────────────────────────────────

export interface NeededLine<S> { line: MergeInput; source: S }

export interface ListRow<S> extends MergedAmount { id: string; isChecked: boolean; sources: S[] }

export interface RowChanges<S> {
  /** Ticked rows with the recipes each now serves. Their amount stays: it is
   *  what was taken. */
  taken: Array<{ id: string; sources: S[] }>;
  /** What is left to buy; `id` is null when it needs a new row. */
  open: (MergedAmount & { id: string | null; sources: S[] }) | null;
  removed: string[];
}

/** Fits one ingredient's rows to what the recipes ask for now. What was
 *  already taken counts towards it, so only the difference is left to buy. */
export function updateRows<S extends { recipeId: string; quantity: number; unitSymbol: string }>(
  rows: ListRow<S>[],
  needed: NeededLine<S>[],
  densityGPerMl: number | null | undefined,
  format: (quantity: number, unitSymbol: string) => string,
): RowChanges<S> {
  const ticked = rows.filter((r) => r.isChecked);
  const [reused, ...spare] = rows.filter((r) => !r.isChecked);
  const taken = ticked.map((r) => ({ id: r.id, sources: [] as S[] }));
  const whole = mergeAmounts(needed.map((n) => n.line), densityGPerMl, format);
  const unit = whole.unitId || null;

  // Recipe by recipe: what the ticked rows were taken for, and what is new.
  const key = (s: S) => `${s.recipeId} ${s.unitSymbol}`;
  const cover = ticked.map((r) => {
    const byKey = new Map<string, number>();
    for (const s of r.sources) byKey.set(key(s), (byKey.get(key(s)) ?? 0) + s.quantity);
    return byKey;
  });
  const part = (n: NeededLine<S>, quantity: number): NeededLine<S> =>
    ({ line: { ...n.line, quantity }, source: { ...n.source, quantity } });
  const isNothing = (quantity: number, of: number) => quantity <= of * 0.001;

  let missing: NeededLine<S>[] = [];
  for (const n of needed) {
    const { quantity } = n.line;
    const k = key(n.source);
    if (!(quantity > 0) || TO_TASTE.test(n.line.unitSymbol.trim())) {
      // Without a number there is nothing to subtract: taken is taken,
      // unless it is spelled out ("8 slices") for a recipe added since.
      const row = cover.findIndex((c) => c.has(k));
      const text = (n.line.quantityText ?? '').trim();
      if (ticked.length && (row >= 0 || !text || TO_TASTE.test(text))) taken[Math.max(row, 0)].sources.push(n.source);
      else missing.push(n);
      continue;
    }
    let left = quantity;
    cover.forEach((c, i) => {
      const used = Math.min(left, c.get(k) ?? 0);
      if (!(used > 0)) return;
      c.set(k, c.get(k)! - used);
      left -= used;
      taken[i].sources.push(part(n, used).source);
    });
    if (!isNothing(left, quantity)) missing.push(part(n, left));
  }

  // Taken for a recipe that has since left the menu still counts, as long as
  // both amounts are plain numbers in one unit.
  let toBuy: number | null = null;
  const plain = (a: MergedAmount) => a.totalQuantity != null && !a.quantityText && (a.unitId || null) === unit;
  if (ticked.length && missing.length) {
    if (plain(whole) && ticked.every(plain)) {
      toBuy = whole.totalQuantity! - ticked.reduce((acc, r) => acc + r.totalQuantity!, 0);
      const covered = isNothing(toBuy, whole.totalQuantity!);
      const alike = missing.every((m) => (m.line.unitId || null) === unit);
      let surplus = covered ? Infinity : alike ? missing.reduce((acc, m) => acc + m.line.quantity, 0) - toBuy : 0;
      missing = missing.flatMap((m) => {
        const used = Math.max(0, Math.min(m.line.quantity, surplus));
        surplus -= used;
        if (used > 0) taken[0].sources.push(part(m, used).source);
        const left = m.line.quantity - used;
        return isNothing(left, m.line.quantity) ? [] : [part(m, left)];
      });
    } else if (whole.quantityText && ticked.some((r) => r.quantityText === whole.quantityText)) {
      taken[0].sources.push(...missing.map((m) => m.source));
      missing = [];
    }
  }

  if (!missing.length) return { taken, open: null, removed: [reused, ...spare].filter(Boolean).map((r) => r.id) };
  const amount = toBuy != null
    ? { totalQuantity: toBuy, quantityText: null, unitId: whole.unitId }
    : mergeAmounts(missing.map((m) => m.line), densityGPerMl, format);
  return {
    taken,
    open: { ...amount, id: reused?.id ?? null, sources: missing.map((m) => m.source) },
    removed: spare.map((r) => r.id),
  };
}
