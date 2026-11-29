import { describe, it, expect } from 'vitest';
import { createDropboxStore, createPkceCodes, dropboxAuthorizeUrl, exchangeDropboxCode, headerJson, type HttpFn } from './dropboxStore';

const text = (s: string) => new TextEncoder().encode(s);
const json = (statusCode: number, value: unknown) => ({ statusCode, headers: {}, body: text(JSON.stringify(value)) });

/** Dropbox in memory, as strict as the real one where it matters: every
 *  call needs a live access token, a missing path is a 409 whose
 *  error_summary contains not_found, and listings come in pages. */
function fakeDropbox({ pageSize = 1000 } = {}) {
  const files = new Map<string, Uint8Array>();
  const tokens = new Set<string>();
  const calls: string[] = [];
  let issued = 0;
  const http: HttpFn = async (req) => {
    const url = new URL(req.url);
    calls.push(url.pathname);
    if (url.pathname === '/oauth2/token') {
      const form = new URLSearchParams(new TextDecoder().decode(req.body));
      if (form.get('client_id') !== 'app-key') return json(400, { error: 'invalid_client' });
      if (form.get('grant_type') === 'authorization_code') {
        if (form.get('code') !== 'good-code' || !form.get('code_verifier')) return json(400, { error: 'invalid_grant' });
        return json(200, { access_token: 'first', refresh_token: 'refresh-1', expires_in: 14400 });
      }
      if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'refresh-1') {
        const access = `access-${++issued}`;
        tokens.add(access);
        return json(200, { access_token: access, expires_in: 14400 });
      }
      return json(400, { error: 'invalid_grant' });
    }
    if (!tokens.has((req.headers.Authorization ?? '').replace('Bearer ', ''))) return json(401, { error_summary: 'expired_access_token/' });
    const arg = req.headers['Dropbox-API-Arg'] ? JSON.parse(req.headers['Dropbox-API-Arg']) : JSON.parse(new TextDecoder().decode(req.body));
    switch (url.pathname) {
      case '/2/files/upload':
        files.set(arg.path, req.body!);
        return json(200, { name: arg.path.split('/').pop() });
      case '/2/files/download': {
        const f = files.get(arg.path);
        return f ? { statusCode: 200, headers: {}, body: f } : json(409, { error_summary: 'path/not_found/..' });
      }
      case '/2/files/delete_v2':
        if (!files.delete(arg.path)) return json(409, { error_summary: 'path_lookup/not_found/' });
        return json(200, {});
      case '/2/files/list_folder':
      case '/2/files/list_folder/continue': {
        const dir = url.pathname.endsWith('continue') ? arg.cursor : arg.path;
        const offset = url.pathname.endsWith('continue') ? Number(arg.cursor.split('#')[1]) : 0;
        const base = (url.pathname.endsWith('continue') ? dir.split('#')[0] : dir) + '/';
        const names = [...new Set([...files.keys()].filter((p) => p.startsWith(base)).map((p) => p.slice(base.length).split('/')[0]))].sort();
        if (names.length === 0) return json(409, { error_summary: 'path/not_found/' });
        const page = names.slice(offset, offset + pageSize);
        const more = offset + pageSize < names.length;
        return json(200, { entries: page.map((name) => ({ '.tag': 'file', name })), has_more: more, cursor: `${base.slice(0, -1)}#${offset + pageSize}` });
      }
    }
    return json(404, {});
  };
  return { http, files, calls, tokens };
}

describe('Dropbox sign-in', () => {
  it('builds a PKCE consent link that asks for a refresh token', async () => {
    const { verifier, challenge } = await createPkceCodes();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const url = new URL(dropboxAuthorizeUrl('app-key', challenge));
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('token_access_type')).toBe('offline');
    expect(url.searchParams.get('redirect_uri')).toBeNull();
  });

  it('trades a good code for the refresh token and explains a bad one', async () => {
    const { http } = fakeDropbox();
    await expect(exchangeDropboxCode('app-key', '  good-code ', 'v', http)).resolves.toBe('refresh-1');
    await expect(exchangeDropboxCode('app-key', 'stale', 'v', http)).rejects.toThrow(/work once/);
  });
});

describe('createDropboxStore', () => {
  const config = { appKey: 'app-key', refreshToken: 'refresh-1' };

  it('writes, reads, lists and deletes', async () => {
    const { http } = fakeDropbox();
    const store = createDropboxStore(config, http);
    await store.put('smartchef-v2/devices/a/head.json', text('{"seq":1}'));
    await store.put('smartchef-v2/devices/b/head.json', text('{"seq":2}'));
    expect(new TextDecoder().decode((await store.get('smartchef-v2/devices/a/head.json'))!)).toBe('{"seq":1}');
    expect(await store.list('smartchef-v2/devices')).toEqual(['a', 'b']);
    await store.remove!('smartchef-v2/devices/a/head.json');
    expect(await store.get('smartchef-v2/devices/a/head.json')).toBeNull();
  });

  it('treats a missing file or folder as empty, not as an error', async () => {
    const { http } = fakeDropbox();
    const store = createDropboxStore(config, http);
    expect(await store.get('smartchef-v2/format.json')).toBeNull();
    expect(await store.list('smartchef-v2/blobs')).toEqual([]);
    await expect(store.remove!('smartchef-v2/nothing')).resolves.toBeUndefined();
  });

  it('follows listing pages', async () => {
    const { http } = fakeDropbox({ pageSize: 2 });
    const store = createDropboxStore(config, http);
    for (const n of ['1', '2', '3', '4', '5']) await store.put(`blobs/${n}.jpg`, text(n));
    expect(await store.list('blobs')).toEqual(['1.jpg', '2.jpg', '3.jpg', '4.jpg', '5.jpg']);
  });

  it('reuses one access token, and renews it when Dropbox rejects it', async () => {
    const fake = fakeDropbox();
    const store = createDropboxStore(config, fake.http);
    await store.put('a.json', text('1'));
    await store.get('a.json');
    expect(fake.calls.filter((c) => c === '/oauth2/token')).toHaveLength(1);
    fake.tokens.clear(); // Dropbox revoked it early
    expect(await store.get('a.json')).not.toBeNull();
    expect(fake.calls.filter((c) => c === '/oauth2/token')).toHaveLength(2);
  });

  it('renews the access token before it expires', async () => {
    const fake = fakeDropbox();
    let clock = 0;
    const store = createDropboxStore(config, fake.http, () => clock);
    await store.list('x');
    clock = 14_400_000 - 30_000; // inside the last minute
    await store.list('x');
    expect(fake.calls.filter((c) => c === '/oauth2/token')).toHaveLength(2);
  });

  it('says to sign in again when the refresh token is revoked', async () => {
    const { http } = fakeDropbox();
    const store = createDropboxStore({ appKey: 'app-key', refreshToken: 'revoked' }, http);
    await expect(store.list('x')).rejects.toThrow(/Connect Dropbox again/);
  });
});

describe('headerJson', () => {
  it('keeps the Dropbox-API-Arg header ASCII', () => {
    expect(headerJson({ path: '/Ricette/caffè' })).toBe('{"path":"/Ricette/caff\\u00e8"}');
  });
});
