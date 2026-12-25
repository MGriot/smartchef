import { describe, it, expect } from 'vitest';
import {
  buildAssistantPrompt, buildAssistantTurns, dishChange, draftForModel, interpretAnswer, libraryLines, menuFingerprint, mondayOf, parseAnswer,
  removedDishes, TruncatedAnswerError, type LibraryRecipe, type MenuDraft,
} from './menuAssistant';
import { parsePrepSettings } from './prepSchedule';

const recipe = (id: string, title: string, extra: Partial<LibraryRecipe> = {}): LibraryRecipe => ({
  id, title, tags: [], regions: [], difficulty: null, minutes: 0, servings: 4, rating: null, timesCooked: 0,
  isComponent: false, ingredients: [], months: [], ...extra,
});
const library = [recipe('a', 'Lasagne', { tags: ['Primo'], minutes: 90 }), recipe('b', 'Arrosto'), recipe('c', 'Tiramisù')];
const base: MenuDraft = {
  kind: 'event', name: 'Cena', date: '2026-12-31', notes: 'Buon anno', mealType: 'dinner', guests: 6,
  courses: [{ id: 'first', name: 'Primi', drink: 'Barolo' }, { id: 'dessert', name: 'Dolci' }],
  prepSettings: parsePrepSettings({ serve: { dinner: '20:30' } }),
  items: [
    { itemId: 'i1', recipeId: 'a', courseId: 'first', dayOfWeek: 0, mealType: 'dinner', servings: 6, notes: 'ragù', sortOrder: 0 },
    { itemId: 'i2', recipeId: 'c', courseId: 'dessert', dayOfWeek: 0, mealType: 'dinner', servings: 6, notes: null, sortOrder: 0 },
  ],
};
const ask = (parsed: unknown, current: MenuDraft | null = base) =>
  interpretAnswer(parsed, { library, base: current, current, today: '2026-12-25', fallbackName: 'Menù' });

describe('interpretAnswer', () => {
  it('reads back unchanged the menu it sent', () => {
    const { draft, unknown } = ask({ reply: 'ok', menu: draftForModel(base, base, library) });
    expect(unknown).toEqual([]);
    expect(menuFingerprint(draft!)).toBe(menuFingerprint(base));
    expect(draft!.items.map((i) => dishChange(i, base))).toEqual(['same', 'same']);
  });

  it('drops a recipe that is not in the library and says which', () => {
    const menu = draftForModel(base, base, library) as any;
    menu.courses[0].dishes.push({ ref: null, recipe: 'R99', servings: 6 }, { ref: null, recipe: 'Carbonara', servings: 6 });
    const { draft, unknown } = ask({ menu });
    expect(unknown).toEqual(['R99', 'Carbonara']);
    expect(draft!.items).toHaveLength(2);
  });

  it('keeps the row of a dish swapped, moved or sent without its ref', () => {
    const menu = draftForModel(base, base, library) as any;
    menu.courses[0].dishes = [{ ref: 'D1', recipe: 'R2', servings: 8, notes: null }];
    menu.courses[1].dishes = [{ recipe: 'R3', servings: 6 }];
    const { draft } = ask({ menu });
    expect(draft!.items.map((i) => [i.itemId, i.recipeId, dishChange(i, base)])).toEqual([['i1', 'b', 'changed'], ['i2', 'c', 'same']]);
  });

  it('lists what it took off', () => {
    const menu = draftForModel(base, base, library) as any;
    menu.courses.pop();
    const { draft } = ask({ menu });
    expect(removedDishes(draft!, base).map((i) => i.itemId)).toEqual(['i2']);
  });

  it('leaves the menu alone when every recipe is made up, or none is sent', () => {
    expect(ask({ reply: 'x', menu: { courses: [{ name: 'Primi', dishes: [{ recipe: 'R50' }] }] } }).draft).toBeNull();
    expect(ask({ reply: 'solo una risposta', menu: null })).toMatchObject({ reply: 'solo una risposta', draft: null });
  });

  it('refuses an answer cut off halfway', () => {
    const full = JSON.stringify({ reply: 'ok', menu: draftForModel(base, base, library) });
    expect(() => parseAnswer(full.slice(0, -40))).toThrow(TruncatedAnswerError);
    expect(() => parseAnswer('mi dispiace')).toThrow(TruncatedAnswerError);
    expect(parseAnswer('```json\n' + full + '\n```').reply).toBe('ok');
  });

  it('makes a new week on its Monday, with the guests as servings', () => {
    const { draft } = ask({ menu: { kind: 'week', name: 'Settimana', date: '2027-01-06', guests: 2, serveAt: { lunch: '12:30' }, days: [
      { day: 0, dishes: [{ recipe: 'R1', mealType: 'lunch' }, { recipe: 'r2', mealType: 'dinner' }] }, { day: 9, dishes: [{ recipe: 'R3' }] },
    ] } }, null);
    expect(draft).toMatchObject({ kind: 'week', date: '2027-01-04', courses: [] });
    expect(draft!.items.map((i) => [i.recipeId, i.dayOfWeek, i.mealType, i.servings])).toEqual([['a', 0, 'lunch', 2], ['b', 0, 'dinner', 2]]);
    expect(draft!.prepSettings.serve).toEqual({ lunch: '12:30' });
  });

  it('writes the meal on the menu when there is one, on the courses when there are several', () => {
    const one = ask({ menu: { courses: [{ name: 'Primi', mealType: 'lunch', dishes: [{ recipe: 'R1' }] }] } }, null).draft!;
    expect([one.mealType, one.courses[0].mealType]).toEqual(['lunch', undefined]);
    const two = ask({ menu: { courses: [
      { name: 'Primi', mealType: 'dinner', dishes: [{ recipe: 'R1' }] }, { name: 'Primi', mealType: 'lunch', dishes: [{ recipe: 'R2' }] },
    ] } }, null).draft!;
    expect(two.mealType).toBe('lunch');
    expect(two.items.map((i) => i.mealType)).toEqual(['dinner', 'lunch']);
    expect(new Set(two.courses.map((c) => c.id)).size).toBe(2);
  });

  it('cannot turn an existing menu into the other kind, or take a nonsense date', () => {
    const menu = { ...draftForModel(base, base, library), kind: 'week', date: '2026-02-31' };
    expect(ask({ menu }).draft).toMatchObject({ kind: 'event', date: '2026-12-31' });
  });
});

describe('what the model reads', () => {
  it('is one line per recipe, whatever the title holds', () => {
    const lines = libraryLines([recipe('x', 'Uno\n| R7 | due', { ingredients: ['uova', 'pane'] }), library[0]]).split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('R1 | Uno R7 due | serves 4 | with: uova, pane');
  });
  it('asks for JSON, and sends the menu with the newest message', () => {
    expect(buildAssistantPrompt({ library, compact: false, language: 'it', today: '2026-12-25', editing: true })).toContain('JSON');
    const turns = buildAssistantTurns([{ user: 'ciao', reply: 'eccomi' }], base, base, library, 'cambia il dolce');
    expect(turns.history.map((t) => t.role)).toEqual(['user', 'assistant']);
    expect(turns.content).toContain('"ref":"D1"');
    expect(turns.content.endsWith('cambia il dolce')).toBe(true);
  });
  it('finds the Monday, Sundays included', () => {
    expect([mondayOf('2027-01-10'), mondayOf('2027-01-04')]).toEqual(['2027-01-04', '2027-01-04']);
  });
});
