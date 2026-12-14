import { describe, it, expect } from 'vitest';
import { splitMeasures } from './stepMeasures';

const marked = (text: string) => splitMeasures(text).filter(p => p.kind).map(p => `${p.kind}:${p.text}`);

describe('splitMeasures', () => {
  it('finds the durations and temperatures of real steps', () => {
    expect(marked('fai lievitare per 1 ora e mezza in forno spento')).toEqual(['time:1 ora e mezza']);
    expect(marked('lascia riposare per altri 30-60 minuti.')).toEqual(['time:30-60 minuti']);
    expect(marked('Cuoci in forno statico a 250 °C prima sulla base per circa 7-8 minuti, poi per 3-4 minuti.'))
      .toEqual(['temp:250 °C', 'time:7-8 minuti', 'time:3-4 minuti']);
  });

  it('reads spelled-out and compound durations', () => {
    expect(marked("riposa un'ora, poi mezz'ora in frigo")).toEqual(["time:un'ora", "time:mezz'ora"]);
    expect(marked('1 h 30 min a 180°')).toEqual(['time:1 h 30 min', 'temp:180°']);
    expect(marked('da 10 a 15 minuti a 180 gradi')).toEqual(['time:10 a 15 minuti', 'temp:180 gradi']);
    expect(marked('bake an hour and a half at 350 °F, rest overnight')).toEqual(['time:an hour and a half', 'temp:350 °F', 'time:overnight']);
    expect(marked('1 ora e 30 minuti')).toEqual(['time:1 ora e 30 minuti']);
  });

  it('leaves look-alikes alone', () => {
    expect(marked('in un secondo momento, a seconda dei gusti')).toEqual([]);
    expect(marked('ora aggiungi 2 uova e 500 g di farina')).toEqual([]);
    expect(marked('ristorante, hamburger, minimo')).toEqual([]);
  });

  it('keeps every character of the text', () => {
    const text = 'Cuoci a 250 °C per 7-8 minuti.';
    expect(splitMeasures(text).map(p => p.text).join('')).toBe(text);
  });
});
