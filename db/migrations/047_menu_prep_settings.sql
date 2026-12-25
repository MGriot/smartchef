-- 047_menu_prep_settings.sql
-- When a menu's meals are on the table, for the preparation schedule.
--
--   menus.prep_settings  {"serve": {"dinner": "20:30", "5:lunch": "12:15"},
--                         "courseGapMin": 15}
--     serve         HH:MM per meal; on a weekly plan "<day>:<meal>" is one
--                   day's exception. A meal not listed uses the app's default.
--     courseGapMin  Minutes between one course and the next.

ALTER TABLE menus ADD COLUMN IF NOT EXISTS prep_settings JSONB NOT NULL DEFAULT '{}';
