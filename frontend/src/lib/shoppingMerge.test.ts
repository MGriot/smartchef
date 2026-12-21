import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { formatQuantity } from './ingredientAmount';
import { mergeAmounts, type MergeInput } from './shoppingMerge';

const line = (quantity: number, unitSymbol = '', quantityText?: string): MergeInput =>
  ({ quantity, unitSymbol: unitSymbol || '—', unitId: unitSymbol && `unit-${unitSymbol}`, quantityText });
const merge = (lines: MergeInput[], density?: number) => mergeAmounts(lines, density, (n, u) => formatQuantity(n, u));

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
