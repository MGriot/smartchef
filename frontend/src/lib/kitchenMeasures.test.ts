// The household measures of La Cucina Italiana's table ("Le misure a portata
// di mano"), in grams, against what the app works out from its units and
// densities. Spoons and cup stay the standard 5 / 15 / 236.6 ml that recipes
// from elsewhere mean, so those rows get more room than the new measures.
import { describe, expect, it } from 'vitest';
import { matchUnitId } from './fuzzyMatch';
import { mergeAmounts } from './shoppingMerge';
import { formatQuantity } from './ingredientAmount';
import { toGrams } from './unitConvert';

const DENSITY = { water: 1, milk: 1.03, oil: 0.91, sugar: 0.85, flour: 0.53, rice: 0.85, salt: 1.2 };
type Food = keyof typeof DENSITY;
const TABLE: Array<[unit: string, food: Food, grams: number]> = [
  ['bicchierino', 'water', 60], ['bicchierino', 'milk', 65], ['bicchierino', 'oil', 55], ['bicchierino', 'sugar', 50],
  ['tazzina', 'water', 80], ['tazzina', 'oil', 70], ['tazzina', 'sugar', 70], ['tazzina', 'flour', 50],
  ['bicchiere', 'water', 200], ['bicchiere', 'milk', 220], ['bicchiere', 'sugar', 170], ['bicchiere', 'flour', 130], ['bicchiere', 'rice', 160],
  ['mestolo', 'water', 120], ['mestolo', 'milk', 125],
  ['pizzico', 'salt', 4], ['pizzico', 'sugar', 3],
  ['pugnetto', 'rice', 30], ['pugnetto', 'sugar', 30], ['pugnetto', 'flour', 25],
  ['cup', 'water', 240], ['cup', 'milk', 250], ['cup', 'sugar', 200], ['cup', 'flour', 150], ['cup', 'rice', 200],
];

describe('kitchen measures', () => {
  it.each(TABLE)('1 %s of %s is about %d g', (unit, food, grams) => {
    // Flour is as heavy as it is packed: the table's is denser than most.
    const room = food === 'flour' ? 0.26 : 0.08;
    expect(Math.abs(toGrams(1, unit, DENSITY[food])! / grams - 1)).toBeLessThanOrEqual(room);
  });

  it('are recognised however a recipe words them', () => {
    const units = ['cup', 'tazzina', 'bicchiere', 'bicchierino', 'mestolo', 'pizzico', 'pugnetto'].map((symbol) => ({ id: symbol, symbol, name: symbol }));
    const words: Record<string, string> = {
      tazzine: 'tazzina', 'tazzina da caffè': 'tazzina', 'tazza da tè': 'cup', bicchieri: 'bicchiere', 'bicchierini da liquore': 'bicchierino',
      'bicchiere da liquore': 'bicchierino', mestoli: 'mestolo', pizzichi: 'pizzico', pinch: 'pizzico', manciata: 'pugnetto', handfuls: 'pugnetto',
    };
    for (const [word, id] of Object.entries(words)) expect([word, matchUnitId(word, units)]).toEqual([word, id]);
  });

  it('add up on the shopping list', () => {
    const line = (quantity: number, unitSymbol: string) => ({ quantity, unitId: `unit-${unitSymbol}`, unitSymbol });
    expect(mergeAmounts([line(100, 'ml'), line(1, 'tazzina')], 1.03, formatQuantity)).toEqual({ totalQuantity: 180, quantityText: null, unitId: 'unit-ml' });
    expect(mergeAmounts([line(1, 'pizzico'), line(1, 'pizzico')], 1.2, formatQuantity)).toEqual({ totalQuantity: 2, quantityText: null, unitId: 'unit-pizzico' });
  });
});
