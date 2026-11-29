// Step notes and alternative ingredients from an AI import: the model's
// claims are read, trimmed, and blanks dropped; which row an alternative
// points at is settled later, at save (lib/importSubstitutes.ts).

import { describe, expect, it } from 'vitest';
import { buildSystemPrompt, parseJsonResponse } from './llmParser.local';

describe('AI import — step notes and alternatives', () => {
  it('reads a step note and the row an alternative replaces', () => {
    const out = parseJsonResponse(JSON.stringify({
      title: 'Crostata',
      ingredients: [
        { name: 'Burro', quantity: 100, unit: 'g', substituteFor: null },
        { name: 'Olio di semi', quantity: 80, unit: 'ml', substituteFor: ' Burro ' },
        { name: 'Zucchero', quantity: 80, unit: 'g', substituteFor: '  ' },
      ],
      steps: [
        { description: 'Impasta.', notes: ' Lavora poco la frolla. ' },
        { description: 'Cuoci.', notes: '' },
      ],
    }));
    expect(out.ingredients.map((i) => i.substituteFor)).toEqual([null, 'Burro', null]);
    expect(out.steps.map((s) => s.notes)).toEqual(['Lavora poco la frolla.', undefined]);
  });

  it('asks the model for both', () => {
    const prompt = buildSystemPrompt(null, 'gemini');
    expect(prompt).toContain('"substituteFor": "string | null"');
    expect(prompt).toContain('- notes (negli step)');
  });
});
