// ════════════════════════════════════════════════════════════════════════
// SmartChef — when to start cooking so a menu is on the table in time
//
// Every step of every dish of a menu, laid out backwards from the moment
// each dish is served. One person cooks: hands-on steps never overlap,
// while something in the oven or resting runs alongside other work. A
// dish's own steps keep their order, sub-recipes first.
//
// About half the steps in a real library have no duration. Those are filled
// from the recipe's overall times, or failing that from a plain guess, and
// marked `estimated` so the screen never passes a guess off as the recipe's.
//
// Times are minutes from midnight of the serving day; negative = the day
// before. Pure: no React, no i18n, no I/O.
// ════════════════════════════════════════════════════════════════════════

import type { EventCourse, EventMealType } from './eventMenu';
import { timeKindOf, type TimeKind } from './recipeTimes';

export const DAY_MIN = 1440;

// ── Serving times ───────────────────────────────────────────────────────

/** menus.prep_settings. `serve` is keyed by meal ("dinner") or, on a weekly
 *  plan, by day and meal ("5:lunch") for one day's exception. */
export interface PrepSettings {
  serve: Record<string, string>;
  /** Minutes between one course and the next. */
  courseGapMin: number;
}

export const DEFAULT_SERVE: Record<EventMealType, string> = {
  breakfast: '08:00', lunch: '13:00', snack: '17:00', dinner: '20:00',
};
export const DEFAULT_COURSE_GAP = 15;

const SERVE_KEY_RE = /^([0-6]:)?(breakfast|lunch|dinner|snack)$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The stored value, whatever state it is in, as valid settings. */
export function parsePrepSettings(raw: unknown): PrepSettings {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { value = null; }
  }
  const v = (value && typeof value === 'object' ? value : {}) as { serve?: unknown; courseGapMin?: unknown };
  const serve: Record<string, string> = {};
  if (v.serve && typeof v.serve === 'object') {
    for (const [key, time] of Object.entries(v.serve)) {
      if (SERVE_KEY_RE.test(key) && typeof time === 'string' && TIME_RE.test(time)) serve[key] = time;
    }
  }
  const gap = v.courseGapMin;
  return {
    serve,
    courseGapMin: typeof gap === 'number' && Number.isInteger(gap) && gap >= 0 && gap <= 240 ? gap : DEFAULT_COURSE_GAP,
  };
}

export function serveTime(settings: PrepSettings, meal: EventMealType, day?: number): string {
  return (day !== undefined ? settings.serve[`${day}:${meal}`] : undefined) ?? settings.serve[meal] ?? DEFAULT_SERVE[meal];
}

export function minutesOf(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

/** 1175 → "19:35", whichever day it falls on. */
export function clockOf(minutes: number): string {
  const m = ((Math.round(minutes) % DAY_MIN) + DAY_MIN) % DAY_MIN;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/** 0 = the serving day, -1 = the day before. */
export const dayOffset = (minutes: number): number => Math.floor(minutes / DAY_MIN);

/** How long after its meal begins each course is served. Only courses with
 *  a dish count, and a side goes out with the course before it. */
export function courseDelays(courses: EventCourse[], withDishes: Set<string>, gapMin: number): Map<string, number> {
  const delays = new Map<string, number>();
  const slot = new Map<string, number>();
  for (const course of courses) {
    if (!withDishes.has(course.id)) continue;
    const meal = course.mealType ?? '';
    const previous = slot.get(meal);
    const isSide = /(^|-)side(-\d+)?$/.test(course.id);
    const mine = previous === undefined ? 0 : isSide ? previous : previous + 1;
    slot.set(meal, mine);
    delays.set(course.id, mine * gapMin);
  }
  return delays;
}

/** When each dish of a menu is on the table, in minutes from midnight of its
 *  own day. `day` is the weekday of a weekly plan, where a meal is one course. */
export function dishServeTimes(
  menu: { courses: EventCourse[]; mealType: EventMealType | null; items: Array<{ id: string; courseId?: string | null; mealType: EventMealType }> },
  settings: PrepSettings, day?: number,
): Map<string, { meal: EventMealType; at: number }> {
  const byId = new Map(menu.courses.map((c) => [c.id, c]));
  const used = new Set(menu.items.flatMap((i) => (i.courseId && byId.has(i.courseId) ? [i.courseId] : [])));
  const delays = day === undefined ? courseDelays(menu.courses, used, settings.courseGapMin) : new Map<string, number>();
  return new Map(menu.items.map((item) => {
    const course = item.courseId ? byId.get(item.courseId) : undefined;
    const meal = day !== undefined ? item.mealType : course ? course.mealType ?? menu.mealType ?? 'dinner' : menu.mealType ?? item.mealType;
    return [item.id, { meal, at: minutesOf(serveTime(settings, meal, day)) + (delays.get(course?.id ?? '') ?? 0) }];
  }));
}

// ── Steps ───────────────────────────────────────────────────────────────

export interface PrepStep {
  id: string;
  title: string | null;
  text: string;
  durationMin: number | null;
}

/** One recipe's own steps: the dish itself, or a sub-recipe it needs. */
export interface PrepSection {
  recipeId: string;
  title: string;
  prepTimeMin?: number | null;
  cookTimeMin?: number | null;
  restTimeMin?: number | null;
  steps: PrepStep[];
  /** See lib/subRecipes.ts. */
  via?: string[];
}

export interface PrepDish {
  id: string;
  recipeId: string;
  title: string;
  servings: number;
  baseServings: number | null;
  serveAt: number;
  /** Sub-recipes before the recipe that uses them. */
  sections: PrepSection[];
}

export interface PrepTask {
  id: string;
  dishId: string;
  recipeId: string;
  recipeTitle: string;
  /** null for a recipe without steps, planned from its overall times. */
  stepId: string | null;
  title: string | null;
  text: string;
  kind: TimeKind;
  minutes: number;
  estimated: boolean;
  start: number;
  end: number;
}

const GUESS: Record<TimeKind, number> = { prep: 5, cook: 10, rest: 10 };
const KINDS: TimeKind[] = ['prep', 'rest', 'cook'];
const OVEN_RE = /\b(forno|inforn\w*|oven|bak(e|ed|ing)|roast\w*|four|enfourn\w*|horno|hornea\w*)\b/i;

type Timed = Omit<PrepTask, 'dishId' | 'start' | 'end'>;

const positive = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0);

/** A section's steps with a kind and a duration each. */
export function timeSection(section: PrepSection): Timed[] {
  const totals: Record<TimeKind, number> = {
    prep: positive(section.prepTimeMin), cook: positive(section.cookTimeMin), rest: positive(section.restTimeMin),
  };
  const common = { recipeId: section.recipeId, recipeTitle: section.title };
  if (section.steps.length === 0) {
    return KINDS.filter((k) => totals[k] > 0).map((kind) => ({
      ...common, id: `${section.recipeId}:${kind}`, stepId: null, title: null, text: '', kind, minutes: totals[kind], estimated: true,
    }));
  }
  const tasks: Timed[] = section.steps.map((s) => ({
    ...common, id: s.id, stepId: s.id, title: s.title, text: s.text,
    kind: timeKindOf({ description: `${s.title ?? ''} ${s.text}` }),
    minutes: positive(s.durationMin), estimated: positive(s.durationMin) === 0,
  }));
  const untimed = tasks.filter((t) => t.estimated);
  // A stated cooking or waiting time that no step owns up to: the last
  // unclaimed step is where it most likely happens.
  for (const kind of ['cook', 'rest'] as const) {
    if (totals[kind] > 0 && !tasks.some((t) => t.kind === kind)) {
      const host = [...untimed].reverse().find((t) => t.kind === 'prep');
      if (host) host.kind = kind;
    }
  }
  for (const kind of KINDS) {
    const open = untimed.filter((t) => t.kind === kind);
    if (open.length === 0) continue;
    const left = totals[kind] - tasks.filter((t) => t.kind === kind && !t.estimated).reduce((n, t) => n + t.minutes, 0);
    for (const t of open) t.minutes = left > 0 ? Math.max(1, Math.round(left / open.length)) : GUESS[kind];
  }
  return tasks;
}

// ── The schedule ────────────────────────────────────────────────────────

export type PrepWarning =
  | { type: 'oven'; titles: [string, string]; from: number; to: number }
  | { type: 'scale'; title: string; servings: number; baseServings: number }
  | { type: 'noSteps'; title: string }
  | { type: 'noTimes'; title: string };

export interface PrepSchedule {
  tasks: PrepTask[];
  /** null when there is nothing to do. */
  startAt: number | null;
  warnings: PrepWarning[];
  /** Steps whose duration the recipe does not state. */
  untimedStepIds: string[];
}

const QUIET_FROM = 23 * 60 + 30;
const QUIET_TO = 6 * 60;
const QUIET_LEN = DAY_MIN - QUIET_FROM + QUIET_TO;
/** This close to serving, an odd hour is the user's own choice. */
const QUIET_EXEMPT = 120;

/** The latest end, no later than `due`, that keeps a task out of the night. */
function beforeNight(due: number, minutes: number, serveAt: number): number {
  if (serveAt - due < QUIET_EXEMPT || minutes > DAY_MIN - QUIET_LEN) return due;
  // The night that begins on the evening before `day`, and the one after it.
  for (const day of [Math.floor(due / DAY_MIN) + 1, Math.floor(due / DAY_MIN)]) {
    const from = day * DAY_MIN - (DAY_MIN - QUIET_FROM);
    const to = day * DAY_MIN + QUIET_TO;
    if (due > from && due - minutes < to) return from;
  }
  return due;
}

export function buildPrepSchedule(dishes: PrepDish[]): PrepSchedule {
  const warnings: PrepWarning[] = [];
  const chains = dishes.map((dish, order) => {
    const steps = dish.sections.flatMap(timeSection);
    if (steps.length === 0) warnings.push({ type: 'noTimes', title: dish.title });
    else for (const s of dish.sections) if (s.steps.length === 0) warnings.push({ type: 'noSteps', title: s.title });
    if (dish.baseServings && dish.servings > dish.baseServings * 3) {
      warnings.push({ type: 'scale', title: dish.title, servings: dish.servings, baseServings: dish.baseServings });
    }
    return { dish, order, steps, due: dish.serveAt, canWait: steps.some((s) => s.kind === 'rest') };
  });

  const tasks: PrepTask[] = [];
  const busy: Array<{ start: number; end: number }> = [];
  for (;;) {
    // Whatever is needed last is placed first. On a tie the dish that must
    // go out fresh keeps the later slot; one that rests is made earlier.
    const next = chains
      .filter((c) => c.steps.length > 0)
      .sort((a, b) => b.due - a.due || Number(a.canWait) - Number(b.canWait) || a.order - b.order)[0];
    if (!next) break;
    const step = next.steps.pop()!;
    let end = next.due;
    if (step.kind !== 'rest') {
      for (;;) {
        const awake = beforeNight(end, step.minutes, next.dish.serveAt);
        const clash = step.kind === 'prep'
          ? busy.filter((b) => b.start < awake && b.end > awake - step.minutes).sort((a, b) => a.start - b.start)[0]
          : undefined;
        if (!clash && awake === end) break;
        end = clash ? clash.start : awake;
      }
    }
    const start = end - step.minutes;
    if (step.kind === 'prep') busy.push({ start, end });
    tasks.push({ ...step, id: `${next.dish.id}/${step.id}`, dishId: next.dish.id, start, end });
    next.due = start;
  }

  const position = new Map(tasks.map((t, i) => [t.id, i]));
  // Placed back to front, so a later index means an earlier step.
  tasks.sort((a, b) => a.start - b.start || position.get(b.id)! - position.get(a.id)!);

  const titleOf = new Map(dishes.map((d) => [d.id, d.title]));
  const inOven = tasks.filter((t) => t.kind === 'cook' && OVEN_RE.test(`${t.title ?? ''} ${t.text}`));
  inOven.forEach((a, i) => inOven.slice(i + 1).forEach((b) => {
    if (a.dishId === b.dishId || b.start >= a.end || a.start >= b.end) return;
    warnings.push({
      type: 'oven', titles: [titleOf.get(a.dishId)!, titleOf.get(b.dishId)!],
      from: Math.max(a.start, b.start), to: Math.min(a.end, b.end),
    });
  }));

  return {
    tasks,
    startAt: tasks.length ? tasks[0].start : null,
    warnings,
    untimedStepIds: [...new Set(tasks.filter((t) => t.estimated && t.stepId).map((t) => t.stepId!))],
  };
}

/** How many minutes late the cook already is, `now` counted from midnight
 *  of the serving day; 0 when there is still time. */
export function minutesLate(schedule: PrepSchedule, now: number, doneTaskIds: Set<string> = new Set()): number {
  const pending = schedule.tasks.filter((t) => !doneTaskIds.has(t.id));
  if (pending.length === 0) return 0;
  return Math.max(0, Math.ceil(now - pending[0].start));
}
