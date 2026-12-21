import { describe, it, expect, vi } from 'vitest';

vi.mock('../db/local', () => ({ query: vi.fn(), queryOne: vi.fn(), chunk: vi.fn(), inPlaceholders: vi.fn(), withTransaction: vi.fn() }));
vi.mock('./syncExtras.local', () => ({ freshPortableId: vi.fn(), portableTagId: vi.fn() }));

import { applyAutoTags, computeAutoTags } from './tags.local';
import type { LocalClient } from '../db/local';

interface Row { id: string; name: string; group_name: string; exclude_tag_ids: string; deleted_at?: string | null }

const catalog: Row[] = [
  { id: 'veg', name: 'Vegetariano', group_name: 'Dieta', exclude_tag_ids: '["meat"]' },
  { id: 'meat', name: 'Carne', group_name: 'Contiene', exclude_tag_ids: '[]' },
  { id: 'gluten', name: 'Glutine', group_name: 'Contiene', exclude_tag_ids: '[]' },
  { id: 'comfort', name: 'Comfort food', group_name: 'Altro', exclude_tag_ids: '[]' },
  { id: 'primo', name: 'Primo', group_name: 'Portata', exclude_tag_ids: '[]' },
];

/** `presentIds` are the tags on the recipe's ingredients. The real query
 *  only returns live tags there; the catalog query returns every row.
 *  `components` are the recipes it uses, with their row counts. */
function clientWith(presentIds: string[], rows: Row[] = catalog, ingredientRows = 3,
  components: Array<{ id: string; n: number; live: number }> = []): LocalClient {
  return {
    query: async (sql: string) => sql.includes('AS live')
      ? { rows: [{ id: 'r1', n: ingredientRows, live: 1 }, ...components] }
      : sql.includes('FROM recipe_ingredients')
        ? { rows: rows.filter(t => presentIds.includes(t.id) && !t.deleted_at).map(t => ({ id: t.id, name: t.name })) }
        : { rows },
  } as unknown as LocalClient;
}

describe('computeAutoTags', () => {
  it('passes on what an ingredient contains, and the diets that still fit', async () => {
    expect((await computeAutoTags(clientWith(['gluten']), 'r1')).add.sort()).toEqual(['Glutine', 'Vegetariano']);
    expect((await computeAutoTags(clientWith(['meat']), 'r1')).add).toEqual(['Carne']);
  });

  it('never passes on dish tags left on an ingredient', async () => {
    expect((await computeAutoTags(clientWith(['comfort', 'primo', 'gluten']), 'r1')).add.sort()).toEqual(['Glutine', 'Vegetariano']);
  });

  it('drops a diet the recipe contradicts, so an older stamp goes too', async () => {
    expect((await computeAutoTags(clientWith(['meat']), 'r1')).drop).toEqual(['Vegetariano']);
    expect((await computeAutoTags(clientWith(['gluten']), 'r1')).drop).toEqual([]);
  });

  it('does not pass on a diet left on an ingredient: avocado is vegan, the dish may not be', async () => {
    const auto = await computeAutoTags(clientWith(['veg', 'meat']), 'r1');
    expect(auto.add).toEqual(['Carne']);
    expect(auto.drop).toEqual(['Vegetariano']);
  });

  // 2026-12-21: Vegan and Vegetarian excluded the ids another device gave
  // Meat, Fish… before tags moved to portable ids. Nothing ever matched
  // them, so 76 of 100 recipes, wild boar stew included, were vegan.
  it('never stamps a diet whose exclusions name ids this library never had', async () => {
    const rows = catalog.map(t => t.id === 'veg' ? { ...t, exclude_tag_ids: '["meat","11e1806a-04f6-473c-b977-1d70d83f6092"]' } : t);
    const auto = await computeAutoTags(clientWith(['gluten'], rows), 'r1');
    expect(auto.add).toEqual(['Glutine']);
    expect(auto.drop).toEqual(['Vegetariano']);
  });

  // Six recipes lost their whole ingredient list before 2026-11-30; with nothing
  // to rule a diet out, wild boar stew stayed vegan.
  it('gives no diet to a recipe without ingredients, and takes back an old one', async () => {
    const auto = await computeAutoTags(clientWith([], catalog, 0), 'r1');
    expect(auto.add).toEqual([]);
    expect(auto.drop).toEqual(['Vegetariano']);
  });

  // A sauce made from another recipe can only be checked if that one can.
  it('gives no diet when a component recipe has no list or is gone', async () => {
    for (const component of [{ id: 'mayo', n: 0, live: 1 }, { id: 'mayo', n: 4, live: 0 }]) {
      const auto = await computeAutoTags(clientWith(['gluten'], catalog, 3, [component]), 'r1');
      expect(auto.add).toEqual(['Glutine']);
      expect(auto.drop).toEqual(['Vegetariano']);
    }
    expect((await computeAutoTags(clientWith(['gluten'], catalog, 3, [{ id: 'mayo', n: 4, live: 1 }]), 'r1')).add.sort())
      .toEqual(['Glutine', 'Vegetariano']);
  });

  it('stops checking an exclusion whose tag was deleted', async () => {
    const rows = [
      ...catalog.map(t => t.id === 'veg' ? { ...t, exclude_tag_ids: '["meat","fish"]' } : t),
      { id: 'fish', name: 'Pesce', group_name: 'Contiene', exclude_tag_ids: '[]', deleted_at: '2026-12-01 10:00:00' },
    ];
    expect((await computeAutoTags(clientWith(['gluten', 'fish'], rows), 'r1')).add.sort()).toEqual(['Glutine', 'Vegetariano']);
  });
});

describe('applyAutoTags', () => {
  it("keeps the author's tags, removes contradicted diets in any case, appends the rest", () => {
    expect(applyAutoTags(['Primo', 'vegetariano', 'Inverno'], { add: ['Carne'], drop: ['Vegetariano'] }))
      .toEqual(['Primo', 'Inverno', 'Carne']);
    expect(applyAutoTags(['Primo', 'Glutine'], { add: ['Glutine', 'Vegetariano'], drop: [] }))
      .toEqual(['Primo', 'Glutine', 'Vegetariano']);
  });
});
