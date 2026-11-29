-- 044_recipe_translation_storage_tips_groups.sql
-- Three recipe texts had no translated form, so a translated recipe still
-- showed them in the original language:
--
--   recipe_translations.storage_instructions   "Come conservare"
--   recipe_translations.tips                   "Consigli"
--   recipe_ingredient_translations.group_name  an ingredient group header,
--                                              "Per il condimento"
--
-- group_name is stored per ingredient row, the same way
-- recipe_ingredients.group_name is: a header is repeated on every row of
-- its run, and the page draws it where the run starts.

ALTER TABLE recipe_translations ADD COLUMN IF NOT EXISTS storage_instructions TEXT;
ALTER TABLE recipe_translations ADD COLUMN IF NOT EXISTS tips TEXT;
ALTER TABLE recipe_ingredient_translations ADD COLUMN IF NOT EXISTS group_name TEXT;
