// ════════════════════════════════════════════════════════════════════════
// SmartChef — The model field of Account → AI Provider
//
// A free-text field alone meant knowing the exact model code by heart, and
// the only example it gave (gemini-2.5-flash) had already been retired.
// Under the field now: the app's default, a short list of suggestions, and
// the provider's own list for this key — or, for Ollama, what is actually
// installed on this machine, with whether it reads photos. Typing a name
// by hand still works for anything the lists do not have.
// ════════════════════════════════════════════════════════════════════════

import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiFetch } from '../lib/api';
import type { LlmProvider } from '../lib/llmSettings';
import { DEFAULT_MODELS, OLLAMA_VISION_MODELS, SUGGESTED_MODELS, type AvailableModel } from '../lib/llmModels';

type LiveState =
  | { status: 'idle' }
  | { status: 'needKey' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ok'; models: AvailableModel[] };

/** Per credential, for as long as the app is open: switching provider back
 *  and forth should not ask again. "Try again" clears it. */
const liveCache = new Map<string, AvailableModel[]>();

const PROVIDER_NAMES: Record<LlmProvider, string> = { anthropic: 'Anthropic', gemini: 'Google Gemini', openai: 'OpenAI', ollama: 'Ollama' };

/** Past this many the provider list gets its own search field. */
const SEARCH_THRESHOLD = 10;

export interface LlmModelPickerProps {
  provider: LlmProvider;
  value: string;
  onChange: (value: string) => void;
  /** Off in server mode: the server has no model-list endpoint. */
  canListLive: boolean;
  /** A key typed in the card but not saved yet; undefined means "use the
   *  saved one", an empty string means it is being removed. */
  typedKey: string | undefined;
  hasSavedKey: boolean;
  ollamaUrl: string;
}

export default function LlmModelPicker({ provider, value, onChange, canListLive, typedKey, hasSavedKey, ollamaUrl }: LlmModelPickerProps) {
  const { t, i18n } = useTranslation();
  const [live, setLive] = useState<LiveState>({ status: 'idle' });
  const [showAll, setShowAll] = useState(false);
  const [filter, setFilter] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  const credential = provider === 'ollama'
    ? `ollama|${ollamaUrl.trim()}`
    : `${provider}|${typedKey === undefined ? 'saved' : `typed:${typedKey.trim()}`}`;

  useEffect(() => {
    setShowAll(false);
    setFilter('');
  }, [provider]);

  useEffect(() => {
    if (!canListLive) { setLive({ status: 'idle' }); return; }
    if (provider !== 'ollama') {
      const usable = typedKey !== undefined ? typedKey.trim().length > 0 : hasSavedKey;
      if (!usable) { setLive({ status: 'needKey' }); return; }
    }
    const cached = liveCache.get(credential);
    if (cached) { setLive({ status: 'ok', models: cached }); return; }
    setLive({ status: 'loading' });
    let cancelled = false;
    // A key or an address being typed changes on every keystroke; wait
    // for a pause rather than asking the provider about each prefix.
    const typing = typedKey !== undefined || provider === 'ollama';
    const timer = setTimeout(async () => {
      try {
        const res = await apiFetch('/api/auth/llm-models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider, ollamaUrl, ...(typedKey !== undefined ? { apiKey: typedKey } : {}) }),
        });
        const json = await res.json();
        if (cancelled) return;
        if (!res.ok) {
          setLive({ status: 'error', message: typeof json.error === 'string' ? json.error : `HTTP ${res.status}` });
          return;
        }
        const models = (json.data?.models ?? []) as AvailableModel[];
        liveCache.set(credential, models);
        setLive({ status: 'ok', models });
      } catch (err) {
        if (!cancelled) setLive({ status: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    }, typing ? 600 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
    // credential already carries provider, the typed key and the URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [credential, canListLive, hasSavedKey, reloadTick]);

  const retry = () => {
    liveCache.delete(credential);
    setReloadTick((n) => n + 1);
  };

  const selected = value.trim();
  const models = live.status === 'ok' ? live.models : null;
  const byId = new Map((models ?? []).map((m) => [m.id, m]));
  const isOllama = provider === 'ollama';
  const defaults = DEFAULT_MODELS[provider];
  const gb = (n: number) => new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 }).format(n);

  // A cloud suggestion the provider no longer lists is gone, not "to
  // download" — drop it. An Ollama one stays, marked as needing a pull.
  // The default has its own row above them.
  const suggestions = SUGGESTED_MODELS[provider].filter((s) => s.id !== defaults.model && (isOllama || !models || byId.has(s.id)));

  const installedBadge = (id: string, sizeGb?: number) => {
    if (!isOllama || !models) return null;
    return byId.has(id)
      ? <Badge tone="ok">{t('account.llm.installed')}</Badge>
      : <Badge>{sizeGb ? t('account.llm.toDownload', { size: gb(sizeGb) }) : t('account.llm.toDownload', { size: '?' })}</Badge>;
  };

  const visionMark = (vision: boolean | undefined) => (isOllama && vision ? (
    <span className="material-symbols-outlined text-base text-zinc-400 dark:text-zinc-500" title={t('account.llm.readsPhotos')} aria-label={t('account.llm.readsPhotos')}>image</span>
  ) : null);

  // What is known about the chosen model, for the hints under the lists.
  const chosenSuggestion = SUGGESTED_MODELS[provider].find((s) => s.id === selected);
  const chosenLive = selected ? byId.get(selected) : undefined;
  const chosenVision = chosenLive?.vision ?? chosenSuggestion?.vision;
  const notInstalled = isOllama && !!selected && !!models && !chosenLive;
  const notListed = !isOllama && !!selected && !!models && models.length > 0 && !chosenLive;

  const needle = filter.trim().toLowerCase();
  const listed = (models ?? []).filter((m) => !needle || m.id.toLowerCase().includes(needle) || (m.label ?? '').toLowerCase().includes(needle));
  // Ollama's list is short and is the point of choosing it, so it opens by
  // itself; a cloud account can list dozens.
  const open = isOllama || showAll;

  return (
    <div>
      <label htmlFor="llm-model" className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.llm.model')}</label>
      <input
        id="llm-model"
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={t('account.llm.modelPlaceholder')}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        className="w-full bg-zinc-50 dark:bg-zinc-900 rounded-2xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium p-4"
      />
      {/* Ollama has no second model to fall back to. */}
      <p className="text-xs text-zinc-400 dark:text-zinc-500 mt-2">{t(isOllama ? 'account.llm.modelHintOllama' : 'account.llm.modelHint')}</p>

      <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mt-5 mb-2">{t('account.llm.suggested')}</p>
      <div className="rounded-2xl border border-zinc-100 dark:border-zinc-800 overflow-hidden divide-y divide-zinc-100 dark:divide-zinc-800">
        <ModelRow
          selected={!selected}
          onSelect={() => onChange('')}
          title={t('account.llm.defaultModel')}
          id={defaults.model}
          note={isOllama
            ? t('account.llm.modelNotes.defaultOllama', { vision: OLLAMA_VISION_MODELS[0] })
            : t('account.llm.modelNotes.default', { fallback: defaults.fallback ?? '' })}
          // llama3.1:8b's download, from Ollama's library page.
          badges={installedBadge(defaults.model, 4.9)}
        />
        {suggestions.map((s) => (
          <ModelRow
            key={s.id}
            selected={selected === s.id}
            onSelect={() => onChange(s.id)}
            id={s.id}
            note={t(`account.llm.modelNotes.${s.note}`)}
            badges={<>{visionMark(s.vision)}{installedBadge(s.id, s.sizeGb)}</>}
          />
        ))}
      </div>

      {canListLive && (
        <div className="mt-4">
          {live.status === 'loading' && (
            <p className="flex items-center gap-2 text-xs text-zinc-400 dark:text-zinc-500">
              <span className="material-symbols-outlined text-base animate-spin" aria-hidden="true">progress_activity</span>
              {t('account.llm.liveLoading')}
            </p>
          )}
          {live.status === 'needKey' && (
            <p className="text-xs text-zinc-400 dark:text-zinc-500">{t('account.llm.modelsNeedKey')}</p>
          )}
          {live.status === 'error' && (
            <p className="text-xs text-amber-700 dark:text-amber-400">
              {live.message}{' '}
              <button type="button" onClick={retry} className="font-bold underline underline-offset-2">{t('account.llm.retry')}</button>
            </p>
          )}
          {models && (
            <>
              {isOllama ? (
                <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.llm.liveOllama', { count: models.length })}</p>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowAll((v) => !v)}
                  aria-expanded={open}
                  className="flex items-center gap-1 text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2 hover:text-zinc-600 dark:hover:text-zinc-300 transition-colors"
                >
                  {t('account.llm.liveAll', { count: models.length })}
                  <span className="material-symbols-outlined text-base" aria-hidden="true">{open ? 'expand_less' : 'expand_more'}</span>
                </button>
              )}
              {isOllama && models.length === 0 && (
                <p className="text-xs text-zinc-400 dark:text-zinc-500">{t('account.llm.ollamaEmpty')}</p>
              )}
              {open && models.length > 0 && (
                <>
                  {models.length > SEARCH_THRESHOLD && (
                    <input
                      type="search"
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                      placeholder={t('account.llm.searchModels')}
                      aria-label={t('account.llm.searchModels')}
                      className="w-full mb-2 bg-zinc-50 dark:bg-zinc-900 rounded-xl border border-zinc-100 dark:border-zinc-800 focus:ring-2 focus:ring-primary/20 text-sm text-zinc-900 dark:text-zinc-100 px-3 py-2"
                    />
                  )}
                  <div className="rounded-2xl border border-zinc-100 dark:border-zinc-800 overflow-hidden divide-y divide-zinc-100 dark:divide-zinc-800 max-h-72 overflow-y-auto">
                    {listed.map((m) => (
                      <ModelRow
                        key={m.id}
                        selected={selected === m.id}
                        onSelect={() => onChange(m.id)}
                        id={m.id}
                        note={m.label && m.label !== m.id ? m.label : undefined}
                        badges={<>
                          {visionMark(m.vision)}
                          {m.sizeBytes ? <Badge>{`${gb(m.sizeBytes / 1e9)} GB`}</Badge> : null}
                        </>}
                      />
                    ))}
                    {listed.length === 0 && <p className="px-4 py-3 text-xs text-zinc-400 dark:text-zinc-500">{t('account.llm.noMatch')}</p>}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      )}

      {notInstalled && <Hint>{t('account.llm.pullHint', { model: selected })}</Hint>}
      {isOllama && selected && chosenVision === false && <Hint>{t('account.llm.noVision')}</Hint>}
      {notListed && <Hint>{t('account.llm.notInList', { provider: PROVIDER_NAMES[provider] })}</Hint>}
    </div>
  );
}

function ModelRow({ selected, onSelect, id, title, note, badges }: {
  selected: boolean;
  onSelect: () => void;
  id: string;
  title?: string;
  note?: string;
  badges?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={`w-full flex items-start gap-3 px-4 py-3 text-left transition-colors ${selected ? 'bg-primary/10' : 'hover:bg-zinc-50 dark:hover:bg-zinc-800/60'}`}
    >
      <span className={`material-symbols-outlined text-lg mt-px shrink-0 ${selected ? 'text-primary' : 'text-zinc-300 dark:text-zinc-600'}`} aria-hidden="true">
        {selected ? 'check_circle' : 'radio_button_unchecked'}
      </span>
      <span className="flex-1 min-w-0">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {title && <span className="text-sm font-black text-zinc-900 dark:text-zinc-100">{title}</span>}
          <span className={`text-sm font-mono break-all ${title ? 'text-zinc-500 dark:text-zinc-400' : 'font-bold text-zinc-900 dark:text-zinc-100'}`}>{id}</span>
          {badges}
        </span>
        {note && <span className="block text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">{note}</span>}
      </span>
    </button>
  );
}

function Badge({ tone, children }: { tone?: 'ok'; children: React.ReactNode }) {
  return (
    <span className={`text-[10px] font-black uppercase tracking-wider whitespace-nowrap ${tone === 'ok' ? 'text-emerald-600 dark:text-emerald-400' : 'text-zinc-400 dark:text-zinc-500'}`}>
      {children}
    </span>
  );
}

function Hint({ children }: { children: React.ReactNode }) {
  return (
    <p className="mt-3 flex items-start gap-2 text-xs text-amber-700 bg-amber-50 rounded-xl px-4 py-3">
      <span className="material-symbols-outlined text-[16px] shrink-0" aria-hidden="true">info</span>
      {children}
    </p>
  );
}
