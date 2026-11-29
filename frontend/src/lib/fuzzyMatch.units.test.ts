// Unit wording → library unit. Exact before partial: the old matcher looked
// for every alias INSIDE the wording first, so "cucchiaino" (it contains
// "cucchiai") came back as a tablespoon and "kg" (it contains "g") as grams.
import { describe, it, expect } from 'vitest';
import { matchUnitId } from './fuzzyMatch';

const UNITS = [
  { id: 'u-g', symbol: 'g', name: 'Gram' },
  { id: 'u-kg', symbol: 'kg', name: 'Kilogram' },
  { id: 'u-ml', symbol: 'ml', name: 'Milliliter' },
  { id: 'u-l', symbol: 'l', name: 'Liter' },
  { id: 'u-tbsp', symbol: 'tbsp', name: 'Tablespoon' },
  { id: 'u-tsp', symbol: 'tsp', name: 'Teaspoon' },
  { id: 'u-cup', symbol: 'cup', name: 'Cup' },
  { id: 'u-pz', symbol: 'pz', name: 'Piece' },
  { id: 'u-qb', symbol: 'q.b.', name: 'To taste' },
  { id: 'u-pinch', symbol: 'pinch', name: 'Pinch' },
];
const unit = (text: string) => matchUnitId(text, UNITS);

describe('matchUnitId', () => {
  it('takes a symbol or a unit name exactly, before any alias', () => {
    expect(unit('kg')).toBe('u-kg');
    expect(unit('tsp')).toBe('u-tsp');
    expect(unit('q.b.')).toBe('u-qb');
    expect(unit('Pinch')).toBe('u-pinch');
    expect(unit('Tablespoon')).toBe('u-tbsp');
  });

  it('no longer turns teaspoons into tablespoons or kilograms into grams', () => {
    expect(unit('cucchiaino')).toBe('u-tsp');
    expect(unit('cucchiaini rasi')).toBe('u-tsp');
    expect(unit('chilogrammi')).toBe('u-kg');
    expect(unit('cucchiai')).toBe('u-tbsp');
  });

  it('knows the English wordings, not just the Italian ones', () => {
    expect(unit('tablespoons')).toBe('u-tbsp');
    expect(unit('teaspoon')).toBe('u-tsp');
    expect(unit('grams')).toBe('u-g');
    expect(unit('cups')).toBe('u-cup');
    expect(unit('litres')).toBe('u-l');
    expect(unit('to taste')).toBe('u-qb');
  });

  it('matches a long alias at the start of a longer wording', () => {
    expect(unit('tablespoons, heaped')).toBe('u-tbsp');
    expect(unit('grammi circa')).toBe('u-g');
  });

  it('never matches a short alias inside an unrelated word', () => {
    // "n." used to match any wording with an n in it, "g" any with a g.
    expect(unit('dozzine')).toBeUndefined();
    expect(unit('bunch')).toBeUndefined();
    expect(unit('')).toBeUndefined();
  });
});
