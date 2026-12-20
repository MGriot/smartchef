// ════════════════════════════════════════════════════════════════════════
// SmartChef — syncing when the app is opened
//
// "Opened" is more than launched: the phone brings the app back from the
// background, or a window that was never closed is clicked again. Each of
// those syncs, so what the other devices sent shows up without waiting for
// the timer, which can be set to hours.
//
// The first moments after opening are also when a sync most often fails: a
// phone that was asleep has no connection for a few seconds. One failure
// used to mean nothing more until the next timer tick, so it is tried again
// shortly after, and as soon as the connection returns.
//
// What to run and whether anyone is looking are handed in, so the timing is
// tested without a window or a server (gitSync.ts startFolderSyncWatcher()
// wires it up).
// ════════════════════════════════════════════════════════════════════════

/** Clicking back and forth between two windows is not opening the app. */
export const MIN_GAP_MS = 20_000;
export const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];

export interface OpenSync {
  /** The app was launched, resumed, or its window was clicked again. */
  opened(): void;
  /** The connection is back. */
  online(): void;
  /** The timer: always syncs. */
  tick(): void;
}

export function createOpenSync({ sync, isHidden }: { sync: () => Promise<unknown>; isHidden: () => boolean }): OpenSync {
  let running = false;
  let failed = false;
  let lastSuccess: number | null = null;
  let retries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  async function run(): Promise<void> {
    if (running) return;
    clearTimeout(retryTimer);
    running = true;
    try {
      await sync();
      failed = false;
      retries = 0;
      lastSuccess = Date.now();
    } catch (err) {
      console.error('SmartChef: sync failed:', err);
      failed = true;
      const delay = RETRY_DELAYS_MS[retries++];
      // Nobody is looking: the next opening syncs anyway.
      if (delay !== undefined) retryTimer = setTimeout(() => { if (!isHidden()) void run(); }, delay);
    } finally {
      running = false;
    }
  }

  return {
    opened() {
      if (!failed && lastSuccess !== null && Date.now() - lastSuccess < MIN_GAP_MS) return;
      retries = 0;
      void run();
    },
    online() {
      if (!failed) return;
      retries = 0;
      void run();
    },
    tick() {
      retries = 0;
      void run();
    },
  };
}
