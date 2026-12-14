/**
 * Finds durations ("1 ora e mezza", "7-8 minuti", "un'ora", "2 h 30 min")
 * and temperatures ("250 °C", "180°", "180 gradi", "350 °F") in a step's
 * plain text, so the reader sees them at a glance the way they see the
 * ingredient and tool references.
 *
 * Plain text only: a step's {{ing:N}} references are set aside before this
 * runs (components/MarkdownText.tsx), so an amount inside one is never
 * picked up twice.
 */

export type MeasureKind = 'time' | 'temp';
export interface TextPiece { text: string; kind?: MeasureKind }

const NUM = String.raw`(?:(?:\d+(?:[.,]\d+)?\s*)?[½¼¾]|\d+(?:[.,]\d+)?)`;
const RANGE = String.raw`${NUM}(?:\s*(?:-|–|—|\/|\bto\b|\bor\b|\bo\b|\ba\b)\s*${NUM})?`;

// Spelled-out amounts. An entry ending in an apostrophe joins the unit with
// no space ("un'ora", "mezz'ora").
const WORD = [
  "un['’]", "mezz['’]", 'una', 'uno', 'un', 'mezza', 'mezzo', 'un paio di', 'qualche', 'pochi', 'poche', 'alcuni', 'alcune',
  'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove', 'dieci', 'dodici', 'quindici', 'venti', 'trenta', 'quaranta',
  'half an', 'half a', 'a couple of', 'a few', 'an', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'twelve', 'fifteen', 'twenty', 'thirty', 'forty', 'several', 'few',
].map(w => w.replace(/ /g, String.raw`\s+`)).join('|');

// No singular "secondo"/"second": "in un secondo momento" is not a duration.
const UNIT = [
  'ore', 'ora', 'minuti', 'minuto', 'secondi', 'giorni', 'giorno', 'notti', 'notte',
  'hours', 'hour', 'hrs', 'hr', 'h', 'minutes', 'minute', 'mins', 'min', 'seconds', 'secs', 'sec',
  'days', 'day', 'nights', 'night',
].join('|');

const END = String.raw`(?![\p{L}\p{N}])`;
const START = String.raw`(?<![\p{L}\p{N}])`;
// "1 ora e mezza", "1 ora e 30 minuti", "1 h 30 min", "an hour and a half"
const TAIL = String.raw`(?:\s+(?:e|and)\s+(?:mezz[ao]|un\s+quarto|a\s+half|a\s+quarter|${RANGE}\s*(?:${UNIT})${END})|\s+${NUM}\s*(?:${UNIT})${END})?`;

const TIME = String.raw`${START}(?:${RANGE}\s*|(?:${WORD})(?:\s+|(?<=['’])))(?:${UNIT})${END}${TAIL}|\bovernight\b`;
const TEMP = String.raw`${START}${RANGE}\s*(?:[°º]\s*[CF]?${END}|(?:gradi|degrees?)(?:\s+(?:centigradi|celsius|fahrenheit|[CF]))?${END})`;

const MEASURE_RE = new RegExp(String.raw`(?<temp>${TEMP})|(?<time>${TIME})`, 'giu');

/** Splits text into plain runs and the durations/temperatures between them. */
export function splitMeasures(text: string): TextPiece[] {
  const out: TextPiece[] = [];
  let last = 0;
  for (const m of text.matchAll(MEASURE_RE)) {
    if (!m[0]) continue;
    if (m.index! > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: m[0], kind: m.groups?.temp ? 'temp' : 'time' });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}
