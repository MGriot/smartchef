// ════════════════════════════════════════════════════════════════════════
// SmartChef — the menu assistant, standalone mode
//
// A conversation in which the configured AI writes or changes a menu out of
// the library's own recipes. Nothing is saved until the user applies it, and
// applying can be undone. What the model reads and the rules its answer is
// held to are in lib/menuAssistant.ts.
//
// A conversation lives in memory, keyed by a session id, like the AI merge.
// ════════════════════════════════════════════════════════════════════════

import i18n from '../i18n';
import { query } from '../db/local';
import { getLlmSettings } from '../lib/llmSettings';
import {
  buildAssistantPrompt, buildAssistantTurns, interpretAnswer, menuFingerprint, parseAnswer, TruncatedAnswerError,
  type LibraryRecipe, type MenuDraft, type MenuExchange,
} from '../lib/menuAssistant';
import type { EventMealType } from '../lib/eventMenu';
import { callConfiguredProvider, LONG_AI_TIMEOUT_MS, type ParseMedia } from './llmParser.local';
import { applyMenuDraft, deleteMenu, getMenu, type MenuDetail } from './menus.local';

const MAX_SESSIONS = 4;
const ANSWER_TOKENS = 8192;
/** A local model writes a few tokens a second: a shorter leash, or a menu
 *  would outlast the timeout. */
const OLLAMA_ANSWER_TOKENS = 3000;

/** The menu was edited (here or by sync) after the conversation began. */
export class MenuChangedError extends Error {}

interface Session {
  id: string;
  menuId: string | null;
  lang: string;
  library: LibraryRecipe[];
  base: MenuDraft | null;
  draft: MenuDraft | null;
  exchanges: MenuExchange[];
  unknown: string[];
  /** Set by apply: the menu written, and what it held before. */
  applied: { menuId: string; before: MenuDraft | null; after: string } | null;
}

export interface MenuAssistantView {
  sessionId: string;
  menuId: string | null;
  base: MenuDraft | null;
  draft: MenuDraft | null;
  messages: Array<{ role: 'user' | 'assistant'; text: string }>;
  unknown: string[];
  recipeTitles: Record<string, string>;
}

const sessions = new Map<string, Session>();

function sessionOf(id: string): Session {
  const session = sessions.get(id);
  if (!session) throw new Error(i18n.t('planner.assistant.sessionLost'));
  return session;
}

export function toDraft(menu: MenuDetail): MenuDraft {
  return {
    kind: menu.kind, name: menu.name, date: menu.week_start.slice(0, 10), notes: menu.notes ?? null,
    mealType: (menu.meal_type as EventMealType | null) ?? null, guests: menu.guests ?? null,
    courses: menu.courses, prepSettings: menu.prep_settings,
    items: menu.items.map((i) => ({
      itemId: i.id, recipeId: i.recipeId, courseId: i.courseId, dayOfWeek: i.dayOfWeek, mealType: i.mealType as EventMealType,
      servings: i.servings, notes: i.notes, sortOrder: i.sortOrder, readyRecipeIds: i.readyRecipeIds,
    })),
  };
}

const jsonList = (raw: string | null): any[] => {
  try { const v = JSON.parse(raw ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
};

/** Three reads for the whole library, never one per recipe: each crosses
 *  the native bridge on Android. */
async function loadLibrary(lang: string): Promise<LibraryRecipe[]> {
  const [recipes, ingredients] = await Promise.all([
    query<Record<string, any>>(
      `SELECT r.id, COALESCE((SELECT rt.title FROM recipe_translations rt WHERE rt.recipe_id = r.id AND LOWER(rt.language_code) = LOWER($1) LIMIT 1), r.title) AS title,
              r.tags, r.regions, r.difficulty, r.servings, r.rating, r.times_cooked, r.is_component,
              COALESCE(r.prep_time_min, 0) + COALESCE(r.cook_time_min, 0) + COALESCE(r.rest_time_min, 0) AS minutes
         FROM recipes r WHERE r.sync_status != 'deleted' ORDER BY r.title, r.id`, [lang],
    ),
    query<{ recipe_id: string; name: string | null; seasonal_months: string | null }>(
      `SELECT ri.recipe_id, i.seasonal_months,
              COALESCE((SELECT it.translated_name FROM ingredient_translations it WHERE it.ingredient_id = i.id AND LOWER(it.language_code) = LOWER($1) LIMIT 1), i.name, sr.title) AS name
         FROM recipe_ingredients ri
         LEFT JOIN ingredients i ON i.id = ri.ingredient_id
         LEFT JOIN recipes sr ON sr.id = ri.sub_recipe_id
        WHERE ri.substitute_for IS NULL ORDER BY ri.recipe_id, ri.sort_order`, [lang],
    ),
  ]);
  const byRecipe = new Map<string, { names: string[]; months: number[] | null }>();
  for (const row of ingredients) {
    const entry = byRecipe.get(row.recipe_id) ?? { names: [], months: null };
    byRecipe.set(row.recipe_id, entry);
    if (row.name && !entry.names.includes(row.name)) entry.names.push(row.name);
    const months = jsonList(row.seasonal_months).map(Number);
    if (months.length > 0) entry.months = entry.months ? entry.months.filter((m) => months.includes(m)) : months;
  }
  return recipes.map((r) => ({
    id: r.id, title: r.title ?? '', tags: jsonList(r.tags).map(String), regions: jsonList(r.regions).map(String),
    difficulty: r.difficulty ?? null, minutes: Number(r.minutes) || 0, servings: r.servings ?? null, rating: r.rating ?? null,
    timesCooked: Number(r.times_cooked) || 0, isComponent: !!r.is_component,
    ingredients: byRecipe.get(r.id)?.names ?? [], months: byRecipe.get(r.id)?.months ?? [],
  }));
}

function viewOf(s: Session): MenuAssistantView {
  const shown = new Set([...(s.base?.items ?? []), ...(s.draft?.items ?? [])].map((i) => i.recipeId));
  return {
    sessionId: s.id, menuId: s.menuId, base: s.base, draft: s.draft, unknown: s.unknown,
    messages: s.exchanges.flatMap((e) => [{ role: 'user' as const, text: e.user }, { role: 'assistant' as const, text: e.reply }]),
    recipeTitles: Object.fromEntries(s.library.filter((r) => shown.has(r.id)).map((r) => [r.id, r.title])),
  };
}

export async function openMenuAssistant(menuId: string | null, lang?: string): Promise<MenuAssistantView> {
  const language = lang || i18n.language || 'en';
  const [menu, library] = await Promise.all([menuId ? getMenu(menuId) : null, loadLibrary(language)]);
  if (menuId && !menu) throw new Error(i18n.t('errors.menuNotFound'));
  if (library.length === 0) throw new Error(i18n.t('planner.assistant.emptyLibrary'));
  const base = menu ? toDraft(menu) : null;
  const session: Session = {
    id: crypto.randomUUID(), menuId, lang: language, library, base, draft: base, exchanges: [], unknown: [], applied: null,
  };
  sessions.set(session.id, session);
  while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
  return viewOf(session);
}

function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** One turn: a typed message, a recording, or both. */
export async function askMenuAssistant(sessionId: string, message: string, audio?: unknown): Promise<MenuAssistantView> {
  const s = sessionOf(sessionId);
  const said = message.trim().slice(0, 4000);
  const clip = audio && typeof audio === 'object' && typeof (audio as ParseMedia).data === 'string' ? (audio as ParseMedia) : null;
  if (!said && !clip) throw new Error(i18n.t('planner.assistant.emptyMessage'));

  const { provider } = await getLlmSettings();
  const today = localToday();
  const weekday = new Date().toLocaleDateString('en', { weekday: 'long' });
  const system = buildAssistantPrompt({
    library: s.library, compact: provider === 'ollama', language: s.lang, today: `${weekday} ${today}`, editing: !!s.menuId,
  });
  const { history, content } = buildAssistantTurns(s.exchanges, s.draft, s.base, s.library, said || 'My request is in the attached recording.');
  const raw = await callConfiguredProvider(content, system, clip ? [clip] : undefined, {
    history, timeoutMs: LONG_AI_TIMEOUT_MS, maxTokens: provider === 'ollama' ? OLLAMA_ANSWER_TOKENS : ANSWER_TOKENS,
  });

  let parsed: unknown;
  try {
    parsed = parseAnswer(raw);
  } catch (err) {
    if (err instanceof TruncatedAnswerError) throw new Error(i18n.t('planner.assistant.truncated'));
    throw err;
  }
  const answer = interpretAnswer(parsed, {
    library: s.library, base: s.base, current: s.draft, today, fallbackName: i18n.t('planner.newMenu'),
  });
  s.exchanges.push({ user: said || answer.heard || i18n.t('planner.assistant.voiceMessage'), reply: answer.reply || i18n.t('planner.assistant.noReply') });
  s.unknown = answer.unknown;
  if (answer.draft) s.draft = answer.draft;
  return viewOf(s);
}

export async function applyMenuAssistant(sessionId: string): Promise<{ menuId: string }> {
  const s = sessionOf(sessionId);
  if (!s.draft) throw new Error(i18n.t('planner.assistant.nothingToApply'));
  if (s.menuId) {
    const now = await getMenu(s.menuId);
    if (!now) throw new Error(i18n.t('errors.menuNotFound'));
    if (menuFingerprint(toDraft(now)) !== menuFingerprint(s.base!)) throw new MenuChangedError(i18n.t('planner.assistant.menuChanged'));
  }
  const saved = await applyMenuDraft(s.menuId, s.draft);
  if (!saved) throw new Error(i18n.t('errors.menuNotFound'));
  const after = toDraft((await getMenu(saved.id))!);
  s.applied = { menuId: saved.id, before: s.base, after: menuFingerprint(after) };
  return { menuId: saved.id };
}

/** Puts back the menu as it was before apply; a menu the assistant made is
 *  removed. Refused once the menu has been edited since. */
export async function undoMenuAssistant(sessionId: string): Promise<{ menuId: string | null }> {
  const s = sessionOf(sessionId);
  if (!s.applied) throw new Error(i18n.t('planner.assistant.nothingToApply'));
  const { menuId, before, after } = s.applied;
  const now = await getMenu(menuId);
  if (!now || menuFingerprint(toDraft(now)) !== after) throw new MenuChangedError(i18n.t('planner.assistant.undoChanged'));
  if (before) await applyMenuDraft(menuId, before);
  else await deleteMenu(menuId);
  sessions.delete(sessionId);
  return { menuId: before ? menuId : null };
}

export function closeMenuAssistant(sessionId: string): void {
  sessions.delete(sessionId);
}
