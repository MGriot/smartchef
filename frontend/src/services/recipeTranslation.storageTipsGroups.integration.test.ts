// ════════════════════════════════════════════════════════════════════════
// Translating a recipe's storage, tips and ingredient group headers, on a
// real SQLite: the AI translation is stored, the recipe page reads it back
// for that language, an editor save that sends the page's own translations
// keeps it, and the recipe's sync file carries it. The provider is stubbed.
// ════════════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

let db: DatabaseSync;
const providerCalls: Array<{ content: string; systemPrompt: string }> = [];
let providerAnswer: (content: string) => string = () => '{}';

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {},
  SQLiteConnection: vi.fn().mockImplementation(function SQLiteConnection() {
    return {
      isConnection: async () => ({ result: false }),
      createConnection: async () => ({
        open: async () => {},
        execute: async (sql: string, transaction = true) => {
          if (!transaction) { db.exec(sql); return; }
          db.exec('BEGIN');
          try { db.exec(sql); db.exec('COMMIT'); } catch (err) { db.exec('ROLLBACK'); throw err; }
        },
        query: async (sql: string, params: unknown[] = []) => ({ values: db.prepare(sql).all(...(params as never[])) }),
        run: async (sql: string, params: unknown[] = []) => { db.prepare(sql).run(...(params as never[])); },
      }),
      retrieveConnection: async () => { throw new Error('one connection only'); },
    };
  }),
}));

vi.mock('../lib/standalone', () => ({ getStandaloneProfile: async () => ({ name: 'Matteo' }) }));
vi.mock('../lib/sync/gitSync', () => ({ writeEntityFile: async () => {}, logIfSlow: () => {} }));
vi.mock('./llmParser.local', () => ({
  callConfiguredProvider: async (content: string, systemPrompt: string) => {
    providerCalls.push({ content, systemPrompt });
    return providerAnswer(content);
  },
  parseJsonObject: (raw: string) => JSON.parse(raw.match(/\{[\s\S]*\}/)![0]),
}));

beforeEach(async () => {
  db = new DatabaseSync(':memory:');
  providerCalls.length = 0;
  vi.resetModules();
  await (await import('../db/local')).initLocalSchema();
});

async function seedRecipe() {
  const { query } = await import('../db/local');
  const { createRecipe } = await import('./recipes.local');
  await query("INSERT INTO ingredient_categories (id, name, sort_order) VALUES ('c', 'Veg', 0)");
  await query("INSERT INTO ingredients (id, category_id, name) VALUES ('oil', 'c', 'Olive Oil')");
  await query("INSERT INTO ingredients (id, category_id, name) VALUES ('vin', 'c', 'Vinegar')");
  await query("INSERT INTO ingredients (id, category_id, name) VALUES ('let', 'c', 'Lettuce')");
  return createRecipe({
    title: 'Insalata', description: 'Fresca', servings: 2,
    storageInstructions: 'In frigo per un giorno', tips: 'Condire solo prima di servire',
    ingredients: [
      { sortOrder: 0, ingredientId: 'oil', groupName: 'Per il condimento' },
      { sortOrder: 1, ingredientId: 'vin', groupName: 'Per il condimento' },
      { sortOrder: 2, ingredientId: 'let' },
    ],
    steps: [{ stepNumber: 1, description: 'Mescola' }],
  } as never, 'Matteo');
}

async function route(path: string, method: string, body?: unknown) {
  const { dispatchLocal } = await import('./localRouter');
  return dispatchLocal(path, { method, body: body === undefined ? undefined : JSON.stringify(body) } as RequestInit) as Promise<any>;
}

describe('translating storage, tips and group headers', () => {
  it('sends each field once and shows the translation for that language', async () => {
    const { id } = await seedRecipe();
    providerAnswer = (content) => {
      const sent = JSON.parse(content);
      return JSON.stringify({
        title: 'Salad', description: 'Fresh',
        storageInstructions: 'In the fridge for a day', tips: 'Dress it just before serving',
        steps: sent.steps.map((s: { id: string }) => ({ id: s.id, title: null, description: 'Toss', notes: null })),
        ingredientNotes: [],
        ingredientGroups: [{ id: 'g1', name: 'For the dressing' }],
      });
    };

    expect((await route(`/api/recipes/${id}/translate/en`, 'POST')).status).toBe(200);
    const sent = JSON.parse(providerCalls[0].content);
    expect(sent.storageInstructions).toBe('In frigo per un giorno');
    expect(sent.tips).toBe('Condire solo prima di servire');
    // The header repeats on two rows but is translated once.
    expect(sent.ingredientGroups).toEqual([{ id: 'g1', name: 'Per il condimento' }]);

    const { getRecipe } = await import('./recipes.local');
    const recipe: any = await getRecipe(id, 'en');
    expect(recipe.translated_storage_instructions).toBe('In the fridge for a day');
    expect(recipe.translated_tips).toBe('Dress it just before serving');
    expect(recipe.ingredients.map((i: any) => i.translatedGroupName)).toEqual(['For the dressing', 'For the dressing', null]);
    // The original language is untouched.
    const original: any = await getRecipe(id);
    expect(original.storage_instructions).toBe('In frigo per un giorno');
    expect(original.ingredients[0].groupName).toBe('Per il condimento');
  });

  it('an invented tip is not kept for a recipe that has none', async () => {
    const { createRecipe } = await import('./recipes.local');
    const { id } = await createRecipe({ title: 'Pane', servings: 1, steps: [{ stepNumber: 1, description: 'Cuoci' }] } as never, 'Matteo');
    providerAnswer = () => JSON.stringify({ title: 'Bread', description: null, storageInstructions: 'Conservare al fresco', tips: 'Farina buona', steps: [], ingredientNotes: [], ingredientGroups: [] });
    expect((await route(`/api/recipes/${id}/translate/en`, 'POST')).status).toBe(200);
    const recipe: any = await (await import('./recipes.local')).getRecipe(id, 'en');
    expect(recipe.translated_storage_instructions).toBeNull();
    expect(recipe.translated_tips).toBeNull();
  });

  it('an editor save that sends the page its translations back keeps all three', async () => {
    const { id } = await seedRecipe();
    providerAnswer = () => JSON.stringify({
      title: 'Salad', description: null, storageInstructions: 'In the fridge', tips: 'Dress late',
      steps: [], ingredientNotes: [], ingredientGroups: [{ id: 'g1', name: 'For the dressing' }],
    });
    await route(`/api/recipes/${id}/translate/en`, 'POST');

    const { getRecipe, updateRecipe } = await import('./recipes.local');
    const page: any = await getRecipe(id);
    await updateRecipe(id, {
      title: page.title, servings: page.servings,
      storageInstructions: page.storage_instructions, tips: page.tips,
      translations: page.translations,
      ingredients: page.ingredients.map((i: any) => ({
        sortOrder: i.sortOrder, ingredientId: i.ingredientId, groupName: i.groupName, translations: i.translations,
      })),
      steps: page.steps.map((s: any) => ({ stepNumber: s.stepNumber, description: s.description, translations: s.translations })),
    } as never);

    const after: any = await getRecipe(id, 'en');
    expect(after.translated_storage_instructions).toBe('In the fridge');
    expect(after.translated_tips).toBe('Dress late');
    expect(after.ingredients[1].translatedGroupName).toBe('For the dressing');
  });

  it('the sync file carries them, and a recipe without them keeps its old shape', async () => {
    const { id } = await seedRecipe();
    const { buildRecipeEntity } = await import('./recipes.local');
    const { query } = await import('../db/local');
    await query("INSERT INTO recipe_translations (id, recipe_id, language_code, title) VALUES ('t1', $1, 'en', 'Salad')", [id]);
    const plain: any = await buildRecipeEntity(id);
    // No new keys on an entry that has nothing in them: unchanged files.
    expect(plain.translations).toEqual([{ lang: 'en', title: 'Salad', description: null }]);
    expect(plain.ingredients[0].translations).toEqual([]);

    await query("UPDATE recipe_translations SET tips = 'Dress late' WHERE id = 't1'");
    const rowId = (db.prepare('SELECT id FROM recipe_ingredients WHERE sort_order = 0').get() as { id: string }).id;
    await query("INSERT INTO recipe_ingredient_translations (id, recipe_ingredient_id, language_code, group_name) VALUES ('r1', $1, 'en', 'For the dressing')", [rowId]);
    const full: any = await buildRecipeEntity(id);
    expect(full.translations).toEqual([{ lang: 'en', title: 'Salad', description: null, tips: 'Dress late' }]);
    expect(full.ingredients[0].translations).toEqual([{ lang: 'en', notes: null, group_name: 'For the dressing' }]);

    // Written back on another device, exactly as received.
    const { writeTranslations, writeRecipeIngredientTranslations } = await import('./syncExtras.local');
    await writeTranslations('recipe', id, full.translations);
    await writeRecipeIngredientTranslations(rowId, full.ingredients[0].translations);
    const again: any = await buildRecipeEntity(id);
    expect(again.translations).toEqual(full.translations);
    expect(again.ingredients[0].translations).toEqual(full.ingredients[0].translations);
  });
});
