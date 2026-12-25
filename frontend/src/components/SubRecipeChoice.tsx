import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiFetch } from '../lib/api';
import { subRecipesToAsk } from '../lib/subRecipes';
import { useStore } from '../store/app.store';

interface Section { recipeId: string; recipeTitle: string; via?: string[] }

/** Each recipe inside a recipe, with "cook it too" or "ready already".
 *  Nothing at all when there is none. */
export function SubRecipeChoice({ sections, ready, onChange }: {
  sections: Section[];
  /** null = not asked yet, shown as cooking everything. */
  ready: string[] | null;
  onChange: (ready: string[]) => void;
}) {
  const { t } = useTranslation();
  const answered = ready ?? [];
  const option = (active: boolean) => `px-2 py-2 rounded-lg text-xs font-bold transition-colors ${
    active ? 'bg-primary text-on-primary' : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700'
  }`;
  return (
    <div className="space-y-3">
      {subRecipesToAsk(sections, ready).map((s) => {
        const isReady = answered.includes(s.recipeId);
        return (
          <div key={s.recipeId} role="group" aria-label={s.recipeTitle}>
            <p className="mb-1 text-sm font-bold text-zinc-800 dark:text-zinc-200 break-words">{s.recipeTitle}</p>
            <div className="grid grid-cols-2 gap-1 rounded-xl bg-zinc-100 dark:bg-zinc-800 p-1">
              <button type="button" aria-pressed={!isReady} className={option(!isReady)} onClick={() => onChange(answered.filter((id) => id !== s.recipeId))}>
                {t('subRecipes.cook')}
              </button>
              <button type="button" aria-pressed={isReady} className={option(isReady)} onClick={() => onChange([...answered.filter((id) => id !== s.recipeId), s.recipeId])}>
                {t('subRecipes.ready')}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** The same question inside a form that plans a recipe. Shown once the
 *  recipe is known to contain another; from then on the answer counts as
 *  given, so kitchen mode does not ask again. */
export default function SubRecipeField({ recipeId, ready, onChange }: {
  recipeId: string;
  ready: string[] | null;
  onChange: (ready: string[]) => void;
}) {
  const { t } = useTranslation();
  const contentLang = useStore((s) => s.contentLang);
  const [loaded, setLoaded] = useState<{ recipeId: string; sections: Section[] } | null>(null);
  const latest = useRef({ ready, onChange });
  latest.current = { ready, onChange };

  useEffect(() => {
    if (!recipeId) return;
    let stale = false;
    void (async () => {
      try {
        const res = await apiFetch(`/api/recipes/${recipeId}/cook-sequence${contentLang ? `?lang=${contentLang}` : ''}`);
        const json = await res.json();
        if (stale || !res.ok) return;
        const sections: Section[] = json.data?.sections ?? [];
        setLoaded({ recipeId, sections });
        if (latest.current.ready === null && subRecipesToAsk(sections, null).length > 0) latest.current.onChange([]);
      } catch (err) {
        // The dish can still be planned; kitchen mode asks instead.
        console.error('Sub-recipes could not be read:', err);
      }
    })();
    return () => { stale = true; };
  }, [recipeId, contentLang]);

  if (!recipeId || loaded?.recipeId !== recipeId || subRecipesToAsk(loaded.sections, null).length === 0) return null;
  return (
    <div className="space-y-3 rounded-xl border border-zinc-200 dark:border-zinc-700 p-3">
      <div>
        <p className="text-sm font-bold text-zinc-800 dark:text-zinc-100">{t('subRecipes.question')}</p>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('subRecipes.menuHint')}</p>
      </div>
      <SubRecipeChoice sections={loaded.sections} ready={ready} onChange={onChange} />
    </div>
  );
}
