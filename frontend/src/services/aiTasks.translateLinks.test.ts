// Recipe translation must not cost a step its links: the model sees numbered
// stand-ins, and a step whose stand-ins do not survive keeps its source text.
import { describe, it, expect, vi, beforeEach } from 'vitest';

let reply = '';
let sentContent = '';
let sentSystem = '';

vi.mock('./llmParser.local', async (importOriginal) => {
  const real = await importOriginal<typeof import('./llmParser.local')>();
  return {
    ...real,
    callConfiguredProvider: async (content: string, system: string) => {
      sentContent = content;
      sentSystem = system;
      return reply;
    },
  };
});

const TOOL = '3f2b9c1e-8a4d-4e2b-9f1a-6c7d8e9f0a1b';
const input = {
  title: 'Torta',
  description: null,
  steps: [
    { id: 's1', title: null, description: `Setaccia {{ing:0|as=la farina}} nella {{tool:${TOOL}}}.`, notes: null },
    { id: 's2', title: null, description: 'Cuoci {{ing:1}} per 10 minuti.', notes: null },
  ],
  ingredientNotes: [],
};

beforeEach(() => {
  sentContent = '';
  sentSystem = '';
});

describe('translateRecipeContent and step links', () => {
  it('never sends an id, and puts the real tokens back', async () => {
    reply = JSON.stringify({
      title: 'Cake',
      description: null,
      steps: [
        { id: 's1', title: null, description: 'Put {{2}} out and sift {{1|as=the flour}} into it.', notes: null },
        { id: 's2', title: null, description: 'Cook {{1}} for 10 minutes.', notes: null },
      ],
      ingredientNotes: [],
    });
    const { translateRecipeContent } = await import('./aiTasks.local');
    const out = await translateRecipeContent(input, 'en');

    expect(sentContent).not.toContain(TOOL);
    expect(sentContent).not.toContain('{{ing:');
    expect(sentSystem).toContain('{{2|as=farina;q=200 g}}');
    expect(out.steps[0].description).toBe(`Put {{tool:${TOOL}}} out and sift {{ing:0|as=the flour}} into it.`);
    expect(out.steps[1].description).toBe('Cook {{ing:1}} for 10 minutes.');
  });

  it('a step that lost a link keeps its source text', async () => {
    reply = JSON.stringify({
      title: 'Cake',
      description: null,
      steps: [
        { id: 's1', title: null, description: 'Sift the flour into the bowl.', notes: null },
        { id: 's2', title: null, description: 'Cook {{1}} for 10 minutes.', notes: null },
      ],
      ingredientNotes: [],
    });
    const { translateRecipeContent } = await import('./aiTasks.local');
    const out = await translateRecipeContent(input, 'en');

    expect(out.steps[0].description).toBe(input.steps[0].description);
    expect(out.steps[1].description).toBe('Cook {{ing:1}} for 10 minutes.');
  });
});
