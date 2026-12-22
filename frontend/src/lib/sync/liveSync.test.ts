import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AFTER_CHANGE_MS, LIVE_INTERVAL_MS, createLiveSync } from './liveSync';

let hidden = false;
const sync = vi.fn(async () => {});
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const create = () => createLiveSync({ sync, isHidden: () => hidden });

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  hidden = false;
  sync.mockReset().mockImplementation(async () => {});
});
afterEach(() => vi.useRealTimers());

describe('live sync', () => {
  it('syncs at once, then at every interval, until stopped', async () => {
    const live = create();
    await pass(0);
    expect(sync).toHaveBeenCalledTimes(1);
    await pass(LIVE_INTERVAL_MS * 2);
    expect(sync).toHaveBeenCalledTimes(3);
    live.stop();
    await pass(LIVE_INTERVAL_MS * 5);
    expect(sync).toHaveBeenCalledTimes(3);
  });

  it('sends several ticks in a row as one, soon', async () => {
    const live = create();
    await pass(0);
    live.changed(); await pass(500);
    live.changed(); await pass(500);
    live.changed();
    expect(sync).toHaveBeenCalledTimes(1);
    await pass(AFTER_CHANGE_MS);
    expect(sync).toHaveBeenCalledTimes(2);
    live.stop();
  });

  it('goes again for a change made while a round was under way', async () => {
    let finish = () => {};
    sync.mockImplementationOnce(() => new Promise<void>((r) => { finish = r; }));
    const live = create();
    live.changed();
    await pass(AFTER_CHANGE_MS * 2);
    expect(sync).toHaveBeenCalledTimes(1);
    finish();
    await pass(AFTER_CHANGE_MS);
    expect(sync).toHaveBeenCalledTimes(2);
    live.stop();
  });

  it('rests while hidden, sends what is waiting on the way out, and starts again on return', async () => {
    const live = create();
    await pass(0);
    live.changed();
    hidden = true;
    live.visibilityChanged();
    await pass(0);
    expect(sync).toHaveBeenCalledTimes(2);
    await pass(LIVE_INTERVAL_MS * 10);
    expect(sync).toHaveBeenCalledTimes(2);
    hidden = false;
    live.visibilityChanged();
    await pass(LIVE_INTERVAL_MS);
    expect(sync).toHaveBeenCalledTimes(4);
    live.stop();
  });

  it('a tick just before leaving the screen is still sent, and a lost connection does not end it', async () => {
    sync.mockRejectedValueOnce(new Error('offline'));
    const live = create();
    await pass(LIVE_INTERVAL_MS);
    expect(sync).toHaveBeenCalledTimes(2);
    live.changed();
    live.stop();
    await pass(0);
    expect(sync).toHaveBeenCalledTimes(3);
  });
});
