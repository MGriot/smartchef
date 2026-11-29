import { describe, it, expect } from 'vitest';
import {
  buildCheckRequest, buildCheckSystemPrompt, interpretCheckResponse, applyCheckChanges,
  type CheckCatalog, type CheckDraft,
} from './recipeCheck';

const catalog: CheckCatalog = {
  tools: [], techniques: [],
  units: [{ id: 'U-g', symbol: 'g', name: 'grammi' }],
  tagNames: [],
};

const step = (description: string) => ({ title: null, description, durationMin: null, toolIds: [], techniqueIds: [], notes: null, stepIngredients: [] });

const draft = (): CheckDraft => ({
  title: 'Crostata',
  ingredients: [
    { sortOrder: 0, ingredientName: 'Farina', quantity: 250, unitId: 'U-g', unitSymbol: 'g', notes: null, groupName: 'Per la frolla' },
    { sortOrder: 1, ingredientName: 'Zucchero', quantity: 10, unitId: 'U-g', unitSymbol: 'g', notes: null, groupName: 'Per la frolla' },
    { sortOrder: 2, ingredientName: 'Zucchero', quantity: 50, unitId: 'U-g', unitSymbol: 'g', notes: null, groupName: 'Per la crema' },
    { sortOrder: 3, ingredientName: 'Basilico', quantity: null, unitId: null, unitSymbol: null, notes: null, isOptional: true },
  ],
  steps: [
    step('Impasta la farina con 100 g di zucchero.'),
    step('Cuoci la crema con lo zucchero e il limone.'),
  ],
});

describe('Check with AI — ingredient groups and optional rows', () => {
  it('shows the model each row\'s group and optional flag, and nothing extra on plain rows', () => {
    const rows = buildCheckRequest(draft(), catalog).ingredients;
    expect(rows[0]).toMatchObject({ group: 'Per la frolla' });
    expect(rows[2]).toMatchObject({ group: 'Per la crema' });
    expect(rows[3]).toMatchObject({ optional: true });
    expect(rows[3]).not.toHaveProperty('group');
    expect(rows[0]).not.toHaveProperty('optional');
    expect(buildCheckSystemPrompt(catalog)).toContain('"groupName"');
  });

  it('never corrects an amount when the ingredient is split across groups', () => {
    const r = interpretCheckResponse({ ingredients: [{ i: 1, quantity: 100, unit: 'g', evidence: 'con 100 g di zucchero' }] }, draft(), catalog);
    expect(r.changes.filter((c) => c.type === 'ingredientQty')).toEqual([]);
  });

  it('fixes a misspelt heading once, on every row of its group', () => {
    const d = draft();
    d.ingredients![0].groupName = 'Per la froll';
    d.ingredients![1].groupName = 'Per la froll';
    const r = interpretCheckResponse({
      typos: [
        { target: 'groupName', i: 1, before: 'froll', after: 'frolla' },
        { target: 'groupName', i: 0, before: 'froll', after: 'frolla' },
      ],
    }, d, catalog);
    const fixes = r.changes.filter((c) => c.type === 'textFix');
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({ target: 'groupName', index: 0 });
    const next = applyCheckChanges(d, fixes);
    expect(next.ingredients!.map((i) => i.groupName ?? null)).toEqual(['Per la frolla', 'Per la frolla', 'Per la crema', null]);
  });

  it('does not count an optional row no step names as unused', () => {
    const r = interpretCheckResponse({
      mismatch: { unlisted: [{ name: 'limone', step: 1, quote: 'e il limone' }] },
    }, draft(), catalog);
    expect(r.mismatch?.unlisted.map((u) => u.name)).toEqual(['limone']);
    expect(r.mismatch?.unused.map((u) => u.label)).not.toContain('Basilico');
  });
});

describe('Check with AI — notes', () => {
  it('fixes a typo in an ingredient note and in a step note', () => {
    const d = draft();
    d.ingredients![0].notes = 'setacciatta';
    d.steps![0].notes = 'Non lavorare tropo';
    const r = interpretCheckResponse({
      typos: [
        { target: 'ingredientNotes', i: 0, before: 'setacciatta', after: 'setacciata' },
        { target: 'stepNotes', i: 0, before: 'tropo', after: 'troppo' },
      ],
    }, d, catalog);
    const fixes = r.changes.filter((c) => c.type === 'textFix');
    expect(fixes.map((c: any) => c.target)).toEqual(['ingredientNotes', 'stepNotes']);
    const next = applyCheckChanges(d, fixes);
    expect(next.ingredients![0].notes).toBe('setacciata');
    expect(next.steps![0].notes).toBe('Non lavorare troppo');
  });
});
