// ════════════════════════════════════════════════════════════════════════
// The model picker's provider lists: POST /api/auth/llm-models.
//
// Each provider lists far more than text models, under its own shape, and
// the card has to offer only what can read a recipe. The key used is the
// one typed in the card when there is one (so a model can be picked before
// saving), else the saved one — and never a key in a URL.
// ════════════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

const store = new Map<string, string>();
vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    async get({ key }: { key: string }) {
      return { value: store.has(key) ? store.get(key)! : null };
    },
    async set({ key, value }: { key: string; value: string }) {
      store.set(key, value);
    },
    async remove({ key }: { key: string }) {
      store.delete(key);
    },
  },
}));
vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {},
  SQLiteConnection: vi.fn().mockImplementation(function SQLiteConnection() {
    return {
      isConnection: async () => {
        throw new Error('no route under test should open the local database');
      },
    };
  }),
}));
vi.mock('@capacitor/core', () => ({
  registerPlugin: () => ({ request: async () => { throw new Error('not used'); } }),
  Capacitor: { isNativePlatform: () => true, getPlatform: () => 'electron' },
}));

type Reply = { statusCode: number; json?: unknown; text?: string } | Error;
const requests: Array<{ method: string; url: string; headers: Record<string, string>; body?: unknown }> = [];
let replies: Record<string, Reply> = {};
let capabilities: Record<string, string[]> = {};

function answer(url: string): { statusCode: number; text: string; json: unknown } {
  const key = Object.keys(replies).find((k) => url.startsWith(k));
  const reply = key ? replies[key] : { statusCode: 404, text: 'no stub' };
  if (reply instanceof Error) throw reply;
  return { statusCode: reply.statusCode, text: reply.text ?? JSON.stringify(reply.json ?? null), json: reply.json };
}

vi.mock('../lib/nativeHttp', () => ({
  nativeHttpGetJson: async (url: string, headers: Record<string, string>) => {
    requests.push({ method: 'GET', url, headers });
    return answer(url);
  },
  nativeHttpPostJson: async (url: string, headers: Record<string, string>, body: unknown) => {
    requests.push({ method: 'POST', url, headers, body });
    // Ollama's /api/show answers per model.
    const model = (body as { model?: string } | undefined)?.model;
    if (url.endsWith('/api/show') && model && capabilities[model]) return { statusCode: 200, text: '', json: { capabilities: capabilities[model] } };
    return answer(url);
  },
}));

beforeEach(() => {
  store.clear();
  requests.length = 0;
  replies = {};
  capabilities = {};
  vi.resetModules();
});

async function list(body: Record<string, unknown>) {
  const { dispatchLocal } = await import('./localRouter');
  return (await dispatchLocal('/api/auth/llm-models', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))!;
}

describe('isTextModel', () => {
  it('keeps chat models and drops the rest of each catalog', async () => {
    const { isTextModel } = await import('../lib/llmModels');
    expect(isTextModel('gemini', 'gemini-helium')).toBe(true);
    expect(isTextModel('gemini', 'gemini-4-carbon')).toBe(true);
    expect(isTextModel('gemini', 'gemini-embedding-001')).toBe(false);
    expect(isTextModel('gemini', 'gemini-2.5-flash-image')).toBe(false);
    expect(isTextModel('gemini', 'gemini-2.5-flash-preview-tts')).toBe(false);
    expect(isTextModel('gemini', 'gemma-3-27b-it')).toBe(false);
    expect(isTextModel('openai', 'gpt-6-luna')).toBe(true);
    expect(isTextModel('openai', 'gpt-4o-mini')).toBe(true);
    expect(isTextModel('openai', 'gpt-4o-mini-2024-07-18')).toBe(false);
    expect(isTextModel('openai', 'gpt-4o-realtime-preview')).toBe(false);
    expect(isTextModel('openai', 'gpt-image-2')).toBe(false);
    expect(isTextModel('openai', 'text-embedding-3-small')).toBe(false);
    expect(isTextModel('openai', 'whisper-1')).toBe(false);
    expect(isTextModel('ollama', 'nomic-embed-text:latest')).toBe(false);
  });
});

describe('POST /api/auth/llm-models', () => {
  it('Gemini: only generateContent text models, without the models/ prefix, across pages', async () => {
    store.set('smartchef.llm.geminiKey', 'saved-gemini-key');
    replies = {
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=p2': {
        statusCode: 200,
        json: { models: [{ name: 'models/gemini-4-neon', displayName: 'Gemini 4 Neon', supportedGenerationMethods: ['generateContent'] }] },
      },
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000': {
        statusCode: 200,
        json: {
          models: [
            { name: 'models/gemini-helium', displayName: 'Gemini Helium', supportedGenerationMethods: ['generateContent', 'countTokens'] },
            { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] },
          ],
          nextPageToken: 'p2',
        },
      },
    };

    const res = await list({ provider: 'gemini', ollamaUrl: '' });

    expect(res.status).toBe(200);
    expect(res.data).toEqual({ models: [{ id: 'gemini-helium', label: 'Gemini Helium' }, { id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] });
    // The saved key, in a header — never in the address.
    expect(requests[0].headers['x-goog-api-key']).toBe('saved-gemini-key');
    expect(requests.every((r) => !r.url.includes('saved-gemini-key'))).toBe(true);
  });

  it('uses a key typed in the card before the saved one', async () => {
    store.set('smartchef.llm.openaiKey', 'saved-openai-key');
    replies = {
      'https://api.openai.com/v1/models': {
        statusCode: 200,
        json: {
          data: [
            { id: 'gpt-4o-mini', created: 100 },
            { id: 'gpt-6-luna', created: 300 },
            { id: 'gpt-6-luna-2026-10-01', created: 290 },
            { id: 'text-embedding-3-small', created: 50 },
            { id: 'gpt-6.2-sol', created: 200 },
          ],
        },
      },
    };

    const res = await list({ provider: 'openai', apiKey: ' typed-openai-key ', ollamaUrl: '' });

    expect(requests[0].headers.Authorization).toBe('Bearer typed-openai-key');
    // Newest first, aliases only.
    expect(res.data).toEqual({ models: [{ id: 'gpt-6-luna' }, { id: 'gpt-6.2-sol' }, { id: 'gpt-4o-mini' }] });
  });

  it('Anthropic: id and display name, in the order the API gives', async () => {
    store.set('smartchef.llm.anthropicKey', 'saved-anthropic-key');
    replies = {
      'https://api.anthropic.com/v1/models': {
        statusCode: 200,
        json: { data: [{ id: 'claude-fable-5-2', display_name: 'Claude Fable 5.2' }, { id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5' }] },
      },
    };

    const res = await list({ provider: 'anthropic', ollamaUrl: '' });

    expect(requests[0].headers).toMatchObject({ 'x-api-key': 'saved-anthropic-key', 'anthropic-version': '2023-06-01' });
    expect(res.data).toEqual({ models: [{ id: 'claude-fable-5-2', label: 'Claude Fable 5.2' }, { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' }] });
  });

  it('says a key is needed instead of asking the provider without one', async () => {
    const res = await list({ provider: 'gemini', ollamaUrl: '' });
    expect(res.status).toBe(400);
    expect(requests).toHaveLength(0);
    // A key being removed in the card counts as no key, even with one saved.
    store.set('smartchef.llm.geminiKey', 'saved-gemini-key');
    expect((await list({ provider: 'gemini', apiKey: '', ollamaUrl: '' })).status).toBe(400);
    expect(requests).toHaveLength(0);
  });

  it('turns a rejected key into a sentence that names the cause', async () => {
    store.set('smartchef.llm.geminiKey', 'bad');
    replies = {
      'https://generativelanguage.googleapis.com/': { statusCode: 400, json: { error: { message: 'API key not valid. Please pass a valid API key.' } } },
    };
    const res = await list({ provider: 'gemini', ollamaUrl: '' });
    expect(res.status).toBe(502);
    expect(res.error).toContain('API key not valid');
  });

  it('Ollama: installed models with size and whether each reads photos, embeddings left out', async () => {
    replies = {
      'http://nas.local:11434/api/tags': {
        statusCode: 200,
        json: {
          models: [
            { name: 'qwen3.5:9b', size: 6_600_000_000, details: { families: ['qwen35'] } },
            { name: 'llama3.1:8b', size: 4_900_000_000, details: { families: ['llama'] } },
            { name: 'nomic-embed-text:latest', size: 270_000_000, details: { families: ['nomic-bert'] } },
          ],
        },
      },
    };
    capabilities = { 'qwen3.5:9b': ['completion', 'vision'], 'llama3.1:8b': ['completion'] };
    const { listAvailableModels } = await import('../lib/llmModels');

    const models = await listAvailableModels('ollama', { ollamaUrl: 'http://nas.local:11434/' });

    expect(models).toEqual([
      { id: 'qwen3.5:9b', sizeBytes: 6_600_000_000, vision: true },
      { id: 'llama3.1:8b', sizeBytes: 4_900_000_000, vision: false },
    ]);
  });

  it('Ollama: the typed address wins over the saved one', async () => {
    store.set('smartchef.llm.ollamaUrl', 'http://saved:11434');
    replies = { 'http://typed:11434/api/tags': { statusCode: 200, json: { models: [] } } };
    const res = await list({ provider: 'ollama', ollamaUrl: 'http://typed:11434' });
    expect(res.status).toBe(200);
    expect(requests[0].url).toBe('http://typed:11434/api/tags');
  });

  it('Ollama not running: says so, and where it looked', async () => {
    replies = { 'http://localhost:11434/api/tags': new Error('connect ECONNREFUSED 127.0.0.1:11434') };
    const res = await list({ provider: 'ollama', ollamaUrl: '' });
    expect(res.status).toBe(502);
    expect(res.error).toContain('http://localhost:11434');
  });
});
