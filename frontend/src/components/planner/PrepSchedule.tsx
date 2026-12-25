import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import Modal, { ModalCancelButton, ModalSubmitButton } from '../Modal';
import CookTimerBar from '../CookTimerBar';
import { apiFetch } from '../../lib/api';
import { startCookTimer } from '../../lib/cookTimers';
import { formatDurationWith } from '../../lib/duration';
import { menuRecipePath, MEAL_ORDER, parseMenuDate, type EventMealType } from '../../lib/eventMenu';
import {
  buildPrepSchedule, clockOf, dayOffset, dishServeTimes, minutesLate, parsePrepSettings, serveTime,
  type PrepDish, type PrepSection, type PrepSettings, type PrepTask, type PrepWarning,
} from '../../lib/prepSchedule';
import { plainStepText, type CheckDraftIngredient } from '../../lib/recipeCheck';
import { sectionsToCook, subRecipesToAsk } from '../../lib/subRecipes';
import { SubRecipeChoice } from '../SubRecipeChoice';
import { useStore } from '../../store/app.store';
import type { CookSequenceSection } from '../../services/matrioska.local';
import type { MenuDetail, RecipeOption } from './types';

const KIND_ICON = { prep: 'skillet', cook: 'local_fire_department', rest: 'hourglass_empty' } as const;
const KIND_STYLE = {
  prep: 'bg-primary/10 text-primary',
  cook: 'bg-orange-100 text-orange-700 dark:bg-orange-950 dark:text-orange-300',
  rest: 'bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300',
} as const;

/** A recipe's sections with each step as plain words, no {{…}} references. */
function readSections(sections: CookSequenceSection[]): PrepSection[] {
  return sections.map((s) => {
    const ingredients: CheckDraftIngredient[] = [];
    for (const i of s.ingredients) ingredients[i.sortOrder] = { ingredientName: i.ingredientName } as CheckDraftIngredient;
    return {
      recipeId: s.recipeId, title: s.recipeTitle, via: s.via, prepTimeMin: s.prepTimeMin, cookTimeMin: s.cookTimeMin, restTimeMin: s.restTimeMin,
      steps: s.steps.map((step) => ({
        id: step.id, title: step.translatedTitle ?? step.title, durationMin: step.durationMin,
        text: plainStepText(step.translatedDescription ?? step.description, ingredients, s),
      })),
    };
  });
}

/** Ticked steps stay on this device, like kitchen mode's. */
function readDone(key: string): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(key) ?? '[]')); } catch { return new Set(); }
}

/** When to start each step so the menu is on the table in time. The times
 *  come from lib/prepSchedule.ts; this shows them, lets the serving times be
 *  changed, and ticks steps off while cooking. */
export default function PrepSchedule({
  menu, day, recipes, canEstimate, onClose, onChanged,
}: {
  menu: MenuDetail;
  /** The weekday shown, on a weekly plan. */
  day?: number;
  recipes: RecipeOption[];
  canEstimate: boolean;
  onClose: () => void;
  onChanged: () => Promise<void> | void;
}) {
  const { t, i18n } = useTranslation();
  const contentLang = useStore((s) => s.contentLang);
  const [settings, setSettings] = useState<PrepSettings>(() => parsePrepSettings(menu.prep_settings));
  const [sections, setSections] = useState<Map<string, PrepSection[]> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const items = useMemo(() => (menu.items ?? []).filter((i) => day === undefined || i.dayOfWeek === day), [menu.items, day]);
  const recipeIds = [...new Set(items.map((i) => i.recipeId))].sort().join(',');

  const [loadedAt, setLoadedAt] = useState(0);
  useEffect(() => {
    let stale = false;
    void (async () => {
      try {
        const loaded = await Promise.all(recipeIds.split(',').filter(Boolean).map(async (id) => {
          const res = await apiFetch(`/api/recipes/${id}/cook-sequence${contentLang ? `?lang=${contentLang}` : ''}`);
          const json = await res.json();
          if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : t('planner.prep.loadFailed'));
          return [id, readSections(json.data?.sections ?? [])] as const;
        }));
        if (!stale) setSections(new Map(loaded));
      } catch (err) {
        console.error('Preparation schedule failed:', err);
        if (!stale) setError(err instanceof Error ? err.message : t('planner.prep.loadFailed'));
      }
    })();
    return () => { stale = true; };
  }, [recipeIds, contentLang, loadedAt, t]);

  // ── Serving times: applied at once, written when the user pauses ──────
  const unsaved = useRef<PrepSettings | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = async () => {
    clearTimeout(timer.current);
    const next = unsaved.current;
    unsaved.current = null;
    if (!next) return;
    try {
      const res = await apiFetch(`/api/menus/${menu.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prepSettings: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await onChanged();
    } catch (err) {
      console.error('Saving serving times failed:', err);
      setError(t('planner.event.saveFailed'));
    }
  };
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => () => { void flushRef.current(); }, []);
  const change = (next: PrepSettings) => {
    setSettings(next);
    unsaved.current = next;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flushRef.current(), 700);
  };
  const setServe = (key: string, value: string | null) => {
    const { [key]: _was, ...rest } = settings.serve;
    change({ ...settings, serve: value ? { ...rest, [key]: value } : rest });
  };

  // ── Recipes inside a dish: cooked too, or ready already ───────────────
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const saveReady = async (itemId: string, ready: string[]) => {
    setAnswers((all) => ({ ...all, [itemId]: ready }));
    try {
      const res = await apiFetch(`/api/menus/${menu.id}/items/${itemId}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ readyRecipeIds: ready }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await onChanged();
    } catch (err) {
      console.error('Saving what is ready failed:', err);
      setError(t('planner.event.saveFailed'));
    }
  };

  // ── The schedule ──────────────────────────────────────────────────────
  const serving = useMemo(() => dishServeTimes(
    { courses: menu.courses ?? [], mealType: menu.meal_type ?? null, items }, settings, day,
  ), [menu.courses, menu.meal_type, items, settings, day]);
  const meals = MEAL_ORDER.filter((m) => [...serving.values()].some((s) => s.meal === m));
  const dishes = useMemo<Array<PrepDish & { all: PrepSection[]; ready: string[] | null }>>(() => items.map((item) => {
    const all = sections?.get(item.recipeId) ?? [];
    const ready = answers[item.id] ?? item.readyRecipeIds ?? null;
    const recipe = recipes.find((r) => r.id === item.recipeId);
    return {
      id: item.id, recipeId: item.recipeId, title: recipe?.translated_title || recipe?.title || item.recipe_title,
      servings: item.servings, baseServings: recipe?.servings ?? null, serveAt: serving.get(item.id)!.at,
      sections: sectionsToCook(all, ready), all, ready,
    };
  }), [items, recipes, serving, sections, answers]);
  const nested = dishes.filter((d) => subRecipesToAsk(d.all, null).length > 0);
  const schedule = useMemo(() => buildPrepSchedule(sections ? dishes : []), [dishes, sections]);
  const dishById = new Map(dishes.map((d) => [d.id, d]));

  const doneKey = `smartchef.prep.${menu.id}.${day ?? 'menu'}`;
  const [done, setDone] = useState<Set<string>>(() => readDone(doneKey));
  const toggleDone = (id: string) => {
    const next = new Set(done);
    if (!next.delete(id)) next.add(id);
    setDone(next);
    try { localStorage.setItem(doneKey, JSON.stringify([...next])); } catch { /* the tick still shows */ }
  };

  const servingDay = parseMenuDate(menu.week_start);
  servingDay.setHours(0, 0, 0, 0);
  if (day !== undefined) servingDay.setDate(servingDay.getDate() + day);
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  const now = (clock - servingDay.getTime()) / 60_000;
  const lastServed = Math.max(...dishes.map((d) => d.serveAt));
  const nextTask = schedule.tasks.find((task) => !done.has(task.id));
  // Once the meal is over there is nothing left to be late for.
  const late = nextTask && now < lastServed ? minutesLate(schedule, now, done) : 0;

  const dateLabel = (offset: number) => {
    const d = new Date(servingDay);
    d.setDate(d.getDate() + offset);
    return d.toLocaleDateString(i18n.language, { weekday: 'long', day: 'numeric', month: 'long' });
  };
  const mealName = (m: EventMealType) => t(`planner.mealTypes.${m}`);
  const duration = (minutes: number) => formatDurationWith(t, minutes, { short: true });

  /** Steps and "on the table" marks in one line of time, split by day. */
  type Row = { at: number; task?: PrepTask; served?: string[] };
  const rows: Row[] = schedule.tasks.map((task) => ({ at: task.start, task }));
  for (const at of new Set(dishes.map((d) => d.serveAt))) rows.push({ at, served: dishes.filter((d) => d.serveAt === at).map((d) => d.title) });
  rows.sort((a, b) => a.at - b.at || Number(!!b.served) - Number(!!a.served));
  const days = [...new Set(rows.map((r) => dayOffset(r.at)))];

  const warningText = (w: PrepWarning) => {
    if (w.type === 'oven') return t('planner.prep.warnOven', { first: w.titles[0], second: w.titles[1], from: clockOf(w.from), to: clockOf(w.to) });
    if (w.type === 'scale') return t('planner.prep.warnScale', { title: w.title, servings: w.servings, base: w.baseServings });
    return t(w.type === 'noSteps' ? 'planner.prep.warnNoSteps' : 'planner.prep.warnNoTimes', { title: w.title });
  };
  const warnings = [...new Set(schedule.warnings.map(warningText))];

  // ── AI estimates, reviewed before anything is saved ───────────────────
  const [estimating, setEstimating] = useState(false);
  const [estimates, setEstimates] = useState<Array<{ id: string; recipe: string; text: string; minutes: number; keep: boolean }> | null>(null);
  const post = async (path: string, body: unknown) => {
    const res = await apiFetch(`/api/menus/step-times${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), timeoutMs: 300_000,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : t('planner.prep.estimateFailed'));
    return json.data;
  };
  const untimed = schedule.untimedStepIds.map((id) => {
    const task = schedule.tasks.find((x) => x.stepId === id)!;
    // The recipe's own servings: what is saved belongs to the recipe.
    const servings = recipes.find((r) => r.id === task.recipeId)?.servings ?? 4;
    return { id, recipe: task.recipeTitle, servings, text: [task.title, task.text].filter(Boolean).join('. ') };
  });
  const attempt = async (work: () => Promise<void>) => {
    setEstimating(true);
    setError(null);
    try { await work(); } catch (err) { setError(err instanceof Error ? err.message : t('planner.prep.estimateFailed')); } finally { setEstimating(false); }
  };
  const estimate = () => attempt(async () => {
    const { times } = await post('', { steps: untimed });
    const found = untimed.filter((s) => times[s.id]).map((s) => ({ ...s, minutes: times[s.id], keep: true }));
    if (found.length === 0) throw new Error(t('planner.prep.estimateEmpty'));
    setEstimates(found);
  });
  const saveEstimates = () => attempt(async () => {
    await post('/save', { times: Object.fromEntries((estimates ?? []).filter((e) => e.keep).map((e) => [e.id, e.minutes])) });
    setEstimates(null);
    setLoadedAt(Date.now());
  });

  return (
    <>
      <Modal
        open
        onClose={onClose}
        size="lg"
        title={t('planner.prep.title')}
        subtitle={[menu.name, dateLabel(0)].join(' · ')}
      >
        {/* Room at the end for the running timers, which sit over the dialog. */}
        <div className="space-y-5 pb-20">
          {schedule.startAt !== null && (
            <div>
              <p className="font-headline text-3xl font-extrabold tabular-nums text-zinc-900 dark:text-zinc-100">
                {t('planner.prep.startAt', { time: clockOf(schedule.startAt) })}
              </p>
              {dayOffset(schedule.startAt) < 0 && <p className="text-sm font-bold text-primary">{dateLabel(dayOffset(schedule.startAt))}</p>}
            </div>
          )}

          <div className="flex flex-wrap items-end gap-x-6 gap-y-3 rounded-2xl bg-zinc-50 dark:bg-zinc-800/60 p-4">
            {meals.map((meal) => {
              const own = day !== undefined ? settings.serve[`${day}:${meal}`] : undefined;
              return (
                <div key={meal} className="space-y-1.5">
                  <label className="block">
                    <span className="block text-xs font-bold text-zinc-500 dark:text-zinc-400 mb-1">{t('planner.prep.servedAt', { meal: mealName(meal) })}</span>
                    <input
                      type="time" value={serveTime(settings, meal, day)} className="sc-field !w-32 tabular-nums"
                      onChange={(e) => e.target.value && setServe(own ? `${day}:${meal}` : meal, e.target.value)}
                    />
                  </label>
                  {day !== undefined && (
                    <label className="flex items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400 cursor-pointer">
                      <input
                        type="checkbox" className="accent-primary" checked={!!own}
                        onChange={(e) => setServe(`${day}:${meal}`, e.target.checked ? serveTime(settings, meal) : null)}
                      />
                      {t('planner.prep.onlyThisDay')}
                    </label>
                  )}
                </div>
              );
            })}
            {day === undefined && (
              <label className="block">
                <span className="block text-xs font-bold text-zinc-500 dark:text-zinc-400 mb-1">{t('planner.prep.courseGap')}</span>
                <input
                  type="number" min={0} max={240} step={5} value={settings.courseGapMin} className="sc-field !w-24 tabular-nums"
                  onChange={(e) => change({ ...settings, courseGapMin: Math.min(240, Math.max(0, parseInt(e.target.value) || 0)) })}
                />
              </label>
            )}
          </div>

          {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
          {late > 0 && nextTask && (
            <p className="rounded-xl bg-amber-50 dark:bg-amber-950/40 px-4 py-3 text-sm text-amber-800 dark:text-amber-200">
              {t('planner.prep.late', {
                duration: duration(late), title: dishById.get(nextTask.dishId)?.title,
                time: clockOf((dishById.get(nextTask.dishId)?.serveAt ?? 0) + late),
              })}
            </p>
          )}
          {warnings.length > 0 && (
            <ul className="space-y-1.5 rounded-xl border border-amber-200 dark:border-amber-900 px-4 py-3 text-sm text-zinc-600 dark:text-zinc-300">
              {warnings.map((w) => <li key={w}>{w}</li>)}
            </ul>
          )}
          {untimed.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-zinc-500 dark:text-zinc-400">
              <p className="flex-1 min-w-[14rem]">{t('planner.prep.estimatedNote', { count: untimed.length })}</p>
              {canEstimate && (
                <button
                  type="button" onClick={() => void estimate()} disabled={estimating}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-bold text-primary bg-primary/10 hover:bg-primary/20 disabled:opacity-50"
                >
                  <span className="material-symbols-outlined text-sm">auto_awesome</span>
                  {t(estimating ? 'planner.prep.estimating' : 'planner.prep.estimate')}
                </button>
              )}
            </div>
          )}

          {nested.length > 0 && (
            <div className="space-y-3 rounded-2xl border border-zinc-200 dark:border-zinc-700 p-4">
              <div>
                <p className="text-sm font-bold text-zinc-800 dark:text-zinc-100">{t('subRecipes.scheduleQuestion')}</p>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('subRecipes.menuHint')}</p>
              </div>
              {nested.map((dish) => (
                <div key={dish.id}>
                  <p className="mb-1 text-xs font-bold text-primary break-words">{dish.title}</p>
                  <SubRecipeChoice
                    sections={dish.all.map((s) => ({ ...s, recipeTitle: s.title }))}
                    ready={dish.ready}
                    onChange={(ready) => void saveReady(dish.id, ready)}
                  />
                </div>
              ))}
            </div>
          )}

          {!sections && !error && (
            <div className="flex justify-center py-10">
              <div className="animate-spin rounded-full h-8 w-8 border-[3px] border-primary/20 border-t-primary" />
            </div>
          )}

          {sections && days.map((offset) => (
            <section key={offset}>
              {(days.length > 1 || offset !== 0) && (
                <h3 className="mb-2 font-headline font-extrabold text-zinc-800 dark:text-zinc-200 first-letter:uppercase">
                  {dateLabel(offset)}{offset === -1 && ` (${t('planner.prep.dayBefore')})`}
                </h3>
              )}
              <ol className="space-y-1">
                {rows.filter((r) => dayOffset(r.at) === offset).map((row) => {
                  if (!row.task) {
                    return (
                      <li key={`served-${row.at}`} className="flex gap-3 rounded-xl bg-zinc-900 dark:bg-zinc-100 px-3 py-2.5 text-white dark:text-zinc-900">
                        <span className="w-12 shrink-0 text-sm font-black tabular-nums">{clockOf(row.at)}</span>
                        <span className="min-w-0 text-sm font-bold break-words">{t('planner.prep.served', { titles: row.served!.join(', ') })}</span>
                      </li>
                    );
                  }
                  const task = row.task;
                  const dish = dishById.get(task.dishId)!;
                  const ticked = done.has(task.id);
                  const label = task.title || task.text || t(`planner.prep.kind.${task.kind}`);
                  return (
                    <li key={task.id} className={`flex gap-3 rounded-xl px-3 py-2.5 ${ticked ? 'opacity-50' : ''} ${task === nextTask ? 'bg-primary/5' : ''}`}>
                      <span className="w-12 shrink-0 pt-0.5 text-sm font-black tabular-nums text-zinc-900 dark:text-zinc-100">{clockOf(task.start)}</span>
                      <input
                        type="checkbox" checked={ticked} onChange={() => toggleDone(task.id)}
                        aria-label={t('planner.prep.markDone', { step: label })} className="accent-primary mt-1 h-5 w-5 shrink-0 cursor-pointer"
                      />
                      <div className="min-w-0 flex-1">
                        <Link to={menuRecipePath(dish.recipeId, dish.servings, dish.ready)} className="text-xs font-bold text-primary hover:underline break-words">
                          {task.recipeId === dish.recipeId ? dish.title : t('planner.prep.forDish', { recipe: task.recipeTitle, dish: dish.title })}
                        </Link>
                        {task.title && <p className={`text-sm font-bold text-zinc-800 dark:text-zinc-200 break-words ${ticked ? 'line-through' : ''}`}>{task.title}</p>}
                        <p className={`text-sm text-zinc-600 dark:text-zinc-300 break-words ${ticked ? 'line-through' : ''}`}>
                          {task.text || (!task.title && t(`planner.prep.kind.${task.kind}`))}
                        </p>
                        <div className="mt-1.5 flex flex-wrap items-center gap-2">
                          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold ${KIND_STYLE[task.kind]}`}>
                            <span className="material-symbols-outlined text-[14px]">{KIND_ICON[task.kind]}</span>
                            {t(`planner.prep.kind.${task.kind}`)}
                          </span>
                          <span className="text-xs tabular-nums text-zinc-500 dark:text-zinc-400" title={task.estimated ? t('planner.prep.estimatedHint') : undefined}>
                            {task.estimated && '~'}{duration(task.minutes)} · {t('planner.prep.until', { time: clockOf(task.end) })}
                          </span>
                          {!ticked && (
                            <button
                              type="button"
                              onClick={() => startCookTimer({ id: `prep:${task.id}`, label: `${dish.title}: ${label}`.slice(0, 80), minutes: task.minutes })}
                              aria-label={t('planner.prep.startTimer', { step: label })}
                              className="inline-flex items-center gap-1 text-xs font-bold text-primary hover:opacity-70"
                            >
                              <span className="material-symbols-outlined text-[16px]">timer</span>
                              {t('cookTimer.start')}
                            </button>
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ol>
            </section>
          ))}
        </div>
      </Modal>
      <div className="relative z-[110]"><CookTimerBar /></div>

      <Modal
        open={estimates !== null}
        onClose={() => setEstimates(null)}
        zIndex={120}
        title={t('planner.prep.reviewTitle')}
        subtitle={t('planner.prep.reviewHint')}
        onSubmit={() => void saveEstimates()}
        footer={
          <>
            <ModalCancelButton onClick={() => setEstimates(null)}>{t('common.cancel')}</ModalCancelButton>
            <ModalSubmitButton disabled={estimating || !estimates?.some((e) => e.keep)}>{t('planner.prep.saveEstimates')}</ModalSubmitButton>
          </>
        }
      >
        {error && <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
        <ul className="space-y-3">
          {(estimates ?? []).map((e) => {
            const set = (patch: Partial<typeof e>) => setEstimates((all) => all!.map((x) => (x.id === e.id ? { ...x, ...patch } : x)));
            return (
              <li key={e.id} className="flex items-start gap-3">
                <input type="checkbox" checked={e.keep} onChange={(ev) => set({ keep: ev.target.checked })} aria-label={e.text} className="accent-primary mt-1 h-5 w-5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-bold text-primary">{e.recipe}</p>
                  <p className="text-sm text-zinc-600 dark:text-zinc-300 line-clamp-3">{e.text}</p>
                </div>
                <label className="flex shrink-0 items-center gap-1.5 text-xs text-zinc-500">
                  <input
                    type="number" min={1} max={2880} value={e.minutes} aria-label={t('planner.prep.minutesFor', { step: e.text.slice(0, 60) })}
                    onChange={(ev) => set({ minutes: Math.max(1, parseInt(ev.target.value) || 1) })} className="sc-field !w-20 tabular-nums"
                  />
                  min
                </label>
              </li>
            );
          })}
        </ul>
      </Modal>
    </>
  );
}
