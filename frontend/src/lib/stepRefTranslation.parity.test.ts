// The step-link stand-ins exist twice: lib/stepRefTranslation.ts here and a
// copy in backend/src/services/llm.parser.ts for server mode. The backend has
// no test script, so this reads its copy off disk, transpiles it, and checks
// it answers exactly as this one does (same precedent as
// llmParser.promptParity.test.ts).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import { maskStepRefs, unmaskStepRefs, STAND_IN_PROMPT_RULE } from './stepRefTranslation';

const BACKEND = resolve(dirname(fileURLToPath(import.meta.url)), '../../../backend/src/services/llm.parser.ts');

function loadBackendCopy() {
  const source = readFileSync(BACKEND, 'utf8').split('\r\n').join('\n');
  const begin = source.indexOf('// ── Step links through a translation');
  const ruleAt = source.indexOf('const STAND_IN_PROMPT_RULE', begin);
  const end = source.indexOf(';\n', source.indexOf("Never add a token.'", ruleAt)) + 1;
  expect(begin).toBeGreaterThan(-1);
  expect(ruleAt).toBeGreaterThan(begin);
  const block = source.slice(begin, end).replace(/^export /gm, '');
  const js = ts.transpileModule(`${block}\nreturn { maskStepRefs, unmaskStepRefs, STAND_IN_PROMPT_RULE };`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText;
  return new Function(js)() as { maskStepRefs: typeof maskStepRefs; unmaskStepRefs: typeof unmaskStepRefs; STAND_IN_PROMPT_RULE: string };
}

const TOOL = '3f2b9c1e-8a4d-4e2b-9f1a-6c7d8e9f0a1b';
const SOURCE = `Setaccia {{ing:2|as=la farina;q=200 g}} nella {{tool:${TOOL}}} e {{tech:t1|10 min}}.`;
const REPLIES = [
  'Put {{2}} out, sift {{1|as=the flour;q=200 g}} and {{3|10 min}}.',
  'Sift {{1|as=the flour;q=7 oz}} into {{2}} for {{3}}.',
  'Sift {{1}} into the bowl.',
  'Sift {{1}} and {{1}} into {{2}} {{3}}.',
  `Sift {{1}} into {{tool:${TOOL}}} {{3}}.`,
];

describe('step-link stand-ins: server copy matches standalone', () => {
  const backend = loadBackendCopy();

  it('states the same prompt rule', () => {
    expect(backend.STAND_IN_PROMPT_RULE).toBe(STAND_IN_PROMPT_RULE);
  });

  it('hides the ids the same way', () => {
    expect(backend.maskStepRefs(SOURCE)).toEqual(maskStepRefs(SOURCE));
  });

  it.each(REPLIES)('rebuilds the same answer from %s', (reply) => {
    const { refs } = maskStepRefs(SOURCE);
    expect(backend.unmaskStepRefs(reply, refs)).toBe(unmaskStepRefs(reply, refs));
  });
});
