import { Router, Request, Response } from "express";
import { z } from "zod";
import { query, queryOne } from "../db/pool";
import { generateShoppingList, updateShoppingList, exportShoppingListMarkdown, loadShoppingList } from "../services/shopping.service";

export const shoppingRouter = Router();

const langOf = (req: Request) => (typeof req.query.lang === "string" && req.query.lang ? req.query.lang : null);

// GET /shopping — elenco delle liste generate finora, di tutta la famiglia:
// owner_id dice solo chi ha creato la lista
shoppingRouter.get("/", async (_req: Request, res: Response) => {
  const rows = await query(
    `SELECT sl.*, COUNT(sli.id) AS item_count
     FROM shopping_lists sl
     LEFT JOIN shopping_list_items sli ON sli.shopping_list_id = sl.id
     GROUP BY sl.id
     ORDER BY sl.created_at DESC`
  );
  res.json({ data: rows });
});

// POST /shopping/generate — Genera lista da un menù salvato o da un
// carrello ad-hoc di ricette (senza bisogno di salvare un menù)
shoppingRouter.post("/generate", async (req: Request, res: Response) => {
  const schema = z.object({
    listName: z.string().min(1).default("Shopping List"),
    menuId: z.string().uuid().optional(),
    recipes: z.array(z.object({
      recipeId: z.string().uuid(),
      servings: z.number().int().positive(),
    })).optional(),
  }).refine(d => d.menuId || (d.recipes && d.recipes.length > 0), {
    message: "Serve un menuId oppure una lista di ricette",
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const { listName, menuId, recipes } = parsed.data;

  if (menuId) {
    const owned = await queryOne("SELECT id FROM menus WHERE id=$1 AND owner_id=$2", [menuId, req.userId]);
    if (!owned) return res.status(404).json({ error: "Menù non trovato" });
  }

  try {
    const list = await generateShoppingList(
      menuId ? { menuId } : { recipes: recipes! },
      listName,
      req.userId!,
      langOf(req)
    );
    res.status(201).json({ data: list });
  } catch (err) {
    console.error("Shopping list generation failed:", err);
    res.status(400).json({ error: err instanceof Error ? err.message : "Generazione fallita" });
  }
});

// POST /shopping/:id/update — il menù è cambiato: aggiorna la lista
shoppingRouter.post("/:id/update", async (req: Request, res: Response) => {
  const menu = await queryOne<{ id: string }>(
    "SELECT m.id FROM shopping_lists sl JOIN menus m ON m.id = sl.menu_id WHERE sl.id=$1 AND m.owner_id=$2",
    [req.params.id, req.userId]
  );
  if (!menu) return res.status(404).json({ error: "Menù non trovato" });
  try {
    res.json({ data: await updateShoppingList(req.params.id, menu.id, langOf(req)) });
  } catch (err) {
    console.error("Shopping list update failed:", err);
    res.status(400).json({ error: err instanceof Error ? err.message : "Aggiornamento fallito" });
  }
});

// GET /shopping/:id — dettaglio lista con item
shoppingRouter.get("/:id", async (req: Request, res: Response) => {
  const list = await loadShoppingList(req.params.id, langOf(req));
  if (!list) return res.status(404).json({ error: "Lista non trovata" });
  res.json({ data: list });
});

// GET /shopping/:id/export — Export Markdown
shoppingRouter.get("/:id/export", async (req: Request, res: Response) => {
  const list = await loadShoppingList(req.params.id, langOf(req));
  if (!list) return res.status(404).json({ error: "Lista non trovata" });

  const md = exportShoppingListMarkdown(list);

  res.setHeader("Content-Type", "text/markdown");
  res.setHeader("Content-Disposition", `attachment; filename="lista-spesa.md"`);
  res.send(md);
});

// PATCH /shopping/:listId/items/:itemId/check — chi spunta resta segnato
shoppingRouter.patch("/:listId/items/:itemId/check", async (req: Request, res: Response) => {
  const { checked } = req.body;
  const updated = await queryOne(
    `UPDATE shopping_list_items
     SET is_checked=$1,
         checked_by=CASE WHEN $1::boolean THEN $4::uuid END,
         checked_at=CASE WHEN $1::boolean THEN now() END
     WHERE id=$2 AND shopping_list_id=$3
     RETURNING id`,
    [!!checked, req.params.itemId, req.params.listId, req.userId]
  );
  if (!updated) return res.status(404).json({ error: "Item non trovato" });
  res.json({ ok: true });
});

// DELETE /shopping/:id
shoppingRouter.delete("/:id", async (req: Request, res: Response) => {
  const deleted = await queryOne("DELETE FROM shopping_lists WHERE id=$1 RETURNING id", [req.params.id]);
  if (!deleted) return res.status(404).json({ error: "Lista non trovata" });
  res.status(204).send();
});
