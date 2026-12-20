import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOpenSync, MIN_GAP_MS, RETRY_DELAYS_MS } from './syncOnOpen';

let hidden: boolean;
let offline: boolean;
const sync = vi.fn(async () => { if (offline) throw new Error('no connection'); });
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  hidden = false;
  offline = false;
  sync.mockClear();
});
afterEach(() => vi.useRealTimers());

const create = () => createOpenSync({ sync, isHidden: () => hidden });

describe('syncing when the app is opened', () => {
  it('syncs at launch and every time it is opened again', async () => {
    const s = create();
    s.opened();
    await settle();
    await vi.advanceTimersByTimeAsync(MIN_GAP_MS);
    s.opened();
    await settle();
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('runs once for the several signals one opening gives', async () => {
    const s = create();
    s.opened();
    s.opened(); // resume and focus arrive together
    await settle();
    s.opened(); // and a click elsewhere and back a moment later
    await settle();
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('tries again shortly after a failure, then stops until the next opening', async () => {
    const s = create();
    offline = true;
    s.opened();
    for (const delay of RETRY_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay);
    expect(sync).toHaveBeenCalledTimes(1 + RETRY_DELAYS_MS.length);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(sync).toHaveBeenCalledTimes(1 + RETRY_DELAYS_MS.length);

    offline = false;
    s.opened();
    await settle();
    expect(sync).toHaveBeenCalledTimes(2 + RETRY_DELAYS_MS.length);
  });

  it('syncs as soon as the connection is back, once', async () => {
    const s = create();
    offline = true;
    s.opened();
    await settle();
    offline = false;
    s.online();
    await settle();
    expect(sync).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(600_000); // the pending retry is gone
    s.online(); // nothing to make up for
    await settle();
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('does not retry behind a hidden app, but the next opening does not wait', async () => {
    const s = create();
    offline = true;
    s.opened();
    await settle();
    hidden = true;
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0]);
    expect(sync).toHaveBeenCalledTimes(1);
    hidden = false;
    offline = false;
    s.opened();
    await settle();
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('always syncs on the timer', async () => {
    const s = create();
    s.opened();
    await settle();
    s.tick();
    await settle();
    expect(sync).toHaveBeenCalledTimes(2);
  });
});
