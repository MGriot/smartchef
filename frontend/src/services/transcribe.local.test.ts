import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmSettings } from '../lib/llmSettings';
import { encodeWav } from '../lib/voiceInput';
import { bytesToBase64 } from '../lib/gitfs';

const sent: any[] = [];
let capabilities: Record<string, string[]> = {};
vi.mock('../lib/nativeHttp', () => ({
  nativeHttpGetJson: async () => ({ statusCode: 200, text: '', json: { models: Object.keys(capabilities).map((name) => ({ name })) } }),
  nativeHttpPostJson: async (_u: string, _h: unknown, body: any) => ({ statusCode: 200, text: '', json: { capabilities: capabilities[body.model] } }),
  nativeHttpRequest: async (req: any) => { sent.push(req); return { statusCode: 200, headers: {}, body: new TextEncoder().encode('{"text":" cena per sei "}') }; },
}));
import { recordingMode, transcribe } from './transcribe.local';

const settings = (provider: string, model: string | null = null) =>
  ({ provider, ollamaUrl: 'http://pc:11434/', keys: { openai: 'test' }, models: { ollama: model } }) as unknown as LlmSettings;
const wav = encodeWav(new Float32Array([0, 1, -1, 2]));
const body = () => new TextDecoder('latin1').decode(sent[0].body);

beforeEach(() => { sent.length = 0; capabilities = { 'llama3.1:8b': ['completion'], 'gemma4:e4b': ['completion', 'audio'], 'gemma4:e2b': ['audio'] }; });

describe('encodeWav', () => {
  it('writes a mono 16 kHz header and clamps the samples', () => {
    const view = new DataView(wav.buffer);
    expect(new TextDecoder().decode(wav.slice(0, 4))).toBe('RIFF');
    expect([view.getUint16(22, true), view.getUint32(24, true), view.getUint32(40, true)]).toEqual([1, 16000, 8]);
    expect([0, 1, 2, 3].map((i) => view.getInt16(44 + i * 2, true))).toEqual([0, 32767, -32768, 32767]);
  });
});

describe('recordingMode', () => {
  it('follows what the service, or an installed local model, can hear', async () => {
    expect(await recordingMode(settings('gemini'))).toBe('inline');
    expect(await recordingMode(settings('openai'))).toBe('text');
    expect(await recordingMode(settings('anthropic'))).toBeNull();
    expect(await recordingMode(settings('ollama'))).toBe('text');
    capabilities = { 'llama3.1:8b': ['completion'] };
    expect(await recordingMode(settings('ollama'))).toBeNull();
  });
});

describe('transcribe', () => {
  it('sends OpenAI the file, its model and a list of languages', async () => {
    expect(await transcribe(settings('openai'), bytesToBase64(wav), 'it', 'no')).toBe('cena per sei');
    expect(sent[0].url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(sent[0].headers.Authorization).toBe('Bearer test');
    const boundary = sent[0].headers['Content-Type'].split('boundary=')[1];
    expect(body().startsWith(`--${boundary}\r\n`)).toBe(true);
    expect(body().endsWith(`\r\n--${boundary}--\r\n`)).toBe(true);
    expect(body()).toContain('name="model"\r\n\r\ngpt-transcribe\r\n');
    expect(body()).toContain('name="languages[]"\r\n\r\nit\r\n');
    expect(body()).not.toContain('name="language"');
    expect(body()).toContain('filename="voice.wav"\r\nContent-Type: audio/wav\r\n\r\nRIFF');
  });

  it('asks Ollama with a model that hears, the chosen one when it does', async () => {
    await transcribe(settings('ollama', 'llama3.1:8b'), bytesToBase64(wav), 'it-IT', 'no');
    expect(sent[0].url).toBe('http://pc:11434/v1/audio/transcriptions');
    expect(sent[0].headers.Authorization).toBeUndefined();
    expect(body()).toContain('gemma4:e4b\r\n');
    expect(body()).toContain('name="language"\r\n\r\nit\r\n');
    sent.length = 0;
    await transcribe(settings('ollama', 'gemma4:e2b'), bytesToBase64(wav), 'it', 'no');
    expect(body()).toContain('gemma4:e2b\r\n');
  });

  it('explains itself when nothing can listen', async () => {
    capabilities = {};
    await expect(transcribe(settings('ollama'), '', 'it', 'nobody listens')).rejects.toThrow('nobody listens');
    await expect(transcribe(settings('anthropic'), '', 'it', 'nobody listens')).rejects.toThrow('nobody listens');
    expect(sent).toHaveLength(0);
  });
});
