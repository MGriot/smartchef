// ════════════════════════════════════════════════════════════════════════
// SmartChef — Keeping step links intact through an AI translation
//
// A step's text carries links as {{ing:<sortOrder>|…}}, {{tool:<uuid>|…}}
// and {{tech:<uuid>|…}} (lib/stepRefs.ts). Handed to a model as they are,
// a UUID is exactly the kind of string a model "tidies" — and a token whose
// id changed no longer points at anything, so the translated step silently
// lost its links.
//
// So the model never sees an id. Each token becomes a numbered stand-in,
// {{1}}, {{2|as=farina;q=200 g}}, numbered per text; the model may move a
// stand-in within the sentence and translate the wording after the "|", and
// unmaskStepRefs() rebuilds the real token from the number. A reply whose
// stand-ins do not come back exactly once each cannot be rebuilt safely:
// the caller then keeps the source text, untranslated but whole.
//
// Mirrored in backend/src/services/llm.parser.ts (maskStepRefs /
// unmaskStepRefs) for server mode; the two share no code.
// ════════════════════════════════════════════════════════════════════════

import { STEP_REF_RE, buildRef, parseRefParams, type StepRefType } from './stepRefs';

export interface MaskedRef {
  type: StepRefType;
  id: string;
  /** The parameter string as the source had it, after the "|". */
  raw: string | undefined;
}

export interface MaskedText {
  masked: string;
  refs: MaskedRef[];
}

/** Replaces every link token with a numbered stand-in, keeping its
 *  parameters (alias, amount, free text) visible for translation. */
export function maskStepRefs(text: string | null | undefined): MaskedText {
  const refs: MaskedRef[] = [];
  if (!text) return { masked: text ?? '', refs };
  const masked = text.replace(new RegExp(STEP_REF_RE.source, 'g'), (_whole, type: string, id: string, raw: string | undefined) => {
    refs.push({ type: type as StepRefType, id: id.trim(), raw });
    return `{{${refs.length}${raw ? `|${raw}` : ''}}}`;
  });
  return { masked, refs };
}

const STAND_IN_RE = /\{\{\s*(\d+)\s*(?:\|([^}]*))?\}\}/g;
const digitsOf = (s: string | undefined) => (s ?? '').match(/\d+(?:[.,]\d+)?/g)?.join('|') ?? '';

/** The real tokens back in place of the stand-ins, or null when the reply
 *  cannot be trusted: a stand-in missing, repeated or unknown, or an id-
 *  bearing token the model wrote itself. */
export function unmaskStepRefs(translated: string, refs: MaskedRef[]): string | null {
  if (new RegExp(STEP_REF_RE.source).test(translated)) return null;
  const seen = new Set<number>();
  let ok = true;
  const out = translated.replace(STAND_IN_RE, (_whole, n: string, raw: string | undefined) => {
    const index = Number(n) - 1;
    const ref = refs[index];
    if (!ref || seen.has(index)) {
      ok = false;
      return '';
    }
    seen.add(index);
    const source = parseRefParams(ref.raw);
    const model = parseRefParams(raw);
    // The alias and free text are words, and get translated. The amount is
    // what scaling multiplies (stepRefs.scaleAmountText), so a translated
    // amount is accepted only when its numbers are the source's numbers.
    const amount = source.amount === undefined
      ? undefined
      : model.amount !== undefined && digitsOf(model.amount) === digitsOf(source.amount) ? model.amount : source.amount;
    return buildRef(ref.type, ref.id, {
      alias: source.alias ? model.alias || source.alias : undefined,
      amount,
      free: source.free ? model.free || source.free : undefined,
    });
  });
  if (!ok || seen.size !== refs.length) return null;
  return out;
}

/** The rule the translation prompt states about stand-ins. Kept beside the
 *  code that produces them, so the two cannot describe different shapes. */
export const STAND_IN_PROMPT_RULE =
  'Step descriptions and notes may contain numbered link tokens such as {{1}} or {{2|as=farina;q=200 g}}: each one ' +
  'is an ingredient, tool or technique the app shows in its place. Keep EVERY token, exactly once, where the ' +
  'translated sentence needs it, with its number and the "{{", "|" and "}}" unchanged. After the "|", translate only ' +
  'the words of "as=" and any free text; keep "as=", "q=", ";" and every number exactly as written. Never add a token.';
