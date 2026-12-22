// ════════════════════════════════════════════════════════════════════════
// SmartChef — running sync v2 in the app, and moving a device onto it
// (docs/plans/2026-11-01-sync-v2-change-log.md, phases 2–3)
//
// gitSync.syncNow() hands over to syncNowV2() once this device's engine is
// 'v2' (syncSettings.ts getSyncEngine), so every existing trigger — start-
// up, the interval, resume, the Sync Now button — runs the new cycle with
// no change of its own, and the result keeps the SyncResult shape the
// status banner and Account page already read.
//
// Moving onto v2 (switchToSyncV2):
//   1. one last git sync, so this device starts from what the others have;
//   2. the change log is switched on and the engine set to 'v2';
//   3. the whole library is re-serialized once — every entity through
//      writeEntityFile(), which now records it — so the log starts with a
//      full picture of this device rather than only future edits;
//   4. a first v2 cycle publishes it and reads any device that moved first.
// Devices move one at a time; values every device already agrees on are
// equal and merge silently, so the first v2 cycles only settle what the
// git era had not.
//
// The store is the same place the git era syncs through: the Sync Folder,
// under its own `smartchef-v2/` root (lib/changeLog/store.ts), or the same
// git server, on its own `smartchef-v2` branch (lib/changeLog/gitStore.ts).
// ════════════════════════════════════════════════════════════════════════

import { Preferences } from '@capacitor/preferences';
import { storeFromTransport, type SyncStore } from '../changeLog/store';
import { openLibraryStore, type Keyring } from '../changeLog/libraryStore';
import { defaultImageFs } from '../localImages';
import {
  getConflictPolicy, getDropboxConfig, getEncryptNewLibrary, getGitRemoteConfig, getLibraryKey, getSyncEngine, getSyncMode, getWebDavConfig, isV2OnlyMode, setLibraryKey, setSyncEngine,
} from './syncSettings';

/** This device's library key, kept in its settings. */
export const deviceKeyring: Keyring = { get: getLibraryKey, set: setLibraryKey, encryptNew: getEncryptNewLibrary };
import { reportSyncFinished, reportSyncStarted, LAST_SYNC_KEY } from './syncStatus';
import type { SyncResult } from './gitSync';

/** The store this device syncs through, or null when none is set up. */
export async function getV2Store(): Promise<SyncStore | null> {
  const mode = await getSyncMode();
  if (mode === 'webdav') {
    const config = await getWebDavConfig();
    if (!config) return null;
    const { createWebDavStore } = await import('../changeLog/webdavStore');
    return createWebDavStore(config);
  }
  if (mode === 'dropbox') {
    const config = await getDropboxConfig();
    if (!config) return null;
    const { createDropboxStore } = await import('../changeLog/dropboxStore');
    return createDropboxStore(config);
  }
  if (mode === 'git-remote') {
    const config = await getGitRemoteConfig();
    if (!config) return null;
    const [{ gitfs }, { getHiddenCloneDir }, { createGitStore }, { isomorphicGitRemote }, { getDeviceName }] = await Promise.all([
      import('../gitfs'), import('./hiddenClone'), import('../changeLog/gitStore'), import('../changeLog/gitStoreRemote'), import('./gitSync'),
    ]);
    // Its own small repository beside the Hidden Clone, never inside it.
    const dir = `${(await getHiddenCloneDir()).replace(/\/+$/, '')}-v2`;
    const gitdir = `${dir}/.git`;
    return createGitStore({ fs: gitfs, dir, gitdir, remote: isomorphicGitRemote(gitfs, dir, gitdir, config), message: `Sync from ${await getDeviceName()}` });
  }
  const { getConfiguredRemoteTransport } = await import('./gitSync');
  const transport = await getConfiguredRemoteTransport();
  return transport ? storeFromTransport(transport) : null;
}

let lastCycle: Promise<unknown> = Promise.resolve();

/** One cycle after another. syncOnceV2() would share one already running,
 *  which may be past sending the change this caller was started for. */
function afterLastCycle<T>(run: () => Promise<T>): Promise<T> {
  const mine = lastCycle.then(run);
  lastCycle = mine.catch(() => {});
  return mine;
}

/** A small, frequent cycle for a screen kept live (liveSync.ts): the change
 *  log only, without images, shared cookbooks, or the scan for unrecorded
 *  rows, all of which the ordinary cycle does. Nothing on the classic
 *  engine, which does not carry the planning data. */
export async function syncPlanningNow(): Promise<void> {
  if ((await getSyncEngine()) !== 'v2') return;
  return afterLastCycle(async () => {
    const raw = await getV2Store();
    if (!raw) return;
    const [{ getDeviceId, getDeviceName, recordSuccessfulPush }, { syncOnceV2 }] = await Promise.all([import('./gitSync'), import('../../services/syncV2.local')]);
    let applied = 0;
    reportSyncStarted();
    try {
      const report = await syncOnceV2(openLibraryStore(raw, deviceKeyring), {
        device: await getDeviceId(), deviceName: await getDeviceName(), policy: await getConflictPolicy(),
      });
      applied = report.pulledChanges;
      await recordSuccessfulPush();
    } finally {
      reportSyncFinished(applied);
    }
  });
}

let fullCycle: Promise<SyncResult> | null = null;

/** The ordinary cycle. Callers asking while one is under way share it. */
export function syncNowV2(): Promise<SyncResult> {
  fullCycle ??= afterLastCycle(runFullCycle).finally(() => { fullCycle = null; });
  return fullCycle;
}

async function runFullCycle(): Promise<SyncResult> {
  const { getDeviceId, getDeviceName, recordSuccessfulPush } = await import('./gitSync');
  const { syncOnceV2 } = await import('../../services/syncV2.local');
  const lastSyncAt = new Date().toISOString();
  const result: SyncResult = {
    applied: 0, appliedByType: {}, committed: false, lastSyncAt, conflicts: 0, autoResolved: 0,
    pushedObjects: 0, pulledObjects: 0, failedEntities: [], stuck: 0, entityScanCounts: {},
  };

  await publishRowsAhead();
  const raw = await getV2Store();
  if (!raw) return result;
  const store = openLibraryStore(raw, deviceKeyring);

  reportSyncStarted();
  try {
    const report = await syncOnceV2(store, {
      device: await getDeviceId(), deviceName: await getDeviceName(), policy: await getConflictPolicy(), images: defaultImageFs(),
    });
    result.applied = report.pulledChanges;
    result.conflicts = report.conflicts;
    result.pushedObjects = report.pushedChanges + report.imagesUploaded;
    result.pulledObjects = report.pulledChanges + report.imagesDownloaded;
    result.failedEntities = report.failed;
    // syncOnceV2() returning means this device's whole log is published:
    // an upload that fails throws before here. That is exactly what the
    // stale-push banner asks about.
    await recordSuccessfulPush();
    if (report.incompleteDevices.length > 0) {
      console.info(`SmartChef: still waiting on part of the log of ${report.incompleteDevices.length} device(s) — the next sync continues`);
    }
    // Shared cookbooks after the library: a recipe's move into one arrives
    // through the library's own log first.
    const cookbooks = await import('../../services/sharedCookbooks.local');
    if ((await cookbooks.listCookbooks()).length > 0) {
      const results = await cookbooks.syncCookbooks({
        device: await getDeviceId(), deviceName: await getDeviceName(), policy: await getConflictPolicy(), images: defaultImageFs(),
      });
      for (const r of results) {
        if (!r.report) { console.warn(`SmartChef: syncing the shared cookbook "${r.name}" failed:`, r.error); continue; }
        result.applied += r.report.pulledChanges;
        result.conflicts += r.report.conflicts;
        result.failedEntities.push(...r.report.failed);
      }
    }
    await Preferences.set({ key: LAST_SYNC_KEY, value: lastSyncAt });
  } finally {
    reportSyncFinished(result.applied);
  }

  try {
    const { autoResolvePendingConflicts } = await import('../../services/conflicts.local');
    result.autoResolved = (await autoResolvePendingConflicts(await getConflictPolicy())).resolved;
  } catch (err) {
    console.warn('SmartChef: auto-resolving pending conflicts failed:', err);
  }
  try {
    const { importLegacySettingsOnce, refreshSettingsAfterSync } = await import('../../services/settings.local');
    await importLegacySettingsOnce();
    await refreshSettingsAfterSync();
  } catch (err) {
    console.warn('SmartChef: refreshing synced settings failed:', err);
  }
  return result;
}

/** Rows changed without going through writeEntityFile (bulk SQL, a merge
 *  tool) are recorded before the cycle, so they travel in it. */
export async function publishRowsAhead(): Promise<void> {
  try {
    const { publishRowsAheadOfRepo, publishUnrecordedDeletions, publishUnloggedCooks } = await import('../../services/syncReconcile.local');
    await publishRowsAheadOfRepo();
    await publishUnrecordedDeletions();
    await publishUnloggedCooks();
  } catch (err) {
    console.warn('SmartChef: recording local changes before sync failed:', err);
  }
}

/** Every entity, once, through writeEntityFile() — which records it into
 *  the change log once the engine is 'v2'. */
export async function recordWholeLibrary(): Promise<void> {
  const [ingredients, { resyncAllRecipes }, { resyncAllTags }, { resyncAllTechniques }, { resyncAllProfiles }, { resyncAllSettings }] = await Promise.all([
    import('../../services/ingredients.local'),
    import('../../services/recipes.local'),
    import('../../services/tags.local'),
    import('../../services/techniques.local'),
    import('../../services/profiles.local'),
    import('../../services/settings.local'),
  ]);
  await resyncAllSettings();
  await ingredients.resyncAllCategories();
  await ingredients.resyncAllUnits();
  await resyncAllTags();
  await ingredients.resyncAllTools();
  await resyncAllTechniques();
  await ingredients.resyncAllIngredients();
  await resyncAllProfiles();
  await resyncAllRecipes();
  const [planning, { resyncAllMenus }, { resyncAllShoppingLists }, { resyncAllPantryItems }] = await Promise.all([
    import('../../services/collections.local'),
    import('../../services/menus.local'),
    import('../../services/shopping.local'),
    import('../../services/pantry.local'),
  ]);
  await planning.resyncAllCollections();
  await resyncAllMenus();
  await resyncAllShoppingLists();
  await resyncAllPantryItems();
  await planning.resyncAllCookLog();
}

/** Moves this device onto sync v2. See the header for the steps. */
export async function switchToSyncV2(): Promise<SyncResult> {
  const gitSync = await import('./gitSync');
  try {
    await gitSync.syncNow();
  } catch (err) {
    // A last git sync is a courtesy, not a requirement: the v2 merge settles
    // anything the git era had not.
    console.warn('SmartChef: last git sync before switching failed:', err);
  }
  const { setChangeLogEnabled } = await import('../../services/changeLog.local');
  await setChangeLogEnabled(true);
  await setSyncEngine('v2');
  await recordWholeLibrary();
  return syncNowV2();
}

/** Back to the git engine on this device. The change log is kept (and
 *  stops recording), so switching forward again resumes where it was.
 *  Not available on WebDAV or Dropbox, which only v2 can sync through. */
export async function switchBackToGit(): Promise<void> {
  if (isV2OnlyMode(await getSyncMode())) throw new Error('WebDAV and Dropbox sync only with the new engine. Pick a Sync Folder or a git server first.');
  const { setChangeLogEnabled } = await import('../../services/changeLog.local');
  await setSyncEngine('git');
  await setChangeLogEnabled(false);
}
