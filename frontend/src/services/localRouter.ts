// ════════════════════════════════════════════════════════════════════════
// SmartChef — Standalone-mode local router
// A tiny in-process "router" that apiFetch (lib/api.ts) calls into instead
// of making an HTTP request, when standalone mode is active and the path
// falls under /api/recipes* or /api/ingredients*|/units*|/tools*|/tags*|/techniques* —
// the narrow slice ported in this stage, plus the two /api/auth endpoints
// the AI Provider settings card needs (see dispatchAuth). Every other path
// returns `undefined` (not handled here) so the caller's existing
// native/offline logic keeps owning it unchanged, exactly as before
// standalone mode existed.
// ════════════════════════════════════════════════════════════════════════

import i18n from '../i18n';
import * as recipes from './recipes.local';
import * as ingredients from './ingredients.local';
import * as tags from './tags.local';
import * as techniques from './techniques.local';
import * as share from './share.local';
import { importSnapshot, exportSnapshot } from './backup.local';
import * as shopping from './shopping.local';
import * as menus from './menus.local';
import * as collections from './collections.local';
import * as pantry from './pantry.local';
import { getStandaloneProfile } from '../lib/standalone';
import { electronGeocode, isElectron } from '../lib/electronBridge';
import { androidGeocode } from '../lib/gitHttpBridge';
import { isValidLanguageCode } from '../lib/languages';

export interface LocalDispatchResult {
  status: number;
  data?: unknown;
  /** Extra top-level key alongside `data`, for the handful of endpoints
   *  that answer with both "the one you asked for" and "all the matches" —
   *  see dispatchGeocode(). */
  results?: unknown;
  /** More top-level keys alongside `data` — a paged list's total/hasMore. */
  meta?: Record<string, unknown>;
  error?: string;
}

const NOT_HANDLED = Symbol('not-handled');

function parseBody(init?: RequestInit): any {
  if (!init?.body) return undefined;
  return typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
}

function segmentsAndQuery(path: string): { segments: string[]; searchParams: URLSearchParams } {
  const [pathname, qs] = path.split('?');
  const segments = pathname.replace(/^\/api\//, '').split('/').filter(Boolean);
  return { segments, searchParams: new URLSearchParams(qs ?? '') };
}

async function dispatchRecipes(segments: string[], method: string, sp: URLSearchParams, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const [, id, sub, sub2] = segments; // segments[0] === 'recipes'

  // Collection endpoints, which are a verb in the id position rather than a
  // recipe id. These MUST be matched before the id-based branches below:
  // /api/recipes/filter-by-pantry has only two segments, so `sub` is
  // undefined and the `if (!sub)` block claims it first. The `parse` case
  // was already sitting below that block and had been unreachable —
  // callers got the generic "not available offline" message instead of the
  // specific one explaining that Smart Import needs a server-side LLM.
  if (id === 'filter-by-pantry' && method === 'POST') {
    const body = parseBody(init) ?? {};
    const items = Array.isArray(body.ingredients) ? body.ingredients : [];
    if (items.length === 0) return { status: 400, error: i18n.t('errors.pantryEmpty') };
    return { status: 200, data: await pantry.filterByPantry(items, body.minMatchRatio ?? 1, sp.get('lang') ?? undefined) };
  }
  // The editor's "Check with AI": audits the unsaved draft it posts and
  // answers with evidence-backed changes — see lib/recipeCheck.ts.
  if (id === 'ai-check') {
    if (method !== 'POST') return NOT_HANDLED;
    const body = parseBody(init) ?? {};
    if (!body.draft || !body.catalog) return { status: 400, error: i18n.t('errors.recipeRequired') };
    try {
      const local = await import('./recipeCheck.local');
      // Second step of a mismatch the first check found: the user chose which
      // side to believe and the model repairs the other one.
      if (sub === 'resolve') {
        if (!body.mismatch || (body.side !== 'steps' && body.side !== 'ingredients')) return { status: 400, error: i18n.t('errors.recipeRequired') };
        return { status: 200, data: await local.resolveMismatchWithAi(body.side, body.draft, body.catalog, body.mismatch) };
      }
      if (sub) return NOT_HANDLED;
      return { status: 200, data: await local.checkRecipeWithAi(body.draft, body.catalog) };
    } catch (err) {
      return { status: 502, error: err instanceof Error ? err.message : 'AI check failed' };
    }
  }
  // The editor's language bar: an AI translation of the unsaved draft,
  // returned rather than saved, so the editor fills only the empty fields
  // and the user checks it before saving — see lib/recipeTranslationDraft.ts.
  if (id === 'translate-preview') {
    if (method !== 'POST' || sub) return NOT_HANDLED;
    const body = parseBody(init) ?? {};
    if (!body.input || typeof body.lang !== 'string' || !body.lang) return { status: 400, error: i18n.t('errors.recipeRequired') };
    try {
      const { translateRecipeContent } = await import('./aiTasks.local');
      return { status: 200, data: await translateRecipeContent(body.input, body.lang) };
    } catch (err) {
      return { status: 502, error: err instanceof Error ? err.message : 'AI translation failed' };
    }
  }
  // The editor's "Merge text with AI": what a pasted text adds to the
  // unsaved draft, each change quoting that text — see lib/recipeMerge.ts.
  if (id === 'ai-merge') {
    if (method !== 'POST' || sub) return NOT_HANDLED;
    const body = parseBody(init) ?? {};
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!body.draft || !body.catalog || !text) return { status: 400, error: i18n.t('errors.recipeRequired') };
    try {
      const { mergeTextWithAi } = await import('./recipeCheck.local');
      return { status: 200, data: await mergeTextWithAi(body.draft, text, body.catalog) };
    } catch (err) {
      return { status: 502, error: err instanceof Error ? err.message : 'AI merge failed' };
    }
  }
  // "Merge with AI" over several saved recipes: the model reads them and the
  // pages they cite, writes one unified recipe, and refines it in a chat
  // with the user until they save it — see lib/recipeMergeUnified.ts.
  //   POST ai-merge-unified         {keptId, otherIds, lang} opens a merge
  //   POST ai-merge-unified/chat    {sessionId, message}     one chat turn
  //   POST ai-merge-unified/apply   {sessionId}              saves it
  //   POST ai-merge-unified/close   {sessionId}              drops it
  if (id === 'ai-merge-unified') {
    if (method !== 'POST') return NOT_HANDLED;
    const body = parseBody(init) ?? {};
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    try {
      const local = await import('./recipeMergeUnified.local');
      if (!sub) {
        const others = Array.isArray(body.otherIds) ? body.otherIds.filter((x: unknown) => typeof x === 'string') : [];
        if (typeof body.keptId !== 'string' || !body.keptId || others.length === 0) return { status: 400, error: i18n.t('errors.recipeRequired') };
        return { status: 200, data: await local.startUnifiedMerge(body.keptId, others, typeof body.lang === 'string' ? body.lang : undefined) };
      }
      if (!sessionId) return { status: 400, error: i18n.t('errors.recipeRequired') };
      if (sub === 'chat') {
        if (typeof body.message !== 'string' || !body.message.trim()) return { status: 400, error: i18n.t('errors.recipeRequired') };
        return { status: 200, data: await local.continueUnifiedMerge(sessionId, body.message) };
      }
      if (sub === 'apply') {
        const result = await local.applyUnifiedMerge(sessionId);
        if (!result) return { status: 404, error: i18n.t('errors.recipeNotFound') };
        return { status: 200, data: result };
      }
      if (sub === 'close') {
        local.closeUnifiedMerge(sessionId);
        return { status: 200, data: { success: true } };
      }
      return NOT_HANDLED;
    } catch (err) {
      return { status: 502, error: err instanceof Error ? err.message : 'AI merge failed' };
    }
  }
  if (id === 'parse') {
    if (method !== 'POST') return NOT_HANDLED;
    const body = parseBody(init) ?? {};
    const input = typeof body.input === 'string' ? body.input : '';
    // 'media' carries the file in `media` and uses `input` only for
    // whatever context the user typed, so the not-empty check below can't
    // apply to it — see llmParser.local.ts's parseRecipeLocally().
    const inputType: 'url' | 'text' | 'media' =
      body.inputType === 'url' ? 'url' : body.inputType === 'media' ? 'media' : 'text';
    if (inputType === 'media' && !body.media?.data) return { status: 400, error: i18n.t('errors.attachFileFirst') };
    if (inputType !== 'media' && !input.trim()) return { status: 400, error: i18n.t('errors.pasteRecipeFirst') };
    // Standalone mode used to answer 501 here — Smart Import needed a
    // server. It doesn't any more: llmParser.local.ts runs the same
    // pipeline on the device against whichever provider this device has
    // configured (Account -> AI Provider, stored per-device by
    // lib/llmSettings.ts), including a local Ollama.
    const { parseRecipeLocally } = await import('./llmParser.local');
    // `lang` decides which language the library catalog in the prompt is
    // labelled in — see importCatalog.local.ts.
    const lang = typeof body.lang === 'string' && body.lang.trim() ? body.lang.trim() : undefined;
    return { status: 200, data: await parseRecipeLocally({ input, inputType, media: body.media, lang }) };
  }

  if (!id) {
    if (method === 'GET') {
      const result = await recipes.listRecipes(Object.fromEntries(sp) as any);
      // A paged request (the gallery) also needs to know how many there are;
      // every other caller keeps getting the bare list it always got.
      if (sp.has('limit')) return { status: 200, data: result.data, meta: { total: result.total, hasMore: result.hasMore } };
      return { status: 200, data: result.data };
    }
    if (method === 'POST') {
      const profile = await getStandaloneProfile();
      const created = await recipes.createRecipe(parseBody(init), profile?.name ?? null);
      return { status: 201, data: created };
    }
    return NOT_HANDLED;
  }

  if (!sub) {
    if (method === 'GET') {
      const recipe = await recipes.getRecipe(id, sp.get('lang') ?? undefined, {
        withSubRecipeIngredients: sp.get('include') === 'sub_ingredients',
      });
      if (!recipe) return { status: 404, error: i18n.t('errors.recipeNotFound') };
      return { status: 200, data: recipe };
    }
    if (method === 'PUT') {
      const updated = await recipes.updateRecipe(id, parseBody(init));
      return { status: 200, data: updated };
    }
    if (method === 'DELETE') {
      await recipes.deleteRecipe(id);
      return { status: 204 };
    }
    return NOT_HANDLED;
  }

  if (sub === 'portions' && method === 'GET') {
    const servings = parseInt(sp.get('servings') ?? '4', 10);
    return { status: 200, data: await recipes.getPortions(id, servings) };
  }
  if (sub === 'cook-sequence' && method === 'GET') {
    return { status: 200, data: await recipes.getCookSequenceFor(id, sp.get('lang') ?? undefined) };
  }
  if (sub === 'rating' && method === 'PATCH') {
    const body = parseBody(init);
    await recipes.patchRating(id, body.rating ?? null);
    return { status: 200, data: { success: true } };
  }
  if (sub === 'merge' && method === 'POST') {
    const body = parseBody(init) ?? {};
    if (!body.targetId) return { status: 400, error: i18n.t('errors.recipeRequired') };
    const choices = body.choices && typeof body.choices === 'object' ? body.choices : undefined;
    const result = await recipes.mergeRecipes(id, body.targetId, choices);
    if (!result) return { status: 404, error: i18n.t('errors.recipeNotFound') };
    return { status: 200, data: result };
  }
  // Several duplicates into the recipe in the path — the compare view's
  // choices per duplicate, or the AI dialog's ticked rows.
  if (sub === 'merge-many' && method === 'POST') {
    const body = parseBody(init) ?? {};
    const sources = Array.isArray(body.sources) ? body.sources : [];
    if (sources.length === 0 || sources.some((s: any) => typeof s?.id !== 'string')) return { status: 400, error: i18n.t('errors.recipeRequired') };
    try {
      const result = await recipes.mergeRecipesMany(id, sources.map((s: any) => ({
        sourceId: s.id,
        choices: s.choices && typeof s.choices === 'object' ? s.choices : undefined,
        picks: s.picks && typeof s.picks === 'object'
          ? { ingredientIds: Array.isArray(s.picks.ingredientIds) ? s.picks.ingredientIds : [], stepIds: Array.isArray(s.picks.stepIds) ? s.picks.stepIds : [] }
          : undefined,
      })));
      if (!result) return { status: 404, error: i18n.t('errors.recipeNotFound') };
      return { status: 200, data: result };
    } catch (err) {
      return { status: 400, error: err instanceof Error ? err.message : i18n.t('recipeDetail.mergeFailed') };
    }
  }
  if (sub === 'merge-preview' && method === 'GET') {
    const targetId = sp.get('targetId');
    if (!targetId) return { status: 400, error: i18n.t('errors.recipeRequired') };
    const preview = await recipes.getRecipeMergePreview(id, targetId);
    if (!preview) return { status: 404, error: i18n.t('errors.recipeNotFound') };
    return { status: 200, data: preview };
  }
  if (sub === 'cooked' && method === 'POST') {
    const profile = await getStandaloneProfile();
    const result = await recipes.logCooked(id, profile?.name ?? null);
    if (!result) return { status: 404, error: i18n.t('errors.recipeNotFound') };
    return { status: 200, data: result };
  }
  if (sub === 'translate' && sub2 && method === 'POST') {
    const lang = sub2.trim().toLowerCase();
    if (!isValidLanguageCode(lang)) return { status: 400, error: i18n.t('errors.unsupportedLanguage', { lang: sub2 }) };
    try {
      const result = await recipes.translateRecipe(id, lang);
      if (!result) return { status: 404, error: i18n.t('errors.recipeNotFound') };
      return { status: 200, data: result };
    } catch (err) {
      return { status: 502, error: err instanceof Error ? err.message : 'Translation failed' };
    }
  }
  if (sub === 'collections' && method === 'GET') {
    return { status: 200, data: await collections.listCollectionsForRecipe(id) };
  }
  if (sub === 'nutrition' || sub === 'translate' || sub === 'collections') {
    return { status: 501, error: i18n.t('errors.notAvailableOffline', { feature: sub }) };
  }
  void sub2;
  return NOT_HANDLED;
}

/** Fills a new ingredient's missing translations (and its parent, if none
 *  was picked) from the configured AI. The English name the user typed is
 *  kept as-is. Best effort: without a reachable provider the ingredient is
 *  still created, just with the translations it came with. */
async function fillNamingWithAi(input: any): Promise<void> {
  if (typeof input?.name !== 'string' || !input.name.trim()) return;
  try {
    const [s] = await ingredients.suggestIngredientNaming([{ key: 'new', text: input.name }], { keepName: true });
    if (!s) return;
    const have = new Set<string>((input.translations ?? []).filter((t: any) => t?.text?.trim()).map((t: any) => String(t.lang).toLowerCase()));
    input.translations = [...(input.translations ?? []), ...s.translations.filter((t) => !have.has(t.lang.toLowerCase()))];
    if (!input.parentIngredientId && s.parentId) input.parentIngredientId = s.parentId;
  } catch (err) {
    console.warn('AI translation of a new ingredient failed, creating it without:', err);
  }
}

/** A new ingredient typed in the recipe's own language (`lang`, not
 *  English): the typed text is its name in THAT language, and the English
 *  base name is the AI's to find, never something the user has to type.
 *  Without a reachable AI the typed text stands in as the base name too —
 *  the Library's "Tidy with AI" gives it an English one later.
 *
 *  Returns the id of an ingredient that is already in the catalog under the
 *  resulting base name (the AI is told to reuse catalog names), after
 *  giving it the typed name for `lang` if it had none: the recipe then
 *  points at that one instead of a second "Walnuts". Null means create. */
async function nameFromLanguage(input: any, lang: string, useAi: boolean): Promise<string | null> {
  const typed = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!typed) return null;
  input.name = typed;
  const others = (Array.isArray(input.translations) ? input.translations : [])
    .filter((t: any) => typeof t?.text === 'string' && t.text.trim() && String(t.lang).toLowerCase() !== lang);
  input.translations = [{ lang, text: typed }, ...others];
  if (useAi) {
    try {
      const [s] = await ingredients.suggestIngredientNaming([{ key: 'new', text: typed }]);
      if (s) {
        if (s.name.trim()) input.name = s.name.trim();
        const have = new Set<string>(input.translations.map((t: any) => String(t.lang).toLowerCase()));
        input.translations.push(...s.translations.filter((t) => !have.has(t.lang.toLowerCase())));
        if (!input.parentIngredientId && s.parentId) input.parentIngredientId = s.parentId;
      }
    } catch (err) {
      console.warn('AI naming of a new ingredient failed, keeping the typed name as its base name:', err);
    }
  }
  const existing = await ingredients.findLiveIngredientByName(input.name);
  if (!existing) return null;
  await ingredients.addMissingIngredientTranslation(existing, lang, typed);
  return existing;
}

async function dispatchIngredients(segments: string[], method: string, sp: URLSearchParams, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const [, first, second] = segments; // segments[0] === 'ingredients'

  if (first === 'categories') {
    if (!second) {
      if (method === 'GET') return { status: 200, data: await ingredients.listCategories({ lang: sp.get('lang') ?? undefined }) };
      if (method === 'POST') return { status: 200, data: await ingredients.createCategory(parseBody(init)) };
    } else if (second === 'reorder' && method === 'PUT') {
      const ids: string[] = Array.isArray(parseBody(init)?.ids) ? parseBody(init).ids : [];
      if (ids.length === 0) return { status: 400, error: 'ids is required' };
      await ingredients.reorderCategories(ids);
      return { status: 200, data: { success: true } };
    } else {
      if (method === 'PUT') { await ingredients.updateCategory(second, parseBody(init)); return { status: 200, data: { success: true } }; }
      if (method === 'DELETE') { await ingredients.deleteCategory(second); return { status: 200, data: { success: true } }; }
    }
    return NOT_HANDLED;
  }

  if (!first) {
    if (method === 'GET') return { status: 200, data: await ingredients.listIngredients({ q: sp.get('q') ?? undefined, lang: sp.get('lang') ?? undefined }) };
    if (method === 'POST') {
      const { autoTranslate, nameLang, ...input } = parseBody(init) ?? {};
      const lang = typeof nameLang === 'string' ? nameLang.trim().toLowerCase() : '';
      if (lang && lang !== 'en') {
        const existing = await nameFromLanguage(input, lang, !!autoTranslate);
        if (existing) return { status: 200, data: { id: existing, existing: true } };
      } else if (autoTranslate) {
        await fillNamingWithAi(input);
      }
      return { status: 200, data: await ingredients.createIngredient(input) };
    }
    return NOT_HANDLED;
  }

  // AI naming: English base name, "variety of" parent and a name per
  // library language — see aiTasks.local.ts.
  if (first === 'ai-name' && method === 'POST') {
    const body = parseBody(init) ?? {};
    const items = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0) return { status: 400, error: i18n.t('errors.nothingToName') };
    try {
      return { status: 200, data: await ingredients.suggestIngredientNaming(items, { keepName: body.keepName === true }) };
    } catch (err) {
      return { status: 502, error: err instanceof Error ? err.message : 'AI naming failed' };
    }
  }
  // "Tidy with AI": naming plus category, tags, nutrition and synonyms,
  // each aspect only when asked for — see aiTasks.local.ts.
  if (first === 'ai-tidy' && method === 'POST') {
    const body = parseBody(init) ?? {};
    const a = body.aspects ?? {};
    const aspects = { naming: !!a.naming, classification: !!a.classification, nutrition: !!a.nutrition, synonyms: !!a.synonyms };
    const ids = Array.isArray(body.ids) ? body.ids.filter((x: unknown): x is string => typeof x === 'string') : [];
    // What a run still has to send, and the answers a stopped run kept —
    // see lib/ingredientTidyRun.ts.
    if (second === 'plan') {
      return { status: 200, data: await ingredients.planIngredientTidy(ids, aspects, body.force === true) };
    }
    // The user reviewed these: drop their kept answers.
    if (second === 'done') {
      await ingredients.finishIngredientTidy(ids);
      return { status: 200, data: { success: true } };
    }
    if (second) return NOT_HANDLED;
    const items = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0) return { status: 400, error: i18n.t('errors.nothingToName') };
    if (!Object.values(aspects).some(Boolean)) return { status: 400, error: i18n.t('errors.nothingToName') };
    let data;
    try {
      data = await ingredients.suggestIngredientTidy(items, aspects);
    } catch (err) {
      // Busy or rate-limited (llmParser.local.ts's ProviderUnavailableError)
      // answers 429/503 so the Library waits and re-sends this batch; any
      // other failure (no key, a rejected one) is a 502 it stops on.
      // A retired model (404) is not worth waiting for.
      const code = (err as { statusCode?: number })?.statusCode;
      const unavailable = (err as { name?: string })?.name === 'ProviderUnavailableError' && code !== 404;
      return { status: unavailable ? (code === 429 ? 429 : 503) : 502, error: err instanceof Error ? err.message : 'AI tidy failed' };
    }
    // Kept as soon as it arrives, so a run that stops later loses nothing.
    // A failed write only costs the resume: the answer still goes back.
    if (body.record === true) {
      try {
        await ingredients.recordIngredientTidy(items.map((i: { key?: unknown }) => i?.key).filter((k: unknown): k is string => typeof k === 'string'), aspects, data);
      } catch (err) {
        console.error('SmartChef: could not keep the tidy answers', err);
      }
    }
    return { status: 200, data };
  }
  // Seasonality: the months each ingredient is in season in a region —
  // see catalogTidy.local.ts.
  if (first === 'ai-season' && method === 'POST') {
    const body = parseBody(init) ?? {};
    const items = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0) return { status: 400, error: i18n.t('errors.nothingToName') };
    try {
      const { suggestSeasonality } = await import('./catalogTidy.local');
      return { status: 200, data: await suggestSeasonality(items, typeof body.region === 'string' ? body.region : '') };
    } catch (err) {
      return { status: 502, error: err instanceof Error ? err.message : 'AI seasonality failed' };
    }
  }
  if (second === 'season' && method === 'POST') {
    const body = parseBody(init) ?? {};
    const { applySeasonality } = await import('./catalogTidy.local');
    await applySeasonality(first, Array.isArray(body.seasonalMonths) ? body.seasonalMonths : []);
    return { status: 200, data: { success: true } };
  }
  if (first === 'ai-paint' && method === 'POST') return paintPicture('ingredients', init);
  if (second === 'naming' && method === 'POST') {
    await ingredients.applyIngredientNaming(first, parseBody(init) ?? {});
    return { status: 200, data: { success: true } };
  }

  if (second === 'merge' && method === 'POST') {
    const body = parseBody(init);
    return { status: 200, data: await ingredients.mergeIngredients(first, body.targetId) };
  }

  if (method === 'PUT') { await ingredients.updateIngredient(first, parseBody(init)); return { status: 200, data: { success: true } }; }
  if (method === 'DELETE') { await ingredients.deleteIngredient(first); return { status: 200, data: { success: true } }; }
  return NOT_HANDLED;
}

/** "Tidy with AI" and "missing pictures" for the catalogs that are not
 *  ingredients — see catalogTidy.local.ts and catalogDrawings.local.ts.
 *  Shared by the tools, techniques and units dispatchers below. */
async function dispatchCatalogAi(kind: 'tools' | 'techniques' | 'units', id: string, sub: string | undefined, method: string, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  if (method !== 'POST') return NOT_HANDLED;
  if (id === 'ai-tidy' && !sub) {
    const body = parseBody(init) ?? {};
    const items = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0) return { status: 400, error: i18n.t('errors.nothingToName') };
    const a = body.aspects ?? {};
    const aspects = { naming: !!a.naming, description: !!a.description, category: !!a.category, synonyms: !!a.synonyms };
    if (!Object.values(aspects).some(Boolean)) return { status: 400, error: i18n.t('errors.nothingToName') };
    try {
      const { suggestCatalogTidy } = await import('./catalogTidy.local');
      return { status: 200, data: await suggestCatalogTidy(kind, items, aspects) };
    } catch (err) {
      return { status: 502, error: err instanceof Error ? err.message : 'AI tidy failed' };
    }
  }
  if (id === 'ai-paint' && !sub && kind !== 'units') return paintPicture(kind, init);
  if (sub === 'tidy') {
    const { applyCatalogTidy } = await import('./catalogTidy.local');
    await applyCatalogTidy(kind, id, parseBody(init) ?? {});
    return { status: 200, data: { success: true } };
  }
  return NOT_HANDLED;
}

async function paintPicture(kind: 'ingredients' | 'tools' | 'techniques', init?: RequestInit): Promise<LocalDispatchResult> {
  const body = parseBody(init) ?? {};
  if (typeof body.id !== 'string' || typeof body.name !== 'string' || !body.name.trim()) return { status: 400, error: 'id and name are required' };
  try {
    const { paintCatalogPicture } = await import('./catalogDrawings.local');
    return {
      status: 200,
      data: await paintCatalogPicture({ kind, id: body.id, name: body.name, description: body.description ?? null, referencePath: body.referencePath ?? null }),
    };
  } catch (err) {
    return { status: 502, error: err instanceof Error ? err.message : 'AI picture failed' };
  }
}

async function dispatchUnits(segments: string[], method: string, sp: URLSearchParams, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const [, id, sub] = segments;
  if (!id) {
    if (method === 'GET') return { status: 200, data: await ingredients.listUnits({ lang: sp.get('lang') ?? undefined }) };
    if (method === 'POST') return { status: 200, data: await ingredients.createUnit(parseBody(init)) };
    return NOT_HANDLED;
  }
  const ai = await dispatchCatalogAi('units', id, sub, method, init);
  if (ai !== NOT_HANDLED) return ai;
  if (method === 'PUT') { await ingredients.updateUnit(id, parseBody(init)); return { status: 200, data: { success: true } }; }
  if (method === 'DELETE') { await ingredients.deleteUnit(id); return { status: 200, data: { success: true } }; }
  return NOT_HANDLED;
}

async function dispatchTools(segments: string[], method: string, sp: URLSearchParams, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const [, id, sub] = segments;
  if (!id) {
    if (method === 'GET') return { status: 200, data: await ingredients.listTools({ lang: sp.get('lang') ?? undefined, q: sp.get('q') ?? undefined }) };
    if (method === 'POST') return { status: 200, data: await ingredients.createTool(parseBody(init)) };
    return NOT_HANDLED;
  }
  const ai = await dispatchCatalogAi('tools', id, sub, method, init);
  if (ai !== NOT_HANDLED) return ai;
  if (sub === 'merge' && method === 'POST') {
    const body = parseBody(init) ?? {};
    if (!body.targetId) return { status: 400, error: i18n.t('errors.toolMergeTargetRequired') };
    return { status: 200, data: await ingredients.mergeTools(id, body.targetId) };
  }
  if (method === 'PUT') { await ingredients.updateTool(id, parseBody(init)); return { status: 200, data: { success: true } }; }
  if (method === 'DELETE') { await ingredients.deleteTool(id); return { status: 200, data: { success: true } }; }
  return NOT_HANDLED;
}

async function dispatchTags(segments: string[], method: string, sp: URLSearchParams, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const [, id, sub] = segments;
  if (!id) {
    if (method === 'GET') return { status: 200, data: await tags.listTags({ lang: sp.get('lang') ?? undefined, q: sp.get('q') ?? undefined }) };
    if (method === 'POST') return { status: 200, data: await tags.createTag(parseBody(init)) };
    return NOT_HANDLED;
  }
  if (id === 'custom') {
    if (!sub && method === 'GET') return { status: 200, data: await tags.listCustomTagsInUse() };
    if (sub === 'merge' && method === 'POST') {
      const body = parseBody(init);
      return { status: 200, data: await tags.mergeCustomTagIntoTag(body.name, body.targetTagId) };
    }
    if (sub === 'delete' && method === 'POST') {
      const body = parseBody(init);
      return { status: 200, data: await tags.deleteCustomTag(body.name) };
    }
    return NOT_HANDLED;
  }
  if (id === 'groups') {
    if (sub === 'merge' && method === 'POST') {
      const body = parseBody(init);
      return { status: 200, data: await tags.mergeTagGroups(body.sourceGroup, body.targetGroup) };
    }
    // Dissolves a group, leaving its tags ungrouped — see tags.local.ts.
    if (sub === 'delete' && method === 'POST') {
      const body = parseBody(init) ?? {};
      if (!body.groupName) return { status: 400, error: i18n.t('errors.groupNameRequired') };
      return { status: 200, data: await tags.deleteTagGroup(body.groupName) };
    }
    // Translated labels for the free-text group names — see tags.local.ts.
    if (sub === 'translations') {
      if (method === 'GET') return { status: 200, data: await tags.listTagGroupTranslations() };
      if (method === 'PUT') {
        const body = parseBody(init) ?? {};
        if (!body.groupName) return { status: 400, error: i18n.t('errors.groupNameRequired') };
        return { status: 200, data: await tags.setTagGroupTranslations(body.groupName, body.translations ?? []) };
      }
    }
    return NOT_HANDLED;
  }
  if (sub === 'merge' && method === 'POST') {
    const body = parseBody(init);
    return { status: 200, data: await tags.mergeTags(id, body.targetId) };
  }
  if (method === 'PUT') { await tags.updateTag(id, parseBody(init)); return { status: 200, data: { success: true } }; }
  if (method === 'DELETE') { return { status: 200, data: await tags.deleteTag(id) }; }
  return NOT_HANDLED;
}

async function dispatchTechniques(segments: string[], method: string, sp: URLSearchParams, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const [, id, sub] = segments;
  if (!id) {
    if (method === 'GET') return { status: 200, data: await techniques.listTechniques({ lang: sp.get('lang') ?? undefined, q: sp.get('q') ?? undefined }) };
    if (method === 'POST') return { status: 200, data: await techniques.createTechnique(parseBody(init)) };
    return NOT_HANDLED;
  }
  const ai = await dispatchCatalogAi('techniques', id, sub, method, init);
  if (ai !== NOT_HANDLED) return ai;
  if (sub === 'merge' && method === 'POST') {
    const body = parseBody(init) ?? {};
    if (!body.targetId) return { status: 400, error: i18n.t('errors.techniqueMergeTargetRequired') };
    return { status: 200, data: await techniques.mergeTechniques(id, body.targetId) };
  }
  if (method === 'PUT') { await techniques.updateTechnique(id, parseBody(init)); return { status: 200, data: { success: true } }; }
  if (method === 'DELETE') { await techniques.deleteTechnique(id); return { status: 200, data: { success: true } }; }
  return NOT_HANDLED;
}

/** Whole-library backup export/import — see backup.local.ts. The Backup &
 *  Restore card (Account.tsx) is exactly as useful standalone as it is in
 *  server mode: a portable snapshot to save wherever you like or move to
 *  another device, independent of whether Folder Sync is even set up. */
async function dispatchBackup(segments: string[], method: string, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const [, action] = segments;
  if (action === 'export' && method === 'GET') {
    return { status: 200, data: await exportSnapshot() };
  }
  if (action === 'import' && method === 'POST') {
    const summary = await importSnapshot(parseBody(init));
    return { status: 200, data: summary };
  }
  return NOT_HANDLED;
}

/** Standalone-mode equivalent of backend/src/routes/geocode.ts. Electron
 *  routes the Nominatim request through its main process (Node's fetch,
 *  not subject to CORS or the WebView's header restrictions — see
 *  lib/electronBridge.ts's electronGeocode()); Android routes it through
 *  the same GitHttpPlugin native request gitRemoteTransport.ts already
 *  uses for git servers (see lib/gitHttpBridge.ts's androidGeocode()) —
 *  neither is a browser fetch(), so both can set the User-Agent header
 *  Nominatim's usage policy requires, which a plain renderer fetch()
 *  can't. Either way, no match/any failure resolves to null, which
 *  RegionPicker.tsx/RegionsMap.tsx already treat as "not geocoded yet,"
 *  not an error. */
/** Only the export half of backend/src/routes/share.ts is ported — see
 *  share.local.ts's header. Import and collection export fall through to
 *  the NOT_HANDLED branch, which answers with a clear "not available
 *  offline yet" rather than trying to reach a server that isn't there. */
async function dispatchShare(segments: string[], method: string, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const [, kind, id, action] = segments; // segments[0] === 'share'

  if (kind === 'recipes' && id === 'export-bulk' && method === 'POST') {
    const body = parseBody(init);
    const recipeIds: string[] = Array.isArray(body?.recipeIds) ? body.recipeIds : [];
    if (recipeIds.length === 0) return { status: 400, error: 'recipeIds is required' };
    return { status: 200, data: await share.exportRecipesBulk(recipeIds) };
  }

  if (kind === 'recipes' && id && action === 'export' && method === 'GET') {
    const bundle = await share.exportRecipe(id);
    if (!bundle) return { status: 404, error: i18n.t('errors.recipeNotFound') };
    return { status: 200, data: bundle };
  }

  // "Send a copy" (recipeShare.local.ts): what the recipe page exports in
  // standalone mode, and the one file shape its importer reads.
  if (kind === 'recipes' && id && action === 'copy' && method === 'GET') {
    const exists = await share.exportRecipe(id);
    if (!exists) return { status: 404, error: i18n.t('errors.recipeNotFound') };
    const { buildShareFile } = await import('./recipeShare.local');
    const { getDeviceName } = await import('../lib/sync/gitSync');
    return { status: 200, data: await buildShareFile([id], await getDeviceName().catch(() => null)) };
  }

  if (kind === 'recipes' && id === 'import-bundle' && method === 'POST') {
    const body = parseBody(init);
    const { importShareFile, isShareFile } = await import('./recipeShare.local');
    if (!isShareFile(body)) return { status: 400, error: i18n.t('import.notShareFile') };
    const report = await importShareFile(body);
    // The import screen's shape (RecipeImport.tsx BundleImportResult).
    return {
      status: 200,
      data: {
        recipeIds: report.recipes.map((r) => r.id),
        matchedIngredients: report.items.ingredients.map((i) => ({ ingredientName: i.name, isNew: i.isNew, confidence: 1 })),
        matchedTools: [...report.items.tools, ...report.items.techniques].map((i) => ({ toolName: i.name, isNew: i.isNew })),
        warnings: [],
      },
    };
  }

  return NOT_HANDLED;
}

/** The pantry — see pantry.local.ts. */
async function dispatchPantry(segments: string[], method: string, sp: URLSearchParams, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const [, id] = segments; // segments[0] === 'pantry'

  if (!id) {
    if (method === 'GET') return { status: 200, data: await pantry.listPantry(sp.get('lang') ?? undefined) };
    if (method === 'PUT') {
      const body = parseBody(init) ?? {};
      if (!body.ingredientId) return { status: 400, error: i18n.t('errors.ingredientRequired') };
      return { status: 200, data: await pantry.putPantryItem(body) };
    }
    return NOT_HANDLED;
  }
  if (method === 'DELETE') {
    await pantry.deletePantryItem(id);
    return { status: 200, data: { success: true } };
  }
  return NOT_HANDLED;
}

/** Recipe collections — see collections.local.ts. */
async function dispatchCollections(segments: string[], method: string, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const [, id, sub, recipeId] = segments; // segments[0] === 'collections'

  if (!id) {
    if (method === 'GET') return { status: 200, data: await collections.listCollections() };
    if (method === 'POST') {
      const body = parseBody(init) ?? {};
      if (!body.name) return { status: 400, error: i18n.t('errors.nameRequired') };
      return { status: 201, data: await collections.createCollection(body) };
    }
    return NOT_HANDLED;
  }

  if (!sub) {
    if (method === 'GET') {
      const found = await collections.getCollection(id);
      return found ? { status: 200, data: found } : { status: 404, error: i18n.t('errors.collectionNotFound') };
    }
    if (method === 'PUT') {
      const body = parseBody(init) ?? {};
      if (!body.name) return { status: 400, error: i18n.t('errors.nameRequired') };
      const ok = await collections.updateCollection(id, body);
      return ok ? { status: 200, data: { success: true } } : { status: 404, error: i18n.t('errors.collectionNotFound') };
    }
    if (method === 'DELETE') {
      const ok = await collections.deleteCollection(id);
      return ok ? { status: 200, data: { success: true } } : { status: 404, error: i18n.t('errors.collectionNotFound') };
    }
    return NOT_HANDLED;
  }

  if (sub === 'recipes') {
    if (!recipeId && method === 'POST') {
      const body = parseBody(init) ?? {};
      if (!body.recipeId) return { status: 400, error: i18n.t('errors.recipeRequired') };
      const ok = await collections.addRecipeToCollection(id, body.recipeId);
      return ok ? { status: 201, data: { success: true } } : { status: 404, error: i18n.t('errors.collectionNotFound') };
    }
    if (recipeId && method === 'DELETE') {
      await collections.removeRecipeFromCollection(id, recipeId);
      return { status: 200, data: { success: true } };
    }
  }

  return NOT_HANDLED;
}

/** Cook history read side — see collections.local.ts's listCookLog(). */
async function dispatchCookLog(method: string, sp: URLSearchParams): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  if (method !== 'GET') return NOT_HANDLED;
  return { status: 200, data: await collections.listCookLog(sp.get('from'), sp.get('to')) };
}

/** Weekly menus / the Planner — see menus.local.ts. */
async function dispatchMenus(segments: string[], method: string, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const [, menuId, sub, itemId] = segments; // segments[0] === 'menus'

  // The AI assistant, a conversation tied together by a session id:
  //   POST assistant         {menuId | null, lang}             opens it, no AI call
  //   POST assistant/chat    {sessionId, message, audio?}      one turn
  //   POST assistant/apply   {sessionId}                       saves the menu
  //   POST assistant/undo    {sessionId}                       puts back what was there
  //   POST assistant/close   {sessionId}
  //   POST assistant/voice                                  how a recording can be sent
  //   POST assistant/transcribe {data, lang}                a recording as text
  if (menuId === 'assistant') {
    if (method !== 'POST') return NOT_HANDLED;
    const body = parseBody(init) ?? {};
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    const local = await import('./menuAssistant.local');
    try {
      if (!sub) return { status: 200, data: await local.openMenuAssistant(typeof body.menuId === 'string' ? body.menuId : null, typeof body.lang === 'string' ? body.lang : undefined) };
      if (sub === 'chat') return { status: 200, data: await local.askMenuAssistant(sessionId, typeof body.message === 'string' ? body.message : '', body.audio) };
      if (sub === 'apply') return { status: 200, data: await local.applyMenuAssistant(sessionId) };
      if (sub === 'undo') return { status: 200, data: await local.undoMenuAssistant(sessionId) };
      if (sub === 'voice' || sub === 'transcribe') {
        const { recordingMode, transcribe } = await import('./transcribe.local');
        const settings = await (await import('../lib/llmSettings')).getLlmSettings();
        if (sub === 'voice') return { status: 200, data: { mode: await recordingMode(settings) } };
        const text = await transcribe(settings, String(body.data ?? ''), String(body.lang ?? ''), i18n.t('voice.unsupported'));
        return { status: 200, data: { text } };
      }
      if (sub === 'close') { local.closeMenuAssistant(sessionId); return { status: 200, data: { success: true } }; }
      return NOT_HANDLED;
    } catch (err) {
      const conflict = err instanceof local.MenuChangedError;
      return { status: conflict ? 409 : 502, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // Durations for steps that state none: POST step-times asks the AI and
  // saves nothing, POST step-times/save writes the ones the user accepted.
  if (menuId === 'step-times') {
    if (method !== 'POST') return NOT_HANDLED;
    const body = parseBody(init) ?? {};
    const times = await import('./stepTimes.local');
    if (sub === 'save') return { status: 200, data: await times.saveStepTimes(body.times) };
    if (sub) return NOT_HANDLED;
    try {
      return { status: 200, data: await times.estimateStepTimes(body.steps) };
    } catch (err) {
      return { status: 502, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (!menuId) {
    if (method === 'GET') return { status: 200, data: await menus.listMenus() };
    if (method === 'POST') {
      const body = parseBody(init) ?? {};
      if (!body.name || !body.weekStart) return { status: 400, error: i18n.t('errors.menuFieldsRequired') };
      return { status: 201, data: await menus.createMenu(body) };
    }
    return NOT_HANDLED;
  }

  if (!sub) {
    if (method === 'GET') {
      const menu = await menus.getMenu(menuId);
      return menu ? { status: 200, data: menu } : { status: 404, error: i18n.t('errors.menuNotFound') };
    }
    if (method === 'DELETE') { await menus.deleteMenu(menuId); return { status: 200, data: { success: true } }; }
    if (method === 'PATCH') {
      const ok = await menus.updateMenu(menuId, parseBody(init) ?? {});
      return ok ? { status: 200, data: { success: true } } : { status: 404, error: i18n.t('errors.menuNotFound') };
    }
    return NOT_HANDLED;
  }

  if (sub === 'nutrition' && method === 'GET') {
    return { status: 200, data: await menus.menuNutrition(menuId) };
  }

  if (sub === 'items') {
    if (!itemId && method === 'POST') {
      const body = parseBody(init) ?? {};
      // An event menu's dishes have no weekday — they sit in a course.
      if (!body.recipeId || (typeof body.dayOfWeek !== 'number' && typeof body.courseId !== 'string')) {
        return { status: 400, error: i18n.t('errors.menuItemFieldsRequired') };
      }
      const created = await menus.addMenuItem(menuId, body);
      return created ? { status: 201, data: created } : { status: 404, error: i18n.t('errors.menuNotFound') };
    }
    if (itemId && method === 'PATCH') {
      const ok = await menus.updateMenuItem(menuId, itemId, parseBody(init) ?? {});
      return ok ? { status: 200, data: { success: true } } : { status: 404, error: i18n.t('errors.itemNotFound') };
    }
    if (itemId && method === 'DELETE') {
      await menus.removeMenuItem(menuId, itemId);
      return { status: 200, data: { success: true } };
    }
  }

  return NOT_HANDLED;
}

/** Shopping lists — see shopping.local.ts. */
async function dispatchShopping(segments: string[], method: string, sp: URLSearchParams, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const [, first, second, itemId, action] = segments; // segments[0] === 'shopping'
  const lang = sp.get('lang') || undefined;

  if (!first) {
    if (method === 'GET') return { status: 200, data: await shopping.listShoppingLists() };
    return NOT_HANDLED;
  }

  if (first === 'generate' && method === 'POST') {
    const body = parseBody(init) ?? {};
    // Either source resolves to the same {recipeId, servings}[] the
    // aggregator takes — a menu is just a saved set of those.
    const recipes: Array<{ recipeId: string; servings: number }> = body.menuId
      ? await menus.menuRecipesForShopping(body.menuId)
      : Array.isArray(body.recipes) ? body.recipes : [];
    if (recipes.length === 0) {
      return { status: 400, error: body.menuId ? 'That menu has no recipes planned yet.' : 'Pick at least one recipe first.' };
    }
    const listName = typeof body.listName === 'string' && body.listName.trim() ? body.listName.trim() : 'Shopping List';
    return { status: 201, data: await shopping.generateShoppingList(recipes, listName, body.menuId ?? null, lang) };
  }

  // /shopping/:listId/update — the menu changed since the list was made
  if (second === 'update' && method === 'POST') {
    const list = await shopping.loadShoppingList(first);
    if (!list) return { status: 404, error: i18n.t('errors.shoppingListNotFound') };
    const recipes = list.menuId ? await menus.menuRecipesForShopping(list.menuId) : [];
    if (recipes.length === 0) return { status: 400, error: i18n.t('shopping.menuEmpty') };
    return { status: 200, data: await shopping.updateShoppingList(first, recipes, lang) };
  }

  // /shopping/:listId/items/:itemId/check
  if (second === 'items' && itemId && action === 'check' && method === 'PATCH') {
    const body = parseBody(init) ?? {};
    const ok = await shopping.setItemChecked(first, itemId, !!body.checked, (await getStandaloneProfile())?.name ?? null);
    return ok ? { status: 200, data: { ok: true } } : { status: 404, error: i18n.t('errors.itemNotFound') };
  }

  if (second === 'export' && method === 'GET') {
    const list = await shopping.loadShoppingList(first, lang);
    if (!list) return { status: 404, error: i18n.t('errors.shoppingListNotFound') };
    return { status: 200, data: { markdown: shopping.exportShoppingListMarkdown(list) } };
  }

  if (!second && method === 'GET') {
    const list = await shopping.loadShoppingList(first, lang);
    if (!list) return { status: 404, error: i18n.t('errors.shoppingListNotFound') };
    return { status: 200, data: list };
  }

  if (!second && method === 'DELETE') {
    const ok = await shopping.deleteShoppingList(first);
    return ok ? { status: 200, data: { success: true } } : { status: 404, error: i18n.t('errors.shoppingListNotFound') };
  }

  return NOT_HANDLED;
}

async function dispatchGeocode(sp: URLSearchParams): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const q = sp.get('q');
  if (!q) return { status: 400, error: 'Missing q' };
  // `limit` > 1 turns this from "resolve this place" into the search the
  // region picker offers city/sub-region suggestions from. `data` stays the
  // first match so callers that predate the search box are unaffected.
  const limit = Math.min(8, Math.max(1, Math.trunc(Number(sp.get('limit')) || 1)));
  // `shape=1` asks for the place's outline as well. Opt-in, because the
  // picker's as-you-type search wants six cheap answers and only the one
  // chosen place needs an outline.
  const shape = sp.get('shape') === '1';
  const results = isElectron() ? await electronGeocode(q, limit, shape) : await androidGeocode(q, limit, shape);
  if (!results.length) return { status: 404, error: i18n.t('errors.noMatch') };
  return { status: 200, data: results[0], results };
}

// ── /api/auth ────────────────────────────────────────────────────────────
// Standalone mode has no account row and no session, so almost nothing
// under /api/auth means anything here — but the AI Provider settings card
// (Account.tsx's LlmProviderCard) is rendered in BOTH modes and talks to
// these endpoints (config, save, model list). Without them the card fell through to
// the network path and failed with "No server configured — connect to your
// SmartChef server first", which is both wrong (this device deliberately
// has no server) and a dead end: there was no way to save a Gemini/
// Anthropic/OpenAI key at all in offline mode.
//
// Identity is deliberately NOT handled here. In standalone mode the
// name/avatar form is StandaloneProfileCard, which writes the profile row
// directly through lib/standalone.ts — so a PUT carrying username or
// password is a caller that thinks it's talking to a server, and saying so
// beats silently dropping it.
async function dispatchAuth(segments: string[], method: string, init?: RequestInit): Promise<LocalDispatchResult | typeof NOT_HANDLED> {
  const [, action] = segments; // segments[0] === 'auth'
  const { getLlmConfigSummary, updateLlmSettings } = await import('../lib/llmSettings');

  if (action === 'llm-config' && method === 'GET') {
    return { status: 200, data: await getLlmConfigSummary() };
  }

  // The provider's own model list, for the card's model picker. A POST so
  // a key typed but not saved yet can travel in the body, never in a URL;
  // without one, the key this device has saved is used.
  if (action === 'llm-models' && method === 'POST') {
    const body = parseBody(init) ?? {};
    const { getLlmSettings, DEFAULT_OLLAMA_URL, LLM_PROVIDERS } = await import('../lib/llmSettings');
    const { listAvailableModels, ModelListError } = await import('../lib/llmModels');
    const provider = (LLM_PROVIDERS as readonly string[]).includes(body.provider) ? body.provider as (typeof LLM_PROVIDERS)[number] : null;
    if (!provider) return { status: 400, error: 'Unknown provider' };
    const settings = await getLlmSettings();
    const typedUrl = typeof body.ollamaUrl === 'string' ? body.ollamaUrl.trim() : '';
    const ollamaUrl = typedUrl || settings.ollamaUrl || DEFAULT_OLLAMA_URL;
    let apiKey: string | undefined;
    if (provider !== 'ollama') {
      apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : settings.keys[provider] ?? '';
      if (!apiKey) return { status: 400, error: i18n.t('account.llm.modelsNeedKey') };
    }
    try {
      return { status: 200, data: { models: await listAvailableModels(provider, { apiKey, ollamaUrl }) } };
    } catch (err) {
      const { isConnectionRefused } = await import('./llmParser.local');
      if (provider === 'ollama' && isConnectionRefused(err)) {
        return { status: 502, error: i18n.t('account.llm.ollamaNotRunning', { url: ollamaUrl.replace(/\/+$/, '') }) };
      }
      if (err instanceof ModelListError && (err.statusCode === 400 || err.statusCode === 401 || err.statusCode === 403)) {
        return { status: 502, error: i18n.t('account.llm.modelsBadKey', { detail: err.message }) };
      }
      return { status: 502, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (action === 'account' && method === 'PUT') {
    const body = parseBody(init) ?? {};
    if (body.username !== undefined || body.password !== undefined) {
      return { status: 400, error: i18n.t('errors.offlineNoPassword') };
    }
    // Same patch semantics as the backend route: a field that is absent
    // stays as it is, an empty string clears it. That is what lets the
    // settings form send only the key the user actually typed instead of
    // wiping the other providers' keys on every save.
    await updateLlmSettings({
      provider: body.llmProvider,
      ollamaUrl: body.ollamaUrl,
      anthropicApiKey: body.anthropicApiKey,
      geminiApiKey: body.geminiApiKey,
      openaiApiKey: body.openaiApiKey,
      models: body.llmModels,
    });
    return { status: 200, data: { success: true } };
  }

  return NOT_HANDLED;
}

/** Returns `null` when `path` isn't under a prefix this stage owns at all
 *  (caller should fall through to its existing native-server/offline-cache
 *  behavior, unaffected). Returns a result object — possibly a 501 "not
 *  available offline yet" — for anything under /api/recipes*,
 *  /api/ingredients*, /api/units*, /api/tools*, /api/tags*, /api/techniques* even if that specific
 *  sub-route isn't implemented, since silently falling through there would
 *  incorrectly try to reach a server that (in standalone mode) doesn't
 *  exist. /api/auth is the exception to that rule — see dispatchAuth. */
export async function dispatchLocal(path: string, init?: RequestInit): Promise<LocalDispatchResult | null> {
  const { segments, searchParams } = segmentsAndQuery(path);
  const method = (init?.method ?? 'GET').toUpperCase();

  if (!['recipes', 'ingredients', 'units', 'tools', 'tags', 'techniques', 'backup', 'geocode', 'share', 'shopping', 'menus', 'collections', 'cook-log', 'pantry', 'auth'].includes(segments[0])) {
    return null;
  }

  // A thrown error here (a SQL error from a stale local schema, a bad body
  // shape, ...) would otherwise propagate out of apiFetch uncaught, past
  // every caller's `catch` block as a bare, unhelpful "Network error" —
  // wrong (nothing about this is a network problem) and useless for
  // diagnosing the real cause. Surface it as a normal error response instead.
  let result: LocalDispatchResult | typeof NOT_HANDLED;
  try {
    if (segments[0] === 'recipes') result = await dispatchRecipes(segments, method, searchParams, init);
    else if (segments[0] === 'ingredients') result = await dispatchIngredients(segments, method, searchParams, init);
    else if (segments[0] === 'units') result = await dispatchUnits(segments, method, searchParams, init);
    else if (segments[0] === 'tools') result = await dispatchTools(segments, method, searchParams, init);
    else if (segments[0] === 'tags') result = await dispatchTags(segments, method, searchParams, init);
    else if (segments[0] === 'shopping') result = await dispatchShopping(segments, method, searchParams, init);
    else if (segments[0] === 'menus') result = await dispatchMenus(segments, method, init);
    else if (segments[0] === 'collections') result = await dispatchCollections(segments, method, init);
    else if (segments[0] === 'cook-log') result = await dispatchCookLog(method, searchParams);
    else if (segments[0] === 'pantry') result = await dispatchPantry(segments, method, searchParams, init);
    else if (segments[0] === 'techniques') result = await dispatchTechniques(segments, method, searchParams, init);
    else if (segments[0] === 'geocode') result = await dispatchGeocode(searchParams);
    else if (segments[0] === 'share') result = await dispatchShare(segments, method, init);
    else if (segments[0] === 'auth') result = await dispatchAuth(segments, method, init);
    else result = await dispatchBackup(segments, method, init);
  } catch (err) {
    console.error(`Local dispatch failed for ${method} ${path}:`, err);
    return { status: 500, error: err instanceof Error ? err.message : String(err) };
  }

  if (result === NOT_HANDLED) {
    // /api/auth is the one PARTIAL namespace here: dispatchAuth claims only
    // the LLM-settings endpoints, and everything else under it has to
    // keep falling through to apiFetch's pre-existing handling rather than
    // becoming a hard 501 — /api/auth/status in particular, whose
    // tryServeFromCache() branch serves the cached account offline.
    if (segments[0] === 'auth') return null;
    return { status: 501, error: i18n.t('errors.actionNotAvailableOffline') };
  }
  return result;
}
