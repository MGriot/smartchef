import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Modal from './Modal';
import { apiFetch } from '../lib/api';
import { findIngredientByName, type LibraryIngredientNames } from '../lib/recipeDraftCoercion';

/** What POST /api/ingredients/ai-name answers per item. */
interface Naming { key: string; name: string; parentId: string | null; translations: Array<{ lang: string; text: string }> }

export interface NewIngredientsResult {
  /** The name as the recipe had it → the library ingredient it now is. */
  resolved: Map<string, { id: string; name: string }>;
  /** The ones added to the library just now. */
  created: LibraryIngredientNames[];
  /** False when the user went back before every name was settled. */
  complete: boolean;
}

/** Shown on saving a recipe whose ingredients are not all in the library
 *  (typed or pasted as text, see lib/recipeDraftCoercion.ts): each name can
 *  be corrected and filed under a category, then it is added. A row saved
 *  without a library ingredient keeps its amount and loses its name. */
export default function NewIngredientsDialog({ names, library, categories, lang, onFinish }: {
  names: string[];
  library: LibraryIngredientNames[];
  categories: Array<{ id: string; name: string; translated_name?: string | null }>;
  /** The language the recipe, and so the names, are written in. */
  lang: string;
  onFinish: (result: NewIngredientsResult) => void;
}) {
  const { t } = useTranslation();
  const fallbackCategory = (categories.find((c) => c.id === 'cat-other') ?? categories[0])?.id ?? '';
  const [rows, setRows] = useState(() => names.map((original) => ({ original, name: original, categoryId: '' })));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Kept across a failed attempt, so trying again never adds one twice.
  const done = useRef<{ resolved: NewIngredientsResult['resolved']; created: LibraryIngredientNames[] }>({ resolved: new Map(), created: [] });

  const finish = (complete: boolean) => onFinish({ ...done.current, complete });
  const update = (i: number, change: Partial<{ name: string; categoryId: string }>) =>
    setRows((prev) => prev.map((r, at) => (at === i ? { ...r, ...change } : r)));
  const known = (name: string) => findIngredientByName([...library, ...done.current.created], name);

  /** The English catalog name and the translations, for all of them in one
   *  request. Best effort: without an AI the typed name is used as it is. */
  const suggestNaming = async (texts: string[]): Promise<Map<string, Naming>> => {
    if (texts.length === 0) return new Map();
    try {
      const res = await apiFetch('/api/ingredients/ai-name', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: texts.map((text) => ({ key: text, text })) }),
        timeoutMs: 120_000,
      });
      const json = await res.json();
      return new Map(res.ok && Array.isArray(json.data) ? (json.data as Naming[]).map((n) => [n.key, n]) : []);
    } catch (err) {
      console.warn('AI ingredient naming unavailable:', err);
      return new Map();
    }
  };

  const confirm = async () => {
    if (saving || rows.some((r) => !r.name.trim())) return;
    setSaving(true);
    setError(null);
    try {
      const { resolved, created } = done.current;
      const left = rows.filter((r) => !resolved.has(r.original));
      const naming = await suggestNaming([...new Set(left.map((r) => r.name.trim()).filter((n) => !known(n)))]);
      for (const row of left) {
        const name = row.name.trim();
        const suggested = naming.get(name);
        const existing = known(name) ?? (suggested ? known(suggested.name) : undefined);
        if (existing) {
          resolved.set(row.original, { id: existing.id, name: existing.translated_name || existing.name });
          continue;
        }
        // The name the user approved is what their language shows, whatever
        // the AI would have called it.
        const translations = [
          ...(lang !== 'en' ? [{ lang, text: name }] : []),
          ...(suggested?.translations ?? []).filter((tr) => tr.lang.toLowerCase() !== lang.toLowerCase()),
        ];
        const baseName = lang === 'en' ? name : suggested?.name || name;
        const res = await apiFetch('/api/ingredients', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: baseName, categoryId: row.categoryId || fallbackCategory, translations, parentIngredientId: suggested?.parentId ?? undefined }),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : t('errors.couldNotCreateIngredient'));
        created.push({ id: json.data.id, name: baseName, translated_name: name, translations });
        resolved.set(row.original, { id: json.data.id, name });
      }
      finish(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('errors.couldNotCreateIngredient'));
      setSaving(false);
    }
  };

  const field = 'w-full min-w-0 text-sm bg-zinc-50 dark:bg-zinc-800 rounded-lg border border-zinc-200 dark:border-zinc-700 px-3 py-2 focus:ring-2 focus:ring-primary/20 focus:outline-none disabled:opacity-60';
  return (
    <Modal
      open
      onClose={() => { if (!saving) finish(false); }}
      closeOnBackdrop={false}
      title={t('recipeDetail.newIngredients.title')}
      subtitle={t('recipeDetail.newIngredients.subtitle', { count: rows.length })}
      onSubmit={confirm}
      footer={
        <div className="ml-auto flex flex-wrap justify-end gap-2">
          <button type="button" disabled={saving} onClick={() => finish(false)} className="px-4 py-2 rounded-full text-sm font-bold text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50">
            {t('recipeDetail.newIngredients.back')}
          </button>
          <button type="submit" disabled={saving || rows.some((r) => !r.name.trim())} className="px-5 py-2 rounded-full bg-primary text-white text-sm font-bold hover:bg-primary/90 disabled:opacity-50">
            {saving ? t('recipeDetail.newIngredients.adding') : t('recipeDetail.newIngredients.addAndSave')}
          </button>
        </div>
      }
    >
      <ul className="space-y-3">
        {rows.map((row, i) => {
          const match = known(row.name);
          return (
            <li key={row.original} className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="text"
                value={row.name}
                disabled={saving}
                onChange={(e) => update(i, { name: e.target.value })}
                aria-label={t('recipeDetail.ingredient')}
                className={field}
              />
              {match ? (
                <p className="self-center text-xs font-medium text-primary">
                  {t('recipeDetail.newIngredients.alreadyThere', { name: match.translated_name || match.name })}
                </p>
              ) : (
                <select
                  value={row.categoryId || fallbackCategory}
                  disabled={saving}
                  onChange={(e) => update(i, { categoryId: e.target.value })}
                  aria-label={t('import.pickCategory')}
                  className={field}
                >
                  {categories.map((c) => <option key={c.id} value={c.id}>{c.translated_name || c.name}</option>)}
                </select>
              )}
            </li>
          );
        })}
      </ul>
      {error && <p className="mt-4 text-sm font-medium text-red-600 dark:text-red-400">{error}</p>}
    </Modal>
  );
}
