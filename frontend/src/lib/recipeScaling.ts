// ════════════════════════════════════════════════════════════════════════
// SmartChef — Scaling a recipe's amounts to the reader's servings
//
// What used to be a set of closures inside RecipeDetail, lifted out so the
// printed report (pages/RecipeReport.tsx, lib/recipeReport.ts) says exactly
// what the screen says: the same scaling, the same metric/imperial
// restatement, the same per-step amounts for inline {{ing:N}} references,
// the same "how much is left" arithmetic. Two copies of this would drift,
// and a printed recipe whose numbers disagree with the screen is worse than
// no printout.
//
// Pure — no React, no i18n. The input types are structural so RecipeDetail's
// own interfaces fit without being moved.
// ════════════════════════════════════════════════════════════════════════

import { remainingBeforeStep, stepIngredientConsumption } from './stepRefs';
import { convert, isWeighed, lookupUnit, toGrams, toSystem, roundForDisplay, type ConvertedQuantity, type MeasurementSystem } from './unitConvert';
import { formatQuantity, isNoAmountUnit } from './ingredientAmount';

/** Imports often keep the amount as written ("8", "½", "1/4 tazza") next to
 *  the number parsed from it. Printed after that number it read "8 8", so
 *  the written amount is dropped and only the words after it are kept. */
const LEADING_AMOUNT_RE = /^[\d\s.,/½¼¾⅓⅔⅛⅜⅝⅞⅕⅖⅗⅘⅙⅚–-]+/;

/** The words of a text amount that follow its number: "tazza (~60 ml)" of
 *  "1/4 tazza (~60 ml)", "" of "8", the whole text when it has no number. */
export function textAfterAmount(quantityText?: string | null): string {
  return (quantityText ?? '').replace(LEADING_AMOUNT_RE, '').trim();
}

const metricWeight = (grams: number): string =>
  grams >= 1000 ? `${roundForDisplay(grams / 1000)} kg` : `${Math.round(grams) || roundForDisplay(grams)} g`;

/** A converted amount as a kitchen reads it: pounds and ounces rather than
 *  "1.32 lb", ounces to one decimal, and cups to the nearest marked measure
 *  rather than "1.06 cup". Metric amounts come rounded already. */
export function kitchenAmount({ value, symbol }: ConvertedQuantity): string {
  if (symbol === 'oz' || symbol === 'lb') {
    const ounces = convert(value, symbol, 'oz')!;
    if (ounces >= 15.95) {
      const whole = Math.round(ounces);
      const rest = whole % 16;
      return `${Math.floor(whole / 16)} lb${rest ? ` ${rest} oz` : ''}`;
    }
    return `${ounces >= 0.1 ? Math.round(ounces * 10) / 10 : value} oz`;
  }
  if (symbol === 'fl oz') return `${value >= 0.1 ? Math.round(value * 10) / 10 : value} fl oz`;
  if (symbol === 'cup' || symbol === 'pint' || symbol === 'quart') {
    const marks = [0, 1 / 8, 1 / 4, 1 / 3, 3 / 8, 1 / 2, 5 / 8, 2 / 3, 3 / 4, 7 / 8, 1];
    const whole = Math.floor(value);
    const frac = value - whole;
    const nearest = marks.reduce((best, m) => (Math.abs(m - frac) < Math.abs(best - frac) ? m : best));
    return `${formatQuantity(whole + nearest, symbol)} ${symbol}`;
  }
  return `${value} ${symbol}`;
}

export interface ScalerIngredient {
  sortOrder: number;
  ingredientName?: string | null;
  subRecipeTitle?: string | null;
  quantity: number | null;
  quantityText?: string | null;
  unitSymbol?: string | null;
  /** The ingredient's g/ml, when known — see weightHint(). */
  densityGPerMl?: number | null;
}

export interface ScalerStepIngredientRef {
  ingredientSortOrder: number;
  amountMode?: 'fraction' | 'absolute';
  portion: number;
  quantity?: number | null;
  unitSymbol?: string | null;
}

export interface ScalerStep {
  id: string;
  stepNumber: number;
  stepIngredients?: ScalerStepIngredientRef[] | null;
}

/** An ingredient as an inline step reference needs it — see
 *  components/RenderStepText.tsx. */
export interface StepTextIngredient {
  sortOrder: number;
  name: string;
  quantity: string;
  /** What THIS step uses, where the step says. */
  stepQuantity?: string;
}

/** One of a step's linked ingredients, with its share of the total. */
export interface StepIngredientUse {
  sortOrder: number;
  name: string;
  quantity: string;
  unitSymbol: string;
  portionPct: number;
  remainingAfter: string;
  totalUnitSymbol: string;
}

export interface RecipeScalerOptions {
  ingredients: ScalerIngredient[];
  steps: ScalerStep[];
  /** The servings the recipe's amounts are written for. Missing or zero
   *  means "don't scale". */
  baseServings: number | null | undefined;
  /** The servings the reader asked for. */
  servings: number;
  displaySystem: MeasurementSystem;
  /** Name for a step-linked ingredient row that has neither an ingredient
   *  nor a sub-recipe title (t('shopping.ingredientFallback')). */
  fallbackName: string;
}

export function createRecipeScaler(opts: RecipeScalerOptions) {
  const { ingredients, steps, baseServings, servings, displaySystem, fallbackName } = opts;

  const servingsScale = baseServings ? servings / baseServings : 1;

  const scaleNum = (qty: number | null): number | null => {
    if (qty === null) return null;
    return qty * servingsScale;
  };

  /** The form ("1 ½", "250", "2.4") is chosen per unit after scaling, so
   *  a cup that becomes 1.5 cups reads "1 ½" rather than "1.5". */
  const scale = (qty: number | null, unitSymbol?: string | null): string => {
    const v = scaleNum(qty);
    if (v === null) return '';
    return formatQuantity(v, unitSymbol);
  };

  /** Scales to the current portion count AND restates in the chosen system.
   *
   *  toSystem() returns null for anything it must not touch — a countable
   *  unit ("2 pz"), a vague one ("q.b."), a spoon, or a unit already in the
   *  requested system — and the original is rendered unchanged in every one
   *  of those cases. A quantityText with no number ("a pinch") never even
   *  reaches it.
   *
   *  With a density, a metric reader gets "402 g" for "2 cup" of sugar, not
   *  473 ml: cups of anything a scale is used for read as a weight, and
   *  weightHint() then carries the volume. */
  const weighsCups = (unitSymbol?: string | null, density?: number | null): boolean => {
    const unit = lookupUnit(unitSymbol);
    return displaySystem === 'metric' && unit?.dimension === 'volume' && unit.system === 'imperial' && isWeighed(density);
  };

  const formatAmount = (qty: number | null, unitSymbol?: string | null, quantityText?: string | null, densityGPerMl?: number | null): string => {
    if (isNoAmountUnit(unitSymbol)) return unitSymbol!.trim();
    const scaled = scaleNum(qty);
    if (scaled === null) return quantityText || '';
    // No amount is negative. One that reads so came from an import that
    // took a range ("½–1 tbsp") for a minus sign; its size is the best
    // reading of what was meant.
    const v = Math.abs(scaled);
    const words = unitSymbol ? '' : textAfterAmount(quantityText);
    const fallback = `${formatQuantity(v, unitSymbol)}${unitSymbol ? ` ${unitSymbol}` : words ? ` ${words}` : ''}`;
    if (!unitSymbol) return fallback;
    if (weighsCups(unitSymbol, densityGPerMl)) return metricWeight(toGrams(v, unitSymbol, densityGPerMl)!);
    const converted = toSystem(v, unitSymbol, displaySystem);
    return converted ? kitchenAmount(converted) : fallback;
  };

  /** "≈ 120 g" under a volume amount ("1 cup flour") whose ingredient has
   *  a density; null for anything already a weight, countable or of
   *  unknown density. Scaled like the amount it sits under, and given in
   *  ounces when the reader asked for imperial, unless that is under a
   *  quarter of an ounce, which no kitchen scale there shows. Where the
   *  amount itself is already the weight (weighsCups), the volume. */
  const weightHint = (qty: number | null, unitSymbol?: string | null, densityGPerMl?: number | null): string | null => {
    const v = scaleNum(qty);
    if (v === null) return null;
    const grams = toGrams(v, unitSymbol, densityGPerMl);
    if (grams === null || grams <= 0) return null;
    if (weighsCups(unitSymbol, densityGPerMl)) return `≈ ${kitchenAmount(toSystem(v, unitSymbol!, 'metric')!)}`;
    if (displaySystem === 'imperial') {
      return grams < 7 ? null : `≈ ${kitchenAmount(toSystem(grams, 'g', 'imperial')!)}`;
    }
    return `≈ ${metricWeight(grams)}`;
  };

  /** Context for resolving {{ing:N}} inline refs in step text. */
  const stepTextIngredients: StepTextIngredient[] = ingredients.map(ing => ({
    sortOrder: ing.sortOrder,
    name: ing.ingredientName || ing.subRecipeTitle || 'ingredient',
    quantity: ing.quantity !== null ? formatAmount(ing.quantity, ing.unitSymbol, ing.quantityText, ing.densityGPerMl) : '',
  }));

  /** The same context, narrowed to one step: an inline reference inside a
   *  step that says it uses 500 of the 620 g of flour should read "500 g",
   *  not the recipe's total. It used to read the total for every step,
   *  because the only context the renderer ever got was the recipe-wide
   *  one above — the amount picked when the reference was inserted went
   *  into stepIngredients and was then never shown anywhere in the text. */
  const stepTextIngredientsFor = (step: { stepIngredients?: ScalerStepIngredientRef[] | null }): StepTextIngredient[] => {
    const refs = step.stepIngredients || [];
    if (refs.length === 0) return stepTextIngredients;
    return stepTextIngredients.map(ctx => {
      const ref = refs.find(r => r.ingredientSortOrder === ctx.sortOrder);
      if (!ref) return ctx;
      const ing = ingredients.find(i => i.sortOrder === ctx.sortOrder);
      if (!ing) return ctx;
      if (ref.amountMode === 'absolute') {
        return {
          ...ctx,
          stepQuantity: ref.quantity != null
            ? formatAmount(ref.quantity, ref.unitSymbol || ing.unitSymbol, null, ing.densityGPerMl)
            : undefined,
        };
      }
      const consumed = stepIngredientConsumption(ref, { sortOrder: ing.sortOrder, quantity: ing.quantity, unitSymbol: ing.unitSymbol });
      return { ...ctx, stepQuantity: consumed != null ? formatAmount(consumed, ing.unitSymbol, null, ing.densityGPerMl) : undefined };
    });
  };

  /** Steps in the order they are cooked — the order "how much is left by
   *  now" has to be counted in. */
  const sortedSteps = [...steps].sort((a, b) => a.stepNumber - b.stepNumber);

  /** A step's linked ingredients and their portion of the total. */
  const stepIngredientList = (step: ScalerStep): StepIngredientUse[] => {
    if (!step.stepIngredients?.length) return [];
    const stepIndex = Math.max(0, sortedSteps.findIndex(s => s.id === step.id));
    return step.stepIngredients.map(ref => {
      const ing = ingredients.find(i => i.sortOrder === ref.ingredientSortOrder);
      if (!ing) return null;
      const totals = { sortOrder: ing.sortOrder, quantity: ing.quantity, unitSymbol: ing.unitSymbol };
      // What the recipe still has of this ingredient once the steps before
      // this one have taken their share, and what is left after this one
      // does too. A recipe that pours 500 of its 620 g of flour into step 4
      // has 120 g for step 7, and kitchen mode is exactly where being told
      // that (rather than "620 g", the amount in the jar at the start)
      // decides whether the dish works.
      const before = remainingBeforeStep(sortedSteps, stepIndex, totals);
      const used = stepIngredientConsumption(ref, totals);
      const after = before != null && used != null ? Math.max(0, before - used) : null;
      if (ref.amountMode === 'absolute') {
        return {
          sortOrder: ing.sortOrder,
          name: ing.ingredientName || ing.subRecipeTitle || fallbackName,
          quantity: ref.quantity != null ? scale(ref.quantity, ref.unitSymbol || ing.unitSymbol) : '',
          unitSymbol: ref.unitSymbol || ing.unitSymbol || '',
          portionPct: 100,
          remainingAfter: after != null ? scale(after, ing.unitSymbol) : '',
          totalUnitSymbol: ing.unitSymbol || '',
        };
      }
      const portionQty = ing.quantity !== null ? ing.quantity * ref.portion : null;
      return {
        sortOrder: ing.sortOrder,
        name: ing.ingredientName || ing.subRecipeTitle || fallbackName,
        quantity: scale(portionQty, ing.unitSymbol),
        unitSymbol: ing.unitSymbol || '',
        portionPct: Math.round(ref.portion * 100),
        remainingAfter: after != null ? scale(after, ing.unitSymbol) : '',
        totalUnitSymbol: ing.unitSymbol || '',
      };
    }).filter((x): x is StepIngredientUse => x !== null);
  };

  return {
    servingsScale,
    scaleNum,
    scale,
    formatAmount,
    weightHint,
    stepTextIngredients,
    stepTextIngredientsFor,
    sortedSteps,
    stepIngredientList,
  };
}

export type RecipeScaler = ReturnType<typeof createRecipeScaler>;
