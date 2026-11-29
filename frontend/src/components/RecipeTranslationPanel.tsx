import type React from 'react';
import { useTranslation } from 'react-i18next';
import AutoTextarea from './AutoTextarea';
import MarkdownHint from './MarkdownHint';
import RenderStepText, { type StepTextIngredientCtx, type StepTextTechniqueCtx, type StepTextToolCtx } from './RenderStepText';
import { entryFor, groupStartsAt, withField, withGroupName, type TrField, type TranslatableDraft } from '../lib/recipeTranslationDraft';

type Draft = TranslatableDraft & {
  ingredients?: Array<NonNullable<TranslatableDraft['ingredients']>[number] & { ingredientName?: string | null; subRecipeTitle?: string | null }>;
};

const INPUT = 'w-full border-none bg-zinc-50 dark:bg-zinc-800/60 rounded-xl p-3 text-sm resize-none focus:ring-2 focus:ring-primary/20';

const rowLabel = (row: object) => {
  const r = row as { ingredientName?: string | null; subRecipeTitle?: string | null };
  return r.ingredientName || r.subRecipeTitle || '';
};

/** One translatable field: its label, the original above, the translation
 *  below. At module level so typing doesn't remount (and blur) the input. */
function Field({ label, original, value, onValue, placeholder, multiline = true, preview, markdown = false }: {
  label: string; original: string | null | undefined; value: string | undefined; onValue: (v: string) => void;
  placeholder: string; multiline?: boolean; preview?: React.ReactNode; markdown?: boolean;
}) {
  const { t } = useTranslation();
  const missing = !!original?.trim() && !value?.trim();
  return (
    <label className="block">
      <span className="mb-1 flex items-center gap-2 text-[11px] font-black uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
        {label}
        {missing && (
          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[9px] text-amber-800 dark:bg-amber-900/50 dark:text-amber-200">{t('recipeDetail.editLang.missing')}</span>
        )}
      </span>
      {original?.trim() && (
        <span className="mb-1.5 block rounded-lg border-l-2 border-zinc-200 dark:border-zinc-700 pl-3 text-xs italic text-zinc-400 dark:text-zinc-500">
          {preview ?? original}
        </span>
      )}
      {multiline ? (
        <AutoTextarea value={value ?? ''} onChange={(e) => onValue(e.target.value)} className={`${INPUT} min-h-[70px] max-h-[50vh] overflow-y-auto`} placeholder={placeholder} />
      ) : (
        <input type="text" value={value ?? ''} onChange={(e) => onValue(e.target.value)} className={INPUT} placeholder={placeholder} />
      )}
      {markdown && <MarkdownHint />}
    </label>
  );
}

/**
 * The editor in translation mode: every translatable field of the recipe,
 * each with the original above it, for ONE language. Amounts, units, tools
 * and times have no translation and aren't editable here — they are the same in
 * every language and stay editable in the original.
 */
export default function RecipeTranslationPanel<T extends Draft>({
  draft, lang, langLabel, onChange, ingredientNames, stepIngredients, stepTools, stepTechniques,
}: {
  draft: T;
  lang: string;
  langLabel: string;
  onChange: (next: T) => void;
  /** Per ingredient row, by index: its name in the original and in `lang`
   *  (from the shared library, so shown read-only), and its amount.
   *  `translatable` is false for a sub-recipe row, which has no library
   *  entry to carry a translated name. */
  ingredientNames: Array<{ original: string; translated: string | null; amount: string; translatable: boolean }>;
  stepIngredients: StepTextIngredientCtx[];
  stepTools: StepTextToolCtx[];
  stepTechniques: StepTextTechniqueCtx[];
}) {
  const { t } = useTranslation();
  const card = 'bg-white dark:bg-zinc-900 rounded-3xl p-6 sm:p-8 shadow-[0_2px_12px_rgba(0,0,0,0.04)] space-y-6';
  const setRecipe = (field: TrField, v: string) => onChange(withField(draft, lang, field, v));
  const setStep = (n: number, field: TrField, v: string) =>
    onChange({ ...draft, steps: (draft.steps ?? []).map((s, i) => (i === n ? withField(s, lang, field, v) : s)) });
  const setIngredient = (n: number, v: string, field: TrField = 'notes') =>
    onChange({ ...draft, ingredients: (draft.ingredients ?? []).map((row, i) => (i === n ? withField(row, lang, field, v) : row)) });
  const setGroup = (original: string, v: string) =>
    onChange({ ...draft, ingredients: withGroupName(draft.ingredients ?? [], lang, original, v.replace(/\n/g, ' ')) });

  const recipeTr = entryFor(draft, lang);
  const ingredientRows = draft.ingredients ?? [];

  return (
    <main className="max-w-4xl mx-auto px-6 py-8 space-y-8">
      <p className="text-sm text-zinc-500 dark:text-zinc-400">{t('recipeDetail.editLang.panelHint', { lang: langLabel })}</p>

      <section className={card}>
        <Field placeholder={langLabel} label={t('recipeDetail.recipeTitle')} original={draft.title} value={recipeTr?.title} onValue={(v) => setRecipe('title', v.replace(/\n/g, ' '))} multiline={false} />
        <Field placeholder={langLabel} label={t('recipeDetail.description')} original={draft.description} value={recipeTr?.description} onValue={(v) => setRecipe('description', v)} markdown />
        {(draft.storage_instructions?.trim() || recipeTr?.storageInstructions) && (
          <Field placeholder={langLabel} label={t('recipeDetail.storageInstructions')} original={draft.storage_instructions} value={recipeTr?.storageInstructions} onValue={(v) => setRecipe('storageInstructions', v)} markdown />
        )}
        {(draft.tips?.trim() || recipeTr?.tips) && (
          <Field placeholder={langLabel} label={t('recipeDetail.tips')} original={draft.tips} value={recipeTr?.tips} onValue={(v) => setRecipe('tips', v)} markdown />
        )}
      </section>

      {ingredientRows.length > 0 && (
        <section className={card}>
          <div className="space-y-1">
            <h3 className="font-headline font-bold text-lg">{t('recipeDetail.editLang.ingredients')}</h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('recipeDetail.editLang.ingredientNamesHint')}</p>
          </div>
          {ingredientRows.map((row, n) => {
            const name = ingredientNames[n];
            const original = name?.original || rowLabel(row) || `#${n + 1}`;
            const translated = name?.translated;
            const hasNotes = !!(row.notes?.trim() || entryFor(row, lang)?.notes);
            const groupName = row.groupName?.trim();
            return (
              <div key={n} className="space-y-3 border-t border-zinc-100 dark:border-zinc-800 pt-4">
                {groupName && groupStartsAt(ingredientRows, n) && (
                  <Field
                    placeholder={langLabel}
                    label={t('recipeDetail.editLang.groupName')}
                    original={groupName}
                    value={entryFor(row, lang)?.groupName}
                    onValue={(v) => setGroup(groupName, v)}
                    multiline={false}
                  />
                )}
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  {name?.amount && <span className="text-xs font-semibold tabular-nums text-zinc-500 dark:text-zinc-400">{name.amount}</span>}
                  <span className="font-semibold text-sm break-words">{translated || original}</span>
                  {!translated && name?.translatable && (
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[9px] font-black uppercase tracking-wider text-amber-800 dark:bg-amber-900/50 dark:text-amber-200">{t('recipeDetail.editLang.missing')}</span>
                  )}
                  {translated && translated !== original && (
                    <span className="text-xs italic text-zinc-400 dark:text-zinc-500 break-words">{original}</span>
                  )}
                </div>
                {(row.quantityText?.trim() || entryFor(row, lang)?.quantityText) && (
                  <Field
                    placeholder={langLabel}
                    label={t('recipeDetail.editLang.quantityText')}
                    original={row.quantityText}
                    value={entryFor(row, lang)?.quantityText}
                    onValue={(v) => setIngredient(n, v, 'quantityText')}
                    multiline={false}
                  />
                )}
                {hasNotes && (
                  <Field
                    placeholder={langLabel}
                    label={t('recipeDetail.editLang.ingredientNotes')}
                    original={row.notes}
                    value={entryFor(row, lang)?.notes}
                    onValue={(v) => setIngredient(n, v)}
                    multiline={false}
                  />
                )}
              </div>
            );
          })}
        </section>
      )}

      {(draft.steps ?? []).length > 0 && (
        <section className={card}>
          <h3 className="font-headline font-bold text-lg">{t('recipeDetail.steps')}</h3>
          {(draft.steps ?? []).map((step, n) => {
            const tr = entryFor(step, lang);
            return (
              <div key={n} className="space-y-3 border-t border-zinc-100 dark:border-zinc-800 pt-5 first:border-0 first:pt-0">
                <p className="text-xs font-black text-primary">{t('recipeDetail.stepNumber', { number: n + 1 })}</p>
                {(step.title?.trim() || tr?.title) && (
                  <Field placeholder={langLabel} label={t('common.title')} original={step.title} value={tr?.title} onValue={(v) => setStep(n, 'title', v)} multiline={false} />
                )}
                <Field
                  placeholder={langLabel}
                  label={t('recipeDetail.editLang.stepText')}
                  original={step.description}
                  preview={<RenderStepText text={step.description ?? ''} ingredients={stepIngredients} tools={stepTools} techniques={stepTechniques} />}
                  value={tr?.description}
                  onValue={(v) => setStep(n, 'description', v)}
                  markdown
                />
                {step.description?.includes('{{') && !tr?.description && (
                  <button type="button" onClick={() => setStep(n, 'description', step.description ?? '')} className="text-[11px] font-bold text-primary hover:underline">
                    {t('recipeDetail.editLang.copyOriginal')}
                  </button>
                )}
                {(step.notes?.trim() || tr?.notes) && (
                  <Field placeholder={langLabel} label={t('recipeDetail.chefsNote')} original={step.notes} value={tr?.notes} onValue={(v) => setStep(n, 'notes', v)} />
                )}
              </div>
            );
          })}
        </section>
      )}
    </main>
  );
}
