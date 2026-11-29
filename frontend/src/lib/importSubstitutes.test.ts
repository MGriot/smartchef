import { describe, it, expect } from 'vitest';
import { substituteRowOf } from './importSubstitutes';

describe('substituteRowOf', () => {
  const rows = [
    { name: 'Burro' },
    { name: 'Olio di semi', substituteFor: 'burro' },
    { name: 'Zucchero', substituteFor: 'Miele' },
    { name: 'Margarina', substituteFor: 'Olio di semi' },
    { name: 'Farina', substituteFor: 'Farina' },
  ];

  it('points an alternative at the row it names, in any case', () => {
    expect(substituteRowOf(rows, 1)).toBe(0);
  });

  it('drops a name matching no row, the row itself, or another alternative', () => {
    expect(substituteRowOf(rows, 0)).toBeUndefined();
    expect(substituteRowOf(rows, 2)).toBeUndefined();
    expect(substituteRowOf(rows, 3)).toBeUndefined();
    expect(substituteRowOf(rows, 4)).toBeUndefined();
  });
});
