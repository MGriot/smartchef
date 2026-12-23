import { describe, it, expect } from 'vitest';
import { MIN_FIT_SCALE, fitScale, gapForScale, onePageArea, parseMenuPrintOptions, stepScale } from './menuPrintOptions';

describe('fitScale', () => {
  it('leaves the text alone when it already fits', () => {
    expect(fitScale(() => true, 1.2)).toBe(1.2);
  });

  it('finds the largest size that fits, never one that does not', () => {
    const found = fitScale((s) => s <= 0.73, 1)!;
    expect(found).toBeLessThanOrEqual(0.73);
    expect(found).toBeGreaterThan(0.72);
  });

  it('gives up when even the smallest text overflows', () => {
    expect(fitScale((s) => s < MIN_FIT_SCALE, 1)).toBeNull();
  });
});

describe('stepScale', () => {
  it('moves by ten points and stops at the ends', () => {
    expect(stepScale(1, 1)).toBe(1.1);
    expect(stepScale(1, -1)).toBe(0.9);
    expect(stepScale(1.1, -1)).toBe(1);
    expect(stepScale(0.7, 1)).toBe(0.8);
    expect(stepScale(1.5, 1)).toBe(1.5);
    expect(stepScale(0.5, -1)).toBe(0.5);
  });

  it('goes to the neighbouring step from a fitted size', () => {
    expect(stepScale(0.73, -1)).toBe(0.7);
    expect(stepScale(0.73, 1)).toBe(0.8);
  });
});

describe('parseMenuPrintOptions', () => {
  it('starts as the menus always printed, on the remembered paper', () => {
    expect(parseMenuPrintOptions(null, 'Letter')).toEqual({ paper: 'Letter', scale: 1, onePage: false });
  });

  it('keeps valid choices and drops the rest', () => {
    expect(parseMenuPrintOptions('{"paper":"A5","scale":0.8,"onePage":true}', 'A4'))
      .toEqual({ paper: 'A5', scale: 0.8, onePage: true });
    expect(parseMenuPrintOptions('{"paper":"A0","scale":9,"onePage":"x"}', 'A4'))
      .toEqual({ paper: 'A4', scale: 1, onePage: false });
    expect(parseMenuPrintOptions('not json', 'A4').paper).toBe('A4');
  });
});

it('closes the gaps faster than the text, down to a floor', () => {
  expect(gapForScale(1.2)).toBe(1);
  expect(gapForScale(1)).toBe(1);
  expect(gapForScale(0.8)).toBeCloseTo(0.6);
  expect(gapForScale(0.4)).toBe(0.4);
});

it('leaves room for the PDF footer', () => {
  expect(onePageArea('A5', 'portrait')).toEqual({ width: 120, height: 177 });
});
