import { useCallback, useEffect, useRef } from 'react';
import { isNative } from '../lib/api';
import { isStandaloneMode } from '../lib/standalone';
import { createLiveSync, type LiveSync } from '../lib/sync/liveSync';

/** Keeps an open shopping list in step with everyone else shopping from it
 *  (lib/sync/liveSync.ts). Returns what to call after ticking an item.
 *
 *  Standalone: a light sync, whose changes reach the page through
 *  useOnSynced(). With a server the list is simply read again. */
export function useLiveShoppingList(listId: string | undefined, refetch: () => Promise<unknown>): () => void {
  const latest = useRef(refetch);
  useEffect(() => { latest.current = refetch; });
  const live = useRef<LiveSync | null>(null);

  useEffect(() => {
    if (!listId) return;
    const sync = async () => {
      if (!isNative() || !(await isStandaloneMode())) return latest.current();
      const { syncPlanningNow } = await import('../lib/sync/syncV2Runner');
      return syncPlanningNow();
    };
    const session = createLiveSync({ sync, isHidden: () => document.hidden });
    live.current = session;
    document.addEventListener('visibilitychange', session.visibilityChanged);
    return () => {
      document.removeEventListener('visibilitychange', session.visibilityChanged);
      session.stop();
      live.current = null;
    };
  }, [listId]);

  return useCallback(() => live.current?.changed(), []);
}
