// ════════════════════════════════════════════════════════════════════════
// SmartChef — keeping one open screen in step with the other devices
//
// The ordinary sync runs on a timer of minutes or hours. Two people in the
// same shop with the same list need seconds: while a shared list is open it
// is synced every LIVE_INTERVAL_MS, and shortly after each tick. Both stop
// when the screen closes, and pause while nobody is looking.
//
// What to run and whether anyone is looking are handed in, so the timing is
// tested without a window or a server (hooks/useLiveShoppingList.ts).
// ════════════════════════════════════════════════════════════════════════

export const LIVE_INTERVAL_MS = 15_000;
/** Several ticks in a row go out together. */
export const AFTER_CHANGE_MS = 1_500;

export interface LiveSync {
  /** Something was changed here: send it soon. */
  changed(): void;
  /** The app went to the background or came back. */
  visibilityChanged(): void;
  stop(): void;
}

export function createLiveSync({ sync, isHidden }: { sync: () => Promise<unknown>; isHidden: () => boolean }): LiveSync {
  let running = false;
  let dirty = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule(delay: number): void {
    clearTimeout(timer);
    if (!stopped) timer = setTimeout(() => void run(), delay);
  }

  async function run(): Promise<void> {
    clearTimeout(timer);
    if (running) return;
    if (isHidden() && !dirty) return; // visibilityChanged() starts it again
    running = true;
    dirty = false;
    try {
      await sync();
    } catch (err) {
      // No connection deep inside a shop is normal: the next round tries again.
      console.warn('SmartChef: live sync failed:', err);
    } finally {
      running = false;
      // A change made during the round may have missed it.
      if (dirty && stopped) void run();
      else schedule(dirty ? AFTER_CHANGE_MS : LIVE_INTERVAL_MS);
    }
  }

  void run();
  return {
    changed() {
      dirty = true;
      if (!running) schedule(AFTER_CHANGE_MS);
    },
    visibilityChanged() {
      // Going away: send what is waiting while there is still time.
      if (!isHidden() || dirty) void run();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      if (dirty) void run();
    },
  };
}
