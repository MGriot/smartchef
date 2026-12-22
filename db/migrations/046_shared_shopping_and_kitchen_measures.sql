-- ════════════════════════════════════════════════════════════════════════
-- A shopping list is shared by the household: whoever ticks an item is
-- recorded, so the others see it is taken and by whom. owner_id stays as
-- who made the list; it no longer decides who can see it.
-- ════════════════════════════════════════════════════════════════════════

ALTER TABLE shopping_list_items ADD COLUMN IF NOT EXISTS checked_by UUID REFERENCES account(id) ON DELETE SET NULL;
ALTER TABLE shopping_list_items ADD COLUMN IF NOT EXISTS checked_at TIMESTAMPTZ;

-- The household measures of an Italian kitchen (La Cucina Italiana, "Le
-- misure a portata di mano"). Same volumes as frontend/src/lib/unitConvert.ts.
INSERT INTO units (name, symbol, unit_type, base_unit_symbol, to_base_factor)
SELECT v.name, v.name, 'volume', 'ml', v.ml FROM (VALUES
  ('bicchierino', 60), ('tazzina', 80), ('mestolo', 120),
  ('bicchiere', 200), ('pizzico', 3.5), ('pugnetto', 35)
) AS v(name, ml)
WHERE NOT EXISTS (SELECT 1 FROM units u WHERE LOWER(u.symbol) = v.name OR LOWER(u.name) = v.name);

INSERT INTO unit_translations (unit_id, language_code, name)
SELECT id, 'en', v.name_en FROM units, (VALUES
  ('bicchierino', 'liqueur glass'), ('tazzina', 'espresso cup'), ('mestolo', 'ladle'),
  ('bicchiere', 'glass'), ('pizzico', 'pinch'), ('pugnetto', 'handful')
) AS v(name_it, name_en)
WHERE units.name = v.name_it
ON CONFLICT (unit_id, language_code) DO NOTHING;
