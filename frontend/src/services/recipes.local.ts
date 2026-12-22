// ════════════════════════════════════════════════════════════════════════
// SmartChef — Recipes (standalone port)
// Ported from backend/src/routes/recipes.ts. The riskiest file in Stage 1
// — 9 dynamic listing params, unnest()/ANY()/&&-array operators, and
// json_agg/jsonb_build_object/FILTER(WHERE...) nested-JSON assembly, none
// of which SQLite has. Structural changes, applied consistently:
//   - json_agg(...) nested ingredient/step/tool assembly → fetched as flat
//     per-recipe queries and assembled into the same nested shape here in
//     TS. Not a workaround — arguably simpler than the SQL it replaces.
//   - tag/tags/regions array-membership filtering (&&, ANY(), unnest()) →
//     no SQL array type in SQLite, so these apply as a JS .filter() after
//     the SQL-filterable clauses (q, ingredientCategories, difficulty,
//     component, lang) have already narrowed the row set.
//   - ingredientCategories' `= ANY($N::uuid[])` → an IN (...) built from
//     one `$N` placeholder per value (see inPlaceholders below), so the
//     existing $N→? translation in db/local.ts handles it unmodified.
//   - ILIKE → LIKE.
//   - creator_id → dropped (no accounts table in standalone mode);
//     recipes.creator_name is a plain denormalized column set at create
//     time from the local profile's display name (see lib/standalone.ts).
//
// Deliberately NOT ported in this stage (narrow scope per the Seventeenth-
// slice plan) — nutrition, AI translation, LLM import, and collection
// membership all depend on services/tables outside Stage 1's boundary.
// Each throws a clear "not available offline yet" error instead of
// silently no-oping; localRouter.ts is what actually decides which paths
// route here at all.
// ════════════════════════════════════════════════════════════════════════

import { query, queryOne, withTransaction, inPlaceholders, chunk, type LocalClient } from "../db/local";
import { RECOUNT_COOKS_SQL, UNLOGGED_COOKS_SQL } from "../db/cookCounts";
import i18n from "../i18n";
import { calculatePortions, resolveCookSequence } from "./matrioska.local";
import { applyAutoTags, computeAutoTags, recipesUsing, refreshRecipeAutoTags } from "./tags.local";

function newId(): string {
  return crypto.randomUUID();
}

// SQLite enforces the FK columns below (recipe_ingredients.ingredient_id/
// sub_recipe_id/unit_id, recipes.yield_unit_id) strictly, unlike Postgres
// server mode's more forgiving history here — a stale id (an ingredient
// merged away, a unit that was never actually seeded on this device, ...)
// throws a bare "FOREIGN KEY constraint failed" that aborts the whole save
// with no indication of which field caused it. Checked defensively before
// every insert so a single bad reference just gets dropped (silently
// falls back to null/unset) instead of blocking the entire recipe from
// saving.
async function resolveExistingId(client: LocalClient, table: string, id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  const res = await client.query<{ id: string }>(`SELECT id FROM ${table} WHERE id=$1`, [id]);
  return res.rows[0] ? id : null;
}

// Fire-and-forget — a sync failure (folder unreachable, permission not
// granted yet, etc.) must never surface as a save failure. Dynamically
// imported since gitSync.ts pulls in isomorphic-git/@capacitor/filesystem,
// which only matter on native (this whole file only ever runs there
// anyway, reached exclusively through localRouter.ts's standalone-mode
// dispatch — see lib/api.ts).
// Exported for ingredients.local.ts's mergeIngredients(): repointing
// recipe_ingredients.ingredient_id via raw SQL bypasses updateRecipe()'s
// normal path, so the affected recipes' entity files (which embed their
// full ingredients array per ADR 0002) need an explicit re-sync afterward
// or the merge would never propagate through Folder Sync to other devices.
export function syncRecipe(id: string): Promise<void> {
  // One at a time per recipe, reading it only when its turn comes: of two
  // overlapping saves, the one that read the recipe first could be written
  // last, and put back what the other had just changed or deleted.
  const next = (recipeSyncs.get(id) ?? Promise.resolve()).then(() => syncRecipeNow(id));
  recipeSyncs.set(id, next);
  void next.then(() => { if (recipeSyncs.get(id) === next) recipeSyncs.delete(id); });
  return next;
}

const recipeSyncs = new Map<string, Promise<void>>();

async function syncRecipeNow(id: string): Promise<void> {
  try {
    const entity = await buildRecipeEntity(id);
    if (!entity) return;
    const { writeEntityFile } = await import('../lib/sync/gitSync');
    await writeEntityFile('recipes', id, entity);
  } catch (err) {
    console.error('SmartChef sync (recipe) failed:', err);
  }
}

/** A recipe as one object — its row plus ingredients, steps, tools and
 *  translations — exactly as its sync file holds it. Also what the merge
 *  view compares field by field. */
export async function buildRecipeEntity(id: string): Promise<Record<string, unknown> | null> {
  const row = await queryOne<Record<string, unknown>>('SELECT * FROM recipes WHERE id=$1', [id]);
  if (!row) return null;
  // The yield's unit travels as a SYMBOL as well as an id, for the same
  // reason each ingredient row does: a bare id another device cannot
  // resolve renders as a naked number ("YIELD 2" — two of what?), and
  // nothing in the file says what it meant.
  if (row.yield_unit_id) {
    const unit = await queryOne<{ symbol: string }>('SELECT symbol FROM units WHERE id=$1', [row.yield_unit_id as string]);
    if (unit?.symbol) row.yield_unit_symbol = unit.symbol;
  }
  // Ordered, so the same recipe serializes identically on every device,
  // and each ingredient row carries its unit's symbol: unit ids are
  // per-device random (db/local.ts), and the symbol is what a receiving
  // device maps back to its own unit (conflicts.local.ts writeArrayField).
  const ingredients = await query<Record<string, unknown>>(
    `SELECT ri.*, u.symbol AS unit_symbol FROM recipe_ingredients ri
       LEFT JOIN units u ON u.id = ri.unit_id
      WHERE ri.recipe_id=$1 ORDER BY ri.sort_order, ri.id`,
    [id]
  );
  const steps = await query<Record<string, unknown>>('SELECT * FROM recipe_steps WHERE recipe_id=$1 ORDER BY step_number, id', [id]);
  // The tool's NAME travels beside its id, for the same reason each
  // ingredient row carries unit_symbol: tool ids were per-device random
  // until portable ids, so a receiving device that cannot resolve an id
  // can still tell what it means. referenceHeal.ts folds two ids naming
  // the same tool onto one before the merge compares them.
  const toolRows = await query<{ tool_id: string; name: string | null }>(
    `SELECT rt.tool_id, t.name FROM recipe_tools rt
       LEFT JOIN tools t ON t.id = rt.tool_id
      WHERE rt.recipe_id=$1 ORDER BY rt.tool_id`,
    [id]
  );
  const [extras, { unitSymbolsFromSteps, hasUnknownUnit }] = await Promise.all([
    import('./syncExtras.local'), import('../lib/sync/referenceHeal'),
  ]);
  // A row still pointing at a unit id this device doesn't have would be
  // written with no symbol, which no device can resolve. The recipe's own
  // step amounts carry id and symbol together — use them when they can.
  const stepSymbols = unitSymbolsFromSteps(steps);
  for (const r of ingredients) {
    const symbol = hasUnknownUnit(r) ? stepSymbols.get(r.unit_id as string) : undefined;
    if (symbol) Object.assign(r, { unit_id: extras.portableUnitId(symbol), unit_symbol: symbol });
  }
  // Translations travel inside the recipe's own file — the recipe's, and
  // each step's and ingredient row's — so a recipe never arrives on another
  // device without them (ADR 0006).
  const rowTranslations = await extras.readRecipeRowTranslations(id);
  return {
    ...row,
    ingredients: ingredients.map(r => ({ ...r, translations: rowTranslations.ingredients.get(r.id as string) ?? [] })),
    steps: steps.map(r => ({ ...r, translations: rowTranslations.steps.get(r.id as string) ?? [] })),
    toolIds: toolRows.map(t => t.tool_id),
    // A MAP, not a parallel array: toolIds is a SET_FIELD, so a merge may
    // reorder and union it and index alignment would not survive. Carried
    // metadata only — deliberately absent from ENTITY_CONFIG.recipe's
    // scalarFields, so it can never itself become a conflict.
    toolNames: Object.fromEntries(toolRows.filter(t => t.name).map(t => [t.tool_id, t.name as string])),
    ...(await extras.readExtraFields('recipe', id, row)),
  };
}

/** Re-writes every local recipe's entity file regardless of whether
 *  anything actually changed — see ingredients.local.ts's
 *  resyncAllIngredients() for why this exists and where it's called from. */
export async function resyncAllRecipes(onProgress?: (done: number, total: number) => void): Promise<number> {
  const rows = await query<{ id: string }>("SELECT id FROM recipes WHERE sync_status != 'deleted'");
  for (let i = 0; i < rows.length; i++) {
    await syncRecipe(rows[i].id);
    onProgress?.(i + 1, rows.length);
  }
  return rows.length;
}


// ── Types ──────────────────────────────────────────────────────────────

export interface RecipeIngredientInput {
  sortOrder: number;
  ingredientId?: string;
  subtypeId?: string;
  subRecipeId?: string;
  quantity?: number;
  quantityText?: string;
  unitId?: string;
  notes?: string;
  isOptional?: boolean;
  /** Optional "Per il condimento"/"Per l'impasto" style header — ingredients
   *  sharing the same (non-null) groupName render under one heading in
   *  sortOrder position, distinct rows with groupName=null render ungrouped.
   *  See db/migrations/031_recipe_ingredient_groups.sql. */
  groupName?: string | null;
  /** Marks this row as an alternative to the ingredient at that sortOrder
   *  ("or margarine, instead of the butter") rather than a further thing
   *  the recipe needs. Substitutes are excluded from the resolved
   *  ingredient totals the shopping list, the nutrition figures and the
   *  pantry matcher are built from — see matrioska.local.ts. */
  substituteFor?: number | null;
  translations?: Array<{ lang: string; notes?: string | null; groupName?: string | null; quantityText?: string | null }>;
}

export interface RecipeStepInput {
  stepNumber: number;
  title?: string | null;
  description: string;
  durationMin?: number | null;
  toolIds?: string[];
  /** Cooking technique(s) this step uses (e.g. "Sautéing") — same shape as
   *  toolIds. See db/migrations/032_recipe_step_technique_ids.sql. */
  techniqueIds?: string[];
  notes?: string | null;
  imageUrl?: string | null;
  translations?: Array<{ lang: string; title?: string | null; description?: string | null; notes?: string | null }>;
  stepIngredients?: unknown[];
}

export interface RecipeInput {
  id?: string;
  title: string;
  description?: string | null;
  difficulty?: string;
  servings?: number;
  prepTimeMin?: number | null;
  cookTimeMin?: number | null;
  restTimeMin?: number | null;
  rating?: number | null;
  yieldAmount?: number | null;
  yieldUnitId?: string | null;
  tags?: string[];
  regions?: string[];
  regionCoords?: Record<string, { lat: number; lng: number }>;
  coverImageUrl?: string | null;
  sourceUrl?: string | null;
  sources?: unknown[];
  isComponent?: boolean;
  languageCode?: string;
  /** How to store leftovers ("Come conservare"). See
   *  db/migrations/033_recipe_storage_and_tips.sql. */
  storageInstructions?: string | null;
  /** General tips/notes distinct from the recipe's own short description. */
  tips?: string | null;
  ingredients?: RecipeIngredientInput[];
  steps?: RecipeStepInput[];
  toolIds?: string[];
  translations?: Array<{ lang: string; title?: string | null; description?: string | null; storageInstructions?: string | null; tips?: string | null }>;
}

// ── GET /recipes ───────────────────────────────────────────────────────

// ── The gallery's column list ──────────────────────────────────────────
// This query used to be `SELECT r.*`, which meant every gallery load, every
// filter toggle and every search keystroke dragged the whole row of every
// recipe through the Capacitor bridge — where the result set is
// JSON-stringified in Java and re-parsed in the WebView. Measured at 689 KB
// / 18.9 ms against a 47-recipe library versus 25.7 KB / 1.1 ms for the
// columns that are actually rendered (docs/plans/2026-09-12-android-performance-plan.md).
//
// So this is an explicit list, and it is the union of what every consumer of
// GET /api/recipes reads — Home.tsx's cards, Atlas.tsx's map, the sub-recipe
// pickers in RecipeCreate/RecipeDetail, CollectionDetail, Planner and
// ShoppingList. Deliberately absent: tips, storage_instructions, sources,
// source_url, rest_time_min, yield_amount, yield_unit_id, language_code —
// all long-text or detail-only fields no list view renders, which getRecipe()
// still returns in full for the detail page.
//
// Columns only needed for filtering or ordering (created_at, updated_at,
// sync_status) do not need selecting — SQL evaluates WHERE and ORDER BY
// against the table, not the projection. updated_at is kept anyway because
// it is cheap and callers treat it as list metadata.
//
// Adding a field to a card means adding it here too; recipes.local.test.ts
// pins this list so that comes up as a failing test rather than as a value
// that is silently undefined on the screen.
export const LIST_COLUMNS = [
  'r.id', 'r.title', 'r.description', 'r.difficulty', 'r.servings',
  // rest_time_min rides along so a card's total can include waiting
  // time, the way the recipe's own page always has. Without it a
  // 15-day mirto advertised "25 min" in the gallery.
  'r.prep_time_min', 'r.cook_time_min', 'r.rest_time_min', 'r.rating', 'r.tags',
  'r.regions', 'r.region_coords', 'r.cover_image_url', 'r.is_component',
  'r.times_cooked', 'r.updated_at',
].join(', ');

const SORT_OPTIONS: Record<string, string> = {
  "recently-edited": "r.updated_at DESC",
  "newest": "r.created_at DESC",
  "oldest": "r.created_at ASC",
  "alphabetical": "r.title ASC",
};

export interface ListRecipesParams {
  q?: string;
  tag?: string;
  tags?: string;
  ingredientCategories?: string;
  regions?: string;
  difficulty?: string;
  component?: string;
  lang?: string;
  sort?: string;
  /** "true" to only keep recipes whose seasonal-tagged ingredients are all
   *  in season for `seasonalMonth` (defaults to the current real month).
   *  An ingredient with no seasonality data never excludes a recipe — see
   *  db/migrations/034_ingredient_seasonality.sql. */
  seasonalOnly?: string;
  seasonalMonth?: string;
  /** A page of the result: `limit` rows from `offset`. Without `limit` the
   *  whole list, as every caller but the gallery wants it. */
  limit?: string;
  offset?: string;
}

/** Looks up every distinct tag name at once (2 queries total, however many
 *  names are passed) instead of one query pair per name — the gallery list
 *  used to call this once per recipe with that recipe's own tagNames,
 *  which meant recipes × tags sequential round-trips through
 *  @capacitor-community/sqlite's plugin bridge. Each of those round-trips
 *  crosses into native code on Android with real per-call latency, so a
 *  library of even a few dozen tagged recipes made the gallery visibly
 *  slow. Callers now do ONE batch lookup across every tag name in the
 *  result set (see listRecipes below) and slice per recipe from the
 *  returned map. */
async function buildTagsDisplayBatch(allTagNames: string[], lang?: string): Promise<Map<string, { translated_name: string; color: string | null }>> {
  const uniqueLower = [...new Set(allTagNames.map(n => n.toLowerCase()))];
  const map = new Map<string, { translated_name: string; color: string | null }>();
  if (uniqueLower.length === 0) return map;

  const tagParams: unknown[] = [];
  const tags = await query<{ id: string; name: string; color: string | null }>(
    `SELECT id, name, color FROM tags WHERE deleted_at IS NULL AND lower(name) IN (${inPlaceholders(tagParams, uniqueLower)})`,
    tagParams
  );
  const tagIdByLowerName = new Map(tags.map(t => [t.name.toLowerCase(), t] as const));

  let translationByTagId = new Map<string, string>();
  if (lang && tags.length > 0) {
    const trParams: unknown[] = [];
    const idPlaceholders = inPlaceholders(trParams, tags.map(t => t.id));
    trParams.push(lang);
    const translations = await query<{ tag_id: string; name: string }>(
      `SELECT tag_id, name FROM tag_translations WHERE tag_id IN (${idPlaceholders}) AND LOWER(language_code) = LOWER($${trParams.length})`,
      trParams
    );
    translationByTagId = new Map(translations.map(t => [t.tag_id, t.name] as const));
  }

  for (const lowerName of uniqueLower) {
    const tag = tagIdByLowerName.get(lowerName);
    const translatedName = tag ? translationByTagId.get(tag.id) ?? null : null;
    map.set(lowerName, { translated_name: translatedName ?? tag?.name ?? lowerName, color: tag?.color ?? null });
  }
  return map;
}

function tagsDisplayFromBatch(tagNames: string[], batch: Map<string, { translated_name: string; color: string | null }>): Array<{ name: string; translated_name: string; color: string | null }> {
  return tagNames.map(name => {
    const entry = batch.get(name.toLowerCase());
    return { name, translated_name: entry?.translated_name ?? name, color: entry?.color ?? null };
  });
}

export async function listRecipes(params: ListRecipesParams) {
  const { q, tag, tags, ingredientCategories, regions, difficulty, component, lang, sort, seasonalOnly, seasonalMonth } = params;
  const limit = params.limit !== undefined ? Math.max(1, Math.floor(Number(params.limit)) || 0) : undefined;
  const offset = Math.max(0, Math.floor(Number(params.offset)) || 0);
  const alphabeticalTranslated = sort === "alphabetical" && !!lang;

  // ── Which recipes, in which order ──────────────────────────────────────
  // Only the columns the filters and the order need. The tag, region and
  // season filters run in JS (array membership in JSON text), so a page can
  // only be cut once they have run: this pass is cheap enough to do over
  // the whole library, and the heavy one below only reads the page.
  const sqlParams: unknown[] = [];
  let orderJoin = "";
  if (alphabeticalTranslated) {
    sqlParams.push(lang);
    orderJoin = `LEFT JOIN recipe_translations rt ON rt.recipe_id = r.id AND rt.language_code = $${sqlParams.length}`;
  }

  let sql = `
    SELECT r.id, r.tags, r.regions
    FROM recipes r
    ${orderJoin}
    WHERE r.sync_status != 'deleted'
  `;

  if (q) {
    sqlParams.push(`%${q}%`);
    const p = sqlParams.length;
    sql += ` AND (
      r.title LIKE $${p} OR r.description LIKE $${p} OR EXISTS (
        SELECT 1 FROM recipe_ingredients qri
        JOIN ingredients qi ON qi.id = qri.ingredient_id
        LEFT JOIN ingredient_translations qit ON qit.ingredient_id = qi.id
        WHERE qri.recipe_id = r.id AND (qi.name LIKE $${p} OR qit.translated_name LIKE $${p})
      )
    )`;
  }
  if (ingredientCategories) {
    const catList = ingredientCategories.split(",").map(c => c.trim()).filter(Boolean);
    if (catList.length > 0) {
      sql += ` AND EXISTS (
        SELECT 1 FROM recipe_ingredients cri
        JOIN ingredients ci ON ci.id = cri.ingredient_id
        WHERE cri.recipe_id = r.id AND ci.category_id IN (${inPlaceholders(sqlParams, catList)})
      )`;
    }
  }
  if (difficulty) {
    sqlParams.push(difficulty);
    sql += ` AND r.difficulty = $${sqlParams.length}`;
  }
  if (component !== undefined) {
    sqlParams.push(component === "true");
    sql += ` AND r.is_component = $${sqlParams.length}`;
  }

  const orderBy = alphabeticalTranslated
    ? "COALESCE(rt.title, r.title) ASC"
    : SORT_OPTIONS[String(sort)] ?? SORT_OPTIONS["recently-edited"];
  // id breaks ties, so a page boundary between two equal keys is stable.
  sql += ` ORDER BY ${orderBy}, r.id`;

  let matches = await query<{ id: string; tags: string | null; regions: string | null }>(sql, sqlParams);

  // Array-membership filters have no SQL equivalent here — applied in JS
  // against the already-narrowed row set.
  if (tag) {
    matches = matches.filter(r => (JSON.parse(r.tags ?? '[]') as string[]).includes(tag));
  }
  if (tags) {
    const tagList = tags.split(",").map(t => t.trim().toLowerCase()).filter(Boolean);
    if (tagList.length > 0) {
      matches = matches.filter(r => {
        const rTags = (JSON.parse(r.tags ?? '[]') as string[]).map(t => t.toLowerCase());
        return tagList.some(t => rTags.includes(t));
      });
    }
  }
  if (regions) {
    const regionList = regions.split(",").map(r => r.trim()).filter(Boolean);
    if (regionList.length > 0) {
      matches = matches.filter(r => {
        const rRegions = JSON.parse(r.regions ?? '[]') as string[];
        return regionList.some(reg => rRegions.includes(reg));
      });
    }
  }
  if (seasonalOnly === "true" && matches.length > 0) {
    const month = seasonalMonth ? Number(seasonalMonth) : new Date().getMonth() + 1;
    const seasonalMonthsByRecipe = new Map<string, number[][]>();
    for (const batch of chunk(matches.map(r => r.id))) {
      const rows = await query<{ recipe_id: string; seasonal_months: string }>(
        `SELECT ri.recipe_id, ing.seasonal_months
         FROM recipe_ingredients ri
         JOIN ingredients ing ON ing.id = ri.ingredient_id
         WHERE ri.recipe_id IN (${inPlaceholders([], batch)})`,
        batch
      );
      for (const row of rows) {
        const months = JSON.parse(row.seasonal_months ?? '[]') as number[];
        if (months.length === 0) continue; // no seasonality data -- never excludes a recipe
        const list = seasonalMonthsByRecipe.get(row.recipe_id) ?? [];
        list.push(months);
        seasonalMonthsByRecipe.set(row.recipe_id, list);
      }
    }
    matches = matches.filter(r => {
      const ingredientMonthLists = seasonalMonthsByRecipe.get(r.id) ?? [];
      return ingredientMonthLists.every(months => months.includes(month));
    });
  }

  const total = matches.length;
  const pageIds = (limit !== undefined ? matches.slice(offset, offset + limit) : matches.slice(offset)).map(r => r.id);
  if (pageIds.length === 0) return { data: [], total, hasMore: false };

  // ── The page itself: the card columns, only for these rows ─────────────
  const rows: Record<string, unknown>[] = [];
  for (const batch of chunk(pageIds)) {
    const p: unknown[] = [];
    let langJoin = "";
    let translatedCols = "NULL AS translated_title, NULL AS translated_description";
    if (lang) {
      p.push(lang);
      langJoin = `LEFT JOIN recipe_translations rt ON rt.recipe_id = r.id AND rt.language_code = $${p.length}`;
      translatedCols = "rt.title AS translated_title, rt.description AS translated_description";
    }
    rows.push(...await query<Record<string, unknown>>(
      `SELECT ${LIST_COLUMNS}, ${translatedCols},
              (SELECT COUNT(*) FROM recipe_ingredients cri2 WHERE cri2.recipe_id = r.id) AS ingredient_count,
              r.creator_name AS creator_name,
              -- Best-effort: creator_name is a plain denormalized string, not a
              -- profile FK (see the comment at the top of this file), so this
              -- can only match by name — a scalar subquery (not a JOIN) so two
              -- profiles sharing a name never duplicate this row. Picks the
              -- earliest-created match as a deterministic tie-break.
              (SELECT avatar_url FROM profiles cp WHERE cp.name = r.creator_name AND cp.deleted_at IS NULL ORDER BY cp.created_at LIMIT 1) AS creator_avatar_url
       FROM recipes r
       ${langJoin}
       WHERE r.id IN (${inPlaceholders(p, batch)})`,
      p
    ));
  }
  // `IN (...)` has no order of its own: put the rows back in the first pass's.
  const rowById = new Map(rows.map(r => [r.id as string, r] as const));
  const recipes = pageIds.map(rid => rowById.get(rid)).filter((r): r is Record<string, unknown> => !!r);

  const perRecipeTagNames = recipes.map(r => JSON.parse((r.tags as string) ?? '[]') as string[]);
  const tagsBatch = await buildTagsDisplayBatch(perRecipeTagNames.flat(), lang);

  const result = recipes.map((r, i) => {
    const tagNames = perRecipeTagNames[i];
    return {
      ...r,
      tags: tagNames,
      tags_display: tagsDisplayFromBatch(tagNames, tagsBatch),
      regions: JSON.parse((r.regions as string) ?? '[]'),
      region_coords: JSON.parse((r.region_coords as string) ?? '{}'),
      sources: JSON.parse((r.sources as string) ?? '[]'),
    };
  });
  return { data: result, total, hasMore: offset + result.length < total };
}

// ── GET /recipes/:id ───────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The batched lookups above fetch every language at once, so the
 *  current-language row is picked in JS. SQL did the comparison with
 *  LOWER(a) = LOWER(b); this keeps that exact rule so a stored "IT" still
 *  matches a requested "it". */
function matchesLang(stored: string, wanted: string): boolean {
  return stored.toLowerCase() === wanted.toLowerCase();
}

/** The ingredient rows of one or more recipes, with every translation they
 *  need, in a fixed handful of queries however many recipes are asked for.
 *  getRecipe() uses it for the recipe itself and, in one more pass, for the
 *  recipes it uses as ingredients (the "matrioska" rows the page expands). */
async function loadIngredients(recipeIds: string[], lang?: string): Promise<Map<string, Array<Record<string, unknown>>>> {
  if (recipeIds.length === 0) return new Map();
  const ingredientRows: Record<string, unknown>[] = [];
  for (const batch of chunk(recipeIds)) {
    const p: unknown[] = [];
    ingredientRows.push(...await query<Record<string, unknown>>(
      `SELECT ri.*, i.name AS ingredient_name, i.plural_name AS ingredient_plural_name, i.density_g_per_ml AS ingredient_density, sr.title AS sub_recipe_title, u.symbol AS unit_symbol
       FROM recipe_ingredients ri
       LEFT JOIN ingredients i ON i.id = ri.ingredient_id
       LEFT JOIN recipes sr ON sr.id = ri.sub_recipe_id
       LEFT JOIN units u ON u.id = ri.unit_id
       WHERE ri.recipe_id IN (${inPlaceholders(p, batch)})
       ORDER BY ri.recipe_id, ri.sort_order`,
      p
    ));
  }
  // Every translation this recipe needs, read in a fixed handful of queries
  // rather than three per ingredient, two per step and one per tool. Opening
  // a 15-ingredient, 10-step recipe used to cost around seventy sequential
  // reads; in standalone mode each of those is a Capacitor bridge
  // round-trip, which is the N+1 shape
  // docs/plans/2026-08-22-android-performance-plan.md exists to stamp out
  // (listIngredients() above was the first pass at it). Batched the same
  // way, via chunk() + inPlaceholders().
  const ingredientTranslationById = new Map<string, { translated_name: string; plural_translation: string | null }>();
  const ingredientIds = [...new Set(ingredientRows.map(r => r.ingredient_id).filter(Boolean))] as string[];
  if (lang && ingredientIds.length > 0) {
    for (const batch of chunk(ingredientIds)) {
      const p: unknown[] = [];
      const placeholders = inPlaceholders(p, batch);
      p.push(lang);
      const rows = await query<{ ingredient_id: string; translated_name: string; plural_translation: string | null }>(
        `SELECT ingredient_id, translated_name, plural_translation FROM ingredient_translations
         WHERE ingredient_id IN (${placeholders}) AND LOWER(language_code) = LOWER($${p.length})`,
        p
      );
      for (const r of rows) ingredientTranslationById.set(r.ingredient_id, r);
    }
  }

  // A recipe used as an ingredient is named by its title, which has its own
  // translations in recipe_translations — without this it was the one row
  // on a translated page still showing its base-language name.
  const subRecipeTitleById = new Map<string, string>();
  const subRecipeIds = [...new Set(ingredientRows.map(r => r.sub_recipe_id).filter(Boolean))] as string[];
  if (lang && subRecipeIds.length > 0) {
    for (const batch of chunk(subRecipeIds)) {
      const p: unknown[] = [];
      const placeholders = inPlaceholders(p, batch);
      p.push(lang);
      const rows = await query<{ recipe_id: string; title: string | null }>(
        `SELECT recipe_id, title FROM recipe_translations
         WHERE recipe_id IN (${placeholders}) AND LOWER(language_code) = LOWER($${p.length})`,
        p
      );
      for (const r of rows) if (r.title) subRecipeTitleById.set(r.recipe_id, r.title);
    }
  }

  // Fetched for every language at once: the same rows serve both the
  // `translations` array the editor round-trips and the single translated
  // note the current language renders.
  const riTranslationsByRowId = new Map<string, Array<{ language_code: string; notes: string | null; group_name: string | null; quantity_text: string | null }>>();
  for (const batch of chunk(ingredientRows.map(r => r.id as string))) {
    const p: unknown[] = [];
    const rows = await query<{ recipe_ingredient_id: string; language_code: string; notes: string | null; group_name: string | null; quantity_text: string | null }>(
      `SELECT recipe_ingredient_id, language_code, notes, group_name, quantity_text FROM recipe_ingredient_translations
       WHERE recipe_ingredient_id IN (${inPlaceholders(p, batch)})`,
      p
    );
    for (const r of rows) {
      const list = riTranslationsByRowId.get(r.recipe_ingredient_id);
      if (list) list.push(r);
      else riTranslationsByRowId.set(r.recipe_ingredient_id, [r]);
    }
  }

  const byRecipe = new Map<string, Array<Record<string, unknown>>>();
  for (const row of ingredientRows) {
    let ingredientName = row.ingredient_name as string | null;
    let ingredientPluralName = row.ingredient_plural_name as string | null;
    const rowTranslations = riTranslationsByRowId.get(row.id as string) ?? [];
    let translatedNotes: string | null = null;
    let translatedGroupName: string | null = null;
    let translatedQuantityText: string | null = null;
    if (lang) {
      if (row.ingredient_id) {
        const it = ingredientTranslationById.get(row.ingredient_id as string);
        ingredientName = it?.translated_name ?? ingredientName;
        ingredientPluralName = it?.plural_translation ?? ingredientPluralName;
      }
      const rowTranslation = rowTranslations.find(t => matchesLang(t.language_code, lang));
      translatedNotes = rowTranslation?.notes ?? null;
      translatedGroupName = rowTranslation?.group_name ?? null;
      translatedQuantityText = rowTranslation?.quantity_text ?? null;
    }
    const list = byRecipe.get(row.recipe_id as string) ?? [];
    if (!byRecipe.has(row.recipe_id as string)) byRecipe.set(row.recipe_id as string, list);
    list.push({
      id: row.id,
      sortOrder: row.sort_order,
      ingredientId: row.ingredient_id,
      ingredientName,
      ingredientPluralName,
      subRecipeId: row.sub_recipe_id,
      subRecipeTitle: (row.sub_recipe_id && subRecipeTitleById.get(row.sub_recipe_id as string)) || row.sub_recipe_title,
      subRecipeOriginalTitle: row.sub_recipe_title,
      quantity: row.quantity,
      quantityText: row.quantity_text,
      unitSymbol: row.unit_symbol,
      unitId: row.unit_id,
      densityGPerMl: (row.ingredient_density as number | null) ?? null,
      isOptional: !!row.is_optional,
      notes: row.notes,
      // `ri.*` above already selects group_name, but it wasn't being copied
      // onto the returned object — added so the "Per il condimento" style
      // group headers (see RecipeIngredientInput.groupName above) actually
      // reach the frontend. camelCased to match this push block's existing
      // convention (ingredientName, unitSymbol, ...) and matrioska.local.ts's
      // CookSequenceIngredientRef.groupName.
      groupName: row.group_name as string | null,
      substituteFor: row.substitute_for as number | null,
      translatedNotes,
      translatedGroupName,
      translatedQuantityText,
      translations: rowTranslations.map(t => ({
        lang: t.language_code, notes: t.notes,
        ...(t.group_name ? { groupName: t.group_name } : {}),
        ...(t.quantity_text ? { quantityText: t.quantity_text } : {}),
      })),
    });
  }
  return byRecipe;
}

export async function getRecipe(id: string, lang?: string, options?: { withSubRecipeIngredients?: boolean }) {
  if (!UUID_RE.test(id)) return null;

  const params: unknown[] = [id];
  let langJoin = "";
  let translatedCols = "NULL AS translated_title, NULL AS translated_description, NULL AS translated_storage_instructions, NULL AS translated_tips";
  if (lang) {
    params.push(lang);
    langJoin = `LEFT JOIN recipe_translations rct ON rct.recipe_id = r.id AND LOWER(rct.language_code) = LOWER($2)`;
    translatedCols = "rct.title AS translated_title, rct.description AS translated_description, rct.storage_instructions AS translated_storage_instructions, rct.tips AS translated_tips";
  }

  const recipe = await queryOne<Record<string, unknown>>(
    `SELECT r.*, ${translatedCols}, r.creator_name AS creator_name,
            (SELECT symbol FROM units WHERE id = r.yield_unit_id) AS yield_unit_symbol,
            (SELECT avatar_url FROM profiles cp WHERE cp.name = r.creator_name AND cp.deleted_at IS NULL ORDER BY cp.created_at LIMIT 1) AS creator_avatar_url
     FROM recipes r
     ${langJoin}
     WHERE r.id = $1`,
    params
  );
  if (!recipe) return null;

  const tagNames = JSON.parse((recipe.tags as string) ?? '[]') as string[];
  const tagsDisplay = tagsDisplayFromBatch(tagNames, await buildTagsDisplayBatch(tagNames, lang));

  const translations = await query<{ language_code: string; title: string | null; description: string | null; storage_instructions: string | null; tips: string | null }>(
    `SELECT language_code, title, description, storage_instructions, tips FROM recipe_translations WHERE recipe_id = $1`,
    [id]
  );

  // ── Ingredients ──────────────────────────────────────────────────────
  const ingredients = (await loadIngredients([id], lang)).get(id) ?? [];

  // The page lists a nested recipe's own ingredients under its row. Asked
  // for explicitly (the detail page does), so exports and the editor's
  // round-trip never carry it: it used to be one whole getRecipe() per
  // nested recipe, about eleven reads each, fired by the page itself.
  let subRecipeIngredients: Record<string, Array<Record<string, unknown>>> | undefined;
  if (options?.withSubRecipeIngredients) {
    const nestedIds = [...new Set(ingredients.map(i => i.subRecipeId).filter(Boolean))] as string[];
    subRecipeIngredients = Object.fromEntries(await loadIngredients(nestedIds, lang));
    for (const nestedId of nestedIds) subRecipeIngredients[nestedId] ??= [];
  }

  // ── Steps ────────────────────────────────────────────────────────────
  const stepRows = await query<Record<string, unknown>>(
    `SELECT * FROM recipe_steps WHERE recipe_id = $1 ORDER BY step_number`,
    [id]
  );
  const stepTranslationsByStepId = new Map<string, Array<{ language_code: string; title: string | null; description: string | null; notes: string | null }>>();
  for (const batch of chunk(stepRows.map(r => r.id as string))) {
    const p: unknown[] = [];
    const rows = await query<{ step_id: string; language_code: string; title: string | null; description: string | null; notes: string | null }>(
      `SELECT step_id, language_code, title, description, notes FROM recipe_step_translations
       WHERE step_id IN (${inPlaceholders(p, batch)})`,
      p
    );
    for (const r of rows) {
      const list = stepTranslationsByStepId.get(r.step_id);
      if (list) list.push(r);
      else stepTranslationsByStepId.set(r.step_id, [r]);
    }
  }

  const steps = [];
  for (const row of stepRows) {
    const rowTranslations = stepTranslationsByStepId.get(row.id as string) ?? [];
    const rst = lang ? rowTranslations.find(t => matchesLang(t.language_code, lang)) : undefined;
    const translatedTitle = rst?.title ?? null;
    const translatedDescription = rst?.description ?? null;
    const translatedNotes = rst?.notes ?? null;
    steps.push({
      id: row.id,
      stepNumber: row.step_number,
      title: row.title,
      description: row.description,
      translatedTitle,
      translatedDescription,
      translatedNotes,
      durationMin: row.duration_min,
      toolIds: JSON.parse((row.tool_ids as string) ?? '[]'),
      techniqueIds: JSON.parse((row.technique_ids as string) ?? '[]'),
      notes: row.notes,
      imageUrl: row.image_url,
      stepIngredients: JSON.parse((row.step_ingredients as string) ?? '[]'),
      translations: rowTranslations.map(t => ({ lang: t.language_code, title: t.title, description: t.description, notes: t.notes })),
    });
  }

  // ── Tools ────────────────────────────────────────────────────────────
  const toolRows = await query<{ id: string; name: string; icon: string | null }>(
    `SELECT t.id, t.name, t.icon FROM recipe_tools rt JOIN tools t ON t.id = rt.tool_id WHERE rt.recipe_id = $1`,
    [id]
  );
  const toolNameByToolId = new Map<string, string>();
  if (lang && toolRows.length > 0) {
    for (const batch of chunk(toolRows.map(t => t.id))) {
      const p: unknown[] = [];
      const placeholders = inPlaceholders(p, batch);
      p.push(lang);
      const rows = await query<{ tool_id: string; name: string }>(
        `SELECT tool_id, name FROM tool_translations
         WHERE tool_id IN (${placeholders}) AND LOWER(language_code) = LOWER($${p.length})`,
        p
      );
      for (const r of rows) toolNameByToolId.set(r.tool_id, r.name);
    }
  }
  const tools = toolRows.map(t => ({
    id: t.id, name: t.name, icon: t.icon,
    translated_name: toolNameByToolId.get(t.id) ?? null,
  }));

  // ── Techniques ───────────────────────────────────────────────────────
  // Every technique tagged on any step, resolved once here (not per-step)
  // so the recipe view can render a tappable technique chip the same way
  // it does for tools — mirrors the Tools section above exactly, just
  // sourced from steps[].techniqueIds instead of a recipe_tools join.
  const techniqueIdSet = new Set<string>();
  for (const s of steps) for (const tid of s.techniqueIds as string[]) techniqueIdSet.add(tid);
  const techniqueIds = [...techniqueIdSet];
  const techniqueById = new Map<string, { id: string; name: string; icon: string | null }>();
  for (const batch of chunk(techniqueIds)) {
    const p: unknown[] = [];
    const rows = await query<{ id: string; name: string; icon: string | null }>(
      `SELECT id, name, icon FROM techniques
       WHERE id IN (${inPlaceholders(p, batch)}) AND deleted_at IS NULL`,
      p
    );
    for (const r of rows) techniqueById.set(r.id, r);
  }
  const techniqueNameById = new Map<string, string>();
  if (lang && techniqueById.size > 0) {
    for (const batch of chunk([...techniqueById.keys()])) {
      const p: unknown[] = [];
      const placeholders = inPlaceholders(p, batch);
      p.push(lang);
      const rows = await query<{ technique_id: string; name: string }>(
        `SELECT technique_id, name FROM technique_translations
         WHERE technique_id IN (${placeholders}) AND LOWER(language_code) = LOWER($${p.length})`,
        p
      );
      for (const r of rows) techniqueNameById.set(r.technique_id, r.name);
    }
  }
  // Kept in the order the steps first mention them — `IN (...)` gives no
  // order of its own, and the chips read as the recipe does.
  const techniques = techniqueIds.flatMap((techniqueId) => {
    const t = techniqueById.get(techniqueId);
    if (!t) return [];
    return [{ id: t.id, name: t.name, icon: t.icon, translated_name: techniqueNameById.get(t.id) ?? null }];
  });

  return {
    ...recipe,
    tags: tagNames,
    tags_display: tagsDisplay,
    regions: JSON.parse((recipe.regions as string) ?? '[]'),
    region_coords: JSON.parse((recipe.region_coords as string) ?? '{}'),
    sources: JSON.parse((recipe.sources as string) ?? '[]'),
    translations: translations.map(t => ({
      lang: t.language_code, title: t.title, description: t.description,
      ...(t.storage_instructions ? { storageInstructions: t.storage_instructions } : {}),
      ...(t.tips ? { tips: t.tips } : {}),
    })),
    ingredients,
    steps,
    tools,
    techniques,
    ...(subRecipeIngredients ? { sub_recipe_ingredients: subRecipeIngredients } : {}),
  };
}

// ── Shared create/update logic ────────────────────────────────────────

async function upsertRecipeTranslations(client: LocalClient, recipeId: string, translations?: RecipeInput['translations']) {
  if (!translations) return;
  await client.query("DELETE FROM recipe_translations WHERE recipe_id=$1", [recipeId]);
  for (const t of translations) {
    if (!t.lang || (!t.title && !t.description && !t.storageInstructions && !t.tips)) continue;
    await client.query(
      `INSERT INTO recipe_translations (id, recipe_id, language_code, title, description, storage_instructions, tips) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [newId(), recipeId, t.lang, t.title || null, t.description || null, t.storageInstructions || null, t.tips || null]
    );
  }
}

async function insertStepTranslations(client: LocalClient, stepId: string, translations?: RecipeStepInput['translations']) {
  if (!translations) return;
  for (const t of translations) {
    if (!t.lang || (!t.title && !t.description && !t.notes)) continue;
    await client.query(
      `INSERT INTO recipe_step_translations (id, step_id, language_code, title, description, notes) VALUES ($1, $2, $3, $4, $5, $6)`,
      [newId(), stepId, t.lang, t.title || null, t.description || null, t.notes || null]
    );
  }
}

async function insertIngredientTranslations(client: LocalClient, recipeIngredientId: string, translations?: RecipeIngredientInput['translations']) {
  if (!translations) return;
  for (const t of translations) {
    if (!t.lang || (!t.notes && !t.groupName && !t.quantityText)) continue;
    await client.query(
      `INSERT INTO recipe_ingredient_translations (id, recipe_ingredient_id, language_code, notes, group_name, quantity_text) VALUES ($1, $2, $3, $4, $5, $6)`,
      [newId(), recipeIngredientId, t.lang, t.notes || null, t.groupName || null, t.quantityText || null]
    );
  }
}

// ── POST /recipes ──────────────────────────────────────────────────────


/** Starts the Hidden Clone write for `id` WITHOUT blocking the caller.
 *
 *  Every user-facing save used to `await syncRecipe(id)`, which meant the
 *  save waited on gitSync's single shared queue. Nothing in the sync
 *  transports has a timeout (verified across nativeHttpClient,
 *  gitRemoteTransport, electronRemoteTransport, androidRemoteTransport), so
 *  one push or fetch against an unreachable or merely very slow remote
 *  holds that queue indefinitely — and every subsequent save then blocks
 *  forever. In the UI that is a hard freeze: RecipeDetail.tsx's handleSave
 *  never reaches setMode('view') or its `finally` setSaving(false), so the
 *  editor stays open with a spinning button and the recipe looks unsaved
 *  even though SQLite already committed it.
 *
 *  syncRecipe() already swallows its own errors — the intent that "a sync
 *  failure must never surface as a save failure" was always there, it just
 *  didn't cover a sync that never finishes. Not awaiting is what actually
 *  delivers it.
 *
 *  The trade-off: if the app is closed in the seconds between the SQLite
 *  write and the entity-file write, that recipe's change stays local until
 *  it's edited again or resyncAllRecipes() runs (Account -> Change Folder).
 *  The commit was already debounced 2s behind this point, so that exposure
 *  existed regardless; this only widens it slightly, and it is strictly
 *  better than freezing the editor. */
export function syncRecipeInBackground(id: string): void {
  void syncRecipe(id);
  // A pasted image link is downloaded into local storage so every device
  // can show it (lib/remoteImages.ts).
  void import('../lib/remoteImages').then(({ localizeRemoteImagesSoon }) => localizeRemoteImagesSoon());
}

export async function createRecipe(d: RecipeInput, creatorName: string | null): Promise<{ id: string }> {
  const recipeId = d.id ?? newId();

  await withTransaction(async (client) => {
    const yieldUnitId = await resolveExistingId(client, 'units', d.yieldUnitId);
    await client.query(
      `INSERT INTO recipes (id,title,description,difficulty,servings,prep_time_min,
         cook_time_min,rest_time_min,rating,yield_amount,yield_unit_id,tags,regions,region_coords,cover_image_url,source_url,sources,is_component,language_code,creator_name,storage_instructions,tips)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
      [recipeId, d.title, d.description ?? null, d.difficulty ?? 'medium', d.servings ?? 4, d.prepTimeMin ?? null,
       d.cookTimeMin ?? null, d.restTimeMin ?? null, d.rating ?? null, d.yieldAmount ?? null, yieldUnitId,
       d.tags ?? [], d.regions ?? [], d.regionCoords ?? {}, d.coverImageUrl ?? null, d.sourceUrl ?? null,
       d.sources ?? [], d.isComponent ?? false, d.languageCode ?? null, creatorName,
       d.storageInstructions ?? null, d.tips ?? null]
    );

    for (const ing of d.ingredients ?? []) {
      const recipeIngredientId = newId();
      const ingredientId = await resolveExistingId(client, 'ingredients', ing.ingredientId);
      const subRecipeId = await resolveExistingId(client, 'recipes', ing.subRecipeId);
      const unitId = await resolveExistingId(client, 'units', ing.unitId);
      await client.query(
        `INSERT INTO recipe_ingredients
           (id,recipe_id,sort_order,ingredient_id,subtype_id,sub_recipe_id,
            quantity,quantity_text,unit_id,notes,is_optional,group_name,substitute_for)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [recipeIngredientId, recipeId, ing.sortOrder, ingredientId,
         ing.subtypeId ?? null, subRecipeId, ing.quantity ?? null,
         ing.quantityText ?? null, unitId, ing.notes ?? null, ing.isOptional ?? false,
         ing.groupName ?? null, ing.substituteFor ?? null]
      );
      await insertIngredientTranslations(client, recipeIngredientId, ing.translations);
    }

    for (const step of d.steps ?? []) {
      const stepId = newId();
      await client.query(
        `INSERT INTO recipe_steps
           (id,recipe_id,step_number,title,description,duration_min,tool_ids,notes,image_url,step_ingredients,technique_ids)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [stepId, recipeId, step.stepNumber, step.title ?? null,
         step.description, step.durationMin ?? null, step.toolIds ?? [], step.notes ?? null,
         step.imageUrl ?? null, step.stepIngredients ?? [], step.techniqueIds ?? []]
      );
      await insertStepTranslations(client, stepId, step.translations);
    }

    for (const toolId of d.toolIds ?? []) {
      if (!(await resolveExistingId(client, 'tools', toolId))) continue;
      await client.query(
        "INSERT INTO recipe_tools (recipe_id,tool_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
        [recipeId, toolId]
      );
    }

    const finalTags = applyAutoTags(d.tags ?? [], await computeAutoTags(client, recipeId));
    await client.query("UPDATE recipes SET tags=$1 WHERE id=$2", [finalTags, recipeId]);

    await upsertRecipeTranslations(client, recipeId, d.translations);
  });

  syncRecipeInBackground(recipeId);
  return { id: recipeId };
}

// ── PUT /recipes/:id ──────────────────────────────────────────────────

export async function updateRecipe(id: string, d: RecipeInput): Promise<{ id: string }> {
  // Split timing: the SQLite writes below are proportional to the recipe's
  // own size, while syncRecipe() is not — it goes through gitSync's single
  // shared queue, so it can block for seconds behind an unrelated commit or
  // sync cycle no matter how small the recipe is. See gitSync.ts's
  // logIfSlow(). Only prints when something is actually slow.
  const { logIfSlow } = await import('../lib/sync/gitSync');
  const dbStartedAt = performance.now();
  await withTransaction(async (client) => {
    const yieldUnitId = await resolveExistingId(client, 'units', d.yieldUnitId);
    await client.query(
      `UPDATE recipes SET
         title=$2, description=$3, difficulty=$4, servings=$5,
         prep_time_min=$6, cook_time_min=$7, rest_time_min=$8, rating=$9,
         yield_amount=$10, yield_unit_id=$11, tags=$12, regions=$13, region_coords=$14, cover_image_url=$15, source_url=$16, sources=$17, is_component=$18,
         language_code=$19, storage_instructions=$20, tips=$21, updated_at=now()
       WHERE id=$1`,
      [id, d.title, d.description ?? null, d.difficulty ?? 'medium', d.servings ?? 4, d.prepTimeMin ?? null,
       d.cookTimeMin ?? null, d.restTimeMin ?? null, d.rating ?? null, d.yieldAmount ?? null, yieldUnitId,
       d.tags ?? [], d.regions ?? [], d.regionCoords ?? {}, d.coverImageUrl ?? null, d.sourceUrl ?? null, d.sources ?? [], d.isComponent ?? false,
       d.languageCode ?? null, d.storageInstructions ?? null, d.tips ?? null]
    );

    await client.query("DELETE FROM recipe_ingredients WHERE recipe_id=$1", [id]);
    for (const ing of d.ingredients ?? []) {
      const recipeIngredientId = newId();
      const ingredientId = await resolveExistingId(client, 'ingredients', ing.ingredientId);
      // A sub-recipe referencing itself can't be inserted anyway (this row
      // isn't committed yet within this same UPDATE), so treat that the
      // same as any other dangling reference rather than a special case.
      const subRecipeId = ing.subRecipeId === id ? null : await resolveExistingId(client, 'recipes', ing.subRecipeId);
      const unitId = await resolveExistingId(client, 'units', ing.unitId);
      await client.query(
        `INSERT INTO recipe_ingredients
           (id,recipe_id,sort_order,ingredient_id,subtype_id,sub_recipe_id,
            quantity,quantity_text,unit_id,notes,is_optional,group_name,substitute_for)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [recipeIngredientId, id, ing.sortOrder, ingredientId,
         ing.subtypeId ?? null, subRecipeId, ing.quantity ?? null,
         ing.quantityText ?? null, unitId, ing.notes ?? null, ing.isOptional ?? false,
         ing.groupName ?? null, ing.substituteFor ?? null]
      );
      await insertIngredientTranslations(client, recipeIngredientId, ing.translations);
    }

    await client.query("DELETE FROM recipe_steps WHERE recipe_id=$1", [id]);
    for (const step of d.steps ?? []) {
      const stepId = newId();
      await client.query(
        `INSERT INTO recipe_steps
           (id,recipe_id,step_number,title,description,duration_min,tool_ids,notes,image_url,step_ingredients,technique_ids)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [stepId, id, step.stepNumber, step.title ?? null,
         step.description, step.durationMin ?? null, step.toolIds ?? [], step.notes ?? null,
         step.imageUrl ?? null, step.stepIngredients ?? [], step.techniqueIds ?? []]
      );
      await insertStepTranslations(client, stepId, step.translations);
    }

    await client.query("DELETE FROM recipe_tools WHERE recipe_id=$1", [id]);
    for (const toolId of d.toolIds ?? []) {
      if (!(await resolveExistingId(client, 'tools', toolId))) continue;
      await client.query(
        "INSERT INTO recipe_tools (recipe_id,tool_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
        [id, toolId]
      );
    }

    const finalTags = applyAutoTags(d.tags ?? [], await computeAutoTags(client, id));
    await client.query("UPDATE recipes SET tags=$1 WHERE id=$2", [finalTags, id]);

    await upsertRecipeTranslations(client, id, d.translations);
  });

  logIfSlow('updateRecipe db writes', dbStartedAt, `${(d.ingredients ?? []).length} ingredients, ${(d.steps ?? []).length} steps`);

  syncRecipeInBackground(id);
  // A recipe used as a component decides the diets of those using it.
  await refreshRecipeAutoTags(await recipesUsing([id]));
  return { id };
}

// ── PATCH /recipes/:id/rating ──────────────────────────────────────────

export async function patchRating(id: string, rating: number | null): Promise<void> {
  await query("UPDATE recipes SET rating=$1, updated_at=now() WHERE id=$2", [rating, id]);
}

// ── POST /recipes/:id/cooked ───────────────────────────────────────────
// The cook is its cook_log row: the count is worked out from those
// (db/cookCounts.ts), here as on every device the row reaches. No RETURNING
// (unlike the server route) — SQLite's `run()` doesn't reliably surface
// RETURNING columns through this plugin, so the count is read back.

export async function logCooked(id: string, cookedByName: string | null): Promise<{ timesCooked: number } | null> {
  if (!(await queryOne("SELECT id FROM recipes WHERE id=$1", [id]))) return null;
  const logId = newId();
  await query(
    "INSERT INTO cook_log (id, recipe_id, cooked_by_name, created_at, updated_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
    [logId, id, cookedByName]
  );
  await query(`${RECOUNT_COOKS_SQL} AND id = $1`, [id]);
  const row = await queryOne<{ times_cooked: number }>("SELECT times_cooked FROM recipes WHERE id=$1", [id]);
  const { syncCookLogEntry } = await import('./collections.local');
  await syncCookLogEntry(logId);
  return { timesCooked: Number(row?.times_cooked ?? 0) };
}

/** The cooks of these recipes, together, that no cook_log row stands for.
 *  Read before a merge moves the rows: what is left is what it must add. */
async function unloggedCooksOf(recipeIds: string[]): Promise<number> {
  const params: unknown[] = [];
  const row = await queryOne<{ n: number | null }>(`SELECT SUM(${UNLOGGED_COOKS_SQL}) AS n FROM recipes WHERE id IN (${inPlaceholders(params, recipeIds)})`, params);
  return Number(row?.n ?? 0);
}

/** Gives the recipe that took over others' cook log their unlogged cooks
 *  too, and counts again. */
async function setUnloggedCooks(recipeId: string, unlogged: number): Promise<void> {
  await query("UPDATE recipes SET unlogged_cooks = $1 WHERE id = $2", [unlogged || null, recipeId]);
  await query(`${RECOUNT_COOKS_SQL} AND id = $1`, [recipeId]);
}

// ── DELETE /recipes/:id ────────────────────────────────────────────────

export async function deleteRecipe(id: string): Promise<void> {
  await query("UPDATE recipes SET sync_status='deleted', updated_at=now() WHERE id=$1", [id]);
  // Written out (not removed) so the deletion itself propagates through
  // sync — a file simply vanishing from the folder can't be told apart
  // from "another device hasn't created it yet" by a device that pulls
  // later, whereas a row with sync_status='deleted' unambiguously can.
  syncRecipeInBackground(id);
  // Those using it as a component can no longer be checked.
  await refreshRecipeAutoTags(await recipesUsing([id]));
}

// ── GET /recipes/:id/merge-preview ─────────────────────────────────────
// The two recipes side by side, field by field, for the merge view to ask
// which version of each to keep. Values are the recipes' sync-file shape
// (buildRecipeEntity), so the conflict resolver's renderers read them as is.

export type MergeSide = 'source' | 'target' | 'both';

export interface RecipeMergeField {
  fieldName: string;
  sourceValue: unknown;
  targetValue: unknown;
  equal: boolean;
  /** Set fields (tags, regions, tools) can keep both sides' members. */
  canKeepBoth: boolean;
  defaultSide: MergeSide;
}

export interface RecipeMergePreview {
  source: { id: string; title: string; updated_at: string | null };
  target: { id: string; title: string; updated_at: string | null };
  fields: RecipeMergeField[];
}

// Bookkeeping, not content: nobody picks a side for these. `sources` is
// content, but there is no side to pick either: a merge keeps every
// reference of both recipes (see mergedSources).
const MERGE_SKIPPED_FIELDS = new Set(['sync_status', 'language_code', 'is_component', 'source_url', 'region_coords', 'sources', 'unlogged_cooks']);

async function liveRecipeEntity(id: string): Promise<Record<string, unknown> | null> {
  const entity = await buildRecipeEntity(id);
  return entity && entity.sync_status !== 'deleted' ? entity : null;
}

export async function getRecipeMergePreview(sourceId: string, targetId: string): Promise<RecipeMergePreview | null> {
  if (sourceId === targetId) throw new Error(i18n.t('errors.mergeIntoSelf'));
  const [source, target] = await Promise.all([liveRecipeEntity(sourceId), liveRecipeEntity(targetId)]);
  if (!source || !target) return null;
  const [{ getMergeableFieldNames }, { fieldValuesEqual, isEmptyValue, SET_FIELDS }] = await Promise.all([
    import('./conflicts.local'), import('../lib/mergeNormalize'),
  ]);
  const fields = (getMergeableFieldNames('recipe') ?? [])
    .filter((f) => !MERGE_SKIPPED_FIELDS.has(f))
    .map((fieldName): RecipeMergeField => {
      const sourceValue = source[fieldName] ?? null;
      const targetValue = target[fieldName] ?? null;
      const equal = fieldValuesEqual(fieldName, sourceValue, targetValue);
      // Ingredients and steps can keep both sides too, by appending the
      // duplicate's rows to the kept recipe's (see combineRows) — the way
      // to not lose half a recipe. They still default to one side.
      const canKeepBoth = SET_FIELDS.has(fieldName) || fieldName === 'ingredients' || fieldName === 'steps';
      // What the merge did before there was a choice: the kept recipe's
      // value, unless it has none; sets were already unioned.
      const defaultSide: MergeSide = equal ? 'target'
        : SET_FIELDS.has(fieldName) ? 'both'
        : isEmptyValue(targetValue) && !isEmptyValue(sourceValue) ? 'source' : 'target';
      return { fieldName, sourceValue, targetValue, equal, canKeepBoth, defaultSide };
    });
  const summary = (e: Record<string, unknown>) => ({ id: String(e.id), title: String(e.title ?? ''), updated_at: (e.updated_at as string | null) ?? null });
  return { source: summary(source), target: summary(target), fields };
}

// ── POST /recipes/:id/merge ────────────────────────────────────────────
// The same recipe saved twice — imported from the same page on two devices,
// or re-imported after an edit. Without `choices` the kept recipe's own
// content (ingredients, steps, text) is what survives. With them — from
// the merge view — each field named takes the source's version, or for a
// set field both sides' members, before anything else happens. Either way
// what moves over is everything that refers to the duplicate: collections,
// planned meals, the cook log and its count, other recipes using it as a
// sub-recipe. Then the duplicate is deleted the way any recipe is, so the
// deletion syncs.

/** Individual rows of the duplicate to add to the kept recipe — the AI
 *  merge, where the user ticks each ingredient and step. Rows not listed
 *  are left behind with the deleted duplicate. */
export interface MergePicks { ingredientIds: string[]; stepIds: string[] }

export async function mergeRecipes(
  sourceId: string,
  targetId: string,
  choices?: Record<string, MergeSide>,
  picks?: MergePicks,
): Promise<{ recipesUpdated: number } | null> {
  if (sourceId === targetId) throw new Error(i18n.t('errors.mergeIntoSelf'));
  const [source, target] = await Promise.all([
    queryOne<Record<string, any>>("SELECT * FROM recipes WHERE id=$1 AND COALESCE(sync_status,'')!='deleted'", [sourceId]),
    queryOne<Record<string, any>>("SELECT * FROM recipes WHERE id=$1 AND COALESCE(sync_status,'')!='deleted'", [targetId]),
  ]);
  if (!source || !target) return null;

  if (choices || picks) choices = choices ?? {};
  if (choices) await applyMergeChoices(sourceId, targetId, choices, picks);

  const unlogged = await unloggedCooksOf([targetId, sourceId]);
  const parents = await moveRecipeLinks(sourceId, targetId);
  await setUnloggedCooks(targetId, unlogged);

  if (choices) {
    await query("UPDATE recipes SET updated_at = now() WHERE id = $1", [targetId]);
  } else {
    const parseList = (v: unknown): unknown[] => {
      if (Array.isArray(v)) return v;
      try { const p = JSON.parse(String(v ?? '[]')); return Array.isArray(p) ? p : []; } catch { return []; }
    };
    const tags = [...new Set([...parseList(target.tags), ...parseList(source.tags)].map(String))];
    await query(
      `UPDATE recipes SET rating = COALESCE(rating, $1), cover_image_url = COALESCE(cover_image_url, $2),
              tags = $3, updated_at = now()
        WHERE id = $4`,
      [source.rating ?? null, source.cover_image_url ?? null, JSON.stringify(tags), targetId]
    );
  }

  // References are never a choice: the kept recipe ends up with its own,
  // the duplicate's, and the page each of them was imported from.
  const { mergedSources } = await import('../lib/recipeSources');
  await query("UPDATE recipes SET sources=$1 WHERE id=$2", [JSON.stringify(mergedSources(target, source)), targetId]);

  await deleteRecipe(sourceId);
  await syncRecipe(targetId);
  for (const p of parents) await syncRecipe(p.recipe_id);
  return { recipesUpdated: parents.length + 1 };
}

/** Everything that refers to the duplicate now refers to the kept recipe:
 *  collections, planned meals, the cook log, other recipes using it as a
 *  sub-recipe. Returns those other recipes, which need syncing again. */
async function moveRecipeLinks(sourceId: string, targetId: string): Promise<Array<{ recipe_id: string }>> {
  // What these rewrites touch, read first, so each is published once moved.
  const [collections, menus, cooked] = await Promise.all([
    query<{ id: string }>("SELECT DISTINCT collection_id AS id FROM collection_recipes WHERE recipe_id=$1", [sourceId]),
    query<{ id: string }>("SELECT DISTINCT menu_id AS id FROM menu_items WHERE recipe_id=$1", [sourceId]),
    query<{ id: string }>("SELECT id FROM cook_log WHERE recipe_id=$1", [sourceId]),
  ]);
  await query(
    `INSERT INTO collection_recipes (collection_id, recipe_id)
     SELECT collection_id, $1 FROM collection_recipes WHERE recipe_id=$2 ON CONFLICT DO NOTHING`,
    [targetId, sourceId]
  );
  await query("DELETE FROM collection_recipes WHERE recipe_id=$1", [sourceId]);
  await query("UPDATE menu_items SET recipe_id=$1 WHERE recipe_id=$2", [targetId, sourceId]);
  await query("UPDATE cook_log SET recipe_id=$1, updated_at=CURRENT_TIMESTAMP WHERE recipe_id=$2", [targetId, sourceId]);
  const planning = await import('./collections.local');
  const { syncMenu } = await import('./menus.local');
  for (const c of collections) {
    await query("UPDATE collections SET updated_at=CURRENT_TIMESTAMP WHERE id=$1", [c.id]);
    await planning.syncCollection(c.id);
  }
  for (const m of menus) {
    await query("UPDATE menus SET updated_at=CURRENT_TIMESTAMP WHERE id=$1", [m.id]);
    await syncMenu(m.id);
  }
  for (const entry of cooked) await planning.syncCookLogEntry(entry.id);

  const parents = await query<{ recipe_id: string }>(
    "SELECT DISTINCT recipe_id FROM recipe_ingredients WHERE sub_recipe_id=$1 AND recipe_id != $2",
    [sourceId, targetId]
  );
  await query("UPDATE recipe_ingredients SET sub_recipe_id=$1 WHERE sub_recipe_id=$2 AND recipe_id != $1", [targetId, sourceId]);
  return parents;
}

// ── POST /recipes/:id/merge-unified ────────────────────────────────────
// The AI merge: the kept recipe is rewritten as the one recipe the model
// and the user arrived at (services/recipeMergeUnified.local.ts builds
// `content` from the reviewed draft), then every copy gives up what refers
// to it and is deleted, exactly as in the other merges. Nothing is touched
// unless every recipe exists.

export async function mergeRecipesUnified(
  targetId: string,
  otherIds: string[],
  content: RecipeInput,
): Promise<{ recipesUpdated: number } | null> {
  const sourceIds = [...new Set(otherIds)];
  if (sourceIds.includes(targetId)) throw new Error(i18n.t('errors.mergeIntoSelf'));
  const live = (id: string) => queryOne<Record<string, any>>("SELECT * FROM recipes WHERE id=$1 AND COALESCE(sync_status,'')!='deleted'", [id]);
  const target = await live(targetId);
  if (!target) return null;
  const sources: Array<Record<string, any>> = [];
  for (const id of sourceIds) {
    const row = await live(id);
    if (!row) throw new Error(i18n.t('errors.recipeNotFound'));
    sources.push(row);
  }

  // References are kept whole, as in every merge: the kept recipe's, then
  // each copy's, with the page each was imported from.
  const { mergedSources, parseSources } = await import('../lib/recipeSources');
  let allSources = parseSources(target.sources);
  let kept: { sources: unknown; source_url: unknown } = { sources: allSources, source_url: target.source_url };
  for (const source of sources) {
    allSources = mergedSources(kept, source);
    kept = { sources: allSources, source_url: null };
  }

  await updateRecipe(targetId, { ...content, sources: allSources });

  const parents = new Set<string>();
  const unlogged = await unloggedCooksOf([targetId, ...sourceIds]);
  for (const source of sources) {
    for (const p of await moveRecipeLinks(source.id, targetId)) parents.add(p.recipe_id);
    await deleteRecipe(source.id);
  }
  await setUnloggedCooks(targetId, unlogged);
  await query("UPDATE recipes SET updated_at = now() WHERE id = $1", [targetId]);
  await syncRecipe(targetId);
  for (const id of parents) await syncRecipe(id);
  return { recipesUpdated: parents.size + 1 };
}

// Stored as JSON text on the recipes row, unlike toolIds (an array the
// child-table writer takes as is).
const JSON_TEXT_SET_FIELDS = new Set(['tags', 'regions', 'image_urls']);

/** Writes each field the merge view took from the source onto the target.
 *  Steps and ingredients move as rows (writeArrayField upserts by id, so
 *  the source's rows, with their translations, change owner), which is
 *  safe only because the source is deleted straight after. */
async function applyMergeChoices(sourceId: string, targetId: string, choices: Record<string, MergeSide>, picks?: MergePicks): Promise<void> {
  const [source, target] = await Promise.all([buildRecipeEntity(sourceId), buildRecipeEntity(targetId)]);
  if (!source || !target) return;
  const [{ applyResolvedConflict, getMergeableFieldNames }, { setMembers, SET_FIELDS }] = await Promise.all([
    import('./conflicts.local'), import('../lib/mergeNormalize'),
  ]);
  const allowed = new Set((getMergeableFieldNames('recipe') ?? []).filter((f) => !MERGE_SKIPPED_FIELDS.has(f)));
  // Appending rows (instead of replacing the list) happens for a "keep
  // both" on ingredients or steps, and for the AI merge's ticked rows.
  const combine = !!picks || choices.ingredients === 'both' || choices.steps === 'both';
  // Where the duplicate's rows sit now, before any of them moves.
  const sourceIngredients = combine
    ? await query<{ id: string; sort_order: number; substitute_for: number | null }>(
        "SELECT id, sort_order, substitute_for FROM recipe_ingredients WHERE recipe_id=$1 ORDER BY sort_order", [sourceId])
    : [];
  const sourceSteps = combine
    ? await query<{ id: string; step_number: number }>("SELECT id, step_number FROM recipe_steps WHERE recipe_id=$1 ORDER BY step_number", [sourceId])
    : [];
  const targetEnds = combine
    ? await queryOne<{ ing: number | null; step: number | null }>(
        `SELECT (SELECT MAX(sort_order) FROM recipe_ingredients WHERE recipe_id=$1) AS ing,
                (SELECT MAX(step_number) FROM recipe_steps WHERE recipe_id=$1) AS step`, [targetId])
    : null;
  for (const [fieldName, side] of Object.entries(choices)) {
    if (!allowed.has(fieldName) || side === 'target') continue;
    if (combine && (fieldName === 'ingredients' || fieldName === 'steps') && (picks || side === 'both')) continue;
    let chosenValue: unknown = source[fieldName] ?? null;
    if (side === 'both' && SET_FIELDS.has(fieldName)) {
      const members = [...setMembers(target[fieldName]), ...setMembers(source[fieldName])];
      const union = [...new Map(members.map((m) => [JSON.stringify(m), m])).values()];
      chosenValue = JSON_TEXT_SET_FIELDS.has(fieldName) ? JSON.stringify(union) : union;
    }
    await applyResolvedConflict({ entityType: 'recipe', entityId: targetId, fieldName, chosenValue });
  }

  if (combine) {
    await combineRows({
      source, target, targetId, picks,
      ingSide: picks ? 'target' : (choices.ingredients ?? 'target'),
      stepSide: picks ? 'target' : (choices.steps ?? 'target'),
      sourceIngredients, sourceSteps,
      targetMaxIngredient: targetEnds?.ing ?? null,
      targetMaxStep: targetEnds?.step ?? null,
    });
    return;
  }

  // Steps point at ingredients by position ({{ing:N}}, step_ingredients).
  // Taken from one recipe and ingredients from the other, a step may name
  // a position the kept ingredient list lacks; drop those links rather
  // than leave a step reading "[ingredient]" with a phantom amount.
  const stepsSide = choices.steps ?? 'target';
  const ingredientsSide = choices.ingredients ?? 'target';
  if (stepsSide !== ingredientsSide) {
    const rows = await query<{ sort_order: number }>("SELECT sort_order FROM recipe_ingredients WHERE recipe_id=$1", [targetId]);
    const present = new Set(rows.map((r) => Number(r.sort_order)));

    // The two lists can name different things at the same position (one
    // recipe from raw ingredients, the other from a bought one). A step's
    // {{ing:N}} then points at the WRONG ingredient, silently, which is worse
    // than a missing one. When the lists disagree, the references are turned
    // back into the words they read as, so the step keeps saying what its own
    // recipe said, and the AI check can link them again and raise the
    // mismatch for the user to settle.
    const { STEP_REF_RE, parseRefParams, normalizeName } = await import('../lib/stepRefs');
    const namesOf = ingredientNamesOf;
    const writtenAgainst = await namesOf(stepsSide === 'source' ? source : target);
    const kept = await namesOf(ingredientsSide === 'source' ? source : target);
    const sameList = writtenAgainst.every((n, i) => normalizeName(n) === normalizeName(kept[i] ?? ''));
    const plain = (text: string) => text.replace(STEP_REF_RE, (whole, type: string, refId: string, raw?: string) =>
      type === 'ing' ? (parseRefParams(raw).alias || writtenAgainst[Number(refId.trim())] || whole) : whole);

    const steps = await query<{ id: string; description: string; step_ingredients: string | null }>(
      "SELECT id, description, step_ingredients FROM recipe_steps WHERE recipe_id=$1", [targetId]
    );
    for (const step of steps) {
      if (!sameList) {
        await query("UPDATE recipe_steps SET description=$1, step_ingredients='[]' WHERE id=$2", [plain(step.description ?? ''), step.id]);
        const translated = await query<{ id: string; description: string | null }>(
          "SELECT id, description FROM recipe_step_translations WHERE step_id=$1", [step.id]
        );
        for (const tr of translated) {
          if (tr.description && tr.description.includes('{{ing:')) {
            await query("UPDATE recipe_step_translations SET description=$1 WHERE id=$2", [plain(tr.description), tr.id]);
          }
        }
        continue;
      }
      let refs: Array<{ ingredientSortOrder?: number }> = [];
      try { refs = JSON.parse(step.step_ingredients || '[]'); } catch { continue; }
      if (!Array.isArray(refs)) continue;
      const stillThere = refs.filter((r) => present.has(Number(r?.ingredientSortOrder)));
      if (stillThere.length !== refs.length) {
        await query("UPDATE recipe_steps SET step_ingredients=$1 WHERE id=$2", [JSON.stringify(stillThere), step.id]);
      }
    }
  }
}

/** Ingredient names by sort_order, for turning {{ing:N}} back into words. */
async function ingredientNamesOf(entity: Record<string, unknown>): Promise<string[]> {
  const out: string[] = [];
  for (const r of (entity.ingredients as Array<Record<string, unknown>>) ?? []) {
    const row = r.ingredient_id
      ? await queryOne<{ name: string }>("SELECT name FROM ingredients WHERE id=$1", [r.ingredient_id as string])
      : r.sub_recipe_id ? await queryOne<{ name: string }>("SELECT title AS name FROM recipes WHERE id=$1", [r.sub_recipe_id as string]) : null;
    out[Number(r.sort_order)] = row?.name ?? '';
  }
  return out;
}

/** Appends the duplicate's ingredient and step rows to the kept recipe
 *  instead of replacing its lists ("keep both", or the AI merge's ticked
 *  rows). Rows are moved, not copied (the duplicate is deleted right
 *  after), so their translations come along.
 *
 *  Steps name ingredients by position, and positions change here: a moved
 *  ingredient lands after the kept ones. So every step that came from the
 *  duplicate has its {{ing:N}} and step_ingredients renumbered; a reference
 *  to an ingredient that did not make it over turns back into the plain
 *  word it read as, rather than pointing at the wrong ingredient. The same
 *  goes for the kept recipe's own steps when its ingredient list was
 *  replaced wholesale. */
async function combineRows(a: {
  source: Record<string, any>;
  target: Record<string, any>;
  targetId: string;
  picks?: MergePicks;
  ingSide: MergeSide;
  stepSide: MergeSide;
  sourceIngredients: Array<{ id: string; sort_order: number; substitute_for: number | null }>;
  sourceSteps: Array<{ id: string; step_number: number }>;
  targetMaxIngredient: number | null;
  targetMaxStep: number | null;
}): Promise<void> {
  const { STEP_REF_RE, parseRefParams, buildRef } = await import('../lib/stepRefs');

  // 1 ── Ingredients: old position -> new position (null = not in the result)
  const ingMap = new Map<number, number | null>();
  const movedIngredients: typeof a.sourceIngredients = [];
  if (a.picks) {
    const picked = new Set(a.picks.ingredientIds);
    for (const row of a.sourceIngredients) if (picked.has(row.id)) movedIngredients.push(row);
  } else if (a.ingSide === 'both') {
    movedIngredients.push(...a.sourceIngredients);
  }
  const ingOffset = a.targetMaxIngredient == null ? 0 : a.targetMaxIngredient + 1;
  for (const row of a.sourceIngredients) {
    const moved = movedIngredients.indexOf(row);
    if (moved >= 0) ingMap.set(Number(row.sort_order), a.picks ? ingOffset + moved : Number(row.sort_order) + ingOffset);
    else ingMap.set(Number(row.sort_order), a.ingSide === 'source' && !a.picks ? Number(row.sort_order) : null);
  }
  for (const row of movedIngredients) {
    const substitute = row.substitute_for == null ? null : ingMap.get(Number(row.substitute_for)) ?? null;
    await query(
      "UPDATE recipe_ingredients SET recipe_id=$1, sort_order=$2, substitute_for=$3 WHERE id=$4",
      [a.targetId, ingMap.get(Number(row.sort_order)), substitute, row.id]
    );
  }

  // 2 ── Steps: moved to the end of the kept recipe's
  const sourceStepIds = new Set(a.sourceSteps.map((s) => s.id));
  const movedSteps = a.picks
    ? a.sourceSteps.filter((s) => a.picks!.stepIds.includes(s.id))
    : a.stepSide === 'both' ? a.sourceSteps : [];
  if (movedSteps.length) {
    const firstMoved = Math.min(...movedSteps.map((s) => Number(s.step_number)));
    const shift = a.targetMaxStep == null ? 0 : a.targetMaxStep - firstMoved + 1;
    for (const s of movedSteps) {
      await query("UPDATE recipe_steps SET recipe_id=$1, step_number=$2 WHERE id=$3", [a.targetId, Number(s.step_number) + shift, s.id]);
    }
  }

  // 3 ── Renumber the references in every step that now sits in the kept recipe
  const fromSourceNames = await ingredientNamesOf(a.source);
  const fromTargetNames = await ingredientNamesOf(a.target);
  const rewrite = (text: string, map: (n: number) => number | null, names: string[]) =>
    text.replace(STEP_REF_RE, (whole, type: string, refId: string, raw?: string) => {
      if (type !== 'ing') return whole;
      const n = parseInt(refId.trim(), 10);
      if (!Number.isFinite(n)) return whole;
      const to = map(n);
      return to != null ? buildRef('ing', to, parseRefParams(raw)) : (parseRefParams(raw).alias || names[n] || whole);
    });
  const steps = await query<{ id: string; description: string | null; step_ingredients: string | null }>(
    "SELECT id, description, step_ingredients FROM recipe_steps WHERE recipe_id=$1", [a.targetId]
  );
  for (const step of steps) {
    const fromSource = sourceStepIds.has(step.id);
    const map = fromSource ? (n: number) => ingMap.get(n) ?? null : (n: number) => (a.ingSide === 'source' ? null : n);
    const names = fromSource ? fromSourceNames : fromTargetNames;
    const identity = fromSource ? [...ingMap].every(([from, to]) => from === to) : a.ingSide !== 'source';
    if (identity) continue;

    let refs: Array<{ ingredientSortOrder?: number }> = [];
    try { refs = JSON.parse(step.step_ingredients || '[]'); } catch { refs = []; }
    if (!Array.isArray(refs)) refs = [];
    const remapped = refs.flatMap((r) => {
      const to = map(Number(r?.ingredientSortOrder));
      return to == null ? [] : [{ ...r, ingredientSortOrder: to }];
    });
    await query(
      "UPDATE recipe_steps SET description=$1, step_ingredients=$2 WHERE id=$3",
      [rewrite(step.description ?? '', map, names), JSON.stringify(remapped), step.id]
    );
    const translated = await query<{ id: string; description: string | null }>(
      "SELECT id, description FROM recipe_step_translations WHERE step_id=$1", [step.id]
    );
    for (const tr of translated) {
      if (tr.description && tr.description.includes('{{ing:')) {
        await query("UPDATE recipe_step_translations SET description=$1 WHERE id=$2", [rewrite(tr.description, map, names), tr.id]);
      }
    }
  }
}

// ── POST /recipes/:id/merge-many ───────────────────────────────────────
// Several duplicates folded into one kept recipe, in order. Each duplicate
// brings its own choices (the compare view's), or its ticked rows (the AI
// merge). Nothing is touched unless every duplicate exists.

export interface MergeManyItem {
  sourceId: string;
  choices?: Record<string, MergeSide>;
  picks?: MergePicks;
}

export async function mergeRecipesMany(targetId: string, items: MergeManyItem[]): Promise<{ recipesUpdated: number } | null> {
  const sourceIds = [...new Set(items.map((i) => i.sourceId))];
  if (sourceIds.includes(targetId)) throw new Error(i18n.t('errors.mergeIntoSelf'));
  const live = async (id: string) => !!(await queryOne("SELECT id FROM recipes WHERE id=$1 AND COALESCE(sync_status,'')!='deleted'", [id]));
  if (!(await live(targetId))) return null;
  for (const id of sourceIds) if (!(await live(id))) throw new Error(i18n.t('errors.recipeNotFound'));

  let recipesUpdated = 0;
  for (const item of items) {
    if (!sourceIds.includes(item.sourceId)) continue;
    sourceIds.splice(sourceIds.indexOf(item.sourceId), 1);   // a repeated duplicate is merged once
    let choices = item.choices;
    if (!choices && item.picks) {
      // Everything but the lists keeps the compare view's default.
      const preview = await getRecipeMergePreview(item.sourceId, targetId);
      choices = Object.fromEntries(
        (preview?.fields ?? []).filter((f) => !f.equal && f.fieldName !== 'ingredients' && f.fieldName !== 'steps').map((f) => [f.fieldName, f.defaultSide])
      );
    }
    const result = await mergeRecipes(item.sourceId, targetId, choices, item.picks);
    recipesUpdated += result?.recipesUpdated ?? 0;
  }
  return { recipesUpdated };
}

// ── Portions / cook-sequence ────────────────────────────────────────────

export async function getPortions(id: string, servings: number) {
  return calculatePortions(id, servings);
}

export async function getCookSequenceFor(id: string, lang?: string) {
  return { sections: await resolveCookSequence(id, lang) };
}

// ── POST /recipes/:id/translate/:lang ───────────────────────────────────
// Port of the backend route: AI-translates title/description/storage/
// tips/steps/ingredient notes, group headers and amounts in words into `lang` with the configured provider and overwrites
// any existing translation for that language.

export async function translateRecipe(id: string, lang: string) {
  const recipe = await queryOne<{ title: string; description: string | null; storage_instructions: string | null; tips: string | null }>(
    "SELECT title, description, storage_instructions, tips FROM recipes WHERE id=$1 AND sync_status != 'deleted'",
    [id]
  );
  if (!recipe) return null;
  const steps = await query<{ id: string; title: string | null; description: string; notes: string | null }>(
    "SELECT id, title, description, notes FROM recipe_steps WHERE recipe_id=$1 ORDER BY step_number",
    [id]
  );
  const ingredientRows = await query<{ id: string; notes: string | null; group_name: string | null; quantity_text: string | null }>(
    "SELECT id, notes, group_name, quantity_text FROM recipe_ingredients WHERE recipe_id=$1 ORDER BY sort_order",
    [id]
  );
  const ingredientNotes = ingredientRows
    .filter((r) => r.notes && r.notes.trim())
    .map((r) => ({ id: r.id, notes: r.notes as string }));
  // A group header repeats on every row of its run, so each distinct one
  // is translated once and written back to all of its rows.
  const groupNames = [...new Set(ingredientRows.map((r) => r.group_name?.trim()).filter((g): g is string => !!g))];
  // An amount in words ("q.b.") is the same: translated once per wording.
  const quantityTexts = [...new Set(ingredientRows.map((r) => r.quantity_text?.trim()).filter((q): q is string => !!q))];

  const { translateRecipeContent } = await import('./aiTasks.local');
  const translated = await translateRecipeContent(
    {
      title: recipe.title,
      description: recipe.description,
      storageInstructions: recipe.storage_instructions,
      tips: recipe.tips,
      steps,
      ingredientNotes,
      ingredientGroups: groupNames.map((name, i) => ({ id: `g${i + 1}`, name })),
      quantityTexts: quantityTexts.map((text, i) => ({ id: `q${i + 1}`, text })),
    },
    lang
  );
  const translatedGroup = new Map<string, string>();
  for (const g of translated.ingredientGroups) {
    const source = groupNames[Number(g.id.slice(1)) - 1];
    if (source) translatedGroup.set(source, g.name);
  }
  const translatedNote = new Map(translated.ingredientNotes.map((n) => [n.id, n.notes]));
  const translatedQuantity = new Map<string, string>();
  for (const q of translated.quantityTexts) {
    const source = quantityTexts[Number(q.id.slice(1)) - 1];
    if (source) translatedQuantity.set(source, q.text);
  }

  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO recipe_translations (id, recipe_id, language_code, title, description, storage_instructions, tips)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (recipe_id, language_code) DO UPDATE SET title=excluded.title, description=excluded.description,
         storage_instructions=excluded.storage_instructions, tips=excluded.tips, updated_at=CURRENT_TIMESTAMP`,
      [newId(), id, lang, translated.title, translated.description, translated.storageInstructions, translated.tips]
    );
    for (const step of translated.steps) {
      await client.query(
        `INSERT INTO recipe_step_translations (id, step_id, language_code, title, description, notes)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (step_id, language_code) DO UPDATE SET title=excluded.title, description=excluded.description, notes=excluded.notes, updated_at=CURRENT_TIMESTAMP`,
        [newId(), step.id, lang, step.title, step.description, step.notes]
      );
    }
    for (const row of ingredientRows) {
      const notes = translatedNote.get(row.id) ?? null;
      const groupName = (row.group_name && translatedGroup.get(row.group_name.trim())) || null;
      const quantityText = (row.quantity_text && translatedQuantity.get(row.quantity_text.trim())) || null;
      if (!notes && !groupName && !quantityText) continue;
      await client.query(
        `INSERT INTO recipe_ingredient_translations (id, recipe_ingredient_id, language_code, notes, group_name, quantity_text)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (recipe_ingredient_id, language_code) DO UPDATE SET notes=excluded.notes, group_name=excluded.group_name, quantity_text=excluded.quantity_text, updated_at=CURRENT_TIMESTAMP`,
        [newId(), row.id, lang, notes, groupName, quantityText]
      );
    }
  });

  syncRecipeInBackground(id);
  return { lang, ...translated };
}

// ── Not yet ported (Stage 2+) ──────────────────────────────────────────

export function notAvailableOffline(feature: string): never {
  throw new Error(`"${feature}" isn't available in offline mode yet — connect to a server to use it.`);
}
