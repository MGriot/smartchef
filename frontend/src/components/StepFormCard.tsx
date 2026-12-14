import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import StepEditor, { type StepIngredientAmount } from './StepEditor';
import ImageUrlInput from './ImageUrlInput';
import AutoTextarea from './AutoTextarea';
import QuantityInput from './QuantityInput';
import RenderFaIcon from './RenderFaIcon';
import TranslationsEditor, { type TranslationEntry } from './TranslationsEditor';
import { formatQuantityWithUnit } from '../lib/ingredientAmount';
import { ingredientLabel } from '../lib/ingredientDisplay';
import { STEP_REF_RE, remainingBeforeStep, type StepLike } from '../lib/stepRefs';

export interface StepFormIngredientRef {
  ingredientSortOrder: number;
  amountMode?: 'fraction' | 'absolute';
  portion: number;
  quantity?: number | null;
  unitId?: string | null;
  unitSymbol?: string | null;
}

export interface StepFormStep {
  title: string | null;
  description: string;
  durationMin: number | null;
  toolIds: string[];
  techniqueIds: string[];
  notes: string | null;
  imageUrl: string | null;
  stepIngredients: StepFormIngredientRef[];
  translations?: TranslationEntry[];
}

interface IngredientOption {
  sortOrder: number;
  ingredientName: string;
  subRecipeTitle?: string | null;
  quantity: number | null;
  unitId?: string | null;
  unitSymbol?: string | null;
  aliases?: string[];
}

interface NamedOption {
  id: string;
  name: string;
  icon?: string | null;
  aliases?: string[];
}

type Section = 'ingredients' | 'tools' | 'techniques' | 'photo' | 'notes' | 'translations';

interface StepFormCardProps {
  step: StepFormStep;
  index: number;
  /** The recipe's ingredient rows, with their "show as" aliases. */
  ingredients: IngredientOption[];
  /** The tools already on the recipe — what the per-step toggles offer. */
  recipeTools: NamedOption[];
  /** The whole tool library, for inline references. */
  toolLibrary: NamedOption[];
  techniques: NamedOption[];
  units: Array<{ id: string; symbol: string }>;
  allSteps: StepLike[];
  onChange: (field: keyof StepFormStep, value: unknown) => void;
  onToggleIngredient: (sortOrder: number) => void;
  onIngredientMode: (sortOrder: number, mode: 'fraction' | 'absolute') => void;
  onIngredientPortion: (sortOrder: number, portion: number) => void;
  onIngredientAmount: (sortOrder: number, field: 'quantity' | 'unitId' | 'unitSymbol', value: unknown) => void;
  onSetIngredient: (sortOrder: number, amount: StepIngredientAmount) => void;
  onInsertTool: (toolId: string) => void;
  /** Creates a technique in the library; resolves to its id, or null on failure. */
  onCreateTechnique: (name: string) => Promise<string | null>;
  onCollapse: () => void;
  onRemove: () => void;
  /** Labels for the per-step translations editor; omitted where the page
   *  translates steps elsewhere (the recipe page's language bar). */
  translationLabels?: { title: string; description: string };
}

const amountText = (qty: number, unitSymbol?: string | null) => formatQuantityWithUnit(qty, unitSymbol);

const NEW_TECHNIQUE = '__new__';

/** The technique ids a step's text references with {{tech:id}}. */
function techniqueIdsInText(text: string | null | undefined): Set<string> {
  const ids = new Set<string>();
  for (const m of String(text ?? '').matchAll(new RegExp(STEP_REF_RE.source, 'g'))) {
    if (m[1] === 'tech') ids.add(m[2].trim());
  }
  return ids;
}

const sectionLabel = 'block text-[10px] uppercase font-bold text-zinc-400 dark:text-zinc-500 mb-1';
const toggleClass = (on: boolean) =>
  `flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border transition-all ${
    on ? 'bg-primary text-white border-primary' : 'bg-white dark:bg-zinc-900 text-zinc-400 dark:text-zinc-500 border-zinc-100 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-600'
  }`;

/**
 * The body of one step in the recipe editor, shared by the create page and
 * the recipe page's edit mode (they used to carry two drifting copies).
 *
 * Only what the step uses is on screen: the text, plus each optional part —
 * ingredients, tools, techniques, photo, chef's note, translations — once it
 * has content or the user asks for it from the "+" row at the bottom. The
 * ingredient list shows this step's ingredients only; the rest of the
 * recipe's are reached through the text toolbar or the "add without naming
 * it" picker, instead of a full list of every ingredient under every step.
 */
export default function StepFormCard({
  step, index, ingredients, recipeTools, toolLibrary, techniques, units, allSteps,
  onChange, onToggleIngredient, onIngredientMode, onIngredientPortion, onIngredientAmount,
  onSetIngredient, onInsertTool, onCreateTechnique, onCollapse, onRemove, translationLabels,
}: StepFormCardProps) {
  const { t } = useTranslation();
  const [opened, setOpened] = useState<Set<Section>>(new Set());
  const [justOpened, setJustOpened] = useState<Section | null>(null);
  const [newTechnique, setNewTechnique] = useState('');
  const [addingTechnique, setAddingTechnique] = useState(false);

  const used = step.stepIngredients || [];
  const textTechniqueIds = techniqueIdsInText(step.description);
  const filled: Record<Section, boolean> = {
    ingredients: used.length > 0,
    tools: (step.toolIds || []).length > 0,
    techniques: (step.techniqueIds || []).length > 0 || textTechniqueIds.size > 0,
    photo: !!step.imageUrl,
    notes: !!step.notes?.trim(),
    translations: (step.translations || []).length > 0,
  };
  const available: Record<Section, boolean> = {
    ingredients: ingredients.length > 0,
    tools: recipeTools.length > 0,
    techniques: true,
    photo: true,
    notes: true,
    translations: !!translationLabels,
  };
  const visible = (s: Section) => available[s] && (filled[s] || opened.has(s));
  const open = (s: Section) => {
    setOpened(prev => new Set(prev).add(s));
    setJustOpened(s);
  };

  const sectionNames: Record<Section, string> = {
    ingredients: t('editors.stepIngredients'),
    tools: t('editors.stepTools'),
    techniques: t('editors.stepTechniques'),
    photo: t('editors.stepPhoto'),
    notes: t('editors.stepNote'),
    translations: t('editors.stepTranslations'),
  };
  const sectionIcons: Record<Section, string> = {
    ingredients: 'restaurant',
    tools: 'construction',
    techniques: 'whatshot',
    photo: 'image',
    notes: 'edit_note',
    translations: 'translate',
  };
  const order: Section[] = ['ingredients', 'tools', 'techniques', 'photo', 'notes', 'translations'];
  const hidden = order.filter(s => available[s] && !visible(s));

  const remaining = (ing: IngredientOption) =>
    remainingBeforeStep(allSteps, index, { sortOrder: ing.sortOrder, quantity: ing.quantity, unitSymbol: ing.unitSymbol });

  const createTechnique = async () => {
    const name = newTechnique.trim();
    if (!name) return;
    const id = await onCreateTechnique(name);
    if (!id) return;
    setNewTechnique('');
    setAddingTechnique(false);
    onChange('techniqueIds', [...(step.techniqueIds || []), id]);
  };

  const toggleId = (field: 'toolIds' | 'techniqueIds', id: string) => {
    const current = step[field] || [];
    onChange(field, current.includes(id) ? current.filter(x => x !== id) : [...current, id]);
  };

  const unusedIngredients = ingredients.filter(ing => !used.some(u => u.ingredientSortOrder === ing.sortOrder));

  // Like the ingredients: only the techniques this step uses are listed —
  // the ones its text names and the ones picked without naming them — and
  // the rest of the library waits in the picker below.
  const shownTechniqueIds = new Set([...textTechniqueIds, ...(step.techniqueIds || [])]);
  const shownTechniques = techniques.filter(tech => shownTechniqueIds.has(tech.id));
  const unusedTechniques = techniques.filter(tech => !shownTechniqueIds.has(tech.id));

  return (
    <>
      <div className="flex items-center gap-1.5 sm:gap-2 mb-3">
        <span className="w-8 h-8 shrink-0 rounded-lg bg-primary/10 text-primary flex items-center justify-center font-bold text-sm">{index + 1}</span>
        <input
          type="text" value={step.title || ''}
          onChange={e => onChange('title', e.target.value)}
          className="flex-1 min-w-0 w-full border-none bg-transparent font-headline font-bold text-base sm:text-lg p-0 focus:ring-0 text-ellipsis"
          placeholder={t('recipeDetail.stepTitleOptional')}
        />
        <label
          title={t('editors.stepDuration')}
          className="shrink-0 flex items-center gap-1 rounded-lg bg-white dark:bg-zinc-900 px-1.5 sm:px-2 py-1 focus-within:ring-2 focus-within:ring-primary/20"
        >
          <span className="material-symbols-outlined text-[16px] text-zinc-400 dark:text-zinc-500">timer</span>
          <input
            type="number" min={0} inputMode="numeric"
            value={step.durationMin || ''}
            onChange={e => onChange('durationMin', e.target.value ? parseInt(e.target.value) : null)}
            aria-label={t('editors.stepDuration')}
            placeholder="–"
            className="w-7 sm:w-10 border-none bg-transparent p-0 text-sm text-right tabular-nums focus:ring-0 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
          <span className="hidden sm:inline text-xs text-zinc-400 dark:text-zinc-500">{t('recipeDetail.min')}</span>
        </label>
        <button
          type="button"
          onClick={onCollapse}
          title={t('recipeDetail.collapseRow')}
          className="w-7 h-7 sm:w-8 sm:h-8 shrink-0 rounded-full text-zinc-400 dark:text-zinc-500 flex items-center justify-center sm:opacity-0 sm:group-hover:opacity-100 transition-opacity hover:text-zinc-700 dark:hover:text-zinc-200"
        >
          <span className="material-symbols-outlined text-sm">unfold_less</span>
        </button>
        <button
          type="button"
          onClick={onRemove}
          title={t('common.delete')}
          className="w-7 h-7 sm:w-8 sm:h-8 shrink-0 rounded-full bg-red-50 dark:bg-red-950/40 text-red-400 flex items-center justify-center sm:opacity-0 sm:group-hover:opacity-100 transition-opacity hover:bg-red-100"
        >
          <span className="material-symbols-outlined text-sm">delete</span>
        </button>
      </div>

      <StepEditor
        description={step.description}
        onChangeDescription={text => onChange('description', text)}
        ingredients={ingredients}
        tools={toolLibrary}
        units={units}
        techniques={techniques}
        stepIngredients={used}
        allSteps={allSteps}
        stepIndex={index}
        onInsertIngredient={onSetIngredient}
        onInsertTool={onInsertTool}
      />

      {visible('ingredients') && (
        <div className="mt-4">
          <span className={sectionLabel}>{sectionNames.ingredients}</span>
          <div className="space-y-1.5">
            {used.map(ref => {
              const ing = ingredients.find(i => i.sortOrder === ref.ingredientSortOrder);
              if (!ing) return null;
              const left = remaining(ing);
              const mode = ref.amountMode || 'fraction';
              return (
                <div key={ref.ingredientSortOrder} className="px-3 py-1.5 rounded-lg border bg-primary/5 border-primary/20">
                  <div className="flex items-start gap-2">
                    <span className="flex-1 min-w-0 break-words text-xs font-bold text-primary">
                      {ingredientLabel(ing) || t('recipeDetail.unnamedIngredient')}
                      {ing.quantity ? (
                        <span className="font-semibold text-zinc-400 dark:text-zinc-500"> · {amountText(ing.quantity, ing.unitSymbol)} {t('recipeDetail.totalLower')}</span>
                      ) : null}
                      {left !== null && ing.quantity != null && left < ing.quantity && (
                        <span className="ml-1 font-bold text-amber-600 dark:text-amber-500">
                          {t('recipeDetail.remainingHere', { amount: amountText(left, ing.unitSymbol) })}
                        </span>
                      )}
                    </span>
                    <button
                      type="button"
                      onClick={() => onToggleIngredient(ref.ingredientSortOrder)}
                      title={t('editors.removeFromStep')}
                      className="shrink-0 -mr-1 w-6 h-6 rounded-full flex items-center justify-center text-zinc-400 dark:text-zinc-500 hover:text-red-500"
                    >
                      <span className="material-symbols-outlined text-[16px]">close</span>
                    </button>
                  </div>
                  <div className="flex items-center gap-2 min-w-0 mt-1">
                    <div className="flex bg-white dark:bg-zinc-900 rounded-lg p-0.5 border border-zinc-100 dark:border-zinc-800 shrink-0">
                      <button
                        type="button"
                        onClick={() => onIngredientMode(ref.ingredientSortOrder, 'fraction')}
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold transition-colors ${mode === 'fraction' ? 'bg-primary text-white' : 'text-zinc-400 dark:text-zinc-500'}`}
                      >%</button>
                      <button
                        type="button"
                        onClick={() => onIngredientMode(ref.ingredientSortOrder, 'absolute')}
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold transition-colors ${mode === 'absolute' ? 'bg-primary text-white' : 'text-zinc-400 dark:text-zinc-500'}`}
                      >{t('recipeDetail.amt')}</button>
                    </div>
                    {mode === 'fraction' ? (
                      <>
                        <input
                          type="range" min="0.05" max="1" step="0.05"
                          value={ref.portion}
                          onChange={e => onIngredientPortion(ref.ingredientSortOrder, parseFloat(e.target.value))}
                          className="flex-1 min-w-0 accent-primary"
                        />
                        <span className="text-[10px] font-bold text-zinc-500 dark:text-zinc-400 w-10 text-right shrink-0">{Math.round(ref.portion * 100)}%</span>
                      </>
                    ) : (
                      <>
                        <QuantityInput
                          value={ref.quantity ?? null} unitSymbol={ref.unitSymbol || ing.unitSymbol}
                          onChange={v => onIngredientAmount(ref.ingredientSortOrder, 'quantity', v)}
                          className="flex-1 min-w-0 max-w-[6rem] border-none bg-white dark:bg-zinc-900 rounded px-2 py-1 text-xs focus:ring-2 focus:ring-primary/20"
                        />
                        <select
                          value={ref.unitId || ''}
                          onChange={e => {
                            const sym = units.find(u => u.id === e.target.value)?.symbol || '';
                            onIngredientAmount(ref.ingredientSortOrder, 'unitId', e.target.value || null);
                            onIngredientAmount(ref.ingredientSortOrder, 'unitSymbol', sym);
                          }}
                          className="w-16 border-none bg-white dark:bg-zinc-900 rounded px-1 py-1 text-[10px] focus:ring-2 focus:ring-primary/20"
                        >
                          <option value="">{t('recipeDetail.unitEllipsis')}</option>
                          {units.map(u => <option key={u.id} value={u.id}>{u.symbol}</option>)}
                        </select>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
            {unusedIngredients.length > 0 && (
              <select
                value=""
                onChange={e => { if (e.target.value) onToggleIngredient(parseInt(e.target.value, 10)); }}
                className="w-full border border-dashed border-zinc-200 dark:border-zinc-700 bg-transparent rounded-lg px-3 py-1.5 text-xs font-bold text-zinc-400 dark:text-zinc-500 focus:ring-2 focus:ring-primary/20"
              >
                <option value="">{t('editors.addUncitedIngredient')}</option>
                {unusedIngredients.map(ing => (
                  <option key={ing.sortOrder} value={ing.sortOrder}>
                    {ingredientLabel(ing) || t('recipeDetail.unnamedIngredient')}
                    {ing.quantity ? ` (${amountText(ing.quantity, ing.unitSymbol)})` : ''}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
      )}

      {visible('tools') && (
        <div className="mt-4">
          <span className={sectionLabel}>{sectionNames.tools}</span>
          <div className="flex flex-wrap gap-1.5">
            {recipeTools.map(tool => (
              <button key={tool.id} type="button" onClick={() => toggleId('toolIds', tool.id)} className={toggleClass((step.toolIds || []).includes(tool.id))}>
                <RenderFaIcon name={tool.icon || 'TbToolsKitchen'} className="text-base" />
                <span className="text-[11px] font-bold">{tool.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {visible('techniques') && (
        <div className="mt-4">
          <span className={sectionLabel}>{sectionNames.techniques}</span>
          <div className="space-y-1.5">
            {shownTechniques.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {shownTechniques.map(tech => {
                  const inText = textTechniqueIds.has(tech.id);
                  return (
                    <span
                      key={tech.id}
                      title={inText ? t('editors.inTextHint') : undefined}
                      className="flex items-center gap-1.5 pl-2.5 pr-1 py-1 rounded-lg border bg-technique/5 border-technique/20 text-technique"
                    >
                      <RenderFaIcon name={tech.icon || 'TbFlame'} className="text-base" />
                      <span className="text-xs font-bold">{tech.name}</span>
                      {inText ? (
                        <span className="pr-1.5 text-[9px] font-bold uppercase tracking-wider opacity-60">{t('editors.inText')}</span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => toggleId('techniqueIds', tech.id)}
                          title={t('editors.removeFromStep')}
                          className="w-5 h-5 rounded-full flex items-center justify-center text-zinc-400 dark:text-zinc-500 hover:text-red-500"
                        >
                          <span className="material-symbols-outlined text-[14px]">close</span>
                        </button>
                      )}
                    </span>
                  );
                })}
              </div>
            )}
            {addingTechnique ? (
              <div className="flex gap-2">
                <input
                  type="text"
                  autoFocus
                  value={newTechnique}
                  onChange={e => setNewTechnique(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') { e.preventDefault(); void createTechnique(); }
                    if (e.key === 'Escape') { setAddingTechnique(false); setNewTechnique(''); }
                  }}
                  placeholder={t('recipeDetail.newTechniquePlaceholder')}
                  className="flex-1 min-w-0 border-none bg-white dark:bg-zinc-900 rounded-lg px-3 py-1.5 text-xs focus:ring-2 focus:ring-technique/30"
                />
                <button
                  type="button"
                  onClick={() => void createTechnique()}
                  disabled={!newTechnique.trim()}
                  className="shrink-0 whitespace-nowrap px-3 py-1.5 rounded-lg bg-technique text-white text-[11px] font-bold disabled:opacity-50"
                >
                  {t('recipeDetail.addTechnique')}
                </button>
                <button
                  type="button"
                  onClick={() => { setAddingTechnique(false); setNewTechnique(''); }}
                  title={t('common.cancel')}
                  className="shrink-0 w-8 rounded-lg flex items-center justify-center text-zinc-400 dark:text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-200"
                >
                  <span className="material-symbols-outlined text-[16px]">close</span>
                </button>
              </div>
            ) : (
              <select
                value=""
                onChange={e => {
                  const id = e.target.value;
                  if (id === NEW_TECHNIQUE) setAddingTechnique(true);
                  else if (id) toggleId('techniqueIds', id);
                }}
                className="w-full border border-dashed border-zinc-200 dark:border-zinc-700 bg-transparent rounded-lg px-3 py-1.5 text-xs font-bold text-zinc-400 dark:text-zinc-500 focus:ring-2 focus:ring-technique/30"
              >
                <option value="">{t('editors.addUncitedTechnique')}</option>
                {unusedTechniques.map(tech => <option key={tech.id} value={tech.id}>{tech.name}</option>)}
                <option value={NEW_TECHNIQUE}>+ {t('editors.newTechniqueOption')}</option>
              </select>
            )}
          </div>
        </div>
      )}

      {visible('photo') && (
        <div className="mt-4">
          <span className={sectionLabel}>{sectionNames.photo}</span>
          <ImageUrlInput
            value={step.imageUrl || ''}
            onChange={url => onChange('imageUrl', url || null)}
            className="flex-1 min-w-0 border-none bg-white dark:bg-zinc-900 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-primary/20"
          />
        </div>
      )}

      {visible('notes') && (
        <AutoTextarea
          value={step.notes || ''}
          autoFocus={justOpened === 'notes'}
          onChange={e => onChange('notes', e.target.value)}
          className="w-full mt-4 border border-dashed border-primary/20 bg-primary/5 rounded-xl p-3 text-xs italic resize-none focus:ring-2 focus:ring-primary/20 min-h-[60px] max-h-[40vh] overflow-y-auto"
          placeholder={t('recipeDetail.chefsNoteStepPlaceholder')}
        />
      )}

      {visible('translations') && translationLabels && (
        <div className="mt-4">
          <span className={sectionLabel}>{sectionNames.translations}</span>
          <TranslationsEditor
            translations={step.translations || []}
            onChange={translations => onChange('translations', translations)}
            titleLabel={translationLabels.title}
            descriptionLabel={translationLabels.description}
            compact
          />
        </div>
      )}

      {hidden.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mt-3">
          {hidden.map(s => (
            <button
              key={s}
              type="button"
              onClick={() => open(s)}
              className="flex items-center gap-1 px-2.5 py-1 rounded-full border border-dashed border-zinc-200 dark:border-zinc-700 text-[11px] font-bold text-zinc-400 dark:text-zinc-500 hover:text-primary hover:border-primary/40 transition-colors"
            >
              <span className="material-symbols-outlined text-[14px]">add</span>
              <span className="material-symbols-outlined text-[14px]">{sectionIcons[s]}</span>
              {sectionNames[s]}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
