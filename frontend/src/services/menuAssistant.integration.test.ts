// ════════════════════════════════════════════════════════════════════════
// The menu assistant and the step-time estimates end to end through the
// router, on real SQLite, with only the provider's HTTP answer made up.
// ════════════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

let db: DatabaseSync;
let answer: (body: any) => unknown;
let requests: any[];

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
    };
  }),
}));
vi.mock('../lib/standalone', () => ({ getStandaloneProfile: async () => ({ name: 'Matteo' }) }));
vi.mock('../lib/llmSettings', async (original) => ({
  ...(await original<typeof import('../lib/llmSettings')>()),
  getLlmSettings: async () => ({ provider: 'gemini', ollamaUrl: null, keys: { gemini: 'k' }, models: { gemini: 'gemini-test' } }),
}));
vi.mock('../lib/nativeHttp', () => ({
  nativeHttpPostJson: async (_url: string, _h: unknown, body: any) => {
    requests.push(body);
    const reply = answer(body);
    const text = typeof reply === 'string' ? reply : JSON.stringify(reply);
    return { statusCode: 200, text: '', json: { candidates: [{ content: { parts: [{ text }] } }] } };
  },
}));

beforeEach(() => { db = new DatabaseSync(':memory:'); requests = []; vi.resetModules(); });

async function setup() {
  await (await import('../db/local')).initLocalSchema();
  const { createRecipe } = await import('./recipes.local');
  const ids: string[] = [];
  for (const title of ['Arrosto', 'Lasagne', 'Tiramisù']) {
    ids.push((await createRecipe({
      title, servings: 4, ingredients: [],
      steps: [{ stepNumber: 1, description: `Prepara ${title}`, toolIds: [] }, { stepNumber: 2, description: 'Cuoci', durationMin: 30, toolIds: [] }],
    } as never, 'Matteo')).id);
  }
  const { dispatchLocal } = await import('./localRouter');
  const post = async (path: string, body: unknown, method = 'POST') =>
    (await dispatchLocal(`/api/menus${path}`, { method, body: JSON.stringify(body) }))!;
  const menuOf = async (id: string) => (await dispatchLocal(`/api/menus/${id}`))!.data as any;
  return { ids, post, menuOf };
}

const dinner = (dishes: unknown[], extra = {}) => ({
  reply: 'Fatto.', menu: { kind: 'event', name: 'Cena', date: '2026-12-31', guests: 6, mealType: 'dinner', serveAt: { dinner: '20:30' }, courses: [{ id: null, name: 'Primi', dishes }], ...extra },
});

describe('menu assistant', () => {
  it('makes a menu, saves it only on apply, and undo removes it', async () => {
    const { ids, post, menuOf } = await setup();
    const opened = (await post('/assistant', { menuId: null, lang: 'it' })).data as any;
    answer = () => dinner([{ recipe: 'R2' }, { recipe: 'R77' }]);
    const view = (await post('/assistant/chat', { sessionId: opened.sessionId, message: 'cena per sei' })).data as any;
    expect(view.unknown).toEqual(['R77']);
    expect(view.recipeTitles[ids[1]]).toBe('Lasagne');
    expect(db.prepare('SELECT COUNT(*) n FROM menus').get()).toMatchObject({ n: 0 });

    const { menuId } = (await post('/assistant/apply', { sessionId: opened.sessionId })).data as any;
    const menu = await menuOf(menuId);
    expect(menu).toMatchObject({ name: 'Cena', guests: 6, meal_type: 'dinner', prep_settings: { serve: { dinner: '20:30' }, courseGapMin: 15 } });
    expect(menu.items).toMatchObject([{ recipeId: ids[1], servings: 6, courseId: menu.courses[0].id }]);

    expect(await post('/assistant/undo', { sessionId: opened.sessionId })).toMatchObject({ status: 200, data: { menuId: null } });
    expect(await menuOf(menuId)).toBeUndefined();
  });

  it('changes a menu keeping the dishes that stay, and undo puts it back exactly', async () => {
    const { ids, post, menuOf } = await setup();
    const { id } = (await post('', { name: 'Cena', weekStart: '2026-12-31', kind: 'event', guests: 4, courses: [{ id: 'first', name: 'Primi' }] })).data as any;
    for (const recipeId of [ids[0], ids[2]]) await post(`/${id}/items`, { recipeId, courseId: 'first', servings: 4, readyRecipeIds: ['brodo'] });
    const before = await menuOf(id);
    const { sessionId } = (await post('/assistant', { menuId: id, lang: 'it' })).data as any;
    answer = () => dinner([{ ref: 'D1', recipe: 'R1', servings: 4 }, { ref: null, recipe: 'R2', servings: 4 }]);
    await post('/assistant/chat', { sessionId, message: 'lasagne al posto del dolce' });
    await post('/assistant/apply', { sessionId });
    const after = await menuOf(id);
    expect(after.items.map((i: any) => i.recipeId)).toEqual([ids[0], ids[1]]);
    expect(after.items[0].id).toBe(before.items[0].id);
    // The answer stays with the dish that stays, and is not guessed for the new one.
    expect(after.items.map((i: any) => i.readyRecipeIds)).toEqual([['brodo'], null]);

    await post('/assistant/undo', { sessionId });
    const { updated_at: _a, ...restored } = await menuOf(id);
    const { updated_at: _b, ...original } = before;
    expect(restored).toEqual(original);
  });

  it('does not overwrite a menu edited while the conversation went on', async () => {
    const { ids, post, menuOf } = await setup();
    const { id } = (await post('', { name: 'Cena', weekStart: '2026-12-31', kind: 'event', courses: [{ id: 'first', name: 'Primi' }] })).data as any;
    const { sessionId } = (await post('/assistant', { menuId: id })).data as any;
    answer = () => dinner([{ recipe: 'R2' }]);
    await post('/assistant/chat', { sessionId, message: 'aggiungi un primo' });
    await post(`/${id}/items`, { recipeId: ids[0], courseId: 'first' });
    expect((await post('/assistant/apply', { sessionId })).status).toBe(409);
    expect((await menuOf(id)).items).toHaveLength(1);
  });

  it('keeps the draft when the answer is cut off', async () => {
    const { post } = await setup();
    const { sessionId } = (await post('/assistant', { menuId: null })).data as any;
    answer = () => JSON.stringify(dinner([{ recipe: 'R2' }])).slice(0, -20);
    expect((await post('/assistant/chat', { sessionId, message: 'cena' })).status).toBe(502);
    expect((await post('/assistant/apply', { sessionId })).status).toBe(502);
  });

  it('sends a recording in the same request and shows what was heard', async () => {
    const { post } = await setup();
    const { sessionId } = (await post('/assistant', { menuId: null })).data as any;
    answer = () => ({ ...dinner([{ recipe: 'R1' }]), heard: 'una cena per sei' });
    const view = (await post('/assistant/chat', { sessionId, message: '', audio: { mimeType: 'audio/wav', data: 'UklGRg==' } })).data as any;
    expect(requests).toHaveLength(1);
    expect(requests[0].contents.at(-1).parts[0]).toEqual({ inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } });
    expect(view.messages[0]).toEqual({ role: 'user', text: 'una cena per sei' });
  });
});

describe('step times', () => {
  it('estimates in one call, and saves only over a missing duration', async () => {
    const { post } = await setup();
    const steps = db.prepare('SELECT id, duration_min FROM recipe_steps ORDER BY rowid').all() as Array<{ id: string; duration_min: number | null }>;
    answer = () => ({ minutes: { 1: 12, 2: -5 } });
    const res = (await post('/step-times', { steps: steps.slice(0, 2).map((s) => ({ id: s.id, recipe: 'x', servings: 4, text: 'Taglia' })) })).data as any;
    expect(requests).toHaveLength(1);
    expect(res.times).toEqual({ [steps[0].id]: 12 });
    expect((await post('/step-times/save', { times: { [steps[0].id]: 12, [steps[1].id]: 99 } })).data).toEqual({ saved: 1 });
    const now = db.prepare('SELECT duration_min FROM recipe_steps ORDER BY rowid LIMIT 2').all() as Array<{ duration_min: number }>;
    expect(now.map((r) => r.duration_min)).toEqual([12, 30]);
  });
});
