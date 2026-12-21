// That startFolderSyncWatcher() listens to every way the app is opened.
// The timing itself is syncOnOpen.test.ts.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MIN_GAP_MS } from './syncOnOpen';

const syncNowV2 = vi.hoisted(() => vi.fn(async () => ({})));
const resume = vi.hoisted(() => ({ fire: () => {} }));

vi.mock('./syncV2Runner', () => ({ syncNowV2 }));
vi.mock('./syncSettings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./syncSettings')>()),
  getSyncEngine: async () => 'v2',
  getSyncIntervalMinutes: async () => 60,
}));
vi.mock('@capacitor/app', () => ({
  App: { addListener: (event: string, fn: () => void) => { if (event === 'resume') resume.fire = fn; } },
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', { hidden: false });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('syncs at launch, on resume, when the window is clicked again, on reconnecting and on the timer', async () => {
  const { startFolderSyncWatcher } = await import('./gitSync');
  const later = () => vi.advanceTimersByTimeAsync(MIN_GAP_MS);
  await startFolderSyncWatcher();
  await later();
  expect(syncNowV2).toHaveBeenCalledTimes(1);

  resume.fire();
  await later();
  expect(syncNowV2).toHaveBeenCalledTimes(2);

  syncNowV2.mockRejectedValueOnce(new Error('no connection'));
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(10);
  expect(syncNowV2).toHaveBeenCalledTimes(3);
  window.dispatchEvent(new Event('online'));
  await later();
  expect(syncNowV2).toHaveBeenCalledTimes(4);

  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(syncNowV2).toHaveBeenCalledTimes(5);
});
