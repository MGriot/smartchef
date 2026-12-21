// ════════════════════════════════════════════════════════════════════════
// SmartChef — Ingredients/Units/Tools (standalone port)
// Ported from backend/src/routes/ingredients.ts. Route handlers become
// plain async functions called directly from localRouter.ts — no Express,
// no HTTP layer. Two structural changes throughout:
//   - json_agg(...)/json_build_object(...) subqueries (Postgres nests
//     translations/tags into each row DB-side) → fetched as separate flat
//     queries per row and assembled here in TS instead.
//   - ILIKE → LIKE (SQLite's LIKE is already ASCII-case-insensitive).
// Zod request validation is deliberately dropped — unlike the server route,
// this runs in the same process as its only caller (the frontend UI that
// already controls the request shape), so it's not a real trust boundary.
// ════════════════════════════════════════════════════════════════════════

import { query, queryOne, inPlaceholders, chunk } from "../db/local";
import { freshPortableId, portableToolId } from "./syncExtras.local";

function newId(): string {
  return crypto.randomUUID();
}

// See recipes.local.ts's syncRecipe() for the same fire-and-forget +
// dynamic-import rationale. Exported so conflicts.local.ts's
// applyResolvedConflict() can re-commit a resolved field into the Hidden
// Clone — resolving a conflict only updates Local Storage's own row on its
// own; without this, the resolution would never reach the Sync Folder or
// any other device.
export async function syncIngredient(id: string): Promise<void> {
  try {
    // category_name rides along because category ids are per-device random
    // — it is what the receiving device files the ingredient under (see
    // conflicts.local.ts getMergeableFieldNames()).
    const row = await queryOne<Record<string, unknown>>(
      `SELECT i.*, c.name AS category_name FROM ingredients i
         LEFT JOIN ingredient_categories c ON c.id = i.category_id
        WHERE i.id=$1`,
      [id]
    );
    if (!row) return;
    const [{ writeEntityFile }, { readExtraFields }] = await Promise.all([import('../lib/sync/gitSync'), import('./syncExtras.local')]);
    await writeEntityFile('ingredients', id, { ...row, ...(await readExtraFields('ingredient', id, row)) });
  } catch (err) {
    console.error('SmartChef sync (ingredient) failed:', err);
  }
}

/** Re-writes every local ingredient's entity file regardless of whether
 *  anything actually changed — normal create/update calls only ever touch
 *  the one row involved, so a row whose file never made it into the sync
 *  folder (an import that predates a sync bug fix, a sync target that got
 *  reset/corrupted, ...) has no other way to catch up short of editing it
 *  by hand. Called when pointing Folder Sync at a folder — see
 *  Account.tsx's handleChangeFolder() — so a freshly chosen target starts
 *  populated instead of empty until each row happens to be edited again. */
export async function resyncAllIngredients(onProgress?: (done: number, total: number) => void): Promise<number> {
  const rows = await query<{ id: string }>("SELECT id FROM ingredients WHERE sync_status != 'deleted'");
  for (let i = 0; i < rows.length; i++) {
    await syncIngredient(rows[i].id);
    onProgress?.(i + 1, rows.length);
  }
  return rows.length;
}

// ── Ingredients ────────────────────────────────────────────────────────

export interface ListIngredientsParams {
  q?: string;
  lang?: string;
}

/** Result cap applied ONLY to the `q` search path, where the caller wants a
 *  short pick-list rather than the whole library (RecipeImport.tsx's
 *  runSearch() slices to 8 anyway). The unfiltered path is deliberately
 *  uncapped: every one of its callers — LibraryIngredients.tsx,
 *  LibrarySeasonality.tsx, RecipeCreate.tsx, RecipeDetail.tsx and
 *  localMatcher.ts — consumes the whole list client-side (grouping it by
 *  category, or matching against it), so a cap there doesn't paginate,
 *  it just silently deletes ingredients from the UI. A shared `LIMIT 200`
 *  used to sit here and did exactly that: with 220 ingredients ordered by
 *  category name, the entire last-sorting category ("Vegetables & Produce")
 *  fell past row 200 and rendered as an empty section, and localMatcher.ts
 *  couldn't see those rows either, so importing a recipe naming one of them
 *  created a duplicate ingredient instead of matching the existing row. */
const SEARCH_RESULT_LIMIT = 200;

export async function listIngredients({ q, lang }: ListIngredientsParams) {
  const params: unknown[] = [];
  let where = `WHERE i.sync_status != 'deleted'`;
  if (q) {
    // Matches on the canonical name OR any synonym — synonyms is a
    // JSON-encoded array, so this is a plain substring match against its
    // serialized text rather than a real per-element search, same
    // trade-off db/local.ts's other JSON-array columns already make.
    params.push(`%${q}%`, `%${q}%`);
    let clause = `i.name LIKE $${params.length - 1} OR i.synonyms LIKE $${params.length}`;
    // Also search the content-language name. Without this the Import review
    // step's "search existing" box was English-only: typing "burro" matched
    // nothing at all, because `q` only ever hit the base name and the
    // JSON-encoded synonyms. The translated name lives in a side table, so
    // this is an EXISTS rather than another column to LIKE against, and it
    // only applies when a language is actually in play.
    if (lang) {
      params.push(`%${q}%`, lang);
      clause += ` OR EXISTS (SELECT 1 FROM ingredient_translations tr
                             WHERE tr.ingredient_id = i.id
                               AND tr.translated_name LIKE $${params.length - 1}
                               AND LOWER(tr.language_code) = LOWER($${params.length}))`;
    }
    where += ` AND (${clause})`;
  }

  const rows = await query<Record<string, unknown>>(
    `SELECT i.*, ic.name AS category_name, ic.icon AS category_icon, ic.color AS category_color,
            p.name AS parent_name
     FROM ingredients i
     LEFT JOIN ingredient_categories ic ON ic.id = i.category_id
     LEFT JOIN ingredients p ON p.id = i.parent_ingredient_id
     ${where}
     ORDER BY COALESCE(ic.name, 'Uncategorized'), i.name
     ${q ? `LIMIT ${SEARCH_RESULT_LIMIT}` : ''}`,
    params
  );
  if (rows.length === 0) return [];

  // Everything below resolves translations/tags for the WHOLE result set in
  // a fixed number of queries instead of once (or once per tag) per row.
  // With the LIMIT gone this is what keeps the page affordable: the old
  // per-row version cost roughly `rows x 3 + tags` sequential bridge
  // round-trips, which grew without bound as the library grew — the exact
  // N+1 shape docs/plans/2026-08-22-android-performance-plan.md exists to
  // stamp out.
  const ids = rows.map(r => r.id as string);

  const translationsByIngredient = new Map<string, Array<{ language_code: string; translated_name: string }>>();
  for (const idBatch of chunk(ids)) {
    const p: unknown[] = [];
    const trs = await query<{ ingredient_id: string; language_code: string; translated_name: string }>(
      `SELECT ingredient_id, language_code, translated_name
       FROM ingredient_translations WHERE ingredient_id IN (${inPlaceholders(p, idBatch)})`,
      p
    );
    for (const t of trs) {
      const list = translationsByIngredient.get(t.ingredient_id);
      if (list) list.push(t);
      else translationsByIngredient.set(t.ingredient_id, [t]);
    }
  }

  const categoryNameByCategoryId = new Map<string, string>();
  const categoryIds = [...new Set(rows.map(r => r.category_id).filter(Boolean))] as string[];
  if (lang && categoryIds.length > 0) {
    for (const catBatch of chunk(categoryIds)) {
      const p: unknown[] = [];
      const placeholders = inPlaceholders(p, catBatch);
      p.push(lang);
      const cts = await query<{ category_id: string; name: string }>(
        `SELECT category_id, name FROM ingredient_category_translations
         WHERE category_id IN (${placeholders}) AND LOWER(language_code) = LOWER($${p.length})`,
        p
      );
      for (const c of cts) categoryNameByCategoryId.set(c.category_id, c.name);
    }
  }

  const tagRowsByIngredient = new Map<string, Array<{ id: string; name: string; color: string | null; icon: string | null }>>();
  const allTagIds = new Set<string>();
  for (const idBatch of chunk(ids)) {
    const p: unknown[] = [];
    const tagRows = await query<{ ingredient_id: string; id: string; name: string; color: string | null; icon: string | null }>(
      `SELECT igt.ingredient_id, tg.id, tg.name, tg.color, tg.icon
       FROM ingredient_tags igt
       JOIN tags tg ON tg.id = igt.tag_id
       WHERE igt.ingredient_id IN (${inPlaceholders(p, idBatch)})`,
      p
    );
    for (const t of tagRows) {
      allTagIds.add(t.id);
      const list = tagRowsByIngredient.get(t.ingredient_id);
      if (list) list.push(t);
      else tagRowsByIngredient.set(t.ingredient_id, [t]);
    }
  }

  const tagTranslationByTagId = new Map<string, string>();
  if (lang && allTagIds.size > 0) {
    for (const tagBatch of chunk([...allTagIds])) {
      const p: unknown[] = [];
      const placeholders = inPlaceholders(p, tagBatch);
      p.push(lang);
      const tts = await query<{ tag_id: string; name: string }>(
        `SELECT tag_id, name FROM tag_translations
         WHERE tag_id IN (${placeholders}) AND LOWER(language_code) = LOWER($${p.length})`,
        p
      );
      for (const t of tts) tagTranslationByTagId.set(t.tag_id, t.name);
    }
  }

  return rows.map(row => {
    const id = row.id as string;
    const translations = translationsByIngredient.get(id) ?? [];
    const translatedName = lang
      ? translations.find(t => t.language_code.toLowerCase() === lang.toLowerCase())?.translated_name ?? null
      : null;
    const translatedCategoryName = lang && row.category_id
      ? categoryNameByCategoryId.get(row.category_id as string) ?? row.category_name
      : row.category_name;

    const tags = (tagRowsByIngredient.get(id) ?? []).map(t => ({
      id: t.id,
      name: t.name,
      translated_name: lang ? tagTranslationByTagId.get(t.id) ?? null : null,
      color: t.color,
      icon: t.icon,
    }));

    return {
      ...row,
      image_urls: JSON.parse((row.image_urls as string) ?? '[]'),
      seasonal_months: JSON.parse((row.seasonal_months as string) ?? '[]'),
      synonyms: JSON.parse((row.synonyms as string) ?? '[]'),
      translated_category_name: translatedCategoryName,
      translated_name: translatedName,
      translations: translations.map(t => ({ lang: t.language_code, text: t.translated_name })),
      tags,
    };
  });
}

export interface IngredientInput {
  id?: string;
  name: string;
  categoryId: string;
  description?: string | null;
  icon?: string | null;
  imageUrls?: string[];
  tagIds?: string[];
  translations?: Array<{ lang: string; text: string }>;
  caloriesKcal?: number | null;
  proteinG?: number | null;
  carbsG?: number | null;
  fatG?: number | null;
  fiberG?: number | null;
  sugarG?: number | null;
  sodiumMg?: number | null;
  /** Month numbers (1-12, Northern hemisphere) this ingredient is in
   *  season for — empty/undefined means "no seasonality data", not
   *  "year-round". See db/migrations/034_ingredient_seasonality.sql. */
  seasonalMonths?: number[];
  /** Alternate names, search-only — see db/migrations/035_synonyms.sql. */
  synonyms?: string[];
  /** "This is a variety of" — see db/migrations/036_ingredient_parent.sql. */
  parentIngredientId?: string | null;
  /** Grams per millilitre. Undefined on update means "leave as is", so a
   *  caller that never heard of density (backup import, AI tidy) can't
   *  wipe it; null clears it. */
  densityGPerMl?: number | null;
}

async function upsertIngredientTags(ingredientId: string, tagIds?: string[]) {
  if (!tagIds) return;
  await query("DELETE FROM ingredient_tags WHERE ingredient_id=$1", [ingredientId]);
  for (const tagId of tagIds) {
    await query(
      "INSERT INTO ingredient_tags (ingredient_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [ingredientId, tagId]
    );
  }
}


/** Ingredient counterpart of recipes.local.ts's syncRecipeInBackground() —
 *  see that function for why a save must not await the git queue. */
function syncIngredientInBackground(id: string): void {
  void syncIngredient(id);
  void import('../lib/remoteImages').then(({ localizeRemoteImagesSoon }) => localizeRemoteImagesSoon());
}

export async function createIngredient(d: IngredientInput): Promise<{ id: string }> {
  const id = d.id ?? newId();
  await query(
    `INSERT INTO ingredients (id, name, category_id, description, icon, image_urls,
       calories_kcal, protein_g, carbs_g, fat_g, fiber_g, sugar_g, sodium_mg, seasonal_months,
       synonyms, parent_ingredient_id, density_g_per_ml)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [id, d.name, d.categoryId, d.description || null, d.icon || null, d.imageUrls || [],
     d.caloriesKcal ?? null, d.proteinG ?? null, d.carbsG ?? null, d.fatG ?? null,
     d.fiberG ?? null, d.sugarG ?? null, d.sodiumMg ?? null, d.seasonalMonths ?? [],
     d.synonyms ?? [], d.parentIngredientId ?? null, d.densityGPerMl ?? null]
  );

  if (d.translations && d.translations.length > 0) {
    for (const t of d.translations) {
      await query(
        `INSERT INTO ingredient_translations (id, ingredient_id, language_code, translated_name) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [newId(), id, t.lang, t.text]
      );
    }
  }
  await upsertIngredientTags(id, d.tagIds);

  syncIngredientInBackground(id);
  return { id };
}

/** The live ingredient whose base (English) name is `name`, ignoring case
 *  and surrounding spaces — the oldest one if there are duplicates. */
export async function findLiveIngredientByName(name: string): Promise<string | null> {
  const key = name.trim();
  if (!key) return null;
  const row = await queryOne<{ id: string }>(
    "SELECT id FROM ingredients WHERE sync_status != 'deleted' AND LOWER(TRIM(name)) = LOWER($1) ORDER BY created_at LIMIT 1",
    [key]
  );
  return row?.id ?? null;
}

/** Gives an ingredient its name in `lang` when it has none yet. A name it
 *  already has is the user's and is left alone. */
export async function addMissingIngredientTranslation(id: string, lang: string, text: string): Promise<void> {
  const name = text.trim();
  if (!name || lang.toLowerCase() === 'en') return;
  const have = await queryOne<{ x: number }>(
    "SELECT 1 AS x FROM ingredient_translations WHERE ingredient_id=$1 AND LOWER(language_code)=LOWER($2) AND TRIM(translated_name) != ''",
    [id, lang]
  );
  if (have) return;
  await query("DELETE FROM ingredient_translations WHERE ingredient_id=$1 AND LOWER(language_code)=LOWER($2)", [id, lang]);
  await query(
    'INSERT INTO ingredient_translations (id, ingredient_id, language_code, translated_name) VALUES ($1, $2, $3, $4)',
    [newId(), id, lang.toLowerCase(), name]
  );
  await query('UPDATE ingredients SET updated_at=now() WHERE id=$1', [id]);
  syncIngredientInBackground(id);
}

/** A variant can't be its own parent, directly or by way of one of its
 *  own descendants — walk up from the proposed parent and refuse if this
 *  ingredient's own id shows up, rather than silently creating a cycle
 *  the UI would then render as an infinite chain. */
async function acyclicParent(id: string, proposed: string | null | undefined): Promise<string | null> {
  if (!proposed) return null;
  let cursor: string | null = proposed;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === id) return null;
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const ancestorRow: { parent_ingredient_id: string | null } | null = await queryOne('SELECT parent_ingredient_id FROM ingredients WHERE id=$1', [cursor]);
    cursor = ancestorRow?.parent_ingredient_id ?? null;
  }
  return proposed;
}

// ── AI naming ──────────────────────────────────────────────────────────
// See aiTasks.local.ts for the naming convention itself.

export interface NamingSuggestion {
  key: string;
  name: string;
  parent: string | null;
  /** The parent resolved to an existing catalog row, when it is one. */
  parentId: string | null;
  translations: Array<{ lang: string; text: string }>;
}

export async function suggestIngredientNaming(
  items: Array<{ key: string; text: string; known?: Record<string, string> }>,
  opts: { keepName?: boolean } = {}
): Promise<NamingSuggestion[]> {
  const clean = items.filter((i) => i && typeof i.key === 'string' && typeof i.text === 'string' && i.text.trim());
  if (clean.length === 0) return [];
  const catalog = await query<{ id: string; name: string }>("SELECT id, name FROM ingredients WHERE sync_status != 'deleted' ORDER BY name");
  const idByName = new Map<string, string>();
  for (const c of catalog) if (!idByName.has(c.name.trim().toLowerCase())) idByName.set(c.name.trim().toLowerCase(), c.id);
  const [{ nameIngredients }, { listLanguages }] = await Promise.all([import('./aiTasks.local'), import('../lib/languages')]);
  // The catalog name IS the English name — an "en" translation would only
  // repeat it, so English is never asked for.
  const langs = [...new Set(listLanguages().map((l) => l.code))].filter((code) => code !== 'en');
  const results = await nameIngredients(clean, { catalogNames: catalog.map((c) => c.name), langs, keepName: opts.keepName });
  return results.map((r) => ({
    key: r.key,
    name: r.name,
    parent: r.parent,
    parentId: r.parent ? idByName.get(r.parent.toLowerCase()) ?? null : null,
    translations: Object.entries(r.translations).map(([lang, text]) => ({ lang, text })),
  }));
}

/** The Library's "Tidy with AI": naming plus category, tags, nutrition and
 *  synonyms — see aiTasks.local.ts tidyIngredients(). Categories and tags
 *  come back as ids here, resolved from the names the model chose. */
export interface TidySuggestionOut {
  key: string;
  name?: string;
  parent?: string | null;
  parentId?: string | null;
  translations?: Array<{ lang: string; text: string }>;
  wrongTranslations?: string[];
  categoryId?: string | null;
  tagIds?: string[];
  wrongTagIds?: string[];
  nutrition?: import('./aiTasks.local').NutritionPer100g;
  synonyms?: string[];
}

export async function suggestIngredientTidy(
  items: Array<{ key: string; text: string; known?: Record<string, string>; category?: string | null; tags?: string[]; nutrition?: Record<string, number | null>; synonyms?: string[] }>,
  aspects: import('./aiTasks.local').TidyAspects,
): Promise<TidySuggestionOut[]> {
  const clean = items.filter((i) => i && typeof i.key === 'string' && typeof i.text === 'string' && i.text.trim());
  if (clean.length === 0) return [];
  const [catalog, categories, tags] = await Promise.all([
    query<{ id: string; name: string }>("SELECT id, name FROM ingredients WHERE sync_status != 'deleted' ORDER BY name"),
    query<{ id: string; name: string }>('SELECT id, name FROM ingredient_categories ORDER BY sort_order, name'),
    query<{ id: string; name: string; group_name: string | null; exclude_tag_ids: string }>('SELECT id, name, group_name, exclude_tag_ids FROM tags WHERE deleted_at IS NULL ORDER BY name'),
  ]);
  // Only what a food contains and the diets it fits are ever offered —
  // see lib/tagScope.ts. "wrongTags" still sees every tag the item has, so
  // a dish tag left on an ingredient can be flagged for removal.
  const { ingredientTagFilter } = await import('../lib/tagScope');
  const ingredientTags = tags.filter(ingredientTagFilter(tags));
  const idByLower = (rows: Array<{ id: string; name: string }>) => {
    const map = new Map<string, string>();
    for (const r of rows) if (!map.has(r.name.trim().toLowerCase())) map.set(r.name.trim().toLowerCase(), r.id);
    return map;
  };
  const ingredientIds = idByLower(catalog);
  const categoryIds = idByLower(categories);
  const tagIds = idByLower(tags);

  const [{ tidyIngredients }, { listLanguages }] = await Promise.all([import('./aiTasks.local'), import('../lib/languages')]);
  const langs = [...new Set(listLanguages().map((l) => l.code))].filter((code) => code !== 'en');
  const results = await tidyIngredients(
    clean.map((i) => ({ ...i, nutrition: i.nutrition as never })),
    {
      aspects,
      langs,
      catalogNames: catalog.map((c) => c.name),
      categoryNames: categories.map((c) => c.name),
      tagNames: ingredientTags.map((t) => t.name),
    },
  );

  const resolve = (map: Map<string, string>, names?: string[]) =>
    names ? names.map((n) => map.get(n.toLowerCase())).filter((id): id is string => !!id) : undefined;
  return results.map((r) => ({
    key: r.key,
    ...(r.name !== undefined ? { name: r.name } : {}),
    ...(r.parent !== undefined ? { parent: r.parent, parentId: r.parent ? ingredientIds.get(r.parent.toLowerCase()) ?? null : null } : {}),
    ...(r.translations ? { translations: Object.entries(r.translations).map(([lang, text]) => ({ lang, text })) } : {}),
    ...(r.wrongTranslations ? { wrongTranslations: r.wrongTranslations } : {}),
    ...(r.category !== undefined ? { categoryId: r.category ? categoryIds.get(r.category.toLowerCase()) ?? null : null } : {}),
    ...(r.tags ? { tagIds: resolve(tagIds, r.tags) } : {}),
    ...(r.wrongTags ? { wrongTagIds: resolve(tagIds, r.wrongTags) } : {}),
    ...(r.nutrition ? { nutrition: r.nutrition } : {}),
    ...(r.synonyms ? { synonyms: r.synonyms } : {}),
  }));
}

// ── "Tidy with AI" runs: what to send, and what came back ──────────────
// A run is planned here, sent batch by batch from the Library, and each
// answer is stored as soon as it arrives (table ingredient_ai_reviews), so
// a provider that gives up halfway costs only the batches it refused.
// See lib/ingredientTidyRun.ts for the rules.

type TidyAspectFlags = import('../lib/ingredientTidyRun').TidyAspectFlags;
type TidyAspect = import('../lib/ingredientTidyRun').TidyAspect;

interface TidyReviewRow { ingredient_id: string; hashes: string; suggestion: string | null }

function parseJsonOr<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

async function tidyLanguages(): Promise<string[]> {
  const { listLanguages } = await import('../lib/languages');
  return [...new Set(listLanguages().map((l) => l.code))].filter((code) => code !== 'en');
}

/** What the tidy rules look at, for every live ingredient (or the given
 *  ones): three reads in all, whatever the catalog size. */
async function loadTidyContent(ids?: string[]): Promise<import('../lib/ingredientTidy').TidyIngredient[]> {
  const [rows, translations, tagRows] = await Promise.all([
    query<{
      id: string; name: string; parent_ingredient_id: string | null; category_id: string | null; synonyms: string | null;
      calories_kcal: number | null; protein_g: number | null; carbs_g: number | null; fat_g: number | null;
      fiber_g: number | null; sugar_g: number | null; sodium_mg: number | null; density_g_per_ml: number | null;
    }>(
      `SELECT id, name, parent_ingredient_id, category_id, synonyms, calories_kcal, protein_g, carbs_g, fat_g,
              fiber_g, sugar_g, sodium_mg, density_g_per_ml
         FROM ingredients WHERE sync_status != 'deleted'`,
    ),
    query<{ ingredient_id: string; language_code: string; translated_name: string }>(
      'SELECT ingredient_id, language_code, translated_name FROM ingredient_translations',
    ),
    query<{ ingredient_id: string; tag_id: string }>('SELECT ingredient_id, tag_id FROM ingredient_tags'),
  ]);
  const wanted = ids ? new Set(ids) : null;
  const trById = new Map<string, Array<{ lang: string; text: string }>>();
  for (const t of translations) {
    const list = trById.get(t.ingredient_id) ?? [];
    list.push({ lang: t.language_code.toLowerCase(), text: t.translated_name });
    trById.set(t.ingredient_id, list);
  }
  const tagsById = new Map<string, Array<{ id: string }>>();
  for (const t of tagRows) {
    const list = tagsById.get(t.ingredient_id) ?? [];
    list.push({ id: t.tag_id });
    tagsById.set(t.ingredient_id, list);
  }
  return rows
    .filter((r) => !wanted || wanted.has(r.id))
    .map((r) => ({
      ...r,
      synonyms: parseJsonOr<unknown[]>(r.synonyms, []).filter((x): x is string => typeof x === 'string'),
      translations: trById.get(r.id) ?? [],
      tags: tagsById.get(r.id) ?? [],
    }));
}

async function loadTidyReviews(ids: string[]): Promise<Map<string, TidyReviewRow>> {
  const out = new Map<string, TidyReviewRow>();
  for (const part of chunk(ids)) {
    const params: unknown[] = [];
    const rows = await query<TidyReviewRow>(
      `SELECT ingredient_id, hashes, suggestion FROM ingredient_ai_reviews WHERE ingredient_id IN (${inPlaceholders(params, part)})`,
      params,
    );
    for (const r of rows) out.set(r.ingredient_id, r);
  }
  return out;
}

/** One statement per 100 rows rather than one per ingredient: every call
 *  is a bridge crossing on Android. */
async function upsertTidyReviews(rows: Array<{ id: string; hashes: Record<string, string>; suggestion: unknown }>): Promise<void> {
  const now = new Date().toISOString();
  for (const part of chunk(rows, 100)) {
    const params: unknown[] = [];
    const values = part.map((r) => `(${inPlaceholders(params, [r.id, JSON.stringify(r.hashes), r.suggestion == null ? null : JSON.stringify(r.suggestion), now])})`);
    await query(
      `INSERT INTO ingredient_ai_reviews (ingredient_id, hashes, suggestion, reviewed_at) VALUES ${values.join(', ')}
         ON CONFLICT(ingredient_id) DO UPDATE SET hashes = excluded.hashes, suggestion = excluded.suggestion, reviewed_at = excluded.reviewed_at`,
      params,
    );
  }
}

export interface TidyPlanOut {
  pendingIds: string[];
  complete: number;
  unchanged: number;
  /** Answers from an earlier run still waiting for review, for
   *  ingredients that have not changed since. */
  saved: TidySuggestionOut[];
}

/** Which of `ids` the next run still has to send for these aspects, and
 *  the answers kept from a run that stopped. `force` sends them all and
 *  drops the kept answers. */
export async function planIngredientTidy(ids: string[], aspects: TidyAspectFlags, force = false): Promise<TidyPlanOut> {
  const { planTidyRun, tidyContentHashes } = await import('../lib/ingredientTidyRun');
  const [content, langs, categories] = await Promise.all([
    loadTidyContent(ids),
    tidyLanguages(),
    query<{ id: string }>('SELECT id FROM ingredient_categories'),
  ]);
  const order = new Map(ids.map((id, i) => [id, i]));
  content.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  const reviews = await loadTidyReviews(content.map((c) => c.id));

  const hashesById = new Map<string, Partial<Record<TidyAspect, string>>>();
  const saved: TidySuggestionOut[] = [];
  const dropped: Array<{ id: string; hashes: Record<string, string>; suggestion: null }> = [];
  for (const ing of content) {
    const row = reviews.get(ing.id);
    if (!row) continue;
    const stored = parseJsonOr<Record<string, string>>(row.hashes, {});
    hashesById.set(ing.id, stored);
    if (!row.suggestion) continue;
    // A kept answer is only good while the row is what the model saw.
    const now = tidyContentHashes(ing, langs);
    const fresh = Object.entries(stored).every(([aspect, h]) => now[aspect as TidyAspect] === h);
    if (fresh && !force) {
      saved.push(parseJsonOr<TidySuggestionOut>(row.suggestion, { key: ing.id }));
    } else {
      // Changed since, or a forced rerun: the answer goes, and so does the
      // record that it was reviewed.
      dropped.push({ id: ing.id, hashes: {}, suggestion: null });
      hashesById.delete(ing.id);
    }
  }
  if (dropped.length) await upsertTidyReviews(dropped);

  const plan = planTidyRun(content, hashesById, aspects, langs, { force, knownCategoryIds: new Set(categories.map((c) => c.id)) });
  return { ...plan, saved };
}

/** Stores one batch's answers as they arrive: the hash of what each asked
 *  aspect looked at, and the answer itself until it is reviewed. An answer
 *  already waiting for the same ingredient is merged, the newer aspects
 *  winning. */
export async function recordIngredientTidy(ids: string[], aspects: TidyAspectFlags, suggestions: TidySuggestionOut[]): Promise<void> {
  const { askedAspects, tidyContentHashes } = await import('../lib/ingredientTidyRun');
  const asked = askedAspects(aspects);
  const [content, langs] = await Promise.all([loadTidyContent(ids), tidyLanguages()]);
  if (content.length === 0 || asked.length === 0) return;
  const reviews = await loadTidyReviews(content.map((c) => c.id));
  const byKey = new Map(suggestions.map((s) => [s.key, s]));
  await upsertTidyReviews(content.map((ing) => {
    const row = reviews.get(ing.id);
    const now = tidyContentHashes(ing, langs);
    const hashes = parseJsonOr<Record<string, string>>(row?.hashes, {});
    for (const a of asked) hashes[a] = now[a];
    const previous = parseJsonOr<TidySuggestionOut | null>(row?.suggestion, null);
    const next = byKey.get(ing.id);
    const suggestion = previous || next ? { ...(previous ?? {}), ...(next ?? {}), key: ing.id } : null;
    return { id: ing.id, hashes, suggestion };
  }));
}

/** Ends the review of these ingredients: their kept answers are dropped,
 *  and the aspects they were reviewed for are re-hashed from the row as it
 *  is now, so what was just applied counts as reviewed. */
export async function finishIngredientTidy(ids: string[]): Promise<void> {
  const { tidyContentHashes } = await import('../lib/ingredientTidyRun');
  const [content, langs] = await Promise.all([loadTidyContent(ids), tidyLanguages()]);
  if (content.length === 0) return;
  const reviews = await loadTidyReviews(content.map((c) => c.id));
  await upsertTidyReviews(content.map((ing) => {
    const stored = parseJsonOr<Record<string, string>>(reviews.get(ing.id)?.hashes, {});
    const now = tidyContentHashes(ing, langs);
    const hashes: Record<string, string> = {};
    for (const aspect of Object.keys(stored)) hashes[aspect] = now[aspect as TidyAspect];
    return { id: ing.id, hashes, suggestion: null };
  }));
}

export interface NamingChange {
  name?: string;
  /** undefined = leave as is; null = clear. */
  parentIngredientId?: string | null;
  /** Upserted per language; languages not listed are left alone. */
  translations?: Array<{ lang: string; text: string }>;
  /** The rest of "Tidy with AI" — each one optional, and only what is sent
   *  is written. */
  categoryId?: string;
  addTagIds?: string[];
  removeTagIds?: string[];
  /** Per 100 g; only the fields present are written. */
  nutrition?: Partial<Record<'caloriesKcal' | 'proteinG' | 'carbsG' | 'fatG' | 'fiberG' | 'sugarG' | 'sodiumMg' | 'densityGPerMl', number>>;
  /** Appended to the synonyms on file, duplicates skipped. */
  addSynonyms?: string[];
}

const NUTRITION_COLUMNS: Record<keyof NonNullable<NamingChange['nutrition']>, string> = {
  caloriesKcal: 'calories_kcal', proteinG: 'protein_g', carbsG: 'carbs_g', fatG: 'fat_g',
  fiberG: 'fiber_g', sugarG: 'sugar_g', sodiumMg: 'sodium_mg', densityGPerMl: 'density_g_per_ml',
};

/** Applies a naming change without touching anything else on the row —
 *  unlike updateIngredient(), which rewrites every column from a full form. */
export async function applyIngredientNaming(id: string, change: NamingChange): Promise<void> {
  const row = await queryOne<{ id: string }>("SELECT id FROM ingredients WHERE id=$1 AND sync_status != 'deleted'", [id]);
  if (!row) return;
  if (typeof change.name === 'string' && change.name.trim()) {
    await query("UPDATE ingredients SET name=$1, updated_at=now() WHERE id=$2", [change.name.trim(), id]);
  }
  if (change.parentIngredientId !== undefined) {
    const parentId = await acyclicParent(id, change.parentIngredientId);
    await query("UPDATE ingredients SET parent_ingredient_id=$1, updated_at=now() WHERE id=$2", [parentId, id]);
  }
  for (const t of change.translations ?? []) {
    if (!t?.lang?.trim() || !t.text?.trim()) continue;
    const existing = await queryOne<{ id: string }>(
      "SELECT id FROM ingredient_translations WHERE ingredient_id=$1 AND LOWER(language_code)=LOWER($2)",
      [id, t.lang.trim()]
    );
    if (existing) await query("UPDATE ingredient_translations SET translated_name=$1 WHERE id=$2", [t.text.trim(), existing.id]);
    else await query(
      "INSERT INTO ingredient_translations (id, ingredient_id, language_code, translated_name) VALUES ($1, $2, $3, $4)",
      [newId(), id, t.lang.trim().toLowerCase(), t.text.trim()]
    );
  }
  if (typeof change.categoryId === 'string' && change.categoryId) {
    const category = await queryOne<{ id: string }>('SELECT id FROM ingredient_categories WHERE id=$1', [change.categoryId]);
    if (category) await query('UPDATE ingredients SET category_id=$1 WHERE id=$2', [change.categoryId, id]);
  }
  for (const tagId of change.removeTagIds ?? []) {
    await query('DELETE FROM ingredient_tags WHERE ingredient_id=$1 AND tag_id=$2', [id, tagId]);
  }
  for (const tagId of change.addTagIds ?? []) {
    await query('INSERT INTO ingredient_tags (ingredient_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, tagId]);
  }
  if (change.nutrition) {
    for (const [key, column] of Object.entries(NUTRITION_COLUMNS) as Array<[keyof typeof NUTRITION_COLUMNS, string]>) {
      const value = change.nutrition[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        await query(`UPDATE ingredients SET ${column}=$1 WHERE id=$2`, [value, id]);
      }
    }
  }
  if (change.addSynonyms?.length) {
    const current = await queryOne<{ synonyms: string | null }>('SELECT synonyms FROM ingredients WHERE id=$1', [id]);
    let list: string[] = [];
    try { list = JSON.parse(current?.synonyms ?? '[]'); } catch { list = []; }
    const seen = new Set(list.map((s) => s.toLowerCase()));
    for (const s of change.addSynonyms) {
      const clean = typeof s === 'string' ? s.trim() : '';
      if (clean && !seen.has(clean.toLowerCase())) { list.push(clean); seen.add(clean.toLowerCase()); }
    }
    await query('UPDATE ingredients SET synonyms=$1 WHERE id=$2', [JSON.stringify(list), id]);
  }
  await query("UPDATE ingredients SET updated_at=now() WHERE id=$1", [id]);
  syncIngredientInBackground(id);
}

export async function updateIngredient(id: string, d: IngredientInput): Promise<void> {
  const parentIngredientId = await acyclicParent(id, d.parentIngredientId);

  await query(
    `UPDATE ingredients SET name=$1, category_id=$2, description=$3, icon=$4, image_urls=$5,
       calories_kcal=$6, protein_g=$7, carbs_g=$8, fat_g=$9, fiber_g=$10, sugar_g=$11, sodium_mg=$12,
       seasonal_months=$13, synonyms=$14, parent_ingredient_id=$15,
       density_g_per_ml=CASE WHEN $17 = 1 THEN $18 ELSE density_g_per_ml END, updated_at=now()
     WHERE id=$16`,
    [d.name, d.categoryId, d.description || null, d.icon || null, d.imageUrls || [],
     d.caloriesKcal ?? null, d.proteinG ?? null, d.carbsG ?? null, d.fatG ?? null,
     d.fiberG ?? null, d.sugarG ?? null, d.sodiumMg ?? null, d.seasonalMonths ?? [],
     d.synonyms ?? [], parentIngredientId, id,
     d.densityGPerMl !== undefined ? 1 : 0, d.densityGPerMl ?? null]
  );

  if (d.translations) {
    await query("DELETE FROM ingredient_translations WHERE ingredient_id=$1", [id]);
    for (const t of d.translations) {
      if (t.lang && t.text) {
        await query(
          `INSERT INTO ingredient_translations (id, ingredient_id, language_code, translated_name) VALUES ($1, $2, $3, $4)`,
          [newId(), id, t.lang, t.text]
        );
      }
    }
  }
  const tagsBefore = d.tagIds
    ? (await query<{ tag_id: string }>("SELECT tag_id FROM ingredient_tags WHERE ingredient_id=$1", [id])).map(r => r.tag_id).sort()
    : [];
  await upsertIngredientTags(id, d.tagIds);
  syncIngredientInBackground(id);
  // What an ingredient contains decides the diets of every recipe using it.
  if (d.tagIds && JSON.stringify([...new Set(d.tagIds)].sort()) !== JSON.stringify(tagsBefore)) {
    const users = (await query<{ recipe_id: string }>("SELECT DISTINCT recipe_id FROM recipe_ingredients WHERE ingredient_id=$1", [id])).map(r => r.recipe_id);
    const { refreshRecipeAutoTags, recipesUsing } = await import('./tags.local');
    await refreshRecipeAutoTags([...users, ...await recipesUsing(users)]);
  }
}

export async function deleteIngredient(id: string): Promise<void> {
  await query("UPDATE ingredients SET sync_status='deleted', updated_at=now() WHERE id=$1", [id]);
  syncIngredientInBackground(id);
}

/** Folds a mistakenly-duplicated ingredient into another one — every recipe
 *  that referenced `sourceId` is repointed to `targetId` instead (so
 *  existing recipes aren't affected, just correctly point at one ingredient
 *  going forward) and `sourceId` is tombstoned. `ingredient_translations`
 *  for the source are simply discarded — the target's own translations
 *  are what's kept, same as any other field a merge has to pick a side on. */
export async function mergeIngredients(sourceId: string, targetId: string): Promise<{ recipesUpdated: number }> {
  if (sourceId === targetId) throw new Error('Cannot merge an ingredient into itself');

  const affectedRecipes = await query<{ recipe_id: string }>(
    "SELECT DISTINCT recipe_id FROM recipe_ingredients WHERE ingredient_id=$1",
    [sourceId]
  );

  await query("UPDATE recipe_ingredients SET ingredient_id=$1 WHERE ingredient_id=$2", [targetId, sourceId]);
  // Everything else that names an ingredient follows it too, or it would be
  // left pointing at a tombstone: shopping lists, the "variety of" children
  // and the pantry (one row per ingredient — the target's row wins).
  const touchedLists = await query<{ id: string }>(
    "SELECT DISTINCT shopping_list_id AS id FROM shopping_list_items WHERE ingredient_id=$1", [sourceId]
  );
  const touchedPantry = await query<{ id: string }>("SELECT id FROM pantry_items WHERE ingredient_id IN ($1, $2)", [sourceId, targetId]);
  await query("UPDATE shopping_list_items SET ingredient_id=$1 WHERE ingredient_id=$2", [targetId, sourceId]);
  for (const l of touchedLists) await query("UPDATE shopping_lists SET updated_at=CURRENT_TIMESTAMP WHERE id=$1", [l.id]);
  await query("UPDATE ingredients SET parent_ingredient_id=$1, updated_at=now() WHERE parent_ingredient_id=$2 AND id != $1", [targetId, sourceId]);
  // Marked deleted rather than removed (pantry rows sync since v1.20): the
  // source's row stays, under its old ingredient, out of sight.
  if (await queryOne('SELECT 1 AS x FROM pantry_items WHERE ingredient_id=$1 AND deleted_at IS NULL', [targetId])) {
    await query("UPDATE pantry_items SET deleted_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE ingredient_id=$1 AND deleted_at IS NULL", [sourceId]);
  } else if (!(await queryOne('SELECT 1 AS x FROM pantry_items WHERE ingredient_id=$1', [targetId]))) {
    await query("UPDATE pantry_items SET ingredient_id=$1, updated_at=CURRENT_TIMESTAMP WHERE ingredient_id=$2", [targetId, sourceId]);
  } else {
    // The target has a deleted row: revive it with the source's stock.
    const src = await queryOne<{ quantity: number | null; unit_id: string | null; expires_at: string | null; note: string | null }>(
      "SELECT quantity, unit_id, expires_at, note FROM pantry_items WHERE ingredient_id=$1 AND deleted_at IS NULL", [sourceId]
    );
    if (src) {
      await query(
        "UPDATE pantry_items SET quantity=$1, unit_id=$2, expires_at=$3, note=$4, deleted_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE ingredient_id=$5",
        [src.quantity, src.unit_id, src.expires_at, src.note, targetId]
      );
      await query("UPDATE pantry_items SET deleted_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE ingredient_id=$1", [sourceId]);
    }
  }
  {
    const { syncShoppingList } = await import('./shopping.local');
    const { syncPantryItem } = await import('./pantry.local');
    for (const l of touchedLists) await syncShoppingList(l.id);
    for (const p of touchedPantry) await syncPantryItem(p.id);
  }
  // The source's names fill the languages the target has none for — a
  // duplicate is usually the same thing named in another language, and that
  // name is exactly the translation the target was missing.
  await query(
    `INSERT INTO ingredient_translations (id, ingredient_id, language_code, translated_name)
     SELECT lower(hex(randomblob(16))), $1, language_code, translated_name FROM ingredient_translations
      WHERE ingredient_id=$2 AND language_code NOT IN (SELECT language_code FROM ingredient_translations WHERE ingredient_id=$1)`,
    [targetId, sourceId]
  );

  // Union the tag sets rather than clobbering the target's — dedupe via
  // ON CONFLICT DO NOTHING against ingredient_tags' (ingredient_id, tag_id)
  // primary key.
  await query(
    "INSERT INTO ingredient_tags (ingredient_id, tag_id) SELECT $1, tag_id FROM ingredient_tags WHERE ingredient_id=$2 ON CONFLICT DO NOTHING",
    [targetId, sourceId]
  );
  await query("DELETE FROM ingredient_tags WHERE ingredient_id=$1", [sourceId]);

  await deleteIngredient(sourceId);
  syncIngredientInBackground(targetId);

  const { syncRecipe } = await import('./recipes.local');
  for (const row of affectedRecipes) await syncRecipe(row.recipe_id);

  return { recipesUpdated: affectedRecipes.length };
}

// ── Categories ─────────────────────────────────────────────────────────

// Synced entities since ADR 0006 — see syncIngredient() above for the
// fire-and-forget + dynamic-import pattern.
export async function syncCategory(id: string): Promise<void> {
  try {
    const row = await queryOne<Record<string, unknown>>('SELECT * FROM ingredient_categories WHERE id=$1', [id]);
    if (!row) return;
    const [{ writeEntityFile }, { readExtraFields }] = await Promise.all([import('../lib/sync/gitSync'), import('./syncExtras.local')]);
    await writeEntityFile('categories', id, { ...row, ...(await readExtraFields('category', id, row)) });
  } catch (err) {
    console.error('SmartChef sync (category) failed:', err);
  }
}

export async function resyncAllCategories(onProgress?: (done: number, total: number) => void): Promise<number> {
  const rows = await query<{ id: string }>('SELECT id FROM ingredient_categories');
  for (let i = 0; i < rows.length; i++) {
    await syncCategory(rows[i].id);
    onProgress?.(i + 1, rows.length);
  }
  return rows.length;
}

/** The aisle order — see the server's PUT /ingredients/categories/reorder
 *  for why this takes the whole sequence rather than one moved item. */
export async function reorderCategories(ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i++) {
    await query('UPDATE ingredient_categories SET sort_order=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2', [i, ids[i]]);
  }
  for (const id of ids) void syncCategory(id);
}

export async function listCategories({ lang }: { lang?: string }) {
  const rows = await query<Record<string, unknown>>(
    `SELECT * FROM ingredient_categories WHERE deleted_at IS NULL ORDER BY sort_order, name`
  );
  // One batched read instead of one per category. The gallery fetches
  // /api/ingredients/categories on mount alongside /api/tags, so this sat on
  // the same critical path — and every Capacitor bridge round-trip here is
  // one the recipe grid waits behind, since db/local.ts serializes them all
  // through a single queue.
  const translationsByCategoryId = new Map<string, Array<{ language_code: string; name: string; description: string | null }>>();
  for (const batch of chunk(rows.map(r => r.id as string))) {
    const p: unknown[] = [];
    const trs = await query<{ category_id: string; language_code: string; name: string; description: string | null }>(
      `SELECT category_id, language_code, name, description FROM ingredient_category_translations
       WHERE category_id IN (${inPlaceholders(p, batch)}) ORDER BY rowid`,
      p
    );
    for (const t of trs) {
      const list = translationsByCategoryId.get(t.category_id);
      if (list) list.push(t);
      else translationsByCategoryId.set(t.category_id, [t]);
    }
  }

  return rows.map(row => {
    const translations = translationsByCategoryId.get(row.id as string) ?? [];
    return {
      ...row,
      translated_name: lang ? translations.find(t => t.language_code.toLowerCase() === lang.toLowerCase())?.name ?? null : null,
      translations: translations.map(t => ({ lang: t.language_code, name: t.name, description: t.description })),
    };
  });
}

export interface CategoryInput {
  id?: string;
  name: string;
  description?: string | null;
  icon?: string | null;
  color?: string | null;
  translations?: Array<{ lang: string; name?: string | null; description?: string | null }>;
}

async function upsertCategoryTranslations(categoryId: string, translations?: CategoryInput['translations']) {
  if (!translations) return;
  await query("DELETE FROM ingredient_category_translations WHERE category_id=$1", [categoryId]);
  for (const t of translations) {
    if (!t.lang || (!t.name && !t.description)) continue;
    await query(
      `INSERT INTO ingredient_category_translations (id, category_id, language_code, name, description)
       VALUES ($1, $2, $3, $4, $5)`,
      [newId(), categoryId, t.lang, t.name || null, t.description || null]
    );
  }
}

export async function createCategory(d: CategoryInput): Promise<{ id: string }> {
  const { portableCategoryId } = await import('./syncExtras.local');
  const id = d.id ?? await freshPortableId('ingredient_categories', portableCategoryId(d.name));
  await query(
    "INSERT INTO ingredient_categories (id, name, description, icon, color) VALUES ($1, $2, $3, $4, $5)",
    [id, d.name, d.description || null, d.icon || null, d.color || null]
  );
  await upsertCategoryTranslations(id, d.translations);
  void syncCategory(id);
  return { id };
}

export async function updateCategory(id: string, d: CategoryInput): Promise<void> {
  await query(
    "UPDATE ingredient_categories SET name=$1, description=$2, icon=$3, color=$4, updated_at=now() WHERE id=$5",
    [d.name, d.description || null, d.icon || null, d.color || null, id]
  );
  await upsertCategoryTranslations(id, d.translations);
  void syncCategory(id);
}

export async function deleteCategory(id: string): Promise<void> {
  await query("UPDATE ingredient_categories SET deleted_at=now(), updated_at=now() WHERE id=$1", [id]);
  void syncCategory(id);
}

// ── Units ──────────────────────────────────────────────────────────────

export async function syncUnit(id: string): Promise<void> {
  try {
    const row = await queryOne<Record<string, unknown>>('SELECT * FROM units WHERE id=$1', [id]);
    if (!row) return;
    const [{ writeEntityFile }, { readExtraFields }] = await Promise.all([import('../lib/sync/gitSync'), import('./syncExtras.local')]);
    await writeEntityFile('units', id, { ...row, ...(await readExtraFields('unit', id, row)) });
  } catch (err) {
    console.error('SmartChef sync (unit) failed:', err);
  }
}

export async function resyncAllUnits(onProgress?: (done: number, total: number) => void): Promise<number> {
  const rows = await query<{ id: string }>('SELECT id FROM units');
  for (let i = 0; i < rows.length; i++) {
    await syncUnit(rows[i].id);
    onProgress?.(i + 1, rows.length);
  }
  return rows.length;
}

export async function listUnits({ lang }: { lang?: string }) {
  const rows = await query<Record<string, unknown>>(`SELECT * FROM units ORDER BY unit_type, name`);

  // Batched for the same reason as listCategories() above. Units are the
  // smallest of these catalogs (the starter seed ships nine), but this list
  // is fetched by the recipe editor, RecipeCreate, Pantry and the shopping
  // list, so the per-row version was a round-trip tax on four screens.
  const translationsByUnitId = new Map<string, Array<{ language_code: string; name: string }>>();
  for (const batch of chunk(rows.map(r => r.id as string))) {
    const p: unknown[] = [];
    const trs = await query<{ unit_id: string; language_code: string; name: string }>(
      `SELECT unit_id, language_code, name FROM unit_translations
       WHERE unit_id IN (${inPlaceholders(p, batch)}) ORDER BY rowid`,
      p
    );
    for (const t of trs) {
      const list = translationsByUnitId.get(t.unit_id);
      if (list) list.push(t);
      else translationsByUnitId.set(t.unit_id, [t]);
    }
  }

  return rows.map(row => {
    const translations = translationsByUnitId.get(row.id as string) ?? [];
    return {
      ...row,
      translated_name: lang ? translations.find(t => t.language_code.toLowerCase() === lang.toLowerCase())?.name ?? null : null,
      translations: translations.map(t => ({ lang: t.language_code, name: t.name })),
    };
  });
}

export interface UnitInput {
  name: string;
  symbol: string;
  unitType?: string;
  system?: string;
  toBaseFactor?: number;
  translations?: Array<{ lang: string; name?: string | null }>;
}

async function upsertUnitTranslations(unitId: string, translations?: UnitInput['translations']) {
  if (!translations) return;
  await query("DELETE FROM unit_translations WHERE unit_id=$1", [unitId]);
  for (const t of translations) {
    if (!t.lang || !t.name) continue;
    await query(`INSERT INTO unit_translations (id, unit_id, language_code, name) VALUES ($1, $2, $3, $4)`, [newId(), unitId, t.lang, t.name]);
  }
}

export async function createUnit(d: UnitInput): Promise<{ id: string }> {
  const { portableUnitId } = await import('./syncExtras.local');
  const id = await freshPortableId('units', portableUnitId(d.symbol));
  await query(
    `INSERT INTO units (id, name, symbol, unit_type, system, to_base_factor) VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, d.name, d.symbol, d.unitType || null, d.system || null, d.toBaseFactor ?? 1]
  );
  await upsertUnitTranslations(id, d.translations);
  void syncUnit(id);
  return { id };
}

export async function updateUnit(id: string, d: UnitInput): Promise<void> {
  await query(
    `UPDATE units SET name=$1, symbol=$2, unit_type=$3, system=$4, to_base_factor=$5 WHERE id=$6`,
    [d.name, d.symbol, d.unitType || null, d.system || null, d.toBaseFactor ?? 1, id]
  );
  await upsertUnitTranslations(id, d.translations);
  void syncUnit(id);
}

export async function deleteUnit(id: string): Promise<void> {
  await query("DELETE FROM units WHERE id=$1", [id]);
}

// ── Tools ──────────────────────────────────────────────────────────────

// See syncIngredient() above for the same fire-and-forget + dynamic-import
// rationale — also exported for conflicts.local.ts, same reason.
export async function syncTool(id: string): Promise<void> {
  try {
    const row = await queryOne<Record<string, unknown>>('SELECT * FROM tools WHERE id=$1', [id]);
    if (!row) return;
    const [{ writeEntityFile }, { readExtraFields }] = await Promise.all([import('../lib/sync/gitSync'), import('./syncExtras.local')]);
    await writeEntityFile('tools', id, { ...row, ...(await readExtraFields('tool', id, row)) });
  } catch (err) {
    console.error('SmartChef sync (tool) failed:', err);
  }
}

/** Re-writes every local tool's entity file regardless of whether anything
 *  actually changed — see resyncAllIngredients() above for why this exists
 *  and where it's called from. Deliberately includes soft-deleted tools too
 *  (unlike resyncAllIngredients()'s sync_status filter): a tool deleted via
 *  a direct write that bypassed deleteTool()'s own syncTool() call would
 *  otherwise never push its deleted_at tombstone at all. */
export async function resyncAllTools(onProgress?: (done: number, total: number) => void): Promise<number> {
  const rows = await query<{ id: string }>("SELECT id FROM tools");
  for (let i = 0; i < rows.length; i++) {
    await syncTool(rows[i].id);
    onProgress?.(i + 1, rows.length);
  }
  return rows.length;
}

export async function listTools({ lang, q }: { lang?: string; q?: string }) {
  const params: unknown[] = [];
  let where = `WHERE deleted_at IS NULL`;
  if (q) {
    params.push(`%${q}%`, `%${q}%`);
    let clause = `name LIKE $${params.length - 1} OR synonyms LIKE $${params.length}`;
    // Same translated-name search as listIngredients() above — the review
    // step searches tools through the identical UI.
    if (lang) {
      params.push(`%${q}%`, lang);
      clause += ` OR EXISTS (SELECT 1 FROM tool_translations tr
                             WHERE tr.tool_id = tools.id
                               AND tr.name LIKE $${params.length - 1}
                               AND LOWER(tr.language_code) = LOWER($${params.length}))`;
    }
    where += ` AND (${clause})`;
  }
  const rows = await query<Record<string, unknown>>(`SELECT * FROM tools ${where} ORDER BY category, name`, params);
  // Batched rather than one translation query per tool — the same rewrite
  // listTags()/listTechniques()/listCategories()/listUnits() already got, and
  // the last one of that family still carrying the N+1 (measured: 31 bridge
  // round-trips for 30 tools). It is not an obscure path: RecipeDetail
  // fetches /api/tools on entering edit mode, RecipeCreate on mount, and the
  // Tools library page on every visit. `ORDER BY rowid` keeps the
  // per-language `translations` arrays in the order the editors round-trip,
  // exactly as the other four do.
  const translationsByToolId = new Map<string, Array<{ language_code: string; name: string; description: string | null }>>();
  for (const batch of chunk(rows.map(r => r.id as string))) {
    const p: unknown[] = [];
    const trs = await query<{ tool_id: string; language_code: string; name: string; description: string | null }>(
      `SELECT tool_id, language_code, name, description FROM tool_translations
       WHERE tool_id IN (${inPlaceholders(p, batch)}) ORDER BY rowid`,
      p
    );
    for (const t of trs) {
      const list = translationsByToolId.get(t.tool_id);
      if (list) list.push(t);
      else translationsByToolId.set(t.tool_id, [t]);
    }
  }

  return rows.map(row => {
    const translations = translationsByToolId.get(row.id as string) ?? [];
    return {
      ...row,
      image_urls: JSON.parse((row.image_urls as string) ?? '[]'),
      synonyms: JSON.parse((row.synonyms as string) ?? '[]'),
      translated_name: lang ? translations.find(t => t.language_code.toLowerCase() === lang.toLowerCase())?.name ?? null : null,
      translations: translations.map(t => ({ lang: t.language_code, name: t.name, description: t.description })),
    };
  });
}

export interface ToolInput {
  id?: string;
  name: string;
  category?: string | null;
  description?: string | null;
  icon?: string | null;
  imageUrls?: string[];
  synonyms?: string[];
  translations?: Array<{ lang: string; name?: string | null; description?: string | null }>;
}

async function upsertToolTranslations(toolId: string, translations?: ToolInput['translations']) {
  if (!translations) return;
  await query("DELETE FROM tool_translations WHERE tool_id=$1", [toolId]);
  for (const t of translations) {
    if (!t.lang || (!t.name && !t.description)) continue;
    await query(`INSERT INTO tool_translations (id, tool_id, language_code, name, description) VALUES ($1, $2, $3, $4, $5)`, [newId(), toolId, t.lang, t.name || null, t.description || null]);
  }
}

export async function createTool(d: ToolInput): Promise<{ id: string }> {
  // Portable, like units and categories since ADR 0006. Tools were the
  // last name-unique type still minting crypto.randomUUID(), which is why
  // the same "Frusta" on two devices was two unrelated ids that no merge
  // could reconcile and whose row the other device could not even insert.
  const id = d.id ?? await freshPortableId('tools', portableToolId(d.name));
  await query(
    "INSERT INTO tools (id, name, category, description, icon, image_urls, synonyms) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [id, d.name, d.category || null, d.description || null, d.icon || null, d.imageUrls || [], d.synonyms ?? []]
  );
  await upsertToolTranslations(id, d.translations);
  await syncTool(id);
  void import('../lib/remoteImages').then(({ localizeRemoteImagesSoon }) => localizeRemoteImagesSoon());
  return { id };
}

export async function updateTool(id: string, d: ToolInput): Promise<void> {
  await query(
    "UPDATE tools SET name=$1, category=$2, description=$3, icon=$4, image_urls=$5, synonyms=$6, updated_at=now() WHERE id=$7",
    [d.name, d.category || null, d.description || null, d.icon || null, d.imageUrls || [], d.synonyms ?? [], id]
  );
  await upsertToolTranslations(id, d.translations);
  await syncTool(id);
  void import('../lib/remoteImages').then(({ localizeRemoteImagesSoon }) => localizeRemoteImagesSoon());
}

// Diverges from the real backend route on purpose: that route still does a
// hard DELETE FROM tools despite `tools.deleted_at` existing precisely for
// folder-sync tombstones (migration 021's own comment says so) — the route
// itself was just never switched over. A hard delete here would give the
// Sync Engine nothing to propagate: the row would simply vanish on this
// device while staying alive everywhere else, forever. Standalone mode
// needs the tombstone to actually sync, so this is a deliberate correction,
// not a faithful port of the server's current (arguably buggy) behavior.
export async function deleteTool(id: string): Promise<void> {
  await query("UPDATE tools SET deleted_at=now(), updated_at=now() WHERE id=$1", [id]);
  await syncTool(id);
}

/** Folds a mistakenly-duplicated tool into another one — the same shape as
 *  mergeIngredients() above, with one extra place to repoint that
 *  ingredients don't have: `recipe_steps.tool_ids` is a JSON array of tool
 *  ids, so a merge that only rewrote `recipe_tools` would leave the source
 *  id dangling inside individual steps (StepEditor renders those by id, so
 *  the step would silently lose its tool the moment the source row was
 *  tombstoned). Translations/photos on the source are discarded — the
 *  target's own are what a merge keeps, same rule as everywhere else. */
export async function mergeTools(sourceId: string, targetId: string): Promise<{ recipesUpdated: number }> {
  if (sourceId === targetId) throw new Error('Cannot merge a tool into itself');
  const source = await queryOne<{ id: string }>("SELECT id FROM tools WHERE id=$1", [sourceId]);
  const target = await queryOne<{ id: string }>("SELECT id FROM tools WHERE id=$1 AND deleted_at IS NULL", [targetId]);
  if (!source || !target) throw new Error('Tool not found');

  const affected = new Set<string>();

  // recipe_tools is a (recipe_id, tool_id) join table: union rather than
  // UPDATE, so a recipe that already carried BOTH tools doesn't trip the
  // primary key.
  for (const row of await query<{ recipe_id: string }>("SELECT recipe_id FROM recipe_tools WHERE tool_id=$1", [sourceId])) {
    affected.add(row.recipe_id);
  }
  await query(
    "INSERT INTO recipe_tools (recipe_id, tool_id) SELECT recipe_id, $1 FROM recipe_tools WHERE tool_id=$2 ON CONFLICT DO NOTHING",
    [targetId, sourceId],
  );
  await query("DELETE FROM recipe_tools WHERE tool_id=$1", [sourceId]);

  for (const step of await query<{ id: string; recipe_id: string; tool_ids: string }>(
    "SELECT id, recipe_id, tool_ids FROM recipe_steps WHERE tool_ids LIKE $1", [`%${sourceId}%`],
  )) {
    const ids: string[] = JSON.parse(step.tool_ids || '[]');
    if (!ids.includes(sourceId)) continue;
    const replaced = Array.from(new Set(ids.map((id) => (id === sourceId ? targetId : id))));
    await query("UPDATE recipe_steps SET tool_ids=$1 WHERE id=$2", [replaced, step.id]);
    affected.add(step.recipe_id);
  }

  await deleteTool(sourceId);
  await syncTool(targetId);

  const { syncRecipe } = await import('./recipes.local');
  for (const recipeId of affected) await syncRecipe(recipeId);

  return { recipesUpdated: affected.size };
}
