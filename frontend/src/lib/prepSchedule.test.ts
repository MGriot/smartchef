import { describe, it, expect } from 'vitest';
import {
  buildPrepSchedule, clockOf, courseDelays, dayOffset, dishServeTimes, minutesLate, minutesOf, parsePrepSettings, serveTime, timeSection,
  type PrepDish, type PrepSection,
} from './prepSchedule';

const step = (id: string, text: string, durationMin: number | null) => ({ id, title: null, text, durationMin });
const section = (recipeId: string, steps: PrepSection['steps'], times: Partial<PrepSection> = {}): PrepSection =>
  ({ recipeId, title: recipeId, steps, ...times });
const dish = (id: string, serveAt: string, sections: PrepSection[], extra: Partial<PrepDish> = {}): PrepDish =>
  ({ id, recipeId: id, title: id, servings: 4, baseServings: 4, serveAt: minutesOf(serveAt), sections, ...extra });
const at = (s: ReturnType<typeof buildPrepSchedule>, stepId: string) => {
  const t = s.tasks.find((x) => x.stepId === stepId)!;
  return `${clockOf(t.start)}-${clockOf(t.end)}`;
};

describe('buildPrepSchedule', () => {
  it('works back from the serving time, keeping the order of the steps', () => {
    const s = buildPrepSchedule([dish('arrosto', '20:00', [section('arrosto', [
      step('a', 'Taglia le patate', 20), step('b', 'Cuoci in forno', 60), step('c', 'Lascia riposare', 10),
    ])])]);
    expect([at(s, 'a'), at(s, 'b'), at(s, 'c')]).toEqual(['18:30-18:50', '18:50-19:50', '19:50-20:00']);
    expect(clockOf(s.startAt!)).toBe('18:30');
  });

  it('never gives one cook two things to do at once', () => {
    const dishes = ['x', 'y', 'z'].map((id) => dish(id, '20:00', [section(id, [
      step(`${id}1`, 'Taglia le verdure', 15), step(`${id}2`, 'Fai bollire', 25), step(`${id}3`, 'Impiatta', 5),
    ])]));
    const s = buildPrepSchedule(dishes);
    const hands = s.tasks.filter((t) => t.kind === 'prep').sort((a, b) => a.start - b.start);
    for (let i = 1; i < hands.length; i++) expect(hands[i].start).toBeGreaterThanOrEqual(hands[i - 1].end);
    for (const d of dishes) {
      const own = s.tasks.filter((t) => t.dishId === d.id);
      expect(own.map((t) => t.stepId)).toEqual([`${d.id}1`, `${d.id}2`, `${d.id}3`]);
      expect(own[2].end).toBeLessThanOrEqual(d.serveAt);
    }
  });

  it('makes the dish that can wait first when two want the same moment', () => {
    const s = buildPrepSchedule([
      dish('mousse', '20:00', [section('mousse', [step('m0', 'Lascia raffreddare', 5), step('m1', 'Decora', 10)])]),
      dish('pasta', '20:00', [section('pasta', [step('p1', 'Manteca', 10)])]),
    ]);
    expect(at(s, 'p1')).toBe('19:50-20:00');
    expect(at(s, 'm1')).toBe('19:40-19:50');
  });

  it('puts a sub-recipe before the recipe that uses it', () => {
    const s = buildPrepSchedule([dish('lasagne', '13:00', [
      section('ragu', [step('r', 'Fai sobbollire', 120)]), section('lasagne', [step('l', 'Componi', 20)]),
    ])]);
    expect([at(s, 'r'), at(s, 'l')]).toEqual(['10:40-12:40', '12:40-13:00']);
  });

  it('goes back to the day before, and not to the middle of the night', () => {
    const s = buildPrepSchedule([dish('focaccia', '13:00', [section('focaccia', [
      step('i', 'Impasta', 20), step('l', 'Lascia lievitare', 600), step('c', 'Inforna', 30),
    ])])]);
    const knead = s.tasks[0];
    expect(dayOffset(knead.start)).toBe(-1);
    expect(clockOf(knead.end)).toBe('23:30');
  });

  it('leaves an early breakfast where it is', () => {
    const s = buildPrepSchedule([dish('uova', '06:15', [section('uova', [step('u', 'Sbatti', 30)])])]);
    expect(at(s, 'u')).toBe('05:45-06:15');
  });

  it('warns about two dishes in one oven, a big batch and a recipe without steps', () => {
    const s = buildPrepSchedule([
      dish('a', '20:00', [section('a', [step('a1', 'Cuoci in forno', 40)])], { servings: 20 }),
      dish('b', '20:00', [section('b', [step('b1', 'Inforna a 180 gradi', 30)])]),
      dish('c', '20:00', [section('c', [], { prepTimeMin: 10, cookTimeMin: 30 })]),
      dish('d', '20:00', [section('d', [])]),
    ]);
    expect(s.warnings.map((w) => w.type).sort()).toEqual(['noSteps', 'noTimes', 'oven', 'scale']);
    expect(s.tasks.filter((t) => t.dishId === 'c').map((t) => t.kind)).toEqual(['prep', 'cook']);
  });

  it('says how late it is, counting only what is left to do', () => {
    const s = buildPrepSchedule([dish('a', '20:00', [section('a', [step('a1', 'Taglia', 30), step('a2', 'Cuoci', 30)])])]);
    expect(minutesLate(s, minutesOf('18:50'))).toBe(0);
    expect(minutesLate(s, minutesOf('19:10'))).toBe(10);
    expect(minutesLate(s, minutesOf('19:10'), new Set([s.tasks[0].id]))).toBe(0);
  });

  it('has nothing to say about an empty menu', () => {
    expect(buildPrepSchedule([])).toEqual({ tasks: [], startAt: null, warnings: [], untimedStepIds: [] });
  });
});

describe('timeSection', () => {
  it('shares what is left of the overall time among the untimed steps', () => {
    const t = timeSection(section('r', [step('1', 'Taglia', 10), step('2', 'Mescola', null), step('3', 'Impiatta', null)], { prepTimeMin: 30 }));
    expect(t.map((x) => [x.minutes, x.estimated])).toEqual([[10, false], [10, true], [10, true]]);
  });
  it('gives a cooking time no step mentions to the last untimed one', () => {
    const t = timeSection(section('r', [step('1', 'Taglia', null), step('2', 'Unisci tutto', null)], { cookTimeMin: 40 }));
    expect(t[1]).toMatchObject({ kind: 'cook', minutes: 40, estimated: true });
  });
  it('guesses when the recipe says nothing at all', () => {
    expect(timeSection(section('r', [step('1', 'Taglia', null)]))[0]).toMatchObject({ minutes: 5, estimated: true });
  });
});

describe('serving times', () => {
  it('takes a day exception over the meal time over the default', () => {
    const s = parsePrepSettings('{"serve":{"dinner":"20:30","5:lunch":"12:15"}}');
    expect([serveTime(s, 'dinner', 2), serveTime(s, 'lunch', 5), serveTime(s, 'lunch', 4)]).toEqual(['20:30', '12:15', '13:00']);
    expect(s.courseGapMin).toBe(15);
  });
  it('drops whatever is malformed', () => {
    expect(parsePrepSettings('nope')).toEqual({ serve: {}, courseGapMin: 15 });
    expect(parsePrepSettings({ serve: { dinner: '25:00', brunch: '11:00', '7:lunch': '12:00' }, courseGapMin: -3 })).toEqual({ serve: {}, courseGapMin: 15 });
  });
  it('spaces the courses that have dishes, sides with their main', () => {
    const courses = ['starter', 'first', 'main', 'side', 'dessert'].map((id) => ({ id, name: id }));
    const d = courseDelays(courses, new Set(['starter', 'main', 'side', 'dessert']), 20);
    expect(Object.fromEntries(d)).toEqual({ starter: 0, main: 20, side: 20, dessert: 40 });
  });
  it('starts each meal of a day menu from zero', () => {
    const d = courseDelays([
      { id: 'lunch-first', name: '', mealType: 'lunch' }, { id: 'lunch-main', name: '', mealType: 'lunch' }, { id: 'dinner-main', name: '', mealType: 'dinner' },
    ], new Set(['lunch-first', 'lunch-main', 'dinner-main']), 15);
    expect(Object.fromEntries(d)).toEqual({ 'lunch-first': 0, 'lunch-main': 15, 'dinner-main': 0 });
  });
});

describe('dishServeTimes', () => {
  const settings = { serve: { dinner: '20:30', lunch: '12:30', '5:lunch': '13:30' }, courseGapMin: 20 };
  it('spaces the courses of a meal, and gives each meal of a day its time', () => {
    const times = dishServeTimes({
      mealType: null,
      courses: [{ id: 'a', name: 'A', mealType: 'lunch' }, { id: 'b', name: 'B', mealType: 'dinner' }, { id: 'c', name: 'C', mealType: 'dinner' }],
      items: [{ id: '1', courseId: 'a', mealType: 'lunch' }, { id: '2', courseId: 'b', mealType: 'dinner' }, { id: '3', courseId: 'c', mealType: 'dinner' }],
    }, settings);
    expect(['1', '2', '3'].map((id) => clockOf(times.get(id)!.at))).toEqual(['12:30', '20:30', '20:50']);
  });
  it("uses one weekday's own time over the plan's", () => {
    const menu = { mealType: null, courses: [], items: [{ id: '1', mealType: 'lunch' as const }] };
    expect(clockOf(dishServeTimes(menu, settings, 5).get('1')!.at)).toBe('13:30');
    expect(clockOf(dishServeTimes(menu, settings, 4).get('1')!.at)).toBe('12:30');
  });
});
