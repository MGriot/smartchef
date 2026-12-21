// ════════════════════════════════════════════════════════════════════════
// SmartChef — Auto-tagging + tag catalog CRUD (standalone port)
// Auto-tagging ported from backend/src/services/tags.service.ts. Only real
// change: `exclude_tag_ids` is a JSON-encoded TEXT column here (not a
// Postgres UUID[]), so the `array_length(...) > 0` filter becomes a plain
// not-empty-JSON-array check plus a JS-side JSON.parse — everything else,
// including the presence-tag query, is unchanged.
//
// The catalog CRUD below (list/create/update/delete) is ported from
// backend/src/routes/tags.ts, following the same pattern as
// ingredients.local.ts's category/unit/tool CRUD — was missing entirely
// until now, which meant /api/tags had no local-router route at all and
// fell through to the native fetch path, throwing "No server configured"
// in standalone mode (caught individually where callers guard it, but
// fatal inside a Promise.all with sibling requests, e.g.
// LibraryIngredients.tsx's combined ingredients+categories+tags fetch).
// ════════════════════════════════════════════════════════════════════════

import { excludeIds, ingredientTagFilter } from '../lib/tagScope';
import { query, queryOne, chunk, inPlaceholders, withTransaction, type LocalClient } from "../db/local";
import { freshPortableId, portableTagId } from "./syncExtras.local";

function newId(): string {
  return crypto.randomUUID();
}

// See recipes.local.ts's syncRecipe() for the same fire-and-forget +
// dynamic-import rationale — also exported for conflicts.local.ts's
// applyResolvedConflict(), which needs to re-commit a resolved field into
// the Hidden Clone (a plain Local Storage row update alone never reaches
// the Sync Folder or any other device).
export async function syncTag(id: string): Promise<void> {
  try {
    const row = await queryOne<Record<string, unknown>>('SELECT * FROM tags WHERE id=$1', [id]);
    if (!row) return;
    const [{ writeEntityFile }, { readExtraFields }] = await Promise.all([import('../lib/sync/gitSync'), import('./syncExtras.local')]);
    await writeEntityFile('tags', id, { ...row, ...(await readExtraFields('tag', id, row)) });
  } catch (err) {
    console.error('SmartChef sync (tag) failed:', err);
  }
}

/** Every tag edit used to `await syncTag()`, which waits on gitSync's single
 *  shared queue — the same one a whole sync cycle (fetch, merge, push)
 *  holds — so saving or deleting a tag could hang the Tags page for
 *  seconds. Same fix and trade-off as recipes.local.ts's
 *  syncRecipeInBackground(): the SQLite write is the answer, the entity
 *  file follows. */
function syncTagInBackground(id: string): void {
  void syncTag(id);
}

/** Re-serializes every tag into the Hidden Clone — same "picking a new
 *  Sync Folder/Git Remote can't know about rows that predate it" reason
 *  ingredients.local.ts's resyncAllTools() exists for, and was missing
 *  entirely here: a tag never individually edited since sync was first
 *  configured had never once been written to the Hidden Clone, so it
 *  silently never synced to any other device. Includes soft-deleted tags
 *  too (unlike resyncAllRecipes()'s sync_status filter, matching
 *  resyncAllTools()) so a deletion made before sync existed still
 *  propagates its tombstone. */
export async function resyncAllTags(onProgress?: (done: number, total: number) => void): Promise<number> {
  const rows = await query<{ id: string }>('SELECT id FROM tags');
  for (let i = 0; i < rows.length; i++) {
    await syncTag(rows[i].id);
    onProgress?.(i + 1, rows.length);
  }
  return rows.length;
}

// ── Tag catalog CRUD ─────────────────────────────────────────────────────

export async function listTags({ lang, q }: { lang?: string; q?: string }) {
  const params: unknown[] = [];
  let where = `WHERE deleted_at IS NULL`;
  if (q) {
    params.push(`%${q}%`, `%${q}%`);
    where += ` AND (name LIKE $${params.length - 1} OR synonyms LIKE $${params.length})`;
  }
  const rows = await query<Record<string, unknown>>(
    `SELECT * FROM tags ${where} ORDER BY sort_order, name`, params
  );
  // Every tag's translations in a fixed handful of queries rather than one
  // per tag. The gallery fetches /api/tags on mount, so on a library with 53
  // tags this was 54 sequential Capacitor bridge round-trips before the
  // recipe grid could even start loading — the N+1 shape
  // docs/plans/2026-08-22-android-performance-plan.md set out to remove,
  // batched here the same way recipes.local.ts's buildTagsDisplayBatch() is.
  const translationsByTagId = await fetchTranslationsByTagId(rows.map(r => r.id as string));

  return rows.map(row => {
    const translations = translationsByTagId.get(row.id as string) ?? [];
    return {
      ...row,
      exclude_tag_ids: JSON.parse((row.exclude_tag_ids as string) ?? '[]'),
      synonyms: JSON.parse((row.synonyms as string) ?? '[]'),
      translated_name: lang ? translations.find(t => t.language_code.toLowerCase() === lang.toLowerCase())?.name ?? null : null,
      translations: translations.map(t => ({ lang: t.language_code, name: t.name })),
    };
  });
}

/** Every language's row for each of `tagIds`, keyed by tag id. Fetching all
 *  languages at once (rather than filtering to the requested one in SQL) is
 *  what lets the same read serve both the single translated_name the UI
 *  renders and the full per-language array the tag editor round-trips. */
async function fetchTranslationsByTagId(tagIds: string[]): Promise<Map<string, Array<{ language_code: string; name: string }>>> {
  const byTagId = new Map<string, Array<{ language_code: string; name: string }>>();
  for (const batch of chunk(tagIds)) {
    const p: unknown[] = [];
    const trs = await query<{ tag_id: string; language_code: string; name: string }>(
      `SELECT tag_id, language_code, name FROM tag_translations
       WHERE tag_id IN (${inPlaceholders(p, batch)}) ORDER BY rowid`,
      p
    );
    for (const t of trs) {
      const list = byTagId.get(t.tag_id);
      if (list) list.push(t);
      else byTagId.set(t.tag_id, [t]);
    }
  }
  return byTagId;
}

export interface TagInput {
  id?: string;
  name: string;
  groupName?: string;
  color?: string | null;
  icon?: string | null;
  excludeTagIds?: string[];
  synonyms?: string[];
  translations?: Array<{ lang: string; name?: string }>;
}

async function upsertTagTranslations(tagId: string, translations?: TagInput['translations']) {
  if (!translations) return;
  await query("DELETE FROM tag_translations WHERE tag_id=$1", [tagId]);
  // One INSERT for every language: each statement is a bridge round-trip on Android.
  const params: unknown[] = [];
  const values: string[] = [];
  for (const t of translations) {
    if (!t.lang || !t.name) continue;
    params.push(newId(), tagId, t.lang, t.name);
    const n = params.length;
    values.push(`($${n - 3}, $${n - 2}, $${n - 1}, $${n})`);
  }
  if (values.length === 0) return;
  await query(`INSERT INTO tag_translations (id, tag_id, language_code, name) VALUES ${values.join(', ')}`, params);
}

/** '' is a real answer here — the ungrouped bucket — and has to survive
 *  being saved. `groupName || 'Altro'` used to turn every blank into the
 *  catch-all group, which meant "no group" was not a state a tag could be
 *  in at all: deleting a group had nowhere to put its tags. An ABSENT
 *  groupName still falls back to 'Altro', so a caller that never mentions
 *  groups behaves as before. */
const resolveGroupName = (groupName: string | undefined | null): string =>
  groupName === undefined || groupName === null ? 'Altro' : groupName.trim();

export async function createTag(d: TagInput): Promise<{ id: string }> {
  // Portable — see createTool() in ingredients.local.ts.
  const id = d.id ?? await freshPortableId('tags', portableTagId(d.name));
  await query(
    "INSERT INTO tags (id, name, group_name, color, icon, exclude_tag_ids, synonyms) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [id, d.name, resolveGroupName(d.groupName), d.color || null, d.icon || null, d.excludeTagIds ?? [], d.synonyms ?? []]
  );
  await upsertTagTranslations(id, d.translations);
  syncTagInBackground(id);
  return { id };
}

export async function updateTag(id: string, d: TagInput): Promise<void> {
  const before = await queryOne<{ exclude_tag_ids: string }>("SELECT exclude_tag_ids FROM tags WHERE id=$1", [id]);
  await query(
    "UPDATE tags SET name=$1, group_name=$2, color=$3, icon=$4, exclude_tag_ids=$5, synonyms=$6, updated_at=now() WHERE id=$7",
    [d.name, resolveGroupName(d.groupName), d.color || null, d.icon || null, d.excludeTagIds ?? [], d.synonyms ?? [], id]
  );
  await upsertTagTranslations(id, d.translations);
  syncTagInBackground(id);
  // A diet's exclusions decide which recipes carry it.
  const was = [...excludeIds({ id, exclude_tag_ids: before?.exclude_tag_ids })].sort();
  const now = [...(d.excludeTagIds ?? [])].sort();
  if (JSON.stringify(was) !== JSON.stringify(now)) await refreshRecipeAutoTags();
}

/** Strips `name` (case-insensitive) out of every recipe's tags array —
 *  used both when a catalog tag is deleted (below) and when a free-text
 *  custom tag is deleted directly (deleteCustomTagFromRecipes()), since
 *  either way the tag needs to actually stop appearing on recipes, not
 *  just disappear from wherever it happened to be managed. */
async function removeTagNameFromRecipes(name: string): Promise<{ recipesUpdated: number }> {
  const key = name.trim().toLowerCase();
  // Narrow the read in SQL when it is safe to: SQLite's LIKE only folds
  // ASCII case, and the JSON column escapes `"` and `\`, so any other name
  // (an accented capital, a quote) reads every recipe and leaves the exact
  // match to the JS check below. On Android each row read crosses the
  // Capacitor bridge.
  const prefilter = /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/.test(key);
  const recipes = await query<{ id: string; tags: string }>(
    `SELECT id, tags FROM recipes WHERE sync_status != 'deleted'${prefilter ? ' AND tags LIKE $1' : ''}`,
    prefilter ? [`%${key}%`] : [],
  );
  const { syncRecipeInBackground } = await import('./recipes.local');
  let recipesUpdated = 0;
  for (const r of recipes) {
    const tagsArr: string[] = JSON.parse(r.tags ?? '[]');
    if (!tagsArr.some(t => t.trim().toLowerCase() === key)) continue;
    const filtered = tagsArr.filter(t => t.trim().toLowerCase() !== key);
    await query("UPDATE recipes SET tags=$1, updated_at=now() WHERE id=$2", [filtered, r.id]);
    syncRecipeInBackground(r.id);
    recipesUpdated++;
  }
  return { recipesUpdated };
}

export async function deleteTag(id: string): Promise<{ recipesUpdated: number }> {
  const tag = await queryOne<{ name: string }>("SELECT name FROM tags WHERE id=$1", [id]);
  await query("UPDATE tags SET deleted_at=now(), updated_at=now() WHERE id=$1", [id]);
  // A tombstone is not a hard delete, so ON DELETE CASCADE never fires: left
  // in place, these links kept auto-tagging recipes with the deleted name.
  await query("DELETE FROM ingredient_tags WHERE tag_id=$1", [id]);
  syncTagInBackground(id);
  return tag ? await removeTagNameFromRecipes(tag.name) : { recipesUpdated: 0 };
}

/** Deletes a free-text custom tag (no catalog row to tombstone) by simply
 *  stripping it out of every recipe that carries it. */
export async function deleteCustomTag(name: string): Promise<{ recipesUpdated: number }> {
  return removeTagNameFromRecipes(name);
}

/** Folds a mistakenly-duplicated catalog tag into another one — every
 *  recipe carrying it (by name — recipes.tags is free text, not ids),
 *  every ingredient tagged with it, and every other tag's `excludeTagIds`
 *  (the diet auto-tag exclusion list) referencing it are all repointed to
 *  the target, then the source is tombstoned. Same shape as
 *  mergeIngredients() in ingredients.local.ts. */
export async function mergeTags(sourceId: string, targetId: string): Promise<{ recipesUpdated: number }> {
  if (sourceId === targetId) throw new Error('Cannot merge a tag into itself');
  const source = await queryOne<{ name: string }>("SELECT name FROM tags WHERE id=$1", [sourceId]);
  const target = await queryOne<{ name: string }>("SELECT name FROM tags WHERE id=$1", [targetId]);
  if (!source || !target) throw new Error('Tag not found');

  await query(
    "INSERT INTO ingredient_tags (ingredient_id, tag_id) SELECT ingredient_id, $1 FROM ingredient_tags WHERE tag_id=$2 ON CONFLICT DO NOTHING",
    [targetId, sourceId]
  );
  await query("DELETE FROM ingredient_tags WHERE tag_id=$1", [sourceId]);

  for (const row of await query<{ id: string; exclude_tag_ids: string }>("SELECT id, exclude_tag_ids FROM tags WHERE exclude_tag_ids != '[]'")) {
    const ids: string[] = JSON.parse(row.exclude_tag_ids || '[]');
    if (!ids.includes(sourceId)) continue;
    const replaced = Array.from(new Set(ids.map(id => id === sourceId ? targetId : id)));
    await query("UPDATE tags SET exclude_tag_ids=$1 WHERE id=$2", [replaced, row.id]);
  }

  const { recipesUpdated } = await mergeCustomTagIntoTag(source.name, targetId);

  await query("UPDATE tags SET deleted_at=now(), updated_at=now() WHERE id=$1", [sourceId]);
  syncTagInBackground(sourceId);
  syncTagInBackground(targetId);
  return { recipesUpdated };
}

/** Reassigns every tag currently filed under `sourceGroup` to
 *  `targetGroup` instead — group_name is free text with no separate
 *  "groups" table (LibraryTags.tsx's own datalist just suggests existing
 *  values), so "merging" two groups is just a bulk rename of that column
 *  across whichever tags carried the old name.
 *
 *  The group's translated labels (below) are keyed by that same free text,
 *  so they have to travel with it or a rename would strand them behind a
 *  label nothing carries any more. The target's own translations win where
 *  both groups have one for a language — same "a merge picks a side" rule
 *  the entity merges follow. */
export async function mergeTagGroups(sourceGroup: string, targetGroup: string): Promise<{ tagsUpdated: number }> {
  const rows = await query<{ id: string }>("SELECT id FROM tags WHERE group_name=$1 AND deleted_at IS NULL", [sourceGroup]);
  await query("UPDATE tags SET group_name=$1, updated_at=now() WHERE group_name=$2 AND deleted_at IS NULL", [targetGroup, sourceGroup]);
  for (const row of rows) syncTagInBackground(row.id);
  if (sourceGroup !== targetGroup) {
    const existing = new Set(
      (await query<{ language_code: string }>("SELECT language_code FROM tag_group_translations WHERE group_name=$1", [targetGroup]))
        .map(t => t.language_code.toLowerCase()),
    );
    for (const t of await query<{ id: string; language_code: string }>(
      "SELECT id, language_code FROM tag_group_translations WHERE group_name=$1", [sourceGroup],
    )) {
      if (existing.has(t.language_code.toLowerCase())) {
        await query("DELETE FROM tag_group_translations WHERE id=$1", [t.id]);
      } else {
        await query("UPDATE tag_group_translations SET group_name=$1 WHERE id=$2", [targetGroup, t.id]);
      }
    }
  }
  return { tagsUpdated: rows.length };
}

/** Deletes a group without deleting anything that was in it: every tag
 *  filed under it becomes ungrouped, and the group's own translated labels
 *  go with it (they are keyed by the free text, so leaving them would
 *  strand them behind a name no tag carries).
 *
 *  There was no way to do this before — a group could be renamed or folded
 *  into another group, but never dissolved, so a group created by a typo
 *  was permanent and the only way to empty it was to re-file every tag by
 *  hand. */
export async function deleteTagGroup(groupName: string): Promise<{ tagsUngrouped: number }> {
  const group = groupName.trim();
  const rows = await query<{ id: string }>("SELECT id FROM tags WHERE group_name=$1 AND deleted_at IS NULL", [group]);
  await query("UPDATE tags SET group_name='', updated_at=now() WHERE group_name=$1 AND deleted_at IS NULL", [group]);
  for (const row of rows) syncTagInBackground(row.id);
  await query("DELETE FROM tag_group_translations WHERE group_name=$1", [group]);
  return { tagsUngrouped: rows.length };
}

// ── Tag group labels ─────────────────────────────────────────────────────
// A tag group is not an entity — see the table comment in db/local.ts and
// db/migrations/041_tag_group_translations.sql. These are keyed by the
// group's own text, and the frontend falls back to lib/tagGroups.ts's
// static lookup for the four seeded groups when a language has no row here.

export interface TagGroupTranslation { lang: string; name: string }

/** Every group's translations at once, keyed by group name: the tags page
 *  renders a heading per group, so fetching them one group at a time would
 *  be a request per heading for data that is a few rows in total. */
export async function listTagGroupTranslations(): Promise<Record<string, TagGroupTranslation[]>> {
  const rows = await query<{ group_name: string; language_code: string; name: string }>(
    "SELECT group_name, language_code, name FROM tag_group_translations ORDER BY group_name, language_code",
  );
  const out: Record<string, TagGroupTranslation[]> = {};
  for (const row of rows) {
    (out[row.group_name] ||= []).push({ lang: row.language_code, name: row.name });
  }
  return out;
}

/** Replaces the whole set for one group, same semantics as every other
 *  upsert*Translations() here: what you send is what the group has. */
export async function setTagGroupTranslations(
  groupName: string,
  translations: Array<{ lang: string; name?: string | null }>,
): Promise<{ groupName: string; translations: TagGroupTranslation[] }> {
  const group = groupName.trim();
  if (!group) throw new Error('A group name is required');
  await query("DELETE FROM tag_group_translations WHERE group_name=$1", [group]);
  const saved: TagGroupTranslation[] = [];
  for (const t of translations ?? []) {
    const lang = t.lang?.trim();
    const name = t.name?.trim();
    if (!lang || !name) continue;
    await query(
      "INSERT INTO tag_group_translations (id, group_name, language_code, name) VALUES ($1, $2, $3, $4)",
      [newId(), group, lang, name],
    );
    saved.push({ lang, name });
  }
  return { groupName: group, translations: saved };
}

// ── Custom (not-in-catalog) tags ─────────────────────────────────────────
// recipes.tags is free TEXT (a JSON array of plain names, not tag ids) —
// nothing stops a recipe from carrying a name that was never added to the
// managed catalog (typed straight into TagPicker's "by name" mode, or
// inherited from an import). Surfaced here so Library > Tags can offer
// "add to catalog" / "merge into an existing tag" for whatever's actually
// in use but not yet managed, the same idea as mergeIngredients() in
// ingredients.local.ts but keyed by name instead of id since that's all a
// free-text recipe tag ever has.

export interface CustomTagUsage { name: string; count: number }

export async function listCustomTagsInUse(): Promise<CustomTagUsage[]> {
  const catalogNames = new Set(
    (await query<{ name: string }>("SELECT name FROM tags WHERE deleted_at IS NULL")).map(t => t.name.toLowerCase())
  );
  const recipes = await query<{ tags: string }>("SELECT tags FROM recipes WHERE sync_status != 'deleted'");
  const counts = new Map<string, { name: string; count: number }>();
  for (const r of recipes) {
    const tags: string[] = JSON.parse(r.tags ?? '[]');
    for (const raw of tags) {
      const name = raw.trim();
      if (!name || catalogNames.has(name.toLowerCase())) continue;
      const key = name.toLowerCase();
      const existing = counts.get(key);
      if (existing) existing.count++;
      else counts.set(key, { name, count: 1 });
    }
  }
  return Array.from(counts.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** Rewrites every recipe carrying `customName` (case-insensitive) to carry
 *  `targetTagId`'s canonical name instead — the free-text equivalent of
 *  ingredients.local.ts's mergeIngredients(). Doesn't touch the catalog
 *  (there's no catalog row for a name that was never added to it). */
export async function mergeCustomTagIntoTag(customName: string, targetTagId: string): Promise<{ recipesUpdated: number }> {
  const target = await queryOne<{ name: string }>("SELECT name FROM tags WHERE id=$1 AND deleted_at IS NULL", [targetTagId]);
  if (!target) throw new Error('Target tag not found');

  const key = customName.trim().toLowerCase();
  const recipes = await query<{ id: string; tags: string }>("SELECT id, tags FROM recipes WHERE sync_status != 'deleted'");
  const { syncRecipeInBackground } = await import('./recipes.local');
  let recipesUpdated = 0;
  for (const r of recipes) {
    const tags: string[] = JSON.parse(r.tags ?? '[]');
    if (!tags.some(t => t.trim().toLowerCase() === key)) continue;
    const merged = new Map<string, string>();
    for (const t of tags) {
      const trimmed = t.trim().toLowerCase() === key ? target.name : t.trim();
      if (!trimmed) continue;
      merged.set(trimmed.toLowerCase(), trimmed);
    }
    await query("UPDATE recipes SET tags=$1, updated_at=now() WHERE id=$2", [Array.from(merged.values()), r.id]);
    syncRecipeInBackground(r.id);
    recipesUpdated++;
  }
  return { recipesUpdated };
}

export interface AutoTags {
  /** What the recipe's ingredients contain, and the diets nothing in them
   *  rules out. */
  add: string[];
  /** Diets the recipe must not carry, even if it already does. */
  drop: string[];
}

/** Only what an ingredient CONTAINS and the diets that follow pass on to
 *  the recipes that use it — see lib/tagScope.ts. Course, cuisine and the
 *  like describe a dish, and used to pile onto every recipe that touched
 *  an ingredient carrying one. Same rule as the backend's tags.service.ts.
 *
 *  A diet is dropped, not just left out, when the recipe contradicts it:
 *  a save keeps the tags the recipe already had, so "Vegetarian" stamped
 *  before the speck went in would otherwise stay for good. It is dropped
 *  too when its exclusion list names an id this library has never had —
 *  ids another device minted before tags moved to portable ids
 *  (db/rekeyNameEntities.ts) — because then nothing could ever exclude it,
 *  and every recipe, wild boar stew included, came out vegan. */
export async function computeAutoTags(client: LocalClient, recipeId: string): Promise<AutoTags> {
  // The recipe and every recipe it uses as a component, however deep:
  // "Maionese piccante" is a mayonnaise row, and the eggs are in there.
  // UNION, not UNION ALL, so a recipe that ends up using itself stops.
  const used = `WITH RECURSIVE used(id) AS (
       SELECT $1
       UNION
       SELECT ri.sub_recipe_id FROM recipe_ingredients ri JOIN used ON ri.recipe_id = used.id
       WHERE ri.sub_recipe_id IS NOT NULL
     )`;
  const presentRows = await client.query<{ id: string; name: string }>(
    `${used}
     SELECT DISTINCT t.id, t.name
     FROM recipe_ingredients ri
     JOIN used ON ri.recipe_id = used.id
     JOIN ingredient_tags it ON it.ingredient_id = ri.ingredient_id
     JOIN tags t ON t.id = it.tag_id
     WHERE ri.ingredient_id IS NOT NULL AND t.deleted_at IS NULL`,
    [recipeId]
  );
  const scope = (await client.query<{ id: string; n: number; live: number }>(
    `${used}
     SELECT used.id AS id,
       (SELECT COUNT(*) FROM recipe_ingredients x WHERE x.recipe_id = used.id) AS n,
       (SELECT COUNT(*) FROM recipes r WHERE r.id = used.id AND r.sync_status != 'deleted') AS live
     FROM used`,
    [recipeId]
  )).rows;
  // Deleted rows too, only to tell an exclusion of a deleted tag (no longer
  // checked) from one of an id never seen here. Only live tags are stamped:
  // a deleted diet tag kept being stamped back onto every recipe saved
  // afterwards, where it resurfaced as a "custom" tag.
  const catalogRows = await client.query<{ id: string; name: string; group_name: string | null; exclude_tag_ids: string; deleted_at: string | null }>(
    `SELECT id, name, group_name, exclude_tag_ids, deleted_at FROM tags`
  );
  const knownIds = new Set(catalogRows.rows.map(r => r.id));
  const live = catalogRows.rows.filter(r => !r.deleted_at);
  const isIngredientTag = ingredientTagFilter(live);
  const liveById = new Map(live.map(r => [r.id, r]));

  // A diet left on an ingredient says nothing about the dish: avocado is
  // vegan, guacamole with bacon is not.
  const present = presentRows.rows.filter(r => {
    const tag = liveById.get(r.id);
    return !!tag && isIngredientTag(tag) && excludeIds(tag).length === 0;
  });
  const presentTagIds = new Set(present.map(r => r.id));
  const add = new Set(present.map(r => r.name));
  const drop = new Set<string>();
  // No ingredients is no evidence: a recipe whose list was lost is not vegan.
  // Nor is one using a component that is missing here or has no list.
  const listsMissing = scope.some(r => Number(r.n) === 0 || (r.id !== recipeId && Number(r.live) === 0));

  for (const tag of live) {
    const exclusions = excludeIds(tag);
    if (exclusions.length === 0) continue;
    const unverifiable = listsMissing || exclusions.some(id => !knownIds.has(id));
    if (unverifiable || exclusions.some(id => presentTagIds.has(id))) drop.add(tag.name);
    else add.add(tag.name);
  }

  return { add: Array.from(add), drop: Array.from(drop) };
}

/** `tags` with the verdict applied: contradicted diets out, the rest in. */
export function applyAutoTags(tags: string[], auto: AutoTags): string[] {
  const drop = new Set(auto.drop.map(n => n.trim().toLowerCase()));
  return unionTagNames(tags.filter(t => !drop.has(t.trim().toLowerCase())), auto.add);
}

/** The recipes that use any of `recipeIds` as a component, however deep,
 *  not those recipes themselves: their diets follow what is in them. */
export async function recipesUsing(recipeIds: string[]): Promise<string[]> {
  const found = new Set<string>();
  for (const ids of chunk(recipeIds)) {
    const params: unknown[] = [];
    const rows = await query<{ id: string }>(
      `WITH RECURSIVE users(id) AS (
         SELECT recipe_id FROM recipe_ingredients WHERE sub_recipe_id IN (${inPlaceholders(params, ids)})
         UNION
         SELECT ri.recipe_id FROM recipe_ingredients ri JOIN users ON ri.sub_recipe_id = users.id
       )
       SELECT id FROM users`,
      params
    );
    for (const r of rows) found.add(r.id);
  }
  for (const id of recipeIds) found.delete(id);
  return Array.from(found);
}

/** Re-applies the verdict to recipes already saved (all of them when
 *  `recipeIds` is omitted). A save is the only other place it runs, so a
 *  diet's exclusions or an ingredient's tags changing left every existing
 *  recipe with the verdict of its last save. */
export async function refreshRecipeAutoTags(recipeIds?: string[]): Promise<{ recipesUpdated: number }> {
  if (recipeIds && recipeIds.length === 0) return { recipesUpdated: 0 };
  const changed = await withTransaction(async (client) => {
    const rows: Array<{ id: string; tags: string }> = [];
    if (recipeIds) {
      for (const ids of chunk(recipeIds)) {
        const params: unknown[] = [];
        const sql = `SELECT id, tags FROM recipes WHERE sync_status != 'deleted' AND id IN (${inPlaceholders(params, ids)})`;
        rows.push(...(await client.query<{ id: string; tags: string }>(sql, params)).rows);
      }
    } else {
      rows.push(...(await client.query<{ id: string; tags: string }>("SELECT id, tags FROM recipes WHERE sync_status != 'deleted'")).rows);
    }
    const out: string[] = [];
    for (const r of rows) {
      const tags: string[] = JSON.parse(r.tags ?? '[]');
      const next = applyAutoTags(tags, await computeAutoTags(client, r.id));
      if (JSON.stringify(next) === JSON.stringify(tags)) continue;
      await client.query("UPDATE recipes SET tags=$1, updated_at=now() WHERE id=$2", [next, r.id]);
      out.push(r.id);
    }
    return out;
  });
  if (changed.length > 0) {
    const { syncRecipeInBackground } = await import('./recipes.local');
    for (const id of changed) syncRecipeInBackground(id);
  }
  return { recipesUpdated: changed.length };
}

/** Case-insensitive union, keeping the first-seen casing for each name. */
export function unionTagNames(...lists: string[][]): string[] {
  const seen = new Map<string, string>();
  for (const list of lists) {
    for (const name of list) {
      const trimmed = name.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (!seen.has(key)) seen.set(key, trimmed);
    }
  }
  return Array.from(seen.values());
}
