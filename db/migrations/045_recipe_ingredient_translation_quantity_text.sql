-- 045_recipe_ingredient_translation_quantity_text.sql
-- An amount written in words ("q.b.", "un pizzico", recipe_ingredients.
-- quantity_text) had no translated form, so a translated recipe still
-- showed it in the original language. Stored per ingredient row, beside
-- that row's translated notes and group header (migration 044).

ALTER TABLE recipe_ingredient_translations ADD COLUMN IF NOT EXISTS quantity_text TEXT;
