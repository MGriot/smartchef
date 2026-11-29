import { describe, it, expect } from 'vitest';
import { maskStepRefs, unmaskStepRefs } from './stepRefTranslation';

const TOOL = '3f2b9c1e-8a4d-4e2b-9f1a-6c7d8e9f0a1b';

describe('maskStepRefs', () => {
  it('hides every id behind a number and keeps the wording visible', () => {
    const { masked, refs } = maskStepRefs(`Setaccia {{ing:2|as=la farina;q=200 g}} nella {{tool:${TOOL}}} e {{tech:t1|10 min}}.`);
    expect(masked).toBe('Setaccia {{1|as=la farina;q=200 g}} nella {{2}} e {{3|10 min}}.');
    expect(masked).not.toContain(TOOL);
    expect(refs.map((r) => `${r.type}:${r.id}`)).toEqual(['ing:2', `tool:${TOOL}`, 'tech:t1']);
  });

  it('leaves text without links alone', () => {
    expect(maskStepRefs('Mescola bene.')).toEqual({ masked: 'Mescola bene.', refs: [] });
    expect(maskStepRefs(null).masked).toBe('');
  });
});

describe('unmaskStepRefs', () => {
  const source = `Setaccia {{ing:2|as=la farina;q=200 g}} nella {{tool:${TOOL}}}.`;
  const { refs } = maskStepRefs(source);

  it('rebuilds the real tokens, moved and with the alias translated', () => {
    const out = unmaskStepRefs('Put {{2}} on the counter and sift {{1|as=the flour;q=200 g}} into it.', refs);
    expect(out).toBe(`Put {{tool:${TOOL}}} on the counter and sift {{ing:2|as=the flour;q=200 g}} into it.`);
  });

  it('keeps the source amount when the model changed its numbers', () => {
    const out = unmaskStepRefs('Sift {{1|as=the flour;q=7 oz}} into {{2}}.', refs);
    expect(out).toBe(`Sift {{ing:2|as=the flour;q=200 g}} into {{tool:${TOOL}}}.`);
  });

  it('keeps the source alias when the model dropped the parameters', () => {
    expect(unmaskStepRefs('Sift {{1}} into {{2}}.', refs)).toBe(`Sift {{ing:2|as=la farina;q=200 g}} into {{tool:${TOOL}}}.`);
  });

  it('refuses a reply that lost, repeated or invented a link', () => {
    expect(unmaskStepRefs('Sift {{1}} into the bowl.', refs)).toBeNull();
    expect(unmaskStepRefs('Sift {{1}} and {{1}} into {{2}}.', refs)).toBeNull();
    expect(unmaskStepRefs('Sift {{1}} into {{2}} with {{3}}.', refs)).toBeNull();
    expect(unmaskStepRefs(`Sift {{1}} into {{tool:${TOOL}}}.`, refs)).toBeNull();
  });

  it('a step with no links passes through unchanged', () => {
    expect(unmaskStepRefs('Mix well.', [])).toBe('Mix well.');
  });
});
