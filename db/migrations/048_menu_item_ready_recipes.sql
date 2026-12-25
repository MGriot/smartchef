-- 048_menu_item_ready_recipes.sql
-- Which of the recipes inside a planned dish are ready already, so the
-- schedule and the shopping list leave them out.
--
--   menu_items.ready_recipe_ids  ["<recipe id>", ...]
--     NULL  nobody has been asked yet (every dish planned before this)
--     []    everything is cooked

ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS ready_recipe_ids JSONB;
