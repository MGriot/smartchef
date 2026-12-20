// ════════════════════════════════════════════════════════════════════════
// A save the change log failed to record (sync v2).
//
// Merging two recipes saves both at once: the copy's deletion in the
// background, the kept recipe after it. Both recordings took the next log
// number from the same MAX(seq), the second INSERT broke the primary key,
// and the row was marked as published anyway. On 2026-12-20 that left a
// merged-away French onion soup deleted on the PC and alive on every other
// device, with nothing that would ever send the deletion again.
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

async function on(device: Device) {
  current = device;
  vi.resetModules();
  const db = await import('../db/local');
  await db.initLocalSchema();
  const settings = await import('../lib/sync/syncSettings');
  await settings.setSyncEngine('v2');
  const log = await import('./changeLog.local');
  await log.setChangeLogEnabled(true);
  const recipes = await import('./recipes.local');
  const v2 = await import('./syncV2.local');
  const { publishRowsAhead } = await import('../lib/sync/syncV2Runner');
  const sync = async () => {
    await publishRowsAhead(); // what syncNowV2() does first
    return v2.syncOnceV2(store, { device: device.name, policy: 'ask' });
  };
  const status = async (id: string) => (await db.queryOne<{ sync_status: string }>(`SELECT sync_status FROM recipes WHERE id = $1`, [id]))?.sync_status;
  const recorded = async (id: string) => (await log.listFieldState('recipe', id)).get('sync_status')?.value;
  return { db, log, recipes, sync, status, recorded };
}

/** Lets the fire-and-forget saves (syncRecipeInBackground) finish. */
const settle = () => new Promise((r) => setTimeout(r, 150));

const soup = (id: string, title: string) => ({
  id, title, servings: 4, steps: Array.from({ length: 4 }, (_, i) => ({ stepNumber: i + 1, description: `${title} ${i}`, toolIds: [] })),
}) as never;

/** Two copies of one dish on both devices, everything published. */
async function twoSoupsEverywhere(A: Device, B: Device) {
  let m = await on(A);
  await m.recipes.createRecipe(soup('kept', 'French Onion Soup'), null);
  await m.recipes.createRecipe(soup('copy', 'Our Favorite French Onion Soup'), null);
  await settle();
  await m.sync();
  m = await on(B);
  expect((await m.sync()).failed).toEqual([]);
  expect(await m.db.query(`SELECT id, sync_status FROM recipes ORDER BY id`)).toEqual([{ id: 'copy', sync_status: 'local' }, { id: 'kept', sync_status: 'local' }]);
}

let A: Device;
let B: Device;
let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  store = createMemoryStore();
  A = newDevice('A');
  B = newDevice('B');
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('a change the log could not record', () => {
  it('records saves that overlap, each with its own number', async () => {
    const m = await on(A);
    const save = (id: string) => m.log.recordEntityChange('recipe', id, { title: `Recipe ${id}`, servings: 4, tips: 'Tip' }, 'A');
    await Promise.all(['r1', 'r2', 'r3'].map(save));
    const { changes } = await m.log.buildSegment('A');
    expect(changes.map((c) => c.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(new Set(changes.map((c) => c.hlc)).size).toBe(9);
  });

  it('merging two recipes deletes the copy on the other device too', async () => {
    await twoSoupsEverywhere(A, B);
    let m = await on(A);
    await m.recipes.mergeRecipesUnified('kept', ['copy'], soup('kept', 'French Onion Soup with Gruyère'));
    await settle();
    expect(errors.mock.calls).toEqual([]);
    expect(await m.recorded('copy')).toBe('deleted');
    await m.sync();

    m = await on(B);
    expect((await m.sync()).failed).toEqual([]);
    expect(await m.status('copy')).toBe('deleted');
  });

  it('a deletion straight after an edit is what stays recorded', async () => {
    const m = await on(A);
    await m.recipes.createRecipe(soup('r1', 'Zuppa'), null);
    await settle();
    await m.recipes.updateRecipe('r1', soup('r1', 'Zuppa di cipolle'));
    await m.recipes.deleteRecipe('r1');
    await settle();
    expect(await m.recorded('r1')).toBe('deleted');
  });

  it('is tried again on the next sync when recording failed', async () => {
    await twoSoupsEverywhere(A, B);
    let m = await on(A);
    // The disk is full, say, at the moment of the save.
    A.db.exec(`CREATE TRIGGER no_room BEFORE INSERT ON change_log BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
    await m.recipes.deleteRecipe('copy');
    await settle();
    expect(errors).toHaveBeenCalled();
    A.db.exec('DROP TRIGGER no_room');
    await m.sync();

    m = await on(B);
    await m.sync();
    expect(await m.status('copy')).toBe('deleted');
  });

  it('sends a deletion an older version lost, though the row is marked as published', async () => {
    await twoSoupsEverywhere(A, B);
    // As v1.20.10 left it: deleted here, sync_index up to date, the log not told.
    const later = new Date(Date.now() + 5000).toISOString().slice(0, 19).replace('T', ' ');
    A.db.prepare(`UPDATE recipes SET sync_status = 'deleted', updated_at = ? WHERE id = 'copy'`).run(later);
    A.db.prepare(`UPDATE sync_index SET updated_at = ? WHERE entity_type = 'recipe' AND entity_id = 'copy'`).run(later);
    let m = await on(A);
    const first = await m.sync();
    expect(first.pushedChanges).toBe(1);
    expect((await m.sync()).pushedChanges).toBe(0);

    m = await on(B);
    await m.sync();
    expect(await m.status('copy')).toBe('deleted');
  });

  it('does not delete again what another device has since restored', async () => {
    await twoSoupsEverywhere(A, B);
    A.db.exec(`UPDATE recipes SET sync_status = 'deleted', updated_at = '2026-01-01 10:00:00' WHERE id = 'copy'`);
    A.db.exec(`UPDATE sync_index SET updated_at = '2026-01-01 10:00:00' WHERE entity_type = 'recipe' AND entity_id = 'copy'`);
    const m = await on(A);
    expect((await m.sync()).pushedChanges).toBe(0);
  });
});
