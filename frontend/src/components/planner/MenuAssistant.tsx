import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Modal, { ModalCancelButton, ModalSubmitButton } from '../Modal';
import VoiceButton from '../VoiceButton';
import { apiFetch } from '../../lib/api';
import { groupDishesByCourse, MEAL_ORDER, parseMenuDate, type EventMealType } from '../../lib/eventMenu';
import { dishChange, removedDishes, type MenuDraft, type MenuDraftItem } from '../../lib/menuAssistant';
import type { VoiceClip } from '../../lib/voiceInput';
import { weekDays } from '../../lib/weekPrint';
import type { MenuAssistantView } from '../../services/menuAssistant.local';

const LABEL = 'text-xs font-black uppercase tracking-widest text-zinc-400 dark:text-zinc-500';

/** The menu as the conversation has left it, marked against the saved one. */
function DraftPreview({ draft, base, titles }: { draft: MenuDraft; base: MenuDraft | null; titles: Record<string, string> }) {
  const { t, i18n } = useTranslation();
  const mealName = (m: EventMealType) => t(`planner.mealTypes.${m}`);
  const date = parseMenuDate(draft.date);
  const facts = [
    date.toLocaleDateString(i18n.language, { weekday: 'long', day: 'numeric', month: 'long' }),
    draft.guests ? t('planner.assistant.guests', { count: draft.guests }) : null,
    ...Object.entries(draft.prepSettings.serve).filter(([k]) => MEAL_ORDER.includes(k as EventMealType))
      .map(([m, time]) => t('planner.assistant.servedAt', { meal: mealName(m as EventMealType), time })),
  ].filter(Boolean);
  const dish = (item: MenuDraftItem, i: number) => {
    // With nothing saved yet everything is new, which says nothing.
    const change = base ? dishChange(item, base) : 'same';
    return (
      <li key={item.itemId ?? `new-${i}`} className="flex items-start gap-2 text-sm">
        <span className="min-w-0 flex-1 text-zinc-800 dark:text-zinc-200 break-words">
          {titles[item.recipeId]}
          <span className="text-xs text-zinc-400 dark:text-zinc-500">
            {draft.kind === 'week' && ` · ${mealName(item.mealType)}`} · {t('planner.servingsCount', { count: item.servings })}
          </span>
          {item.notes && <span className="block text-xs italic text-zinc-500 dark:text-zinc-400">{item.notes}</span>}
        </span>
        {change !== 'same' && (
          <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-black uppercase text-primary">
            {t(change === 'new' ? 'planner.assistant.new' : 'planner.assistant.changed')}
          </span>
        )}
      </li>
    );
  };
  const groups = draft.kind === 'week'
    ? weekDays(i18n.language).map((d) => ({ key: String(d.idx), name: d.label, note: null as string | null, items: draft.items.filter((i) => i.dayOfWeek === d.idx) }))
    : groupDishesByCourse(draft.courses, draft.items.map((i, n) => ({ ...i, id: String(n) }))).map((g) => ({
        key: g.course?.id ?? 'other',
        name: g.course ? [g.course.mealType && mealName(g.course.mealType), g.course.name].filter(Boolean).join(' · ') : t('planner.event.otherDishes'),
        note: g.course?.drink ?? null, items: g.dishes as MenuDraftItem[],
      }));
  const removed = removedDishes(draft, base);
  return (
    <div className="space-y-4">
      <div>
        <p className="font-headline text-xl font-extrabold text-zinc-900 dark:text-zinc-100 break-words">{draft.name}</p>
        <p className="text-sm text-zinc-500 dark:text-zinc-400 first-letter:uppercase">{facts.join(' · ')}</p>
        {draft.notes && <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">{draft.notes}</p>}
      </div>
      {groups.filter((g) => g.items.length > 0 || g.note).map((g) => (
        <section key={g.key}>
          <h3 className={`${LABEL} mb-1.5`}>{g.name}</h3>
          <ul className="space-y-1.5">{g.items.map(dish)}</ul>
          {g.note && <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">{g.note}</p>}
        </section>
      ))}
      {removed.length > 0 && (
        <section>
          <h3 className={`${LABEL} mb-1.5`}>{t('planner.assistant.removed')}</h3>
          <ul className="space-y-1 text-sm text-zinc-400 line-through">{removed.map((i) => <li key={i.itemId}>{titles[i.recipeId]}</li>)}</ul>
        </section>
      )}
    </div>
  );
}

/** Asks the configured AI to write or change a menu, typed or spoken. The
 *  conversation lives in services/menuAssistant.local.ts; nothing reaches
 *  the planner until Apply, and Apply can be undone. */
export default function MenuAssistant({ menuId, lang, onClose, onSaved }: {
  /** The menu to change; null to make a new one. */
  menuId: string | null;
  lang: string;
  onClose: () => void;
  /** After apply or undo; null when undo removed a menu just made. */
  onSaved: (menuId: string | null) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [view, setView] = useState<MenuAssistantView | null>(null);
  const [voice, setVoice] = useState<'inline' | 'text' | null>(null);
  const [busy, setBusy] = useState<'opening' | 'transcribing' | 'thinking' | 'saving' | null>('opening');
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  /** A recording that could not be sent, so it need not be spoken again. */
  const [unsent, setUnsent] = useState<VoiceClip | null>(null);
  const [applied, setApplied] = useState(false);
  const [tab, setTab] = useState<'chat' | 'menu'>(menuId ? 'menu' : 'chat');
  const sessionId = useRef<string | null>(null);
  const chatEnd = useRef<HTMLDivElement>(null);

  const post = async (path: string, body: unknown, timeoutMs = 60_000) => {
    const res = await apiFetch(`/api/menus/assistant${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), timeoutMs,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : t('planner.assistant.failed'));
    return json.data;
  };
  const report = (err: unknown) => setError(err instanceof Error ? err.message : t('planner.assistant.failed'));

  useEffect(() => {
    let gone = false;
    const close = (id: string) => void post('/close', { sessionId: id }).catch(() => {});
    void (async () => {
      try {
        const opened = (await post('', { menuId, lang })) as MenuAssistantView;
        if (gone) { close(opened.sessionId); return; }
        sessionId.current = opened.sessionId;
        setView(opened);
        setBusy(null);
        const { mode } = await post('/voice', {});
        if (!gone) setVoice(mode);
      } catch (err) {
        if (!gone) { report(err); setBusy(null); }
      }
    })();
    return () => { gone = true; if (sessionId.current) close(sessionId.current); };
    // One conversation per open dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { if (pending || view?.messages.length) chatEnd.current?.scrollIntoView({ block: 'nearest' }); }, [view?.messages.length, pending]);

  const locked = !view || busy !== null || applied;

  const send = async (text: string, audio?: VoiceClip) => {
    if (!view || applied || (!text.trim() && !audio)) return;
    setBusy('thinking');
    setError(null);
    setUnsent(null);
    setMessage('');
    setPending(text.trim() || t('planner.assistant.voiceMessage'));
    setTab('chat');
    try {
      setView((await post('/chat', { sessionId: view.sessionId, message: text, audio }, 300_000)) as MenuAssistantView);
    } catch (err) {
      if (audio) setUnsent(audio);
      setMessage(text);
      report(err);
    } finally {
      setPending(null);
      setBusy(null);
    }
  };

  const sendClip = async (clip: VoiceClip) => {
    if (voice === 'inline') { await send(message, clip); return; }
    setBusy('transcribing');
    setError(null);
    setUnsent(null);
    let heard: string;
    try {
      heard = (await post('/transcribe', { data: clip.data, lang }, 200_000)).text;
      if (!heard) throw new Error(t('voice.nothingHeard'));
    } catch (err) {
      setUnsent(clip);
      setBusy(null);
      report(err);
      return;
    }
    await send([message.trim(), heard].filter(Boolean).join(' '));
  };

  const save = async (path: '/apply' | '/undo') => {
    if (!view) return;
    setBusy('saving');
    setError(null);
    try {
      const { menuId: saved } = await post(path, { sessionId: view.sessionId }, 120_000);
      setApplied(path === '/apply');
      await onSaved(saved);
      if (path === '/undo') { onClose(); return; }
      setTab('menu');
    } catch (err) {
      report(err);
    }
    setBusy(null);
  };

  const talked = (view?.messages.length ?? 0) > 0;
  const tabButton = (id: 'chat' | 'menu', label: string) => (
    <button
      type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
      className={`flex-1 rounded-full px-4 py-2 text-xs font-bold ${tab === id ? 'bg-white text-primary shadow-sm dark:bg-zinc-900' : 'text-zinc-500 dark:text-zinc-400'}`}
    >
      {label}
    </button>
  );

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      closeOnBackdrop={false}
      title={t(menuId ? 'planner.assistant.editTitle' : 'planner.assistant.createTitle')}
      subtitle={t('planner.assistant.subtitle')}
      footer={
        <div className="flex w-full flex-col gap-3">
          {!applied && (
            <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (!locked) void send(message); }}>
              <textarea
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (!locked) void send(message); }
                }}
                rows={2}
                placeholder={t(menuId ? 'planner.assistant.placeholderEdit' : 'planner.assistant.placeholder')}
                aria-label={t(menuId ? 'planner.assistant.placeholderEdit' : 'planner.assistant.placeholder')}
                className="sc-field max-h-32 w-full resize-none"
              />
              <div className="flex flex-wrap items-center gap-2">
              <VoiceButton
                canSend={voice !== null} language={lang} disabled={locked}
                onClip={(clip) => void sendClip(clip)}
                onText={(text) => setMessage((m) => [m.trim(), text].filter(Boolean).join(' '))}
                onError={setError}
              />
              <button
                type="submit" disabled={locked || !message.trim()} aria-label={t('planner.assistant.send')}
                className="ml-auto shrink-0 inline-flex h-11 w-11 items-center justify-center rounded-full bg-primary text-white disabled:opacity-40"
              >
                <span className="material-symbols-outlined text-[20px]">send</span>
              </button>
              </div>
            </form>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {applied && <p role="status" className="mr-auto text-sm font-bold text-primary">{t('planner.assistant.applied')}</p>}
            {applied && (
              <button type="button" onClick={() => void save('/undo')} disabled={busy !== null} className="flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-bold text-zinc-600 hover:bg-zinc-100 disabled:opacity-40 dark:text-zinc-300 dark:hover:bg-zinc-800">
                <span className="material-symbols-outlined text-[18px]">undo</span>
                {t('planner.assistant.undo')}
              </button>
            )}
            <ModalCancelButton onClick={onClose}>{t(applied ? 'common.close' : 'common.cancel')}</ModalCancelButton>
            {!applied && (
              <ModalSubmitButton type="button" onClick={() => void save('/apply')} disabled={locked || !talked || !view?.draft}>
                {t(busy === 'saving' ? 'planner.assistant.applying' : 'planner.assistant.apply')}
              </ModalSubmitButton>
            )}
          </div>
        </div>
      }
    >
      <div role="tablist" className="mb-4 flex gap-1 rounded-full bg-zinc-100 p-1 dark:bg-zinc-800 md:hidden">
        {tabButton('chat', t('planner.assistant.chatTab'))}
        {tabButton('menu', t('planner.assistant.previewTab'))}
      </div>
      <div className="grid gap-6 md:grid-cols-2">
        <div className={`${tab === 'chat' ? '' : 'hidden'} space-y-3 md:block`}>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">{t(menuId ? 'planner.assistant.hintEdit' : 'planner.assistant.hintCreate')}</p>
          {[...(view?.messages ?? []), ...(pending ? [{ role: 'user' as const, text: pending }] : [])].map((m, i) => (
            <p
              key={i}
              className={`w-fit max-w-[90%] whitespace-pre-wrap break-words rounded-2xl px-4 py-2.5 text-sm ${
                m.role === 'user' ? 'ml-auto bg-primary text-white' : 'bg-zinc-100 text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200'
              }`}
            >
              {m.text}
            </p>
          ))}
          {(busy === 'thinking' || busy === 'transcribing') && (
            <p role="status" className="text-sm text-zinc-500 dark:text-zinc-400 animate-pulse">{t(busy === 'thinking' ? 'planner.assistant.thinking' : 'voice.transcribing')}</p>
          )}
          {!!view?.unknown.length && <p className="text-sm text-amber-700 dark:text-amber-300">{t('planner.assistant.unknown', { count: view.unknown.length })}</p>}
          <div ref={chatEnd} />
        </div>
        <div className={`${tab === 'menu' ? '' : 'hidden'} rounded-2xl bg-zinc-50 p-4 dark:bg-zinc-800/60 md:block`}>
          {view?.draft
            ? <DraftPreview draft={view.draft} base={view.base} titles={view.recipeTitles} />
            : <p className="text-sm text-zinc-400">{t('planner.assistant.emptyPreview')}</p>}
        </div>
      </div>
      {error && (
        <div role="alert" className="mt-4 flex flex-wrap items-center gap-3 text-sm text-red-600 dark:text-red-400">
          <span className="min-w-0 flex-1 break-words">{error}</span>
          {unsent && !locked && (
            <button type="button" onClick={() => void sendClip(unsent)} className="font-bold text-primary hover:underline">{t('planner.assistant.retry')}</button>
          )}
        </div>
      )}
    </Modal>
  );
}
