import { describe, expect, it } from 'vitest';
import { parseReadyIds, readyFromParam, readyToParam, sectionsToCook, subRecipesToAsk } from './subRecipes';

// Lasagne made with a ragù (itself made with a broth) and a béchamel.
const sections = [
  { recipeId: 'broth', via: ['lasagne', 'ragu'] },
  { recipeId: 'ragu', via: ['lasagne'] },
  { recipeId: 'bechamel', via: ['lasagne'] },
  { recipeId: 'lasagne', via: [] },
];
const ids = (list: Array<{ recipeId: string }>) => list.map((s) => s.recipeId);

describe('recipes inside a recipe', () => {
  it('cooks everything until told otherwise', () => {
    expect(sectionsToCook(sections, null)).toEqual(sections);
    expect(sectionsToCook(sections, [])).toEqual(sections);
  });

  it('leaves out what is ready and everything it is made of', () => {
    expect(ids(sectionsToCook(sections, ['ragu']))).toEqual(['bechamel', 'lasagne']);
    expect(ids(sectionsToCook(sections, ['broth']))).toEqual(['ragu', 'bechamel', 'lasagne']);
  });

  it('never leaves out the dish itself', () => {
    expect(ids(sectionsToCook(sections, ['lasagne', 'ragu', 'bechamel']))).toContain('lasagne');
  });

  it('asks once per recipe, and not about the inside of a ready one', () => {
    expect(ids(subRecipesToAsk(sections, null))).toEqual(['ragu', 'bechamel', 'broth']);
    expect(ids(subRecipesToAsk(sections, ['ragu']))).toEqual(['ragu', 'bechamel']);
    expect(ids(subRecipesToAsk([...sections, { recipeId: 'broth', via: ['lasagne'] }], ['ragu']))).toEqual(['ragu', 'bechamel', 'broth']);
    expect(subRecipesToAsk([{ recipeId: 'soup', via: [] }], null)).toEqual([]);
  });

  it('tells "not asked" from "cook it all", stored and in the address', () => {
    expect(parseReadyIds(null)).toBeNull();
    expect(parseReadyIds('nonsense')).toBeNull();
    expect(parseReadyIds('[]')).toEqual([]);
    expect(parseReadyIds('["a","a",3]')).toEqual(['a']);
    expect(readyFromParam(null)).toBeNull();
    for (const ready of [[], ['a'], ['a', 'b']]) expect(readyFromParam(readyToParam(ready))).toEqual(ready);
  });
});
