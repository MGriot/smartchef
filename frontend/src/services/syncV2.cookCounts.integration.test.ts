// ════════════════════════════════════════════════════════════════════════
// "Times cooked" on sync v2, end to end: two devices on real SQLite.
//
// Until v1.20.11 cook-log entries reached the other devices and the count
// did not: times_cooked was recorded as a field but never written into the
// receiver's row, whose next save then published its own stale 0 as the
// newest value. On 2026-12-20 a PC showed three recipes cooked on the phone
// as never cooked, beside their cook-log entries.
// ════════════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { createMemoryStore } from '../lib/changeLog/store';

interface Device { name: string; db: DatabaseSync; prefs: Map<string, string> }
let current: Device;

// Every device turn loads the app's modules again.
vi.setConfig({ testTimeout: 30_000 });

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
let bookStore: ReturnType<typeof createMemoryStore>;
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
  const recipes = await import('./recipes.local');
  const conflicts = await import('./conflicts.local');
  const books = await import('./sharedCookbooks.local');
  books.setCookbookStoreFactory(async () => bookStore);
  const { publishRowsAhead } = await import('../lib/sync/syncV2Runner');
  const sync = async () => {
    await publishRowsAhead(); // what syncNowV2() does first
    const report = await v2.syncOnceV2(store, { device: device.name, policy: 'ask' });
    expect(report.failed).toEqual([]);
    return report;
  };
  const syncBook = async () => {
    const [book] = await books.listCookbooks();
    const report = await books.syncCookbook(book, { device: device.name, policy: 'ask' });
    expect(report.failed).toEqual([]);
    return report;
  };
  const cooked = async (id: string) => (await db.queryOne<{ n: number }>(`SELECT times_cooked AS n FROM recipes WHERE id = $1`, [id]))?.n;
  const logged = async (id: string) => (await db.query(`SELECT id FROM cook_log WHERE recipe_id = $1`, [id])).length;
  return { db, log, recipes, conflicts, books, sync, syncBook, cooked, logged };
}

/** Lets the fire-and-forget saves (syncRecipeInBackground) finish. */
const settle = () => new Promise((r) => setTimeout(r, 150));

const dish = (id: string, title: string) => ({ id, title, servings: 4, steps: [{ stepNumber: 1, description: `${title}.`, toolIds: [] }] }) as never;

/** Recipes made on A, both devices holding them. */
async function onBothDevices(...ids: string[]) {
  let m = await on(A);
  for (const id of ids) await m.recipes.createRecipe(dish(id, `Ricetta ${id}`), null);
  await settle();
  await m.sync();
  m = await on(B);
  await m.sync();
}

beforeEach(() => {
  store = createMemoryStore();
  bookStore = createMemoryStore();
  A = newDevice('A');
  B = newDevice('B');
});

describe('times cooked on sync v2', () => {
  it('reaches the other device with the cook log entry', async () => {
    await onBothDevices('focaccia');
    let m = await on(A);
    expect(await m.recipes.logCooked('focaccia', 'Matteo')).toEqual({ timesCooked: 1 });
    await m.sync();

    m = await on(B);
    await m.sync();
    expect(await m.logged('focaccia')).toBe(1);
    expect(await m.cooked('focaccia')).toBe(1);
  });

  it('a later save on the receiving device publishes no stale count of its own', async () => {
    await onBothDevices('focaccia');
    let m = await on(A);
    await m.recipes.logCooked('focaccia', 'Matteo');
    await m.recipes.updateRecipe('focaccia', dish('focaccia', 'Focaccia'));
    await settle();
    await m.sync();

    m = await on(B);
    await m.sync();
    await m.recipes.updateRecipe('focaccia', dish('focaccia', 'Focaccia alta'));
    await settle();
    const published = (await m.log.buildSegment('B')).changes.filter((c) => c.entityId === 'focaccia');
    expect(published.map((c) => [c.path, c.value])).toEqual([['title', 'Focaccia alta'], ['steps', expect.anything()]]);
    await m.sync();
    expect(await m.cooked('focaccia')).toBe(1);

    m = await on(A);
    await m.sync();
    expect(await m.cooked('focaccia')).toBe(1);
  });

  it('two devices cooking the same recipe at the same time count as two', async () => {
    await onBothDevices('focaccia');
    let m = await on(A);
    await m.recipes.logCooked('focaccia', 'Matteo');
    m = await on(B);
    await m.recipes.logCooked('focaccia', 'Anna');

    for (const device of [A, B, A]) {
      m = await on(device);
      expect((await m.sync()).conflicts).toBe(0);
    }
    expect(await m.cooked('focaccia')).toBe(2);
    m = await on(B);
    expect(await m.cooked('focaccia')).toBe(2);
    // And the next one goes on from there.
    expect(await m.recipes.logCooked('focaccia', 'Anna')).toEqual({ timesCooked: 3 });
  });

  it('a device that starts from a snapshot has the count', async () => {
    await onBothDevices('focaccia');
    let m = await on(A);
    await m.recipes.logCooked('focaccia', 'Matteo');
    await m.recipes.logCooked('focaccia', 'Matteo');
    const snapshot = await m.log.buildSnapshot('A');
    m = await on(newDevice('C'));
    expect((await m.log.applySnapshot(snapshot, { device: 'C', policy: 'ask' })).failed).toEqual([]);
    expect(await m.cooked('focaccia')).toBe(2);
  });

  it('a device still on v1.20.11 neither changes the count nor raises a conflict about it', async () => {
    await onBothDevices('focaccia');
    const m = await on(A);
    await m.recipes.logCooked('focaccia', 'Matteo');
    // What A itself recorded before it was updated, and the old device's
    // own count, made without having seen it.
    await m.db.query(`INSERT INTO field_state (scope, entity_type, entity_id, path, value, hlc, device, seq) VALUES ('', 'recipe', 'focaccia', 'times_cooked', '1', '000000000000001:00000:A', 'A', 999)`);
    const { HlcClock } = await import('../lib/changeLog/hlc');
    const hlc = new HlcClock('old', null).tick();
    const report = await m.log.applySegment(
      { device: 'old', seen: {}, changes: [{ seq: 1, hlc, entityType: 'recipe', entityId: 'focaccia', path: 'times_cooked', value: 0 }] },
      { device: 'A', policy: 'ask' },
    );
    expect(report).toMatchObject({ conflicts: 0, failed: [] });
    expect(await m.conflicts.listPendingConflicts()).toEqual([]);
    expect(await m.cooked('focaccia')).toBe(1);
  });
});

/** Turns a device's library back into one v1.20.11 left, with the counts
 *  its recipes rows held then. The next on() upgrades it. */
function asLeftByOldVersion(device: Device, counts: Record<string, number>) {
  device.db.exec('ALTER TABLE recipes DROP COLUMN unlogged_cooks');
  for (const [id, n] of Object.entries(counts)) device.db.prepare('UPDATE recipes SET times_cooked = ? WHERE id = ?').run(n, id);
}

describe('counts from before v1.20.12', () => {
  it('a count that never arrived is right as soon as the library is opened', async () => {
    await onBothDevices('focaccia', 'mirto');
    let m = await on(A);
    await m.recipes.logCooked('focaccia', 'Matteo');
    await m.sync();
    m = await on(B);
    await m.sync();
    asLeftByOldVersion(B, { focaccia: 0, mirto: 0 });

    m = await on(B);
    expect([await m.cooked('focaccia'), await m.cooked('mirto')]).toEqual([1, 0]);
  });

  it('cooks without a log entry are kept, reach the other device, and add up with new ones', async () => {
    await onBothDevices('pane');
    // B: three cooks with no entry and one with. A: two, both with one.
    let m = await on(B);
    await m.recipes.logCooked('pane', 'Anna');
    await m.sync();
    m = await on(A);
    await m.recipes.logCooked('pane', 'Matteo');
    await m.recipes.logCooked('pane', 'Matteo');
    await m.sync();
    m = await on(B);
    await m.sync();
    asLeftByOldVersion(A, { pane: 2 });
    asLeftByOldVersion(B, { pane: 4 });

    m = await on(B);
    expect(await m.cooked('pane')).toBe(6);
    await m.sync();
    expect((await m.sync()).pushedChanges).toBe(0); // told once
    m = await on(A);
    expect(await m.cooked('pane')).toBe(3);
    await m.recipes.logCooked('pane', 'Matteo'); // before B's three arrive
    await m.sync();
    expect(await m.cooked('pane')).toBe(7);
    m = await on(B);
    await m.sync();
    expect(await m.cooked('pane')).toBe(7);
  });

  it('unlogged cooks that arrived while this device was still on the old version are not lost', async () => {
    await onBothDevices('pane');
    let m = await on(B);
    await m.db.query(`UPDATE recipes SET unlogged_cooks = 3 WHERE id = 'pane'`);
    await m.sync();
    m = await on(A);
    await m.recipes.logCooked('pane', 'Matteo');
    await m.sync();
    // The old version keeps a field it does not know in the log only.
    asLeftByOldVersion(A, { pane: 1 });

    m = await on(A);
    expect(await m.cooked('pane')).toBe(4);
  });

  it('a library whose device id changed does not count its own cooks twice', async () => {
    await onBothDevices('pizza');
    let m = await on(B);
    await m.recipes.logCooked('pizza', 'Anna');
    await m.sync();
    // The app's settings were lost: same library, new device id, and the
    // old id's log comes back from the store as another device's.
    B = { ...B, name: 'B-again', prefs: new Map([['smartchef.sync.deviceId', 'B-again']]) };
    m = await on(B);
    await m.sync();
    asLeftByOldVersion(B, { pizza: 1 });

    m = await on(B);
    expect(await m.cooked('pizza')).toBe(1);
  });
});

describe('times cooked of merged recipes', () => {
  for (const how of ['mergeRecipes', 'mergeRecipesUnified'] as const) {
    it(`${how} adds the counts together, the same on both devices`, async () => {
      await onBothDevices('kept', 'copy');
      let m = await on(A);
      await m.recipes.logCooked('kept', 'Matteo');
      await m.recipes.logCooked('copy', 'Matteo');
      await m.db.query(`UPDATE recipes SET unlogged_cooks = 2 WHERE id = 'copy'`);
      await m.sync();
      m = await on(B);
      await m.recipes.logCooked('copy', 'Anna');
      await m.sync();
      expect([await m.cooked('kept'), await m.cooked('copy')]).toEqual([1, 4]);

      m = await on(A);
      await m.sync();
      if (how === 'mergeRecipes') await m.recipes.mergeRecipes('copy', 'kept');
      else await m.recipes.mergeRecipesUnified('kept', ['copy'], dish('kept', 'Una sola'));
      await settle();
      expect(await m.cooked('kept')).toBe(5);
      await m.sync();
      m = await on(B);
      await m.sync();
      expect(await m.cooked('kept')).toBe(5);
      expect(await m.logged('kept')).toBe(3);
    });
  }
});

describe('times cooked of a recipe in a shared cookbook', () => {
  it('reaches the library’s other devices with its cook log, and no other member', async () => {
    // Another library shares a recipe; this one's devices are A and B.
    const M = newDevice('M');
    let m = await on(M);
    const book = await m.books.createCookbook('Famiglia', { kind: 'webdav', url: 'https://dav.example/x', username: 'u', password: 'p' }, false);
    await m.recipes.createRecipe(dish('focaccia', 'Focaccia'), null);
    await settle();
    await m.books.addRecipesToCookbook(book.id, ['focaccia']);
    await m.syncBook();
    const joined = await m.books.listCookbooks();

    m = await on(A);
    await m.books.joinCookbooks(joined);
    await m.syncBook();
    await m.recipes.logCooked('focaccia', 'Matteo');
    await m.recipes.logCooked('focaccia', 'Matteo');
    await m.db.query(`UPDATE recipes SET unlogged_cooks = 1 WHERE id = 'focaccia'`);
    await m.recipes.syncRecipe('focaccia');
    await m.sync();
    await m.syncBook();

    // B's library names the cooks before the cookbook brings their recipe.
    m = await on(B);
    await m.books.joinCookbooks(joined);
    await m.sync();
    expect(await m.cooked('focaccia')).toBeUndefined();
    await m.syncBook();
    expect(await m.cooked('focaccia')).toBe(3);
    expect(await m.logged('focaccia')).toBe(2);
    await m.recipes.logCooked('focaccia', 'Anna');
    await m.sync();
    await m.syncBook();
    m = await on(A);
    await m.sync();
    expect(await m.cooked('focaccia')).toBe(4);

    m = await on(M);
    await m.syncBook();
    expect(await m.db.queryOne(`SELECT times_cooked, unlogged_cooks FROM recipes WHERE id = 'focaccia'`)).toEqual({ times_cooked: 0, unlogged_cooks: null });
  });
});
