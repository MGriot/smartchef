// ════════════════════════════════════════════════════════════════════════
// A deleted tag stays deleted, and deleting one never waits on git.
//
// Deleted tags kept coming back: the reconcile pass force-applied a stale
// file published under an aliased id onto the live tombstone every sync,
// and auto-tagging still read tombstoned tags (through ingredient links the
// delete left behind). Tag edits also awaited gitSync's shared queue, so a
// running sync froze the Tags page. Real SQLite via node:sqlite.
// ════════════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

let db: DatabaseSync;

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {},
  SQLiteConnection: vi.fn().mockImplementation(function SQLiteConnection() {
    return {
      isConnection: async () => ({ result: false }),
      createConnection: async () => ({
        open: async () => {},
        execute: async (sql: string) => { db.exec(sql); },
        query: async (sql: string, params: unknown[] = []) => ({ values: db.prepare(sql).all(...(params as never[])) }),
        run: async (sql: string, params: unknown[] = []) => { db.prepare(sql).run(...(params as never[])); },
      }),
      retrieveConnection: async () => {
        throw new Error('not expected in this test');
      },
    };
  }),
}));

vi.mock('../lib/standalone', () => ({ getStandaloneProfile: async () => ({ name: 'Matteo' }) }));

// A git queue stuck behind a sync cycle that never finishes.
vi.mock('../lib/sync/gitSync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/sync/gitSync')>()),
  writeEntityFile: () => new Promise(() => {}),
}));

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  vi.resetModules();
});

async function seed() {
  const { query, initLocalSchema } = await import('../db/local');
  await initLocalSchema();
  await query(`INSERT INTO tags (id, name, group_name, deleted_at) VALUES ('tag-dolce', 'Dolce', 'Portata', '2026-10-20 10:00:00')`);
  await query(`INSERT INTO tags (id, name, group_name, exclude_tag_ids) VALUES ('tag-vegano', 'Vegano', 'Dieta', '["tag-uova"]')`);
  await query(`INSERT INTO tags (id, name, group_name) VALUES ('tag-uova', 'Uova', 'Contiene')`);
  return query;
}

describe('pullRepoIntoDatabase', () => {
  it('leaves a tombstone alone when HEAD only holds it under an aliased id', async () => {
    const query = await seed();
    await query(`INSERT INTO sync_alias (entity_type, foreign_id, local_id) VALUES ('tag', 'legacy-dolce', 'tag-dolce')`);
    const { pullRepoIntoDatabase } = await import('./syncReconcile.local');

    const readHead = vi.fn(async () => ({ id: 'legacy-dolce', name: 'Dolce', group_name: 'Portata', deleted_at: null, updated_at: '2026-01-01 00:00:00' }));
    await pullRepoIntoDatabase(new Map([['tag', ['tag-dolce', 'legacy-dolce']]]), readHead);

    expect(readHead).not.toHaveBeenCalled();
    const row = await query<{ deleted_at: string | null }>(`SELECT deleted_at FROM tags WHERE id = 'tag-dolce'`);
    expect(row[0].deleted_at).toBe('2026-10-20 10:00:00');
  });
});

describe('deleteTag', () => {
  it('answers without waiting for the git queue, and drops its ingredient links', async () => {
    const query = await seed();
    const [cat] = await query<{ id: string }>(`SELECT id FROM ingredient_categories LIMIT 1`);
    await query(`INSERT INTO ingredients (id, category_id, name) VALUES ('egg', $1, 'Egg')`, [cat.id]);
    await query(`INSERT INTO ingredient_tags (ingredient_id, tag_id) VALUES ('egg', 'tag-uova')`);
    const { deleteTag } = await import('./tags.local');

    // Resolves although writeEntityFile never does.
    await expect(deleteTag('tag-uova')).resolves.toEqual({ recipesUpdated: 0 });
    expect(await query(`SELECT * FROM ingredient_tags WHERE tag_id = 'tag-uova'`)).toEqual([]);
  });
});

describe('computeAutoTags', () => {
  it('never stamps a deleted tag back onto a recipe', async () => {
    const query = await seed();
    await query(`UPDATE tags SET deleted_at = now() WHERE id = 'tag-vegano'`);
    await query(`INSERT INTO recipes (id, title) VALUES ('r1', 'Insalata')`);
    const { computeAutoTags } = await import('./tags.local');
    const client = { query: async (sql: string, params?: unknown[]) => ({ rows: await query(sql, params) }) };

    expect((await computeAutoTags(client as never, 'r1')).add).toEqual([]);
  });
});

// 2026-12-21: 76 of 100 recipes said "Vegan" — the diet's exclusions named
// ids this library never had, and every save kept the old stamp.
describe('diet tags on recipes already saved', () => {
  async function stampedFrittata() {
    const query = await seed();
    const [cat] = await query<{ id: string }>(`SELECT id FROM ingredient_categories LIMIT 1`);
    await query(`INSERT INTO ingredients (id, category_id, name) VALUES ('egg', $1, 'Egg')`, [cat.id]);
    await query(`INSERT INTO recipes (id, title, tags) VALUES ('r1', 'Frittata', '["Secondo","Vegano"]')`);
    await query(`INSERT INTO recipe_ingredients (id, recipe_id, ingredient_id, sort_order) VALUES ('ri1', 'r1', 'egg', 0)`);
    const tagsOf = async () => JSON.parse((await query<{ tags: string }>(`SELECT tags FROM recipes WHERE id = 'r1'`))[0].tags);
    return { query, tagsOf };
  }

  it("lose a diet once the diet's exclusions are corrected", async () => {
    const { query, tagsOf } = await stampedFrittata();
    await query(`INSERT INTO ingredient_tags (ingredient_id, tag_id) VALUES ('egg', 'tag-uova')`);
    await query(`UPDATE tags SET exclude_tag_ids = '["legacy-uova"]' WHERE id = 'tag-vegano'`);
    const { updateTag } = await import('./tags.local');

    await updateTag('tag-vegano', { name: 'Vegano', groupName: 'Dieta', excludeTagIds: ['tag-uova'] });

    expect(await tagsOf()).toEqual(['Secondo', 'Uova']);
  });

  it('lose a diet once an ingredient is tagged with what it contains', async () => {
    const { tagsOf } = await stampedFrittata();
    const [cat] = await (await import('../db/local')).query<{ id: string }>(`SELECT id FROM ingredient_categories LIMIT 1`);
    const { updateIngredient } = await import('./ingredients.local');

    await updateIngredient('egg', { name: 'Egg', categoryId: cat.id, tagIds: ['tag-uova'] } as never);

    expect(await tagsOf()).toEqual(['Secondo', 'Uova']);
  });
});

// 2026-12-21: "Maionese piccante" was vegan — its only egg is inside the
// mayonnaise it uses as a component, and auto-tagging never looked there.
describe('diet tags through component recipes', () => {
  async function spicyMayo() {
    const query = await seed();
    const [cat] = await query<{ id: string }>(`SELECT id FROM ingredient_categories LIMIT 1`);
    await query(`INSERT INTO ingredients (id, category_id, name) VALUES ('egg', $1, 'Egg')`, [cat.id]);
    await query(`INSERT INTO ingredients (id, category_id, name) VALUES ('chili', $1, 'Chili sauce')`, [cat.id]);
    await query(`INSERT INTO recipes (id, title, tags) VALUES ('mayo', 'Maionese', '[]')`);
    await query(`INSERT INTO recipes (id, title, tags) VALUES ('spicy', 'Maionese piccante', '["Salsa","Vegano"]')`);
    await query(`INSERT INTO recipes (id, title, tags) VALUES ('burger', 'Burger di ceci', '["Vegano"]')`);
    await query(`INSERT INTO recipe_ingredients (id, recipe_id, ingredient_id, sort_order) VALUES ('m1', 'mayo', 'egg', 0)`);
    await query(`INSERT INTO recipe_ingredients (id, recipe_id, sub_recipe_id, sort_order) VALUES ('s1', 'spicy', 'mayo', 0)`);
    await query(`INSERT INTO recipe_ingredients (id, recipe_id, ingredient_id, sort_order) VALUES ('s2', 'spicy', 'chili', 1)`);
    await query(`INSERT INTO recipe_ingredients (id, recipe_id, sub_recipe_id, sort_order) VALUES ('b1', 'burger', 'spicy', 0)`);
    const tagsOf = async (id: string) => JSON.parse((await query<{ tags: string }>(`SELECT tags FROM recipes WHERE id = $1`, [id]))[0].tags);
    const client = { query: async (sql: string, params?: unknown[]) => ({ rows: await query(sql, params) }) };
    return { query, tagsOf, client, cat };
  }

  it('counts what is inside a component, however deep', async () => {
    const { query, client } = await spicyMayo();
    await query(`INSERT INTO ingredient_tags (ingredient_id, tag_id) VALUES ('egg', 'tag-uova')`);
    const { computeAutoTags } = await import('./tags.local');

    for (const id of ['spicy', 'burger']) {
      const auto = await computeAutoTags(client as never, id);
      expect(auto.add).toEqual(['Uova']);
      expect(auto.drop).toEqual(['Vegano']);
    }
  });

  it('stops on a recipe that ends up using itself', async () => {
    const { query, client } = await spicyMayo();
    await query(`INSERT INTO recipe_ingredients (id, recipe_id, sub_recipe_id, sort_order) VALUES ('m2', 'mayo', 'burger', 1)`);
    const { computeAutoTags } = await import('./tags.local');

    expect((await computeAutoTags(client as never, 'spicy')).add).toEqual(['Vegano']);
  });

  it('gives no diet when a component was deleted', async () => {
    const { query, client } = await spicyMayo();
    await query(`UPDATE recipes SET sync_status = 'deleted' WHERE id = 'mayo'`);
    const { computeAutoTags } = await import('./tags.local');

    expect((await computeAutoTags(client as never, 'spicy')).drop).toEqual(['Vegano']);
  });

  it('refreshes every recipe using the component when an ingredient changes', async () => {
    const { tagsOf, cat } = await spicyMayo();
    const { updateIngredient } = await import('./ingredients.local');

    await updateIngredient('egg', { name: 'Egg', categoryId: cat.id, tagIds: ['tag-uova'] } as never);

    expect(await tagsOf('mayo')).toEqual(['Uova']);
    expect(await tagsOf('spicy')).toEqual(['Salsa', 'Uova']);
    expect(await tagsOf('burger')).toEqual(['Uova']);
  });

  it('lists the recipes using a component, not the component itself', async () => {
    await spicyMayo();
    const { recipesUsing } = await import('./tags.local');

    expect((await recipesUsing(['mayo'])).sort()).toEqual(['burger', 'spicy']);
    expect(await recipesUsing(['burger'])).toEqual([]);
  });
});
