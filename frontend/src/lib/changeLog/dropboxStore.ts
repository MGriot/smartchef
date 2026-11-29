// ════════════════════════════════════════════════════════════════════════
// SmartChef — Dropbox as a sync v2 store (docs/plans/2026-11-01-cloud-
// storage-sync.md §6, docs/plans/2026-11-01-sync-v2-change-log.md §4).
//
// Sign-in is OAuth 2 with PKCE and no redirect: the app opens Dropbox's
// consent page, Dropbox shows a one-time code, and the user pastes it back.
// That needs no loopback server on the desktop and no intent filter on
// Android, and no secret ships in the app — the app key is public by design.
// `token_access_type=offline` gives a refresh token, which is all that is
// kept; access tokens (four hours) live in memory and are renewed on expiry
// or on a 401.
//
// The app is registered with "App folder" access, so every path below is
// inside Apps/<app name>/ and the app sees nothing else in the account.
// Uploads overwrite (`mode: overwrite`): the store's files are immutable or
// single-writer (lib/changeLog/store.ts), so there is nothing to guard.
// Dropbox creates missing parent folders on upload by itself.
//
// Requests go through lib/nativeHttp.ts (native code in both shells), so no
// CORS; the request function is injectable for tests.
// ════════════════════════════════════════════════════════════════════════

import type { NativeHttpRequest, NativeHttpResponse } from '../nativeHttp';
import type { SyncStore } from './store';

export type HttpFn = (req: NativeHttpRequest) => Promise<NativeHttpResponse>;

const AUTHORIZE_URL = 'https://www.dropbox.com/oauth2/authorize';
const TOKEN_URL = 'https://api.dropboxapi.com/oauth2/token';
const API = 'https://api.dropboxapi.com/2';
const CONTENT = 'https://content.dropboxapi.com/2';
const TIMEOUT_MS = 120_000;
/** One upload call takes at most 150 MB; larger needs upload sessions. */
export const MAX_UPLOAD_BYTES = 150 * 1024 * 1024;

const defaultHttp: HttpFn = async (req) => (await import('../nativeHttp')).nativeHttpRequest(req);

export class DropboxError extends Error {
  constructor(message: string, readonly status: number, readonly summary = '') { super(message); }
}

// ── Sign-in ─────────────────────────────────────────────────────────────

function base64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface PkceCodes { verifier: string; challenge: string }

/** A fresh code verifier (43 URL-safe characters) and its S256 challenge. */
export async function createPkceCodes(): Promise<PkceCodes> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return { verifier, challenge: base64Url(digest) };
}

/** The consent page. Without a redirect_uri, Dropbox shows the code to copy. */
export function dropboxAuthorizeUrl(appKey: string, challenge: string): string {
  const q = new URLSearchParams({
    client_id: appKey,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    token_access_type: 'offline',
  });
  return `${AUTHORIZE_URL}?${q.toString()}`;
}

interface TokenResponse { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string }

async function tokenRequest(form: Record<string, string>, http: HttpFn): Promise<TokenResponse & { status: number }> {
  const res = await http({
    url: TOKEN_URL,
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new TextEncoder().encode(new URLSearchParams(form).toString()),
    timeoutMs: TIMEOUT_MS,
  });
  let parsed: TokenResponse = {};
  try { parsed = JSON.parse(new TextDecoder().decode(res.body)) as TokenResponse; } catch { /* reported below */ }
  return { ...parsed, status: res.statusCode };
}

/** Trades the pasted code for a refresh token. */
export async function exchangeDropboxCode(appKey: string, code: string, verifier: string, http: HttpFn = defaultHttp): Promise<string> {
  const res = await tokenRequest({ code: code.trim(), grant_type: 'authorization_code', code_verifier: verifier, client_id: appKey }, http);
  if (res.status === 200 && res.refresh_token) return res.refresh_token;
  if (res.error === 'invalid_grant') {
    throw new DropboxError('Dropbox did not accept that code. Codes work once and expire after a few minutes: open Dropbox again and paste the new one.', res.status, res.error);
  }
  throw new DropboxError(`Dropbox sign-in failed (${res.status}${res.error ? `, ${res.error}` : ''}).`, res.status, res.error ?? '');
}

// ── The store ───────────────────────────────────────────────────────────

export interface DropboxConfig { appKey: string; refreshToken: string }

/** Dropbox-API-Arg is an HTTP header, so its JSON must be ASCII. */
export function headerJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const pathOf = (path: string) => {
  const clean = path.split('/').filter(Boolean).join('/');
  return clean ? `/${clean}` : '';
};

function errorSummary(body: Uint8Array): string {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { error_summary?: string };
    return parsed.error_summary ?? '';
  } catch {
    return '';
  }
}

const notFound = (summary: string) => /(^|\/)not_found/.test(summary);

function describe(status: number, summary: string, action: string): DropboxError {
  if (status === 401) return new DropboxError('Dropbox signed this device out. Connect Dropbox again in Account → Sync & sharing.', status, summary);
  if (/insufficient_space/.test(summary)) return new DropboxError('Your Dropbox is full.', status, summary);
  if (status === 429) return new DropboxError('Dropbox is limiting requests right now. The next sync will try again.', status, summary);
  return new DropboxError(`Dropbox answered ${status}${summary ? ` (${summary})` : ''} while trying to ${action}.`, status, summary);
}

export function createDropboxStore(config: DropboxConfig, http: HttpFn = defaultHttp, now: () => number = Date.now): SyncStore {
  let accessToken: string | null = null;
  let expiresAt = 0;

  async function token(force = false): Promise<string> {
    // Renewed a minute early, so a request never leaves with a token about to lapse.
    if (!force && accessToken && now() < expiresAt - 60_000) return accessToken;
    const res = await tokenRequest({ grant_type: 'refresh_token', refresh_token: config.refreshToken, client_id: config.appKey }, http);
    if (res.status !== 200 || !res.access_token) {
      throw new DropboxError('Dropbox signed this device out. Connect Dropbox again in Account → Sync & sharing.', res.status === 200 ? 401 : res.status, res.error ?? '');
    }
    accessToken = res.access_token;
    expiresAt = now() + (res.expires_in ?? 14_400) * 1000;
    return accessToken;
  }

  /** One authenticated call, retried once with a fresh token after a 401. */
  async function call(req: Omit<NativeHttpRequest, 'headers' | 'timeoutMs'> & { headers?: Record<string, string> }): Promise<NativeHttpResponse> {
    for (let attempt = 0; ; attempt++) {
      const res = await http({ ...req, headers: { Authorization: `Bearer ${await token(attempt > 0)}`, ...(req.headers ?? {}) }, timeoutMs: TIMEOUT_MS });
      if (res.statusCode !== 401 || attempt > 0) return res;
    }
  }

  const rpc = (endpoint: string, args: unknown) => call({
    url: `${API}/${endpoint}`, method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify(args)),
  });

  return {
    async list(prefix) {
      const names = new Set<string>();
      let res = await rpc('files/list_folder', { path: pathOf(prefix), limit: 2000 });
      for (;;) {
        if (res.statusCode === 409 && notFound(errorSummary(res.body))) return [];
        if (res.statusCode !== 200) throw describe(res.statusCode, errorSummary(res.body), `list ${prefix}`);
        const page = JSON.parse(new TextDecoder().decode(res.body)) as { entries: Array<{ name: string }>; cursor: string; has_more: boolean };
        for (const e of page.entries) names.add(e.name);
        if (!page.has_more) break;
        res = await rpc('files/list_folder/continue', { cursor: page.cursor });
      }
      return [...names].sort();
    },

    async get(path) {
      const res = await call({ url: `${CONTENT}/files/download`, method: 'POST', headers: { 'Dropbox-API-Arg': headerJson({ path: pathOf(path) }) } });
      if (res.statusCode === 409 && notFound(errorSummary(res.body))) return null;
      if (res.statusCode !== 200) throw describe(res.statusCode, errorSummary(res.body), `read ${path}`);
      return res.body;
    },

    async put(path, data) {
      if (data.length > MAX_UPLOAD_BYTES) throw new DropboxError(`${path} is larger than one Dropbox upload allows (150 MB).`, 413);
      const res = await call({
        url: `${CONTENT}/files/upload`, method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': headerJson({ path: pathOf(path), mode: 'overwrite', mute: true }) },
        body: data,
      });
      if (res.statusCode !== 200) throw describe(res.statusCode, errorSummary(res.body), `write ${path}`);
    },

    async remove(path) {
      const res = await rpc('files/delete_v2', { path: pathOf(path) });
      if (res.statusCode === 409 && notFound(errorSummary(res.body))) return;
      if (res.statusCode !== 200) throw describe(res.statusCode, errorSummary(res.body), `delete ${path}`);
    },
  };
}
