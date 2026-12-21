// Ingredients edited as JSON text must come back to the form with their
// names, and reach the save with a library id: a recipe_ingredients row has
// no column for a name, so "Focaccia alla barbabietola" was saved with six
// amounts and not one ingredient.

import { describe, it, expect } from 'vitest';
import {
  applyNewIngredients, coerceIngredients, findIngredientByName, isNewIngredient, linkDraftIngredients, newIngredientNames,
} from './recipeDraftCoercion';

type Row = { ingredientId: string | null; ingredientName: string; unitId: string | null; unitSymbol?: string | null; notes: string | null; quantity: number | null; quantityText?: string };

const LIBRARY = [
  { id: 'flour', name: 'Flour', translated_name: 'Farina', plural_name: null, synonyms: ['Farina 00'], translations: [{ text: 'Farina' }] },
  { id: 'water', name: 'Water', translated_name: 'Acqua' },
  { id: 'butter', name: 'Butter', translated_name: 'Burro' },
];
const UNITS = [{ id: 'u-g', symbol: 'g', name: 'Grammi' }, { id: 'u-ml', symbol: 'ml', name: 'Millilitri' }];

const link = (raw: unknown, previous: Row[] = []) => linkDraftIngredients(coerceIngredients(raw) as unknown as Row[], previous, LIBRARY, UNITS);

describe('reading ingredients out of the JSON text', () => {
  it.each([
    ['only a name', { name: 'Zafferano' }],
    ['the editor\'s own key', { ingredientName: 'Zafferano' }],
    ['a name beside an empty id', { ingredientId: null, name: 'Zafferano' }],
    ['an empty-string id', { ingredientId: '', ingredientName: 'Zafferano' }],
    ['a made-up id', { ingredientId: 'new-1', ingredientName: 'Zafferano' }],
    ['plain text', 'Zafferano'],
  ])('keeps the name from %s, as a new ingredient', (_how, raw) => {
    const [row] = link([raw]);
    expect(row).toMatchObject({ ingredientName: 'Zafferano', ingredientId: null });
    expect(isNewIngredient(row)).toBe(true);
  });

  it('keeps the amount, unit and note beside the name', () => {
    expect(link([{ ingredientId: null, name: 'Farina', quantity: '1440', unit: 'g', note: 'in due volte' }])[0])
      .toMatchObject({ ingredientId: 'flour', quantity: 1440, unitId: 'u-g', unitSymbol: 'g', notes: 'in due volte' });
    expect(link(['200 g farina'])[0]).toMatchObject({ ingredientId: 'flour', quantity: 200, unitId: 'u-g' });
    expect(link([{ name: 'Olio', quantity: 'q.b.' }])[0]).toMatchObject({ ingredientName: 'Olio', quantity: null, quantityText: 'q.b.' });
  });

  it('puts a unit the library does not have in the notes instead of dropping it', () => {
    expect(link([{ name: 'Aglio', quantity: 2, unit: 'spicchi', note: 'schiacciati' }])[0]).toMatchObject({ unitId: null, notes: 'spicchi, schiacciati' });
  });

  it('keeps a recipe used as an ingredient', () => {
    expect(link([{ subRecipeId: 'r9', subRecipeTitle: 'Besciamella', quantity: 1 }])[0]).toMatchObject({ subRecipeId: 'r9', subRecipeTitle: 'Besciamella' });
  });
});

describe('settling rows against the library', () => {
  const before: Row[] = [{ ingredientId: 'butter', ingredientName: 'Burro', unitId: 'u-g', unitSymbol: 'g', quantity: 50, notes: null }];

  it('follows a changed name, not the id left beside it', () => {
    expect(link([{ ...before[0], ingredientName: 'Burro chiarificato' }], before)[0]).toMatchObject({ ingredientId: null, ingredientName: 'Burro chiarificato', quantity: 50, unitId: 'u-g' });
    expect(link([{ ...before[0], ingredientName: 'farina 00' }], before)[0]).toMatchObject({ ingredientId: 'flour', ingredientName: 'Farina' });
    expect(link([{ ...before[0], unitSymbol: 'ml' }], before)[0]).toMatchObject({ ingredientId: 'butter', unitId: 'u-ml' });
  });

  it('leaves untouched rows alone, even ones the library no longer lists', () => {
    const gone: Row = { ingredientId: 'gone', ingredientName: 'Vecchio', unitId: 'u-old', unitSymbol: 'x', quantity: 1, notes: null };
    expect(link([before[0], gone], [...before, gone])).toMatchObject([before[0], gone]);
  });

  it('decides nothing about ids while the library has not loaded', () => {
    const rows = linkDraftIngredients(before, [], [], []);
    expect(rows).toEqual(before);
  });

  it('counts what is in brackets as part of the name', () => {
    expect(findIngredientByName(LIBRARY, 'Farina (manitoba)')).toBeUndefined();
    expect(findIngredientByName(LIBRARY, ' FARINA ')?.id).toBe('flour');
  });
});

describe('adding the new ones on save', () => {
  it('asks for each new name once, and points every row at the result', () => {
    const rows = link([{ name: 'Lievito' }, { name: 'Acqua' }, { name: 'lievito', quantity: 5 }, { name: '' }]);
    expect(newIngredientNames(rows)).toEqual(['Lievito']);
    const saved = applyNewIngredients(rows, new Map([['Lievito', { id: 'yeast', name: 'Lievito di birra' }]]));
    expect(saved.map((r) => r.ingredientId)).toEqual(['yeast', 'water', 'yeast', null]);
    expect(saved[2]).toMatchObject({ ingredientName: 'Lievito di birra', quantity: 5 });
    expect(newIngredientNames(saved)).toEqual([]);
  });
});
