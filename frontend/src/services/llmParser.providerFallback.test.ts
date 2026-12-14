// ════════════════════════════════════════════════════════════════════════
// When this device has no AI provider saved, the library's synced choice is
// used instead of Ollama. The desktop's storage once came back empty, and
// "Check with AI" then called an Ollama the user never ran, failing with
// the HTTP bridge's raw "Could not reach localhost:11434".
// ════════════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

const posts: string[] = [];
let prefs: Record<string, string> = {};
let synced: Record<string, unknown> = {};
let refuse = false;

vi.mock('../lib/nativeHttp', () => ({
  nativeHttpPostJson: async (url: string) => {
    posts.push(url);
    if (refuse) throw new Error("Error invoking remote method 'smartchef-http-request': Error: Could not reach localhost:11434 (net::ERR_CONNECTION_REFUSED)");
    return { statusCode: 200, text: '', json: { candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] } };
  },
}));
vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: async ({ key }: { key: string }) => ({ value: prefs[key] ?? null }),
    set: async () => {},
    remove: async () => {},
  },
}));
vi.mock('../lib/settingsCache', () => ({
  readCachedSetting: (key: string, fallback: unknown) => (key in synced ? synced[key] : fallback),
  hasCachedSetting: (key: string) => key in synced,
}));

beforeEach(() => {
  posts.length = 0;
  prefs = {};
  synced = {};
  refuse = false;
  vi.resetModules();
});

describe('provider with nothing saved on this device', () => {
  it('follows the synced library choice', async () => {
    prefs = { 'smartchef.llm.geminiKey': 'AIza-test' };
    synced = { 'llm.provider': 'gemini' };
    const { getLlmSettings } = await import('../lib/llmSettings');
    expect((await getLlmSettings()).provider).toBe('gemini');
    const { callConfiguredProvider } = await import('./llmParser.local');
    await callConfiguredProvider('hello', 'system');
    expect(posts[0]).toContain('generativelanguage.googleapis.com');
  });

  it("lets this device's own choice win over the synced one", async () => {
    prefs = { 'smartchef.llm.provider': 'anthropic' };
    synced = { 'llm.provider': 'gemini' };
    const { getLlmSettings } = await import('../lib/llmSettings');
    expect((await getLlmSettings()).provider).toBe('anthropic');
  });

  it('is Ollama only when neither says anything', async () => {
    const { getLlmSettings } = await import('../lib/llmSettings');
    expect((await getLlmSettings()).provider).toBe('ollama');
  });
});

describe('an Ollama that is not running', () => {
  it('says so, and where to choose another provider', async () => {
    refuse = true;
    const { callConfiguredProvider } = await import('./llmParser.local');
    await expect(callConfiguredProvider('hello', 'system')).rejects.toThrow(/localhost:11434/);
    await expect(callConfiguredProvider('hello', 'system')).rejects.not.toThrow(/smartchef-http-request/);
  });
});
