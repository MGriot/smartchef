// ════════════════════════════════════════════════════════════════════════
// SmartChef — Shopping lists, standalone mode
//
// Port of backend/src/services/shopping.service.ts onto the local SQLite
// store. Same aggregation rule (one row per ingredient, quantities summed
// across every recipe by lib/shoppingMerge.ts, each contribution kept in source_details so
// the by-recipe view can be rebuilt), same response shapes, so
// pages/ShoppingList.tsx cannot tell which side answered it.
//
// Why this exists: /api/shopping had no entry in localRouter.ts, so in
// standalone mode "Generate List" fell through to an HTTP call to a server
// that isn't there. apiFetch throws "No server configured" for that, and
// the page's handler only console.error's it — so the button spun and
// nothing happened, with no error anywhere the user could see. Same failure
// mode as the share/export bug (share.local.integration.test.ts).
//
// Synced since v1.20: each list is a 'shopping_list' entity with its items
// embedded (syncShoppingList below), so a list made on the PC can be ticked
// off on the phone. Deleting marks deleted_at so the deletion travels too.
// ════════════════════════════════════════════════════════════════════════

import { query, queryOne } from '../db/local';
import { formatQuantity } from '../lib/ingredientAmount';
import { updateRows, type ListRow, type NeededLine } from '../lib/shoppingMerge';
import i18n from '../i18n';
import { calculatePortions } from './matrioska.local';
import { withShoppingListLock } from './syncExtras.local';

export interface ShoppingListItemSource {
  recipeId: string;
  recipeTitle: string;
  servings: number;
  quantity: number;
  unitSymbol: string;
}

export interface ShoppingListItem {
  id: string;
  shoppingListId: string;
  ingredientId?: string;
  ingredientName?: string;
  ingredientPluralName?: string;
  totalQuantity?: number;
  quantityText?: string;
  unitId?: string;
  unit?: { id: string; name: string; symbol: string };
  isChecked: boolean;
  /** Who took it, their picture and when — only on a ticked item. */
  checkedBy?: string;
  checkedByAvatarUrl?: string;
  checkedAt?: string;
  sourceDetails: ShoppingListItemSource[];
  // Denormalised from the ingredient so the list can be grouped into aisles
  // without a second lookup — see groupByAisle().
  categoryId?: string;
  categoryName?: string;
  categoryColor?: string;
  categoryIcon?: string;
  categorySortOrder?: number;
}

export interface ShoppingListDetail {
  id: string;
  name: string;
  menuId?: string;
  items: ShoppingListItem[];
  createdAt: string;
  updatedAt: string;
}

function newId(): string {
  return crypto.randomUUID();
}

/** Publishes one list, items included, to sync. Never fails the write it
 *  follows: same contract as recipes.local.ts's syncRecipe(). */
export async function syncShoppingList(id: string): Promise<void> {
  try {
    const row = await queryOne<Record<string, unknown>>('SELECT * FROM shopping_lists WHERE id=$1', [id]);
    if (!row) return;
    const [{ writeEntityFile }, { readExtraFields }] = await Promise.all([import('../lib/sync/gitSync'), import('./syncExtras.local')]);
    await writeEntityFile('shopping_lists', id, { ...row, ...(await readExtraFields('shopping_list', id, row)) });
  } catch (err) {
    console.error('SmartChef sync (shopping list) failed:', err);
  }
}

export async function resyncAllShoppingLists(): Promise<number> {
  const rows = await query<{ id: string }>('SELECT id FROM shopping_lists');
  for (const r of rows) await syncShoppingList(r.id);
  return rows.length;
}

/** Summaries for the "Past Lists" rail — snake_case with an item_count,
 *  matching what GET /api/shopping returns (the page reads `item_count`
 *  and `created_at` straight off these rows). */
export async function listShoppingLists(): Promise<Array<Record<string, unknown>>> {
  return query(
    `SELECT sl.*, COUNT(sli.id) AS item_count
       FROM shopping_lists sl
       LEFT JOIN shopping_list_items sli ON sli.shopping_list_id = sl.id
      WHERE sl.deleted_at IS NULL
      GROUP BY sl.id
      ORDER BY sl.created_at DESC`,
  );
}

/** With a `lang`, ingredient, aisle and recipe names come back in it, each
 *  falling back to the library's own name where no translation exists. */
export async function loadShoppingList(listId: string, lang?: string): Promise<ShoppingListDetail | null> {
  const listRow = await queryOne<{
    id: string; menu_id: string | null; name: string; created_at: string; updated_at: string;
  }>('SELECT * FROM shopping_lists WHERE id=$1 AND deleted_at IS NULL', [listId]);
  if (!listRow) return null;

  // The ingredient_categories join is what makes the list shoppable: items
  // group by aisle in the category's own sort_order instead of alphabetically
  // by name. Mirrors backend/src/services/shopping.service.ts exactly.
  const itemRows = await query<{
    id: string; ingredient_id: string | null; total_quantity: number | null;
    quantity_text: string | null; unit_id: string | null; is_checked: number;
    checked_by: string | null; checked_at: string | null;
    source_details: string; ingredient_name: string | null; ingredient_plural_name: string | null;
    unit_symbol: string | null; unit_name: string | null;
    category_id: string | null; category_name: string | null;
    category_color: string | null; category_icon: string | null;
    category_sort_order: number | null;
  }>(
    `SELECT sli.*, COALESCE(it.translated_name, i.name) AS ingredient_name,
            CASE WHEN it.translated_name IS NULL THEN i.plural_name ELSE it.plural_translation END AS ingredient_plural_name,
            u.symbol AS unit_symbol, u.name AS unit_name,
            ic.id AS category_id, COALESCE(ict.name, ic.name) AS category_name, ic.color AS category_color,
            ic.icon AS category_icon, ic.sort_order AS category_sort_order
       FROM shopping_list_items sli
       LEFT JOIN ingredients i ON i.id = sli.ingredient_id
       LEFT JOIN units u ON u.id = sli.unit_id
       LEFT JOIN ingredient_categories ic ON ic.id = i.category_id
       LEFT JOIN ingredient_translations it
              ON it.ingredient_id = i.id AND LOWER(it.language_code) = LOWER($2)
       LEFT JOIN ingredient_category_translations ict
              ON ict.category_id = ic.id AND LOWER(ict.language_code) = LOWER($2)
      WHERE sli.shopping_list_id = $1`,
    [listId, lang ?? ''],
  );

  const sourcesByItem = new Map(itemRows.map((r) => [r.id, safeParseSources(r.source_details)]));
  const titles = await translatedTitles([...sourcesByItem.values()].flat().map((s) => s.recipeId), lang);
  const avatars = await avatarsByName(itemRows.flatMap((r) => (r.is_checked && r.checked_by ? [r.checked_by] : [])));

  const items: ShoppingListItem[] = itemRows.map((r) => ({
    id: r.id,
    shoppingListId: listId,
    ingredientId: r.ingredient_id ?? undefined,
    ingredientName: r.ingredient_name ?? undefined,
    ingredientPluralName: r.ingredient_plural_name ?? undefined,
    totalQuantity: r.total_quantity ?? undefined,
    quantityText: r.quantity_text ?? undefined,
    unitId: r.unit_id ?? undefined,
    unit: r.unit_id
      ? { id: r.unit_id, name: r.unit_name ?? '', symbol: r.unit_symbol ?? '' }
      : undefined,
    // SQLite has no boolean type — 0/1 comes back as a number, and the page
    // renders the checkbox off `isChecked` directly.
    isChecked: !!r.is_checked,
    ...(r.is_checked && r.checked_by
      ? { checkedBy: r.checked_by, checkedByAvatarUrl: avatars.get(r.checked_by), checkedAt: r.checked_at ?? undefined }
      : {}),
    sourceDetails: sourcesByItem.get(r.id)!.map((s) => ({ ...s, recipeTitle: titles.get(s.recipeId) ?? s.recipeTitle })),
    categoryId: r.category_id ?? undefined,
    categoryName: r.category_name ?? undefined,
    categoryColor: r.category_color ?? undefined,
    categoryIcon: r.category_icon ?? undefined,
    categorySortOrder: r.category_sort_order ?? undefined,
  }));

  items.sort(compareByAisleThenName);

  return {
    id: listRow.id,
    name: listRow.name,
    menuId: listRow.menu_id ?? undefined,
    items,
    createdAt: listRow.created_at,
    updatedAt: listRow.updated_at,
  };
}

/** Profile pictures by profile name, each read once however many items the
 *  person took: a picture can be a whole inline image. */
async function avatarsByName(names: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(names)];
  if (unique.length === 0) return new Map();
  const rows = await query<{ name: string; avatar_url: string }>(
    `SELECT name, avatar_url FROM profiles
      WHERE deleted_at IS NULL AND avatar_url IS NOT NULL AND name IN (${unique.map((_, i) => `$${i + 1}`).join(',')})
      ORDER BY created_at DESC`,
    unique,
  );
  return new Map(rows.map((r) => [r.name, r.avatar_url]));
}

async function translatedTitles(recipeIds: string[], lang?: string): Promise<Map<string, string>> {
  const ids = [...new Set(recipeIds)];
  if (!lang || ids.length === 0) return new Map();
  const rows = await query<{ recipe_id: string; title: string | null }>(
    `SELECT recipe_id, title FROM recipe_translations
      WHERE LOWER(language_code) = LOWER($1) AND recipe_id IN (${ids.map((_, i) => `$${i + 2}`).join(',')})`,
    [lang, ...ids],
  );
  return new Map(rows.filter((r) => r.title).map((r) => [r.recipe_id, r.title!]));
}

function safeParseSources(raw: string | null): ShoppingListItemSource[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

type Recipes = Array<{ recipeId: string; servings: number; readyRecipeIds?: string[] | null }>;

/**
 * What the given recipes ask for, by ingredient.
 *
 * Each recipe goes through the matrioska engine first, so a recipe used as
 * a sub-recipe contributes its own ingredients scaled correctly — which is
 * the whole reason this can't just sum recipe_ingredients rows.
 */
async function neededFor(recipes: Recipes): Promise<Map<string, NeededLine<ShoppingListItemSource>[]>> {
  const titleRows = await query<{ id: string; title: string }>(
    `SELECT id, title FROM recipes WHERE id IN (${recipes.map((_, i) => `$${i + 1}`).join(',')})`,
    recipes.map((r) => r.recipeId),
  );
  const titleById = new Map(titleRows.map((r) => [r.id, r.title]));

  const needed = new Map<string, NeededLine<ShoppingListItemSource>[]>();

  for (const entry of recipes) {
    const result = await calculatePortions(entry.recipeId, entry.servings, undefined, entry.readyRecipeIds);
    const recipeTitle = titleById.get(entry.recipeId) ?? result.recipeTitle ?? 'Recipe';

    for (const ing of result.resolvedIngredients) {
      const source: ShoppingListItemSource = {
        recipeId: entry.recipeId,
        recipeTitle,
        servings: entry.servings,
        quantity: ing.quantity,
        unitSymbol: ing.unitSymbol,
      };
      const lines = needed.get(ing.ingredientId) ?? [];
      lines.push({ line: ing, source });
      needed.set(ing.ingredientId, lines);
    }
  }
  return needed;
}

/** Makes a list's rows match what is needed, leaving alone those already
 *  right. A new list is simply one with no rows yet. */
async function writeRows(listId: string, needed: Map<string, NeededLine<ShoppingListItemSource>[]>): Promise<void> {
  const rowsBy = new Map<string, ListRow<ShoppingListItemSource>[]>();
  const stored = await query<{
    id: string; ingredient_id: string | null; total_quantity: number | null; quantity_text: string | null;
    unit_id: string | null; is_checked: number; source_details: string;
  }>('SELECT * FROM shopping_list_items WHERE shopping_list_id=$1 ORDER BY checked_at, id', [listId]);
  for (const r of stored) {
    const rows = rowsBy.get(r.ingredient_id ?? '') ?? [];
    rows.push({
      id: r.id, isChecked: !!r.is_checked, sources: safeParseSources(r.source_details),
      totalQuantity: r.total_quantity, quantityText: r.quantity_text, unitId: r.unit_id,
    });
    rowsBy.set(r.ingredient_id ?? '', rows);
  }

  const densityById = new Map((await query<{ id: string; density_g_per_ml: number | null }>(
    `SELECT id, density_g_per_ml FROM ingredients WHERE id IN (SELECT ingredient_id FROM recipe_ingredients) AND density_g_per_ml IS NOT NULL`,
  )).map((r) => [r.id, r.density_g_per_ml]));

  for (const ingredientId of new Set([...needed.keys(), ...rowsBy.keys()])) {
    const { taken, open, removed } = updateRows(
      rowsBy.get(ingredientId) ?? [], needed.get(ingredientId) ?? [], densityById.get(ingredientId), (n, unit) => formatQuantity(n, unit),
    );
    for (const id of removed) await query('DELETE FROM shopping_list_items WHERE id=$1', [id]);
    for (const row of taken) {
      await query('UPDATE shopping_list_items SET source_details=$1 WHERE id=$2', [JSON.stringify(row.sources), row.id]);
    }
    if (!open) continue;
    const amount = [open.totalQuantity, open.quantityText, open.unitId, JSON.stringify(open.sources)];
    if (open.id) {
      await query('UPDATE shopping_list_items SET total_quantity=$1, quantity_text=$2, unit_id=$3, source_details=$4 WHERE id=$5', [...amount, open.id]);
    } else {
      await query(
        `INSERT INTO shopping_list_items
           (id, shopping_list_id, ingredient_id, total_quantity, quantity_text, unit_id, is_checked, source_details)
         VALUES ($1,$2,$3,$4,$5,$6,0,$7)`,
        [newId(), listId, ingredientId, ...amount],
      );
    }
  }
}

export async function generateShoppingList(
  recipes: Recipes,
  listName: string,
  menuId: string | null = null,
  lang?: string,
): Promise<ShoppingListDetail> {
  if (!recipes.length) throw new Error('No recipes selected');

  const needed = await neededFor(recipes);
  const listId = newId();
  await query('INSERT INTO shopping_lists (id, menu_id, name) VALUES ($1, $2, $3)', [listId, menuId, listName]);
  await writeRows(listId, needed);
  await syncShoppingList(listId);

  // Read back rather than assembling in memory: guarantees the response is
  // byte-identical to a later GET /api/shopping/:id of the same list.
  const saved = await loadShoppingList(listId, lang);
  if (!saved) throw new Error('Shopping list could not be saved');
  return saved;
}

/** Brings a list in line with its menu as it is now, keeping what was taken. */
export async function updateShoppingList(listId: string, recipes: Recipes, lang?: string): Promise<ShoppingListDetail | null> {
  const needed = await neededFor(recipes);
  await withShoppingListLock(async () => {
    await writeRows(listId, needed);
    await query('UPDATE shopping_lists SET updated_at=CURRENT_TIMESTAMP WHERE id=$1', [listId]);
    await syncShoppingList(listId);
  });
  return loadShoppingList(listId, lang);
}

/** Ticks an item (by `who`, shown to everyone else) or puts it back. */
export function setItemChecked(listId: string, itemId: string, checked: boolean, who: string | null = null): Promise<boolean> {
  return withShoppingListLock(async () => {
    const existing = await queryOne<{ id: string }>(
      'SELECT id FROM shopping_list_items WHERE id=$1 AND shopping_list_id=$2',
      [itemId, listId],
    );
    if (!existing) return false;
    await query(
      'UPDATE shopping_list_items SET is_checked=$1, checked_by=$2, checked_at=$3 WHERE id=$4',
      [checked ? 1 : 0, checked ? who : null, checked ? new Date().toISOString() : null, itemId],
    );
    await query('UPDATE shopping_lists SET updated_at=CURRENT_TIMESTAMP WHERE id=$1', [listId]);
    await syncShoppingList(listId);
    return true;
  });
}

export async function deleteShoppingList(listId: string): Promise<boolean> {
  const existing = await queryOne<{ id: string }>('SELECT id FROM shopping_lists WHERE id=$1 AND deleted_at IS NULL', [listId]);
  if (!existing) return false;
  // Marked, not removed, so the deletion reaches the other devices. The
  // items stay with the list, out of sight.
  await query('UPDATE shopping_lists SET deleted_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=$1', [listId]);
  await syncShoppingList(listId);
  return true;
}

/** Aisle order, then name inside the aisle. Uncategorised items sort last —
 *  they are the ones you have to go looking for anyway. */
export function compareByAisleThenName(
  a: { categoryName?: string; categorySortOrder?: number; ingredientName?: string },
  b: { categoryName?: string; categorySortOrder?: number; ingredientName?: string },
): number {
  const aUncat = !a.categoryName;
  const bUncat = !b.categoryName;
  if (aUncat !== bUncat) return aUncat ? 1 : -1;
  const order = (a.categorySortOrder ?? 0) - (b.categorySortOrder ?? 0);
  if (order !== 0) return order;
  const byCategory = (a.categoryName ?? '').localeCompare(b.categoryName ?? '');
  if (byCategory !== 0) return byCategory;
  return (a.ingredientName ?? '').localeCompare(b.ingredientName ?? '');
}

export interface AisleGroup {
  categoryId?: string;
  categoryName: string;
  categoryColor?: string;
  categoryIcon?: string;
  items: ShoppingListItem[];
}

/** One bucket per aisle, already in walking order. */
export function groupByAisle(items: ShoppingListItem[], uncategorisedLabel = 'Other'): AisleGroup[] {
  const buckets = new Map<string, AisleGroup & { sortOrder: number }>();

  for (const item of [...items].sort(compareByAisleThenName)) {
    const key = item.categoryId ?? '__uncategorised__';
    if (!buckets.has(key)) {
      buckets.set(key, {
        categoryId: item.categoryId,
        categoryName: item.categoryName ?? uncategorisedLabel,
        categoryColor: item.categoryColor,
        categoryIcon: item.categoryIcon,
        // Uncategorised sinks below every real aisle whatever their
        // sort_order values happen to be.
        sortOrder: item.categoryName ? (item.categorySortOrder ?? 0) : Number.MAX_SAFE_INTEGER,
        items: [],
      });
    }
    buckets.get(key)!.items.push(item);
  }

  return [...buckets.values()]
    .sort((a, b) => a.sortOrder - b.sortOrder || a.categoryName.localeCompare(b.categoryName))
    .map(({ sortOrder, ...rest }) => rest);
}

/** Markdown export — same layout as the server's: grouped by aisle in
 *  walking order, checkbox per line, per-recipe breakdown indented under
 *  each. */
export function exportShoppingListMarkdown(list: ShoppingListDetail): string {
  const lines: string[] = [
    `# 🛒 ${list.name}`,
    `_${new Date(list.createdAt).toLocaleDateString(i18n.language)}_`,
    '',
  ];

  for (const group of groupByAisle(list.items, i18n.t('shopping.otherAisle'))) {
    lines.push(`## ${group.categoryName}`);
    for (const item of group.items) {
      const name = item.ingredientName ?? i18n.t('shopping.ingredientFallback');
      const qty = item.quantityText
        ? item.quantityText
        : item.totalQuantity
          ? `${item.totalQuantity.toFixed(1)} ${item.unit?.symbol ?? ''}`.trim()
          : i18n.t('shopping.toTaste');
      lines.push(`- [ ] **${name}** — ${qty}`);
      for (const src of item.sourceDetails) {
        lines.push(`    - ${src.recipeTitle} (${i18n.t('planner.servingsCount', { count: src.servings })}): ${src.quantity.toFixed(1)} ${src.unitSymbol}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}
