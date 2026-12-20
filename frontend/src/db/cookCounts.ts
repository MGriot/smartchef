// ════════════════════════════════════════════════════════════════════════
// SmartChef — how many times a recipe was cooked
//
//   times_cooked = unlogged_cooks + the recipe's cook_log rows
//
// Every cook is a cook_log row with an id of its own, so two devices that
// cook the same recipe before either syncs end up with both rows, and the
// count follows. A number cannot do that: each device writes its own "3"
// and one of the two cooks is gone.
//
// recipes.unlogged_cooks is the part no row stands for (NULL for none, the
// normal case): a count kept without its entries, or merged in from a
// recipe that had one. It syncs, and the largest value wins
// (LARGEST_WINS_FIELDS in lib/mergeNormalize.ts) — it only ever grows, so a
// device that knows less can never lower it.
//
// times_cooked itself is a stored result, for the gallery to read without
// counting. It never syncs: RECOUNT_COOKS_SQL is run after anything that
// changes either part, and at every start.
// ════════════════════════════════════════════════════════════════════════

import type { SQLiteDBConnection } from '@capacitor-community/sqlite';

const LOGGED = `(SELECT COUNT(*) FROM cook_log c WHERE c.recipe_id = recipes.id)`;
const COUNT = `COALESCE(unlogged_cooks, 0) + ${LOGGED}`;

/** Brings every recipe's count up to date. Append `AND id = ...` for one.
 *  updated_at is left alone: cooking a recipe isn't editing it. */
export const RECOUNT_COOKS_SQL = `UPDATE recipes SET times_cooked = ${COUNT} WHERE times_cooked IS NOT (${COUNT})`;

/** The cooks of one `recipes` row that no cook_log row stands for. */
export const UNLOGGED_COOKS_SQL = `MAX(COALESCE(unlogged_cooks, 0), times_cooked - ${LOGGED})`;

/** Adds recipes.unlogged_cooks to a library from before it, working out
 *  what the counts held besides the cook log.
 *
 *  Until v1.20.11 a device's count grew only with the cooks made on it,
 *  while its cook_log also received everyone else's. So only the rows made
 *  here are taken off the count: taking off the received ones too would
 *  hide cooks that have no row. A row made here is one this library's own
 *  change_log recorded, or one never recorded at all. The author's device
 *  id cannot tell: a library outlives it when the app's settings are lost.
 *
 *  A device updated first may already have sent its own unlogged cooks; the
 *  old version kept them in field_state, with no column to write them to.
 *
 *  One script, so one transaction: with the column there and the counts
 *  not worked out, the next recount would lower them for good. */
export async function addUnloggedCooks(db: SQLiteDBConnection): Promise<void> {
  const info = await db.query(`PRAGMA table_info(recipes)`);
  if ((info.values ?? []).some((row: { name?: string }) => row.name === 'unlogged_cooks')) return;
  await db.execute(`
    ALTER TABLE recipes ADD COLUMN unlogged_cooks INTEGER;
    UPDATE recipes SET unlogged_cooks = NULLIF(MAX(0, times_cooked - (
      SELECT COUNT(*) FROM cook_log c WHERE c.recipe_id = recipes.id AND c.id NOT IN (
        SELECT f.entity_id FROM field_state f
         WHERE f.scope = '' AND f.entity_type = 'cook_log' AND f.path = 'cooked_at' AND f.entity_id NOT IN (
           SELECT l.entity_id FROM change_log l WHERE l.scope = '' AND l.entity_type = 'cook_log' AND l.path = 'cooked_at'))
    ), COALESCE((
      SELECT CAST(u.value AS INTEGER) FROM field_state u
       WHERE u.scope = '' AND u.entity_type = 'recipe' AND u.entity_id = recipes.id AND u.path = 'unlogged_cooks'
    ), 0)), 0);
  `);
}
