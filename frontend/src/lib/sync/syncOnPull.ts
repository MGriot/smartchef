// What pulling a page down does: one ordinary sync cycle in standalone
// mode, or with a server the queued changes and a fresh copy.

import { isStandaloneMode } from '../standalone';
import { reportSyncFinished } from './syncStatus';

export type PullOutcome = 'done' | 'not-set-up';

/** Rejects with a message to show when the sync could not run. */
export async function syncOnPull(): Promise<PullOutcome> {
  if (await isStandaloneMode()) {
    const [{ getSyncEngine }, gitSync] = await Promise.all([import('./syncSettings'), import('./gitSync')]);
    const isSetUp = (await getSyncEngine()) === 'v2'
      ? (await (await import('./syncV2Runner')).getV2Store()) !== null
      : await gitSync.hasConfiguredRemote();
    if (!isSetUp) return 'not-set-up';
    await gitSync.syncNow();
    return 'done';
  }
  const { isServerReachable, runOfflineSync } = await import('../offlineSync');
  if (!(await isServerReachable())) throw new Error('The server cannot be reached.');
  await runOfflineSync();
  reportSyncFinished(1); // every open screen reads the server again
  return 'done';
}
