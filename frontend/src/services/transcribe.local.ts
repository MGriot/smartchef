// ════════════════════════════════════════════════════════════════════════
// SmartChef — a recording turned into text, standalone mode
//
// Gemini reads audio inside an ordinary request and needs none of this.
// OpenAI and Ollama share one endpoint for it, /v1/audio/transcriptions,
// before the actual question is asked. Anthropic takes no audio.
// ════════════════════════════════════════════════════════════════════════

import { base64ToBytes } from '../lib/gitfs';
import { DEFAULT_OLLAMA_URL, type LlmSettings } from '../lib/llmSettings';
import { nativeHttpGetJson, nativeHttpPostJson, nativeHttpRequest } from '../lib/nativeHttp';

const OPENAI_MODEL = 'gpt-transcribe';
const TIMEOUT_MS = 180_000;

/** The body is built by hand: the native request takes bytes, and Android's
 *  bridge could not carry a FormData anyway. */
export function multipartBody(boundary: string, fields: Record<string, string>, file: Uint8Array): Uint8Array {
  const encode = (s: string) => new TextEncoder().encode(s);
  const head = encode(
    Object.entries(fields).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('')
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="voice.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
  );
  const tail = encode(`\r\n--${boundary}--\r\n`);
  const out = new Uint8Array(head.length + file.length + tail.length);
  out.set(head);
  out.set(file, head.length);
  out.set(tail, head.length + file.length);
  return out;
}

const ollamaBase = (settings: LlmSettings) => (settings.ollamaUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, '');

/** An installed Ollama model that takes audio: the one already chosen when
 *  it does, else the first that says so. null when none does. */
export async function ollamaAudioModel(settings: LlmSettings): Promise<string | null> {
  const base = ollamaBase(settings);
  const chosen = settings.models.ollama;
  const { json } = await nativeHttpGetJson(`${base}/api/tags`, {}, 8_000);
  const installed = ((json as { models?: Array<{ name?: string }> } | undefined)?.models ?? []).flatMap((m) => (m.name ? [m.name] : []));
  const hears = await Promise.all(installed.map(async (model) => {
    try {
      const shown = await nativeHttpPostJson(`${base}/api/show`, {}, { model }, 8_000);
      return !!(shown.json as { capabilities?: string[] } | undefined)?.capabilities?.includes('audio');
    } catch { return false; }
  }));
  const able = installed.filter((_, i) => hears[i]);
  return able.find((m) => m === chosen || m === `${chosen}:latest`) ?? able[0] ?? null;
}

/** How the configured service takes a recording: inside the request itself,
 *  written out as text first, or not at all (null). */
export async function recordingMode(settings: LlmSettings): Promise<'inline' | 'text' | null> {
  if (settings.provider === 'gemini') return 'inline';
  if (settings.provider === 'openai') return 'text';
  if (settings.provider !== 'ollama') return null;
  try { return (await ollamaAudioModel(settings)) ? 'text' : null; } catch { return null; }
}

/** What was said. `noAudioModel` is the message for an Ollama with nothing
 *  that can listen. */
export async function transcribe(settings: LlmSettings, wavBase64: string, language: string, noAudioModel: string): Promise<string> {
  const openai = settings.provider === 'openai';
  if (!openai && settings.provider !== 'ollama') throw new Error(noAudioModel);
  const model = openai ? OPENAI_MODEL : await ollamaAudioModel(settings);
  if (!model) throw new Error(noAudioModel);
  const code = language.slice(0, 2).toLowerCase();
  const boundary = `smartchef-${crypto.randomUUID()}`;
  const res = await nativeHttpRequest({
    url: openai ? 'https://api.openai.com/v1/audio/transcriptions' : `${ollamaBase(settings)}/v1/audio/transcriptions`,
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      ...(openai ? { Authorization: `Bearer ${settings.keys.openai ?? ''}` } : {}),
    },
    // gpt-transcribe takes a list of languages, everyone else a single one.
    body: multipartBody(boundary, { model, response_format: 'json', [openai ? 'languages[]' : 'language']: code }, base64ToBytes(wavBase64)),
    timeoutMs: TIMEOUT_MS,
  });
  const text = new TextDecoder().decode(res.body);
  let json: any;
  try { json = JSON.parse(text); } catch { json = undefined; }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    const detail = typeof json?.error === 'string' ? json.error : json?.error?.message ?? text;
    throw new Error(`${openai ? 'OpenAI' : 'Ollama'} HTTP ${res.statusCode}: ${String(detail).slice(0, 300)}`);
  }
  return typeof json?.text === 'string' ? json.text.trim() : '';
}
