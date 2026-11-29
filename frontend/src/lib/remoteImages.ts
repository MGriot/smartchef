// ════════════════════════════════════════════════════════════════════════
// SmartChef — Linked images become stored images (standalone mode)
//
// A pasted image link is only as good as the device asking for it. The same
// https URL can load on Windows and stay blank on Android: hotlink
// protection that wants a Referer, a site that blocks the WebView's user
// agent, a CDN link that expires, an http:// URL Android refuses outright,
// or a device that is simply offline in the kitchen. Image sync can't help,
// because a link isn't a file — there is nothing to copy.
//
// So every http(s) image reference is downloaded once, through the native
// HTTP bridge (no CORS, a real browser User-Agent — lib/nativeHttp.ts), into
// the content-addressed store (lib/localImages.ts), and the column is
// rewritten to the stored path. From then on it is an ordinary image file
// that imageSync.ts replicates to every device.
//
// Never destructive: a link that can't be downloaded stays exactly as it
// was (it may well still display wherever it did before), and is retried
// later rather than on every launch.
// ════════════════════════════════════════════════════════════════════════

import { query } from '../db/local';
import { nativeHttpRequest, type NativeHttpRequest, type NativeHttpResponse } from './nativeHttp';
import { storeImage, type ImageFs } from './localImages';

/** Largest image worth keeping — anything bigger is almost certainly not a
 *  photo meant for a recipe card, and would bloat every device's store. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** How long a link that failed to download is left alone before trying again. */
const RETRY_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
const FAILURES_KEY = 'smartchef.remoteImageFailures';

const IMAGE_HEADERS: Record<string, string> = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
};

export function isRemoteImageUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\/\S+$/i.test(value.trim());
}

/** The image format the bytes themselves claim, or null if they are not a
 *  recognisable image (an HTML error page served with status 200, say). */
export function sniffImageExt(bytes: Uint8Array): string | null {
  const b = bytes;
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
    if (brand.startsWith('avi')) return 'avif';
    if (brand.startsWith('hei') || brand.startsWith('mif')) return 'heic';
  }
  if (b[0] === 0x42 && b[1] === 0x4d) return 'bmp';
  const head = new TextDecoder('utf-8').decode(b.subarray(0, Math.min(b.length, 512))).trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'svg';
  return null;
}

export type ImageFetcher = (req: NativeHttpRequest) => Promise<NativeHttpResponse>;

/** Downloads one image link into the local store. Returns the stored
 *  relative path, or throws with the reason it could not. */
export async function downloadRemoteImage(url: string, deps: { fetch?: ImageFetcher; fs?: ImageFs } = {}): Promise<string> {
  const target = new URL(url.trim());
  const res = await (deps.fetch ?? nativeHttpRequest)({
    url: target.toString(),
    method: 'GET',
    // Hotlink protection usually only wants to see a Referer from its own site.
    headers: { ...IMAGE_HEADERS, Referer: `${target.origin}/` },
    timeoutMs: 30_000,
  });
  if (res.statusCode >= 400) throw new Error(`HTTP ${res.statusCode}`);
  if (res.body.length === 0) throw new Error('empty response');
  if (res.body.length > MAX_IMAGE_BYTES) throw new Error(`too large (${res.body.length} bytes)`);
  const ext = sniffImageExt(res.body);
  if (!ext) throw new Error('response is not an image');
  return storeImage(res.body, ext, deps.fs);
}

// ── Failure memory ────────────────────────────────────────────────────

function readFailures(): Record<string, number> {
  try {
    const raw = localStorage.getItem(FAILURES_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeFailures(map: Record<string, number>): void {
  try {
    localStorage.setItem(FAILURES_KEY, JSON.stringify(map));
  } catch {
    /* at worst a dead link is retried sooner */
  }
}

// ── The sweep ─────────────────────────────────────────────────────────

export interface LocalizeResult {
  downloaded: number;
  failed: number;
  skipped: number;
}

export interface LocalizeDeps {
  fetch?: ImageFetcher;
  fs?: ImageFs;
  now?: () => number;
  /** Re-publishes an entity to sync after its image column changed. */
  resync?: (kind: 'recipe' | 'ingredient' | 'tool' | 'technique', id: string) => Promise<void>;
}

async function defaultResync(kind: 'recipe' | 'ingredient' | 'tool' | 'technique', id: string): Promise<void> {
  if (kind === 'recipe') {
    const { syncRecipe } = await import('../services/recipes.local');
    return syncRecipe(id);
  }
  if (kind === 'technique') {
    const { syncTechnique } = await import('../services/techniques.local');
    return syncTechnique(id);
  }
  const { syncIngredient, syncTool } = await import('../services/ingredients.local');
  return kind === 'tool' ? syncTool(id) : syncIngredient(id);
}

function parseUrlArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** Downloads every http(s) image reference in the library and points its
 *  column at the stored copy. Each row is rewritten only if it still holds
 *  the value that was downloaded, so an edit made meanwhile always wins. */
export async function localizeRemoteImages(deps: LocalizeDeps = {}): Promise<LocalizeResult> {
  const now = deps.now ?? Date.now;
  const resync = deps.resync ?? defaultResync;
  const result: LocalizeResult = { downloaded: 0, failed: 0, skipped: 0 };
  const failures = readFailures();
  // One download per distinct link, however many rows share it.
  const resolved = new Map<string, string | null>();

  const localize = async (url: string): Promise<string | null> => {
    const key = url.trim();
    if (resolved.has(key)) return resolved.get(key)!;
    const failedAt = failures[key];
    if (failedAt && now() - failedAt < RETRY_AFTER_MS) {
      result.skipped++;
      resolved.set(key, null);
      return null;
    }
    try {
      const path = await downloadRemoteImage(key, deps);
      delete failures[key];
      resolved.set(key, path);
      result.downloaded++;
      return path;
    } catch (err) {
      console.warn(`SmartChef: could not download linked image ${key}:`, err);
      failures[key] = now();
      resolved.set(key, null);
      result.failed++;
      return null;
    }
  };

  const toResync = new Set<string>();

  // Single-reference columns.
  const singles: Array<{ table: string; column: string; kind: 'recipe'; owner: string }> = [
    { table: 'recipes', column: 'cover_image_url', kind: 'recipe', owner: 'id' },
    { table: 'recipe_steps', column: 'image_url', kind: 'recipe', owner: 'recipe_id' },
  ];
  for (const { table, column, kind, owner } of singles) {
    const rows = await query<{ id: string; owner: string; value: string }>(
      `SELECT id, ${owner} AS owner, ${column} AS value FROM ${table} WHERE ${column} LIKE 'http%'`
    );
    for (const row of rows) {
      if (!isRemoteImageUrl(row.value)) continue;
      const path = await localize(row.value);
      if (!path) continue;
      await query(`UPDATE ${table} SET ${column} = $1 WHERE id = $2 AND ${column} = $3`, [path, row.id, row.value]);
      toResync.add(`${kind}:${row.owner}`);
    }
  }

  // JSON-array columns on the library catalogs.
  const arrays: Array<{ table: string; kind: 'ingredient' | 'tool' | 'technique' }> = [
    { table: 'ingredients', kind: 'ingredient' },
    { table: 'tools', kind: 'tool' },
    { table: 'techniques', kind: 'technique' },
  ];
  for (const { table, kind } of arrays) {
    const rows = await query<{ id: string; value: unknown }>(
      `SELECT id, image_urls AS value FROM ${table} WHERE image_urls LIKE '%http%'`
    );
    for (const row of rows) {
      const urls = parseUrlArray(row.value);
      let changed = false;
      const next: string[] = [];
      for (const url of urls) {
        const path = isRemoteImageUrl(url) ? await localize(url) : null;
        if (path) changed = true;
        next.push(path ?? url);
      }
      if (!changed) continue;
      const original = typeof row.value === 'string' ? row.value : JSON.stringify(row.value);
      await query(`UPDATE ${table} SET image_urls = $1 WHERE id = $2 AND image_urls = $3`, [JSON.stringify(next), row.id, original]);
      toResync.add(`${kind}:${row.id}`);
    }
  }

  writeFailures(failures);

  for (const entry of toResync) {
    const [kind, id] = entry.split(':') as ['recipe' | 'ingredient' | 'tool' | 'technique', string];
    try {
      await resync(kind, id);
    } catch (err) {
      console.error(`SmartChef: could not re-sync ${kind} ${id} after storing its images:`, err);
    }
  }

  return result;
}

// ── Scheduling ────────────────────────────────────────────────────────

let running: Promise<void> | null = null;
let rerun = false;
let timer: ReturnType<typeof setTimeout> | null = null;

async function runOnce(): Promise<void> {
  try {
    const { downloaded, failed } = await localizeRemoteImages();
    if (downloaded > 0 || failed > 0) {
      console.info(`SmartChef: stored ${downloaded} linked image(s) locally` + (failed ? `, ${failed} could not be downloaded` : ''));
    }
  } catch (err) {
    console.error('SmartChef: linked-image download failed:', err);
  }
}

/** Starts a sweep now (or right after the one in progress). Never throws. */
export function localizeRemoteImagesSoon(delayMs = 1500): void {
  // Service integration tests save recipes with link images all the time; a
  // real download firing behind them would be network I/O in the suite.
  if (import.meta.env?.MODE === 'test') return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    if (running) {
      rerun = true;
      return;
    }
    running = (async () => {
      do {
        rerun = false;
        await runOnce();
      } while (rerun);
    })().finally(() => {
      running = null;
    });
  }, delayMs);
}
