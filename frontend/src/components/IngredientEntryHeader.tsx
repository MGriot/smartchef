import { useTranslation } from 'react-i18next';

type EntryType = 'ingredient' | 'recipe';

interface IngredientEntryHeaderProps {
  type: EntryType;
  onType: (type: EntryType) => void;
  optional: boolean;
  onToggleOptional: () => void;
  onCollapse: () => void;
  onRemove: () => void;
}

const ICON: Record<EntryType, string> = { ingredient: 'restaurant', recipe: 'menu_book' };

/**
 * The top row of an expanded ingredient card in the recipe editor, shared by
 * the create page and the recipe page's edit mode.
 *
 * Left: what the row is (a segmented ingredient / recipe switch) and whether
 * it is optional (a checkbox chip). Right: the row's own actions, icon-only
 * like the step card's — collapse, then delete. The collapse button used to
 * sit inside the left grid as an unlabeled pill, where it read as a fourth
 * kind of setting rather than as "fold this card".
 *
 * `is_optional` needs this control: "optional ingredients never count
 * against a recipe" is the rule the pantry's "what can I cook" rests on.
 */
export default function IngredientEntryHeader({ type, onType, optional, onToggleOptional, onCollapse, onRemove }: IngredientEntryHeaderProps) {
  const { t } = useTranslation();
  const label: Record<EntryType, string> = {
    ingredient: t('recipeDetail.entryTypeIngredient'),
    recipe: t('recipeDetail.entryTypeRecipe'),
  };
  return (
    <div className="flex flex-wrap items-center gap-2 mb-3">
      <div role="radiogroup" className="inline-flex p-0.5 rounded-lg bg-zinc-100 dark:bg-zinc-800">
        {(['ingredient', 'recipe'] as const).map((value) => {
          const on = type === value;
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onType(value)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-bold whitespace-nowrap transition-colors ${
                on ? 'bg-white dark:bg-zinc-950 text-primary shadow-sm' : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200'
              }`}
            >
              <span className="material-symbols-outlined text-[16px]">{ICON[value]}</span>
              {label[value]}
            </button>
          );
        })}
      </div>
      <button
        type="button"
        onClick={onToggleOptional}
        aria-pressed={optional}
        title={t('recipeDetail.optionalHint')}
        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold whitespace-nowrap transition-colors ${
          optional
            ? 'border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400'
            : 'border-zinc-200 dark:border-zinc-700 text-zinc-500 dark:text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200'
        }`}
      >
        <span className="material-symbols-outlined text-[16px]">{optional ? 'check_box' : 'check_box_outline_blank'}</span>
        {t('recipeDetail.optional')}
      </button>
      <div className="flex items-center gap-1 ml-auto">
        <button
          type="button"
          onClick={onCollapse}
          title={t('recipeDetail.collapseRow')}
          aria-label={t('recipeDetail.collapseRow')}
          className="w-9 h-9 rounded-full text-zinc-400 dark:text-zinc-500 flex items-center justify-center transition-colors hover:bg-zinc-100 dark:hover:bg-zinc-800 hover:text-zinc-700 dark:hover:text-zinc-200"
        >
          <span className="material-symbols-outlined text-[20px]">expand_less</span>
        </button>
        <button
          type="button"
          onClick={onRemove}
          title={t('common.delete')}
          aria-label={t('common.delete')}
          className="w-9 h-9 rounded-full text-zinc-400 dark:text-zinc-500 flex items-center justify-center transition-colors hover:bg-red-50 dark:hover:bg-red-950/40 hover:text-red-500"
        >
          <span className="material-symbols-outlined text-[20px]">delete</span>
        </button>
      </div>
    </div>
  );
}
