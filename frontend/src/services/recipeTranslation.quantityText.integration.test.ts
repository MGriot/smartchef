// ════════════════════════════════════════════════════════════════════════
// Translating an amount written in words ("q.b.") on a real SQLite: the AI
// is sent each wording once, the translation is stored on every row that
// uses it, the recipe page reads it back for that language, an editor save
// keeps it, and the sync file carries it only when set. Provider stubbed.
// ════════════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

let db: DatabaseSync;
const providerCalls: Array<{ content: string }> = [];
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

vi.mock('../lib/standalone', () => ({ getStandaloneProfile: async () => ({ name: 'Cuoco' }) }));
vi.mock('../lib/sync/gitSync', () => ({ writeEntityFile: async () => {}, logIfSlow: () => {} }));
vi.mock('./llmParser.local', () => ({
  callConfiguredProvider: async (content: string) => {
    providerCalls.push({ content });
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
  await query("INSERT INTO ingredient_categories (id, name, sort_order) VALUES ('c', 'Spezie', 0)");
  await query("INSERT INTO ingredients (id, category_id, name) VALUES ('salt', 'c', 'Salt')");
  await query("INSERT INTO ingredients (id, category_id, name) VALUES ('pep', 'c', 'Pepper')");
  await query("INSERT INTO ingredients (id, category_id, name) VALUES ('oil', 'c', 'Olive Oil')");
  return createRecipe({
    title: 'Insalata', servings: 2,
    ingredients: [
      { sortOrder: 0, ingredientId: 'salt', quantityText: 'q.b.' },
      { sortOrder: 1, ingredientId: 'pep', quantityText: 'q.b.' },
      { sortOrder: 2, ingredientId: 'oil', quantity: 2 },
    ],
    steps: [{ stepNumber: 1, description: 'Mescola' }],
  } as never, 'Cuoco');
}

async function route(path: string, method: string) {
  const { dispatchLocal } = await import('./localRouter');
  return dispatchLocal(path, { method } as RequestInit) as Promise<any>;
}

const answer = (content: string) => {
  const sent = JSON.parse(content);
  return JSON.stringify({
    title: 'Salad', description: null,
    steps: sent.steps.map((s: { id: string }) => ({ id: s.id, title: null, description: 'Toss', notes: null })),
    ingredientNotes: [], ingredientGroups: [],
    quantityTexts: [{ id: 'q1', text: 'to taste' }],
  });
};

describe('translating amounts written in words', () => {
  it('sends each wording once and shows it on every row in that language', async () => {
    const { id } = await seedRecipe();
    providerAnswer = answer;
    expect((await route(`/api/recipes/${id}/translate/en`, 'POST')).status).toBe(200);
    expect(JSON.parse(providerCalls[0].content).quantityTexts).toEqual([{ id: 'q1', text: 'q.b.' }]);

    const { getRecipe } = await import('./recipes.local');
    const recipe: any = await getRecipe(id, 'en');
    expect(recipe.ingredients.map((i: any) => i.translatedQuantityText)).toEqual(['to taste', 'to taste', null]);
    expect((await getRecipe(id) as any).ingredients[0].quantityText).toBe('q.b.');
  });

  it('an editor save that sends the translations back keeps it', async () => {
    const { id } = await seedRecipe();
    providerAnswer = answer;
    await route(`/api/recipes/${id}/translate/en`, 'POST');
    const { getRecipe, updateRecipe } = await import('./recipes.local');
    const page: any = await getRecipe(id);
    expect(page.ingredients[0].translations).toEqual([{ lang: 'en', notes: null, quantityText: 'to taste' }]);
    await updateRecipe(id, {
      title: page.title, servings: page.servings, translations: page.translations,
      ingredients: page.ingredients.map((i: any) => ({
        sortOrder: i.sortOrder, ingredientId: i.ingredientId, quantity: i.quantity ?? undefined,
        quantityText: i.quantityText ?? undefined, translations: i.translations,
      })),
      steps: page.steps.map((s: any) => ({ stepNumber: s.stepNumber, description: s.description, translations: s.translations })),
    } as never);
    expect((await getRecipe(id, 'en') as any).ingredients[1].translatedQuantityText).toBe('to taste');
  });

  it('the sync file carries it only when set', async () => {
    const { id } = await seedRecipe();
    const { buildRecipeEntity } = await import('./recipes.local');
    const { query } = await import('../db/local');
    const rowId = (db.prepare('SELECT id FROM recipe_ingredients WHERE sort_order = 0').get() as { id: string }).id;
    await query("INSERT INTO recipe_ingredient_translations (id, recipe_ingredient_id, language_code, notes) VALUES ('r1', $1, 'en', 'fine')", [rowId]);
    expect((await buildRecipeEntity(id) as any).ingredients[0].translations).toEqual([{ lang: 'en', notes: 'fine' }]);

    await query("UPDATE recipe_ingredient_translations SET quantity_text = 'to taste' WHERE id = 'r1'");
    const full: any = await buildRecipeEntity(id);
    expect(full.ingredients[0].translations).toEqual([{ lang: 'en', notes: 'fine', quantity_text: 'to taste' }]);
    const { writeRecipeIngredientTranslations } = await import('./syncExtras.local');
    await writeRecipeIngredientTranslations(rowId, full.ingredients[0].translations);
    expect((await buildRecipeEntity(id) as any).ingredients[0].translations).toEqual(full.ingredients[0].translations);
  });
});
