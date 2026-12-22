import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { formatQuantity } from './ingredientAmount';
import { mergeAmounts, updateRows, type ListRow, type MergeInput } from './shoppingMerge';

const line = (quantity: number, unitSymbol = '', quantityText?: string): MergeInput =>
  ({ quantity, unitSymbol: unitSymbol || '—', unitId: unitSymbol && `unit-${unitSymbol}`, quantityText });
const merge = (lines: MergeInput[], density?: number) => mergeAmounts(lines, density, (n, u) => formatQuantity(n, u));

describe('updateRows', () => {
  type Source = { recipeId: string; quantity: number; unitSymbol: string };
  const ask = (recipeId: string, quantity: number, unit = 'g', text?: string) =>
    ({ line: line(quantity, unit, text), source: { recipeId, quantity, unitSymbol: unit } });
  const row = (id: string, isChecked: boolean, totalQuantity: number | null, sources: Source[], quantityText: string | null = null, unitId: string | null = 'unit-g'): ListRow<Source> =>
    ({ id, isChecked, totalQuantity, quantityText, unitId, sources });
  const update = (rows: ListRow<Source>[], needed: ReturnType<typeof ask>[]) => updateRows(rows, needed, null, (n, u) => formatQuantity(n, u));
  const from = (recipeId: string, quantity: number, unitSymbol = 'g') => ({ recipeId, quantity, unitSymbol });

  it('changes, drops and adds what was not taken yet', () => {
    expect(update([row('r', false, 200, [from('A', 200)])], [ask('A', 200), ask('B', 50)]).open).toMatchObject({ id: 'r', totalQuantity: 250 });
    expect(update([row('r', false, 200, [from('A', 200)])], [])).toEqual({ taken: [], open: null, removed: ['r'] });
    expect(update([], [ask('B', 50)]).open).toMatchObject({ id: null, totalQuantity: 50 });
  });

  it('asks only for the difference on top of what was taken', () => {
    const { taken, open } = update([row('t', true, 200, [from('A', 200)])], [ask('A', 200), ask('B', 50)]);
    expect(taken).toEqual([{ id: 't', sources: [from('A', 200)] }]);
    expect(open).toEqual({ id: null, totalQuantity: 50, quantityText: null, unitId: 'unit-g', sources: [from('B', 50)] });
  });

  it('counts what was taken for a recipe that left the menu', () => {
    const swapped = update([row('t', true, 200, [from('A', 200)])], [ask('B', 300)]);
    expect(swapped.open).toMatchObject({ totalQuantity: 100, sources: [from('B', 100)] });
    expect(swapped.taken[0].sources).toEqual([from('B', 200)]);
    expect(update([row('t', true, 200, [from('A', 200)])], [ask('B', 150)]).open).toBeNull();
  });

  it('keeps a taken row nothing asks for, and remembers it if the need returns', () => {
    expect(update([row('t', true, 200, [from('A', 200)])], [])).toEqual({ taken: [{ id: 't', sources: [] }], open: null, removed: [] });
    expect(update([row('t', true, 200, [])], [ask('A', 200)]).open).toBeNull();
  });

  it('settles: updating again changes nothing', () => {
    const rows = [row('t', true, 200, [from('A', 200)]), row('u', true, 50, [from('B', 50)])];
    expect(update(rows, [ask('A', 200), ask('B', 50)])).toEqual({
      taken: rows.map(({ id, sources }) => ({ id, sources })), open: null, removed: [],
    });
    expect(update([rows[0], row('o', false, 50, [from('B', 50)])], [ask('A', 200), ask('B', 50)]).open).toMatchObject({ id: 'o', totalQuantity: 50 });
  });

  it('goes recipe by recipe when the units do not add up', () => {
    const { open } = update([row('t', true, null, [from('A', 2, 'pz'), from('A', 70)], '2 + 70 g', null)], [ask('A', 2, 'pz'), ask('A', 70), ask('B', 1, 'pz')]);
    expect(open).toMatchObject({ totalQuantity: 1, unitId: 'unit-pz', sources: [from('B', 1, 'pz')] });
  });

  it('does not ask again for a pinch of something already taken', () => {
    expect(update([row('t', true, 200, [from('A', 200)])], [ask('A', 200), ask('B', 0, 'q.b.')]).open).toBeNull();
    expect(update([row('t', true, 200, [from('A', 200)])], [ask('A', 200), ask('B', 0, '', '8 slices')]).open).toMatchObject({ quantityText: '8 slices' });
  });
});

describe('mergeAmounts', () => {
  it('adds a bare count to a count in pieces', () => {
    expect(merge([line(0.25, 'pz'), line(0.5)])).toEqual({ totalQuantity: 0.75, quantityText: null, unitId: 'unit-pz' });
  });

  it('lets a real amount absorb "to taste"', () => {
    expect(merge([line(178, 'g'), line(0, '', 'q.b.'), line(0, 'q.b.'), line(0.4, 'q.b.')]))
      .toEqual({ totalQuantity: 178, quantityText: null, unitId: 'unit-g' });
  });

  it('converts within weights and within volumes', () => {
    expect(merge([line(1, 'kg'), line(250, 'g')])).toMatchObject({ totalQuantity: 1250, unitId: 'unit-g' });
    expect(merge([line(2, 'tbsp'), line(100, 'ml')])).toMatchObject({ totalQuantity: 130, unitId: 'unit-ml' });
  });

  it('weighs cups when the density is known, and joins them when it is not', () => {
    const sugar = merge([line(33, 'g', '200g'), line(1, 'cup')], 0.85);
    expect(sugar.unitId).toBe('unit-g');
    expect(sugar.totalQuantity).toBeCloseTo(234.1, 1);
    expect(sugar.quantityText).toBeNull();
    expect(merge([line(33, 'g'), line(1, 'cup')]).quantityText).toBe('33 g + 1 cup');
  });

  it('joins a count and a weight on one line', () => {
    expect(merge([line(70, 'g'), line(2)])).toEqual({ totalQuantity: null, quantityText: '2 + 70 g', unitId: null });
  });

  it('keeps what is being counted, scaled', () => {
    expect(merge([line(6, '', 'foglie')]).quantityText).toBe('6 foglie');
    expect(merge([line(6, '', '8')]).quantityText).toBeNull();
  });

  it('keeps a text amount only where it adds something', () => {
    expect(merge([line(0, '', '8 slices')]).quantityText).toBe('8 slices');
    expect(merge([line(5, 'g'), line(0, '', 'un pizzico')])).toMatchObject({ totalQuantity: 5, quantityText: null });
    expect(merge([line(0, 'q.b.')])).toEqual({ totalQuantity: null, quantityText: null, unitId: 'unit-q.b.' });
  });
});

it('the server copy is the same file', () => {
  const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
  expect(read('../../../backend/src/services/shoppingMerge.ts')).toBe(read('./shoppingMerge.ts'));
});
