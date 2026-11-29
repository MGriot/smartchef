import { describe, it, expect } from 'vitest';
import {
  applyMachineTranslation, completeness, entryFor, languagesIn, libraryNameIn, machineTranslationInput, withField, withoutLanguage,
  type TranslatableDraft,
} from './recipeTranslationDraft';

const draft = (): TranslatableDraft => ({
  title: 'Torta di mele',
  description: 'Semplice.',
  translations: [{ lang: 'fr', title: 'Tarte aux pommes' }],
  steps: [
    { title: null, description: 'Mescola {{ing:0}}.', notes: 'Adagio.', translations: [] },
    { title: 'Cottura', description: 'Inforna.', notes: null, translations: [{ lang: 'en', description: 'Bake.' }] },
  ],
  ingredients: [{ notes: 'a pezzi', translations: [] }, { notes: null, translations: [] }],
});

describe('withField', () => {
  it('creates the entry on first write and drops it once empty', () => {
    const step = withField({ translations: [] }, 'en', 'title', 'Mix');
    expect(step.translations).toEqual([{ lang: 'en', title: 'Mix' }]);
    expect(withField(step, 'en', 'title', '').translations).toEqual([]);
  });

  it('keeps the other fields of an existing entry', () => {
    const step = withField({ translations: [{ lang: 'en', description: 'Bake.' }] }, 'en', 'notes', 'Hot oven');
    expect(entryFor(step, 'en')).toEqual({ lang: 'en', description: 'Bake.', notes: 'Hot oven' });
  });
});

describe('languagesIn / completeness / withoutLanguage', () => {
  it('lists every language with some text, wherever it lives', () => {
    expect(languagesIn(draft())).toEqual(['fr', 'en']);
  });

  it('counts only the fields the original fills', () => {
    // title, description, step0 description+notes, step1 title+description, ingredient0 notes
    expect(completeness(draft(), 'en')).toEqual({ done: 1, total: 7 });
    expect(completeness(draft(), 'fr')).toEqual({ done: 1, total: 7 });
  });

  it('removes a language everywhere', () => {
    const d = withoutLanguage(draft(), 'en');
    expect(languagesIn(d)).toEqual(['fr']);
  });
});

describe('machine translation', () => {
  it('sends positions as keys and fills only empty fields', () => {
    const d = draft();
    const input = machineTranslationInput(d);
    expect(input.steps.map((s) => s.id)).toEqual(['s0', 's1']);
    expect(input.ingredientNotes).toEqual([{ id: 'i0', notes: 'a pezzi' }]);

    const out = applyMachineTranslation(d, 'en', {
      title: 'Apple cake',
      description: 'Simple.',
      steps: [
        { id: 's0', title: null, description: 'Mix {{ing:0}}.', notes: 'Gently.' },
        { id: 's1', title: 'Baking', description: 'Put in the oven.', notes: null },
      ],
      ingredientNotes: [{ id: 'i0', notes: 'in pieces' }],
    });
    expect(entryFor(out, 'en')).toEqual({ lang: 'en', title: 'Apple cake', description: 'Simple.' });
    expect(entryFor(out.steps![0], 'en')).toEqual({ lang: 'en', description: 'Mix {{ing:0}}.', notes: 'Gently.' });
    // The user's own "Bake." stays.
    expect(entryFor(out.steps![1], 'en')).toEqual({ lang: 'en', description: 'Bake.', title: 'Baking' });
    expect(entryFor(out.ingredients![0], 'en')).toEqual({ lang: 'en', notes: 'in pieces' });
  });
});

describe('libraryNameIn', () => {
  const tr = [{ lang: 'en', text: 'Apple' }, { lang: 'fr-FR', text: 'Pomme' }, { lang: 'de', text: '  ' }];
  it('finds the exact language', () => expect(libraryNameIn(tr, 'en')).toBe('Apple'));
  it('falls back to the base language', () => expect(libraryNameIn(tr, 'fr')).toBe('Pomme'));
  it('ignores blank names and missing lists', () => {
    expect(libraryNameIn(tr, 'de')).toBeNull();
    expect(libraryNameIn(undefined, 'en')).toBeNull();
  });
});

describe('storage, tips and group headers', () => {
  const salad = (): TranslatableDraft => ({
    title: 'Insalata', description: null, storage_instructions: 'In frigo', tips: 'Condire tardi', translations: [],
    steps: [],
    ingredients: [
      { notes: null, groupName: 'Per il condimento', translations: [] },
      { notes: null, groupName: 'Per il condimento', translations: [] },
      { notes: null, groupName: null, translations: [] },
    ],
  });

  it('a language kept alive only by its tips survives clearing the title', () => {
    let d = withField(salad(), 'en', 'title', 'Salad');
    d = withField(d, 'en', 'tips', 'Dress late');
    d = withField(d, 'en', 'title', '');
    expect(entryFor(d, 'en')).toEqual({ lang: 'en', title: '', tips: 'Dress late' });
    expect(languagesIn(d)).toEqual(['en']);
  });

  it('sends each group header once and fills every row that carries it', () => {
    const input = machineTranslationInput(salad());
    expect(input.storageInstructions).toBe('In frigo');
    expect(input.ingredientGroups).toEqual([{ id: 'g1', name: 'Per il condimento' }]);
    const out = applyMachineTranslation(salad(), 'en', {
      ...input, title: 'Salad', storageInstructions: 'In the fridge', tips: 'Dress late',
      ingredientGroups: [{ id: 'g1', name: 'For the dressing' }],
    });
    expect(entryFor(out, 'en')).toMatchObject({ storageInstructions: 'In the fridge', tips: 'Dress late' });
    expect(out.ingredients!.map((i) => entryFor(i, 'en')?.groupName)).toEqual(['For the dressing', 'For the dressing', undefined]);
  });

  it('counts a repeated header once', () => {
    expect(completeness(salad(), 'en')).toEqual({ done: 0, total: 4 });
  });

  it('sends each amount in words once and fills every row that has it', () => {
    const d = salad();
    d.ingredients = d.ingredients!.map((i, n) => (n < 2 ? { ...i, quantityText: 'q.b.' } : i));
    const input = machineTranslationInput(d);
    expect(input.quantityTexts).toEqual([{ id: 'q1', text: 'q.b.' }]);
    const out = applyMachineTranslation(d, 'en', { ...input, quantityTexts: [{ id: 'q1', text: 'to taste' }] });
    expect(out.ingredients!.map((i) => entryFor(i, 'en')?.quantityText)).toEqual(['to taste', 'to taste', undefined]);
    expect(completeness(d, 'en').total).toBe(6);
  });
});
