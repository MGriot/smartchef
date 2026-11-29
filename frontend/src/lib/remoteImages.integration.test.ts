// Linked images become stored files (lib/remoteImages.ts), against real
// SQLite: the sweep's LIKE filters and its "only if unchanged" UPDATEs are
// the part a mock would happily get wrong.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { NativeHttpRequest, NativeHttpResponse } from './nativeHttp';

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
      retrieveConnection: async () => { throw new Error('one connection, created once'); },
    };
  }),
}));

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 9]);
const HTML = new TextEncoder().encode('<!doctype html><html><body>Forbidden</body></html>');

function fakeFs() {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    async exists(p: string) { return files.has(p); },
    async readFile(p: string) { const b = files.get(p); if (!b) throw new Error('ENOENT'); return b; },
    async writeFile(p: string, d: Uint8Array) { files.set(p, d); },
    async list() { return [...files.keys()]; },
  };
}

function fakeFetch(routes: Record<string, NativeHttpResponse>) {
  const calls: NativeHttpRequest[] = [];
  const fetch = async (req: NativeHttpRequest) => {
    calls.push(req);
    return routes[req.url] ?? { statusCode: 404, headers: {}, body: new Uint8Array() };
  };
  return { fetch, calls };
}

const ok = (body: Uint8Array): NativeHttpResponse => ({ statusCode: 200, headers: {}, body });

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  vi.resetModules();
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  });
});

async function seed() {
  const { query, initLocalSchema } = await import('../db/local');
  await initLocalSchema();
  await query(`INSERT INTO recipes (id, title, cover_image_url) VALUES ('r1', 'Ragù', 'https://cdn.example.com/ragu.jpg')`);
  await query(`INSERT INTO recipes (id, title, cover_image_url) VALUES ('r2', 'Pesto', 'images/already.jpg')`);
  await query(`INSERT INTO recipes (id, title, cover_image_url) VALUES ('r3', 'Blocked', 'https://blocked.example.com/x.jpg')`);
  await query(`INSERT INTO recipe_steps (id, recipe_id, step_number, description, image_url) VALUES ('s1', 'r2', 1, 'Mix', 'https://cdn.example.com/ragu.jpg')`);
  await query(`INSERT INTO tools (id, name, image_urls) VALUES ('t1', 'Whisk', $1)`, [['images/keep.png', 'https://cdn.example.com/whisk.png']]);
  return query;
}

describe('sniffImageExt', () => {
  it('recognises real image bytes and turns away an HTML page', async () => {
    const { sniffImageExt } = await import('./remoteImages');
    expect(sniffImageExt(JPEG)).toBe('jpg');
    expect(sniffImageExt(PNG)).toBe('png');
    expect(sniffImageExt(HTML)).toBeNull();
  });
});

describe('localizeRemoteImages', () => {
  it('stores linked images, rewrites their columns and re-syncs the owners', async () => {
    const query = await seed();
    const { localizeRemoteImages } = await import('./remoteImages');
    const fs = fakeFs();
    const { fetch, calls } = fakeFetch({
      'https://cdn.example.com/ragu.jpg': ok(JPEG),
      'https://cdn.example.com/whisk.png': ok(PNG),
      'https://blocked.example.com/x.jpg': { statusCode: 200, headers: {}, body: HTML },
    });
    const resynced: string[] = [];
    const result = await localizeRemoteImages({ fetch, fs, resync: async (k, id) => { resynced.push(`${k}:${id}`); } });

    expect(result).toEqual({ downloaded: 2, failed: 1, skipped: 0 });
    // The same link on a cover and a step is fetched once.
    expect(calls.filter((c) => c.url === 'https://cdn.example.com/ragu.jpg')).toHaveLength(1);
    expect(calls[0].headers.Referer).toBe('https://cdn.example.com/');

    const r1 = (await query<{ cover_image_url: string }>(`SELECT cover_image_url FROM recipes WHERE id='r1'`))[0];
    expect(r1.cover_image_url).toMatch(/^images\/[0-9a-f]{64}\.jpg$/);
    expect(fs.files.get(r1.cover_image_url)).toEqual(JPEG);
    const s1 = (await query<{ image_url: string }>(`SELECT image_url FROM recipe_steps WHERE id='s1'`))[0];
    expect(s1.image_url).toBe(r1.cover_image_url);
    // A link that answered with a web page keeps its original value.
    const r3 = (await query<{ cover_image_url: string }>(`SELECT cover_image_url FROM recipes WHERE id='r3'`))[0];
    expect(r3.cover_image_url).toBe('https://blocked.example.com/x.jpg');

    const t1 = (await query<{ image_urls: string }>(`SELECT image_urls FROM tools WHERE id='t1'`))[0];
    const urls = JSON.parse(t1.image_urls);
    expect(urls[0]).toBe('images/keep.png');
    expect(urls[1]).toMatch(/^images\/[0-9a-f]{64}\.png$/);

    expect(resynced.sort()).toEqual(['recipe:r1', 'recipe:r2', 'tool:t1']);
  });

  it('leaves a failed link alone until the retry window passes', async () => {
    await seed();
    const { localizeRemoteImages } = await import('./remoteImages');
    const { fetch, calls } = fakeFetch({});
    let now = 1_000_000;
    const deps = { fetch, fs: fakeFs(), now: () => now, resync: async () => {} };

    await localizeRemoteImages(deps);
    const firstCalls = calls.length;
    expect(firstCalls).toBe(3);

    const again = await localizeRemoteImages(deps);
    expect(calls.length).toBe(firstCalls);
    expect(again.skipped).toBe(3);

    now += 4 * 24 * 60 * 60 * 1000;
    await localizeRemoteImages(deps);
    expect(calls.length).toBe(firstCalls * 2);
  });

  it('never overwrites an edit made while the download was in flight', async () => {
    const query = await seed();
    const { localizeRemoteImages } = await import('./remoteImages');
    const fetch = async (req: NativeHttpRequest) => {
      if (req.url.includes('ragu')) await query(`UPDATE recipes SET cover_image_url='https://new.example.com/n.jpg' WHERE id='r1'`);
      return ok(JPEG);
    };
    await localizeRemoteImages({ fetch, fs: fakeFs(), resync: async () => {} });
    const r1 = (await query<{ cover_image_url: string }>(`SELECT cover_image_url FROM recipes WHERE id='r1'`))[0];
    expect(r1.cover_image_url).toBe('https://new.example.com/n.jpg');
  });
});
