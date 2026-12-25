// ════════════════════════════════════════════════════════════════════════
// The planner, shopping lists, pantry, collections and cook log on sync v2
// (v1.20), end to end: two devices on real SQLite, saving through the real
// services, syncing through one shared store. Before v1.20 every one of
// these stayed on the device it was made on.
// ════════════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { createMemoryStore } from '../lib/changeLog/store';

interface Device { name: string; db: DatabaseSync; prefs: Map<string, string> }
let current: Device;

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {},
  SQLiteConnection: vi.fn().mockImplementation(function SQLiteConnection() {
    return {
      isConnection: async () => ({ result: false }),
      createConnection: async () => ({
        open: async () => {},
        execute: async (sql: string, transaction = true) => {
          if (!transaction) { current.db.exec(sql); return; }
          current.db.exec('BEGIN');
          try { current.db.exec(sql); current.db.exec('COMMIT'); } catch (err) { current.db.exec('ROLLBACK'); throw err; }
        },
        query: async (sql: string, params: unknown[] = []) => ({ values: current.db.prepare(sql).all(...(params as never[])) }),
        run: async (sql: string, params: unknown[] = []) => { current.db.prepare(sql).run(...(params as never[])); },
      }),
      retrieveConnection: async () => { throw new Error('one connection per device turn'); },
    };
  }),
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: async ({ key }: { key: string }) => ({ value: current.prefs.get(key) ?? null }),
    set: async ({ key, value }: { key: string; value: string }) => { current.prefs.set(key, value); },
    remove: async ({ key }: { key: string }) => { current.prefs.delete(key); },
  },
}));

// v2 mode must never reach the Hidden Clone's filesystem.
vi.mock('../lib/gitfs', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/gitfs')>();
  const refuse = async () => { throw new Error('git filesystem touched in v2 mode'); };
  return { ...real, gitfs: { promises: new Proxy({}, { get: () => refuse }) } };
});

const newDevice = (name: string): Device => ({ name, db: new DatabaseSync(':memory:'), prefs: new Map([['smartchef.sync.deviceId', name]]) });
let store: ReturnType<typeof createMemoryStore>;
let A: Device;
let B: Device;

async function on(device: Device) {
  current = device;
  vi.resetModules();
  const db = await import('../db/local');
  await db.initLocalSchema();
  const settings = await import('../lib/sync/syncSettings');
  await settings.setSyncEngine('v2');
  const log = await import('./changeLog.local');
  await log.setChangeLogEnabled(true);
  const v2 = await import('./syncV2.local');
  const sync = async () => {
    // What syncNowV2() does first: rows never published are recorded.
    const { publishRowsAheadOfRepo } = await import('./syncReconcile.local');
    await publishRowsAheadOfRepo();
    const report = await v2.syncOnceV2(store, { device: device.name, policy: 'ask' });
    expect(report.failed).toEqual([]);
    return report;
  };
  return {
    db, log, sync,
    menus: await import('./menus.local'),
    shopping: await import('./shopping.local'),
    pantry: await import('./pantry.local'),
    collections: await import('./collections.local'),
    recipes: await import('./recipes.local'),
  };
}

/** Waits for fire-and-forget background saves (syncRecipeInBackground). */
async function until(check: () => Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out waiting for a background save');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A recipe with one ingredient, saved through the real service and
 *  recorded before returning. */
async function seedRecipe(m: Awaited<ReturnType<typeof on>>) {
  await m.db.query(
    `INSERT INTO ingredients (id, category_id, name, image_urls, sync_status) VALUES ('ing-tomato', (SELECT id FROM ingredient_categories LIMIT 1), 'Tomato', '[]', 'local')`,
  );
  const gram = await m.db.queryOne<{ id: string }>("SELECT id FROM units WHERE symbol='g'");
  const { id } = await m.recipes.createRecipe({
    id: 'recipe-bruschetta', title: 'Bruschetta', servings: 4,
    ingredients: [{ sortOrder: 0, ingredientId: 'ing-tomato', quantity: 100, unitId: gram!.id, isOptional: false }],
    steps: [{ stepNumber: 1, description: 'Tostare il pane.', toolIds: [] }],
  } as never, 'Matteo');
  await until(async () => (await m.log.buildSegment(current.name)).changes.some((c) => c.entityType === 'recipe' && c.entityId === id));
  return id;
}

beforeEach(() => {
  store = createMemoryStore();
  A = newDevice('A');
  B = newDevice('B');
});

describe('planning data on sync v2', () => {
  it('carries what is ready already, and changing it back, without a conflict', async () => {
    let m = await on(A);
    const recipeId = await seedRecipe(m);
    const menu = await m.menus.createMenu({ name: 'Cena', weekStart: '2026-12-14' });
    const item = (await m.menus.addMenuItem(menu.id, { recipeId, servings: 2 }))!;
    const ready = async () => (await m.menus.getMenu(menu.id))!.items[0].readyRecipeIds;
    await m.sync();

    m = await on(B);
    await m.sync();
    expect(await ready()).toBeNull();
    await m.menus.updateMenuItem(menu.id, item.id, { readyRecipeIds: ['sugo'] });
    await m.sync();

    m = await on(A);
    await m.sync();
    expect(await ready()).toEqual(['sugo']);
    await m.menus.updateMenuItem(menu.id, item.id, { readyRecipeIds: [] });
    await m.sync();

    m = await on(B);
    await m.sync();
    expect(await ready()).toEqual([]);
    expect(await m.db.query('SELECT * FROM sync_conflicts')).toEqual([]);
  });

  it('carries a menu, a shopping list, the pantry, a collection and the cook log to the other device', async () => {
    let m = await on(A);
    const recipeId = await seedRecipe(m);
    const menu = await m.menus.createMenu({ name: 'Settimana', weekStart: '2026-12-14' });
    await m.menus.addMenuItem(menu.id, { recipeId, dayOfWeek: 2, mealType: 'dinner', servings: 2 });
    const list = await m.shopping.generateShoppingList([{ recipeId, servings: 4 }], 'Spesa', menu.id);
    await m.pantry.putPantryItem({ ingredientId: 'ing-tomato', quantity: 500 });
    const collection = await m.collections.createCollection({ name: 'Antipasti' });
    await m.collections.addRecipeToCollection(collection.id, recipeId);
    await m.recipes.logCooked(recipeId, 'Matteo');
    await m.sync();

    m = await on(B);
    await m.sync();
    const planned = await m.menus.getMenu(menu.id);
    expect(planned).toMatchObject({ name: 'Settimana', week_start: '2026-12-14' });
    expect(planned!.items).toMatchObject([{ recipeId, recipe_title: 'Bruschetta', dayOfWeek: 2, servings: 2 }]);
    const shopping = await m.shopping.loadShoppingList(list.id);
    expect(shopping).not.toBeNull();
    expect(JSON.stringify(shopping)).toContain('ing-tomato');
    expect((await m.pantry.listPantry()).map((p) => [p.ingredient_id, p.quantity])).toEqual([['ing-tomato', 500]]);
    const got = await m.collections.getCollection(collection.id);
    expect((got!.recipes as Array<{ id: string }>).map((r) => r.id)).toEqual([recipeId]);
    expect((await m.collections.listCookLog()).map((e) => e.recipeId)).toEqual([recipeId]);
  });

  it('carries the serving times of a menu to the other device', async () => {
    let m = await on(A);
    const menu = await m.menus.createMenu({ name: 'Cena', weekStart: '2026-12-31', kind: 'event' });
    await m.menus.updateMenu(menu.id, { prepSettings: { serve: { dinner: '20:30' }, courseGapMin: 20 } });
    await m.sync();
    m = await on(B);
    await m.sync();
    expect((await m.menus.getMenu(menu.id))!.prep_settings).toEqual({ serve: { dinner: '20:30' }, courseGapMin: 20 });
    await m.menus.updateMenu(menu.id, { prepSettings: { serve: { dinner: '21:00' }, courseGapMin: 0 } });
    await m.sync();
    m = await on(A);
    await m.sync();
    expect((await m.menus.getMenu(menu.id))!.prep_settings).toEqual({ serve: { dinner: '21:00' }, courseGapMin: 0 });
  });

  it('keeps dishes added to the same menu on both devices, and a tick made on the phone', async () => {
    let m = await on(A);
    const recipeId = await seedRecipe(m);
    const menu = await m.menus.createMenu({ name: 'Settimana', weekStart: '2026-12-14' });
    const list = await m.shopping.generateShoppingList([{ recipeId, servings: 4 }], 'Spesa');
    await m.sync();
    m = await on(B);
    await m.sync();

    // Offline on both: a different dish each, and B ticks the item.
    await m.menus.addMenuItem(menu.id, { recipeId, dayOfWeek: 1, servings: 2 });
    const item = (await m.shopping.loadShoppingList(list.id))!.items[0] as { id: string };
    await m.shopping.setItemChecked(list.id, item.id, true);
    m = await on(A);
    await m.menus.addMenuItem(menu.id, { recipeId, dayOfWeek: 5, servings: 6 });

    await m.sync();
    m = await on(B); await m.sync();
    m = await on(A); await m.sync();
    const daysA = (await m.menus.getMenu(menu.id))!.items.map((i) => i.dayOfWeek).sort();
    const checkedA = ((await m.shopping.loadShoppingList(list.id))!.items[0] as { isChecked?: boolean; is_checked?: number });
    m = await on(B);
    const daysB = (await m.menus.getMenu(menu.id))!.items.map((i) => i.dayOfWeek).sort();
    expect(daysA).toEqual([1, 5]);
    expect(daysB).toEqual([1, 5]);
    expect(Boolean(checkedA.isChecked ?? checkedA.is_checked)).toBe(true);
  });

  it('shows who took an item, and settles two people taking the same one without asking', async () => {
    let m = await on(A);
    const recipeId = await seedRecipe(m);
    const list = await m.shopping.generateShoppingList([{ recipeId, servings: 4 }], 'Spesa');
    const itemId = list.items[0].id;
    const taken = async () => {
      const { isChecked, checkedBy, checkedAt } = (await m.shopping.loadShoppingList(list.id))!.items[0];
      return { isChecked, checkedBy, at: typeof checkedAt };
    };
    await m.sync();
    m = await on(B);
    await m.sync();
    await m.shopping.setItemChecked(list.id, itemId, true, 'Luca');
    m = await on(A);
    // Neither has heard of the other's tick yet.
    await new Promise((r) => setTimeout(r, 5));
    await m.shopping.setItemChecked(list.id, itemId, true, 'Matteo');
    await m.sync();
    m = await on(B);
    expect((await m.sync()).conflicts).toBe(0);
    expect(await taken()).toEqual({ isChecked: true, checkedBy: 'Matteo', at: 'string' });
    m = await on(A);
    expect((await m.sync()).conflicts).toBe(0);
    expect(await taken()).toEqual({ isChecked: true, checkedBy: 'Matteo', at: 'string' });

    // Put back: nobody has it any more, on either device.
    await m.shopping.setItemChecked(list.id, itemId, false, 'Matteo');
    await m.sync();
    m = await on(B);
    await m.sync();
    expect(await taken()).toEqual({ isChecked: false, checkedBy: undefined, at: 'undefined' });
  });

  it('keeps a tick made while the other person\'s are being written', async () => {
    let m = await on(A);
    const recipeId = await seedRecipe(m);
    const list = await m.shopping.generateShoppingList([{ recipeId, servings: 4 }], 'Spesa');
    const mine = list.items[0].id;
    await m.db.query(`INSERT INTO shopping_list_items (id, shopping_list_id, ingredient_id) VALUES ('second', $1, 'ing-salt')`, [list.id]);
    await m.shopping.syncShoppingList(list.id);
    await m.sync();
    m = await on(B);
    await m.sync();
    await m.shopping.setItemChecked(list.id, 'second', true, 'Luca');
    await m.sync();

    for (let ticksLater = 0; ticksLater < 60; ticksLater += 6) {
      m = await on(A);
      const syncing = m.sync();
      for (let i = 0; i < ticksLater; i++) await Promise.resolve();
      expect(await m.shopping.setItemChecked(list.id, mine, true, 'Matteo')).toBe(true);
      await syncing;
      const items = (await m.shopping.loadShoppingList(list.id))!.items;
      expect(items.map((i) => i.checkedBy).sort()).toEqual(['Luca', 'Matteo']);
      await m.shopping.setItemChecked(list.id, mine, false);
      m = await on(B);
      await m.shopping.setItemChecked(list.id, 'second', false);
      await m.shopping.setItemChecked(list.id, 'second', true, 'Luca');
      await m.sync();
    }
  });

  it('a deletion reaches the other device', async () => {
    let m = await on(A);
    const recipeId = await seedRecipe(m);
    const menu = await m.menus.createMenu({ name: 'Da buttare', weekStart: '2026-12-14' });
    const list = await m.shopping.generateShoppingList([{ recipeId, servings: 4 }], 'Spesa');
    const stocked = await m.pantry.putPantryItem({ ingredientId: 'ing-tomato', quantity: 1 });
    await m.sync();
    m = await on(B);
    await m.sync();
    expect(await m.menus.getMenu(menu.id)).not.toBeNull();

    m = await on(A);
    await m.menus.deleteMenu(menu.id);
    await m.shopping.deleteShoppingList(list.id);
    await m.pantry.deletePantryItem(stocked.id);
    await m.sync();
    m = await on(B);
    await m.sync();
    expect(await m.menus.getMenu(menu.id)).toBeNull();
    expect((await m.menus.listMenus()).map((x) => x.id)).not.toContain(menu.id);
    expect(await m.shopping.loadShoppingList(list.id)).toBeNull();
    expect(await m.pantry.listPantry()).toEqual([]);

    // Stocking it again brings the row back on both.
    await m.pantry.putPantryItem({ ingredientId: 'ing-tomato', quantity: 3 });
    await m.sync();
    m = await on(A);
    await m.sync();
    expect((await m.pantry.listPantry()).map((p) => p.quantity)).toEqual([3]);
  });

  it('the same ingredient stocked on both devices before either synced is one pantry row', async () => {
    let m = await on(A);
    await m.pantry.putPantryItem({ ingredientId: 'ing-flour', quantity: 1000 });
    await m.sync();
    m = await on(B);
    await m.pantry.putPantryItem({ ingredientId: 'ing-flour', quantity: 250 });
    await m.sync();
    expect((await m.pantry.listPantry()).filter((p) => p.ingredient_id === 'ing-flour')).toHaveLength(1);
    m = await on(A);
    await m.sync();
    expect((await m.pantry.listPantry()).filter((p) => p.ingredient_id === 'ing-flour')).toHaveLength(1);
  });

  it('publishes planning a device already had before it joined sync', async () => {
    let m = await on(A);
    const recipeId = await seedRecipe(m);
    // Written straight into the tables, as before v1.20: never recorded.
    await m.db.query(`INSERT INTO menus (id, name, week_start) VALUES ('old-menu', 'Vecchio', '2026-11-30')`);
    await m.db.query(
      `INSERT INTO menu_items (id, menu_id, recipe_id, day_of_week) VALUES ('old-item', 'old-menu', $1, 3)`, [recipeId],
    );
    await m.db.query(`INSERT INTO pantry_items (id, ingredient_id, quantity) VALUES ('random-id', 'ing-salt', 1)`);
    await m.sync();

    m = await on(B);
    await m.sync();
    expect((await m.menus.getMenu('old-menu'))!.items.map((i) => i.id)).toEqual(['old-item']);
    expect((await m.pantry.listPantry()).map((p) => p.ingredient_id)).toContain('ing-salt');
  });
});
