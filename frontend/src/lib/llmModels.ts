// ════════════════════════════════════════════════════════════════════════
// SmartChef — Which model each AI provider can run
//
// Two sources, on purpose:
//
//   - SUGGESTED_MODELS, a short hand-picked list per provider. It is shown
//     at once, with no key and no network, so the Account card always has
//     something to offer. It is also what goes stale first: model names
//     change every few months (gemini-2.0-flash was retired mid-2026,
//     gpt-4o and gpt-4o-mini on 2027-01-14).
//   - listAvailableModels(), the provider's own list, asked with the
//     user's key (or the local Ollama). That one is never stale, and the
//     card uses it to drop a suggestion the provider no longer offers.
//
// The built-in defaults live here too, so the card can name the model an
// empty field stands for and llmParser.local.ts runs that same model.
// ════════════════════════════════════════════════════════════════════════

import type { LlmProvider } from './llmSettings';
import { nativeHttpGetJson, nativeHttpPostJson } from './nativeHttp';

/** What each provider answers with when nothing is configured, and the one
 *  to try when that model is busy or gone. Account → AI Provider overrides
 *  the first; the second is what keeps a 503 from stopping the work, since
 *  "high demand" is per-model rather than per-account.
 *
 *  The cheap/fast tier on purpose: recipe parsing is structured
 *  extraction, not frontier reasoning, and a cloud key is the user's own
 *  spend. gemini-3.6-flash is the successor Google's 404 for the retired
 *  gemini-2.0-flash named; gpt-6-luna is the one OpenAI's deprecation
 *  notice names for gpt-4o-mini and gpt-4o, both shut down 2027-01-14. */
export const DEFAULT_MODELS: Record<LlmProvider, { model: string; fallback: string | null }> = {
  anthropic: { model: 'claude-haiku-5-5', fallback: 'claude-sonnet-5-5' },
  gemini: { model: 'gemini-3.6-flash', fallback: 'gemini-2.5-flash' },
  openai: { model: 'gpt-6-luna', fallback: 'gpt-6.1-terra' },
  ollama: { model: 'llama3.1:8b', fallback: null },
};

/** Ollama accepts an `images` array against ANY model, and a text-only one
 *  silently drops the picture and answers from the prompt alone — which
 *  looked exactly like the model hallucinating a recipe. So the local
 *  provider has a second default, used only when there is something to
 *  look at. Neither is bundled; pulling them is the user's job. */
export const OLLAMA_VISION_MODELS = ['llama3.2-vision:11b', 'llava:13b'];

export interface ModelSuggestion {
  id: string;
  /** Key under account.llm.modelNotes. */
  note: string;
  /** Ollama only: the download, in GB, before the model can run. */
  sizeGb?: number;
  /** Ollama only: whether it reads photos. Every cloud model here does. */
  vision?: boolean;
}

/** Checked against each provider's model page in December 2026. Ordered
 *  cheapest/fastest first, the way the default is chosen. */
export const SUGGESTED_MODELS: Record<LlmProvider, ModelSuggestion[]> = {
  gemini: [
    { id: 'gemini-helium', note: 'geminiHelium' },
    { id: 'gemini-4-hydrogen', note: 'geminiHydrogen' },
    { id: 'gemini-3.5-flash-lite', note: 'cheapest' },
    { id: 'gemini-4-neon', note: 'geminiNeon' },
    { id: 'gemini-4-carbon', note: 'geminiCarbon' },
  ],
  anthropic: [
    { id: 'claude-sonnet-5-5', note: 'balanced' },
    { id: 'claude-opus-5-5', note: 'precise' },
    { id: 'claude-fable-5-2', note: 'mostCapable' },
  ],
  openai: [
    { id: 'gpt-6.1-terra', note: 'fast' },
    { id: 'gpt-6.2-sol', note: 'balanced' },
    { id: 'gpt-6.3-astra', note: 'mostCapable' },
  ],
  ollama: [
    { id: 'qwen3.5:9b', note: 'ollamaQwen', sizeGb: 6.6, vision: true },
    { id: 'gemma4:e4b', note: 'ollamaGemma', sizeGb: 6.6, vision: true },
    { id: 'qwen3.5:4b', note: 'ollamaLight', sizeGb: 3.3, vision: true },
    { id: OLLAMA_VISION_MODELS[0], note: 'ollamaPhotos', sizeGb: 7.8, vision: true },
  ],
};

/** One model the provider says this key (or this Ollama) can use. */
export interface AvailableModel {
  id: string;
  /** The provider's display name, when it has one. */
  label?: string;
  /** Ollama only: bytes on disk. */
  sizeBytes?: number;
  /** Ollama only, and only when Ollama could say. */
  vision?: boolean;
}

/** Raised for an answer the card should show as it is. */
export class ModelListError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
    this.name = 'ModelListError';
  }
}

const LIST_TIMEOUT_MS = 20_000;

// Each provider lists far more than text models: embeddings, speech,
// image generation, realtime audio. None of them can read a recipe, and
// picking one would fail every import with a 400.
const GEMINI_NOT_TEXT = /(embedding|image|imagen|tts|audio|live|veo|lyria|robotics|computer-use|aqa)/i;
const OPENAI_TEXT = /^(gpt-\d|o\d|chatgpt-)/i;
const OPENAI_NOT_TEXT = /(audio|realtime|tts|transcri|image|search|instruct|codex|embed|moderation|cyber|rosalind|research|computer-use)/i;
/** OpenAI also lists every dated snapshot next to its alias. */
const DATED_SNAPSHOT = /-\d{4}-\d{2}-\d{2}$/;

export function isTextModel(provider: LlmProvider, id: string): boolean {
  if (provider === 'gemini') return /^gemini/i.test(id) && !GEMINI_NOT_TEXT.test(id);
  if (provider === 'openai') return OPENAI_TEXT.test(id) && !OPENAI_NOT_TEXT.test(id) && !DATED_SNAPSHOT.test(id);
  if (provider === 'ollama') return !/embed/i.test(id);
  return true;
}

function failure(provider: string, statusCode: number, text: string): ModelListError {
  let detail = text.trim();
  try {
    const parsed = JSON.parse(detail) as { error?: { message?: string } | string };
    const message = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message;
    if (message) detail = message;
  } catch { /* not JSON: quote it as it came */ }
  return new ModelListError(statusCode, `${provider} HTTP ${statusCode}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
}

async function listGemini(apiKey: string): Promise<AvailableModel[]> {
  const out: AvailableModel[] = [];
  let pageToken = '';
  // Paged; three pages of 1000 is far more than Google has ever listed.
  for (let page = 0; page < 3; page++) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const { statusCode, text, json } = await nativeHttpGetJson(url, { 'x-goog-api-key': apiKey }, LIST_TIMEOUT_MS);
    if (statusCode < 200 || statusCode >= 300) throw failure('Gemini', statusCode, text);
    const data = json as { models?: Array<{ name?: string; displayName?: string; supportedGenerationMethods?: string[] }>; nextPageToken?: string };
    for (const m of data?.models ?? []) {
      const id = (m.name ?? '').replace(/^models\//, '');
      if (!id || !m.supportedGenerationMethods?.includes('generateContent') || !isTextModel('gemini', id)) continue;
      out.push({ id, label: m.displayName });
    }
    if (!data?.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return out;
}

async function listAnthropic(apiKey: string): Promise<AvailableModel[]> {
  const { statusCode, text, json } = await nativeHttpGetJson(
    'https://api.anthropic.com/v1/models?limit=1000',
    { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    LIST_TIMEOUT_MS,
  );
  if (statusCode < 200 || statusCode >= 300) throw failure('Anthropic', statusCode, text);
  const data = json as { data?: Array<{ id?: string; display_name?: string }> };
  // Already newest first.
  return (data?.data ?? []).filter((m): m is { id: string; display_name?: string } => !!m.id).map((m) => ({ id: m.id, label: m.display_name }));
}

async function listOpenAI(apiKey: string): Promise<AvailableModel[]> {
  const { statusCode, text, json } = await nativeHttpGetJson(
    'https://api.openai.com/v1/models',
    { Authorization: `Bearer ${apiKey}` },
    LIST_TIMEOUT_MS,
  );
  if (statusCode < 200 || statusCode >= 300) throw failure('OpenAI', statusCode, text);
  const data = json as { data?: Array<{ id?: string; created?: number }> };
  return (data?.data ?? [])
    .filter((m): m is { id: string; created?: number } => !!m.id && isTextModel('openai', m.id))
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
    .map((m) => ({ id: m.id }));
}

async function listOllama(baseUrl: string): Promise<AvailableModel[]> {
  const base = baseUrl.replace(/\/+$/, '');
  const { statusCode, text, json } = await nativeHttpGetJson(`${base}/api/tags`, {}, LIST_TIMEOUT_MS);
  if (statusCode < 200 || statusCode >= 300) throw failure('Ollama', statusCode, text);
  const data = json as { models?: Array<{ name?: string; size?: number; details?: { families?: string[] | null } }> };
  const installed = (data?.models ?? []).filter((m): m is { name: string; size?: number; details?: { families?: string[] | null } } =>
    !!m.name && isTextModel('ollama', m.name) && !(m.details?.families ?? []).some((f) => /bert/i.test(f)));
  // /api/tags does not say which models read pictures; /api/show does, one
  // model at a time. They are all local, so asking each costs little, and
  // it is the difference between a photo scan working and the model
  // quietly inventing a recipe. An Ollama too old to say leaves it unknown.
  return Promise.all(installed.map(async (m) => {
    let vision: boolean | undefined;
    try {
      const shown = await nativeHttpPostJson(`${base}/api/show`, {}, { model: m.name }, 5_000);
      const capabilities = (shown.json as { capabilities?: string[] } | undefined)?.capabilities;
      if (Array.isArray(capabilities)) vision = capabilities.includes('vision');
    } catch { /* unknown, not an error */ }
    return { id: m.name, sizeBytes: m.size, vision };
  }));
}

/** The provider's own list of text models this key (or this Ollama) can
 *  use. Throws ModelListError on an HTTP error, and the bridge's own error
 *  when nothing answers at all. */
export async function listAvailableModels(provider: LlmProvider, credential: { apiKey?: string; ollamaUrl: string }): Promise<AvailableModel[]> {
  if (provider === 'ollama') return listOllama(credential.ollamaUrl);
  const key = credential.apiKey ?? '';
  if (provider === 'gemini') return listGemini(key);
  if (provider === 'anthropic') return listAnthropic(key);
  return listOpenAI(key);
}
