// ════════════════════════════════════════════════════════════════════════
// What each provider is actually sent: JSON-only answers, Ollama's context
// window, and a temperature only where the model accepts one.
//
// Every caller of callConfiguredProvider parses JSON, so each provider that
// has a JSON switch gets it. Ollama's default window silently drops the
// system prompt on overflow, so num_ctx is sized to the request. The HTTP
// bridge and Preferences are stubbed; the dispatch is the real code.
// ════════════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

const posts: Array<{ url: string; body: any }> = [];
let prefs: Record<string, string> = {};

vi.mock('../lib/nativeHttp', () => ({
  nativeHttpPostJson: async (url: string, _headers: unknown, payload: unknown) => {
    posts.push({ url, body: payload });
    return {
      statusCode: 200,
      text: '',
      json: {
        candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
        choices: [{ message: { content: '{"ok":true}' } }],
        message: { content: '{"ok":true}' },
        content: [{ type: 'text', text: '{"ok":true}' }],
      },
    };
  },
}));
vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: async ({ key }: { key: string }) => ({ value: prefs[key] ?? null }),
    set: async () => {},
    remove: async () => {},
  },
}));

beforeEach(() => {
  posts.length = 0;
  vi.resetModules();
});

async function send(opts: Record<string, unknown> = {}, system = 'Respond with JSON.', content = 'hello') {
  const { callConfiguredProvider } = await import('./llmParser.local');
  await callConfiguredProvider(content, system, undefined, opts);
  return posts[posts.length - 1].body;
}

describe('JSON-only answers', () => {
  it('Gemini asks for application/json and, on Gemini 3, leaves temperature alone', async () => {
    prefs = { 'smartchef.llm.provider': 'gemini', 'smartchef.llm.geminiKey': 'k' };
    const body = await send();
    expect(body.generationConfig).toEqual({ responseMimeType: 'application/json' });
    expect(body.generationConfig.maxOutputTokens).toBeUndefined();
  });

  it('Gemini 2.x gets a low temperature as well', async () => {
    prefs = { 'smartchef.llm.provider': 'gemini', 'smartchef.llm.geminiKey': 'k', 'smartchef.llm.geminiModel': 'gemini-2.5-flash' };
    const body = await send();
    expect(body.generationConfig).toEqual({ responseMimeType: 'application/json', temperature: 0.2 });
  });

  it('OpenAI asks for a json_object; gpt-4o gets a low temperature', async () => {
    prefs = { 'smartchef.llm.provider': 'openai', 'smartchef.llm.openaiKey': 'k', 'smartchef.llm.openaiModel': 'gpt-4o' };
    const body = await send();
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBeUndefined();
  });

  it('the OpenAI default is gpt-6-luna, a reasoning model: json_object, no temperature, no max_tokens', async () => {
    prefs = { 'smartchef.llm.provider': 'openai', 'smartchef.llm.openaiKey': 'k' };
    const body = await send();
    expect(body.model).toBe('gpt-6-luna');
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect('temperature' in body).toBe(false);
    expect(body.max_tokens).toBeUndefined();
  });

  it('an OpenAI reasoning model is never sent a temperature', async () => {
    prefs = { 'smartchef.llm.provider': 'openai', 'smartchef.llm.openaiKey': 'k', 'smartchef.llm.openaiModel': 'gpt-5-mini' };
    const body = await send();
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect('temperature' in body).toBe(false);
  });

  it('Ollama asks for format json', async () => {
    prefs = { 'smartchef.llm.provider': 'ollama' };
    const body = await send();
    expect(body.format).toBe('json');
  });

  it('Anthropic has no switch and is sent nothing new', async () => {
    prefs = { 'smartchef.llm.provider': 'anthropic', 'smartchef.llm.anthropicKey': 'k' };
    const body = await send();
    expect(body.response_format).toBeUndefined();
    expect(body.temperature).toBeUndefined();
  });

  it('Claude: current Haiku by default, room to think, and a cached system prompt', async () => {
    prefs = { 'smartchef.llm.provider': 'anthropic', 'smartchef.llm.anthropicKey': 'k' };
    const body = await send({ maxTokens: 8192 }, 'Respond with JSON.');
    expect(body.model).toBe('claude-haiku-5-5');
    expect(body.max_tokens).toBe(16000);
    expect(body.system).toEqual([{ type: 'text', text: 'Respond with JSON.', cache_control: { type: 'ephemeral' } }]);
    expect(body.thinking).toBeUndefined();
  });

  it('Claude: a caller asking for more than the floor gets it', async () => {
    prefs = { 'smartchef.llm.provider': 'anthropic', 'smartchef.llm.anthropicKey': 'k' };
    expect((await send({ maxTokens: 32000 })).max_tokens).toBe(32000);
  });

  it('json: false turns it off', async () => {
    prefs = { 'smartchef.llm.provider': 'gemini', 'smartchef.llm.geminiKey': 'k' };
    const gemini = await send({ json: false });
    expect(gemini.generationConfig).toBeUndefined();
    prefs = { 'smartchef.llm.provider': 'ollama' };
    const ollama = await send({ json: false });
    expect(ollama.format).toBeUndefined();
  });
});

describe('Ollama context window', () => {
  it('a small request gets 8k, never the silent 2048/4096 default', async () => {
    prefs = { 'smartchef.llm.provider': 'ollama' };
    const body = await send();
    expect(body.options.num_ctx).toBe(8192);
    expect(body.options.num_predict).toBe(1500);
  });

  it('Smart Import-sized prompts get room for the whole system prompt', async () => {
    prefs = { 'smartchef.llm.provider': 'ollama' };
    const { buildSystemPrompt } = await import('./llmParser.local');
    const system = buildSystemPrompt(null, 'ollama');
    const body = await send({}, system, 'x'.repeat(6000));
    const promptTokens = Math.ceil((system.length + 6000) / 3);
    expect(body.options.num_ctx).toBeGreaterThanOrEqual(promptTokens + 1500);
  });

  it('grows with images and the history, capped at 32k', async () => {
    const { ollamaContextWindow } = await import('./llmParser.local');
    expect(ollamaContextWindow(9000, 0, 1500)).toBe(8192);
    expect(ollamaContextWindow(9000, 3, 1500)).toBe(16384);
    expect(ollamaContextWindow(60000, 0, 4096)).toBe(32768);
    expect(ollamaContextWindow(10_000_000, 0, 4096)).toBe(32768);
  });
});
