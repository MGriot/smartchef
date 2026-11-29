// ════════════════════════════════════════════════════════════════════════
// SmartChef — Import catalog (standalone mode)
// Loads the names the user's library already knows, so the recipe-import
// prompt can ask the model to REUSE them instead of coining its own
// wording for every import (see llmParser.local.ts's buildSystemPrompt).
//
// Server twin: backend/src/services/importCatalog.service.ts. The two read
// different databases and share no code — but they must return the same
// shape, because the renderer that turns this into prompt text IS
// twin-copied and byte-identical.
//
// Deliberately NOT built on listIngredients()/listTools()/listTechniques():
// those fire several extra batched queries each for tags, category
// translations and the full translation set across every row — every one a
// real Capacitor bridge crossing — to produce fields the prompt then
// throws away. One query per entity type is the entire point of this file.
// ════════════════════════════════════════════════════════════════════════

import { query } from '../db/local';

export interface ImportCatalogEntry {
  /** The canonical (base) name — what the model is told to echo back. */
  name: string;
  /** The name in the requested content language, when one is recorded.
   *  Shown to the model in parentheses purely so it can RECOGNIZE the
   *  entry in a recipe written in that language; never echoed back. */
  translatedName: string | null;
}

export interface ImportCatalog {
  ingredients: ImportCatalogEntry[];
  tools: ImportCatalogEntry[];
  techniques: ImportCatalogEntry[];
  /** Units by SYMBOL (`name` is the symbol, `translatedName` the unit's
   *  name in the content language, or its base name). The model is told
   *  to write the symbol back, which the unit matcher resolves exactly —
   *  instead of the old rule that made it translate every unit into
   *  Italian whatever language the recipe was in. Optional so a catalog
   *  built before units were added still renders. */
  units?: ImportCatalogEntry[];
  /** The library's recipe tags, so an import reuses "Dolce" rather than
   *  adding "Dessert" beside it. Sent to every provider: a tag list is a
   *  few hundred tokens at most. Optional for the same reason as units. */
  tags?: ImportCatalogEntry[];
}

/** Why the ingredient list alone is capped: tools and techniques are a
 *  couple of dozen rows each on any real library, while ingredients run to
 *  the low hundreds and are the only list that can plausibly grow past a
 *  sensible prompt budget. The cap is a runaway guard, not an expected
 *  path. */
export const DEFAULT_MAX_INGREDIENTS = 400;

type Row = { name: string; translated_name: string | null };

export async function loadImportCatalog(
  lang?: string,
  maxIngredients: number = DEFAULT_MAX_INGREDIENTS
): Promise<ImportCatalog> {
  // Usage-ordered, so when the cap does bite it drops the ingredients this
  // library barely uses rather than everything alphabetically after "P" —
  // which is what a plain ORDER BY name LIMIT would do.
  const ingredients = await query<Row>(
    `SELECT i.name,
            ${lang ? 'tr.translated_name' : 'NULL AS translated_name'}
     FROM ingredients i
     ${lang ? 'LEFT JOIN ingredient_translations tr ON tr.ingredient_id = i.id AND LOWER(tr.language_code) = LOWER($1)' : ''}
     LEFT JOIN recipe_ingredients ri ON ri.ingredient_id = i.id
     WHERE i.sync_status != 'deleted'
     GROUP BY i.id, i.name${lang ? ', tr.translated_name' : ''}
     ORDER BY COUNT(ri.id) DESC, i.name
     LIMIT ${lang ? '$2' : '$1'}`,
    lang ? [lang, maxIngredients] : [maxIngredients]
  );

  const tools = await query<Row>(
    `SELECT t.name,
            ${lang ? 'tr.name AS translated_name' : 'NULL AS translated_name'}
     FROM tools t
     ${lang ? 'LEFT JOIN tool_translations tr ON tr.tool_id = t.id AND LOWER(tr.language_code) = LOWER($1)' : ''}
     WHERE t.deleted_at IS NULL
     ORDER BY t.name`,
    lang ? [lang] : []
  );

  const techniques = await query<Row>(
    `SELECT t.name,
            ${lang ? 'tr.name AS translated_name' : 'NULL AS translated_name'}
     FROM techniques t
     ${lang ? 'LEFT JOIN technique_translations tr ON tr.technique_id = t.id AND LOWER(tr.language_code) = LOWER($1)' : ''}
     WHERE t.deleted_at IS NULL
     ORDER BY t.name`,
    lang ? [lang] : []
  );

  const units = await query<Row>(
    `SELECT u.symbol AS name,
            ${lang ? 'COALESCE(tr.name, u.name)' : 'u.name'} AS translated_name
     FROM units u
     ${lang ? 'LEFT JOIN unit_translations tr ON tr.unit_id = u.id AND LOWER(tr.language_code) = LOWER($1)' : ''}
     ORDER BY u.symbol`,
    lang ? [lang] : []
  );

  const tags = await query<Row>(
    `SELECT t.name,
            ${lang ? 'tr.name AS translated_name' : 'NULL AS translated_name'}
     FROM tags t
     ${lang ? 'LEFT JOIN tag_translations tr ON tr.tag_id = t.id AND LOWER(tr.language_code) = LOWER($1)' : ''}
     WHERE t.deleted_at IS NULL
     ORDER BY t.sort_order, t.name`,
    lang ? [lang] : []
  );

  return {
    ingredients: ingredients.map(toEntry),
    tools: tools.map(toEntry),
    techniques: techniques.map(toEntry),
    units: units.map(toEntry),
    tags: tags.map(toEntry),
  };
}

function toEntry(row: Row): ImportCatalogEntry {
  return { name: row.name, translatedName: row.translated_name ?? null };
}
