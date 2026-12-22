import { describe, expect, it } from 'vitest';
import { PULL_THRESHOLD, canPull, pullDistance, type TouchedElement } from './pullGesture';

interface El extends TouchedElement { position: string; overflowY: string; touchAction: string; parentElement: El | null }
const el = (parentElement: El | null, over: Partial<El> = {}): El =>
  ({ scrollTop: 0, scrollHeight: 100, clientHeight: 100, position: 'static', overflowY: 'visible', touchAction: 'auto', parentElement, ...over });
const can = (target: El, root: El) => canPull(target, root, (e) => e);

describe('pulling the page down', () => {
  it('needs a clear pull downwards', () => {
    expect(pullDistance(0, -50)).toBe(0);
    expect(pullDistance(80, 60)).toBe(0); // moving sideways
    expect(pullDistance(5, 40)).toBeLessThan(PULL_THRESHOLD);
    expect(pullDistance(5, 160)).toBeGreaterThanOrEqual(PULL_THRESHOLD);
    expect(pullDistance(0, 5000)).toBe(pullDistance(0, 1000));
  });

  it('starts on the page, not on what scrolls, drags or lies over it', () => {
    const body = el(null);
    const root = el(body);
    expect(can(el(el(root)), root)).toBe(true);
    expect(can(el(el(root, { overflowY: 'auto', scrollHeight: 500 })), root)).toBe(false);
    expect(can(el(el(root, { overflowY: 'auto' })), root)).toBe(true); // nothing to scroll in it
    expect(can(el(el(root, { position: 'fixed' })), root)).toBe(false);
    expect(can(el(root, { touchAction: 'none' }), root)).toBe(false);
    expect(can(el(body), root)).toBe(false);
  });
});
