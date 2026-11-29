// ════════════════════════════════════════════════════════════════════════
// SmartChef — Setup File, the parts that touch the device
//
// setupConfigFile.ts is pure: payload in, encrypted text out, and back. This
// module is the other half — reading the current Folder Sync settings into a
// payload, writing the result somewhere the user can find it, and applying
// an imported one. Kept apart so the crypto stays testable with no mocks and
// no platform branching.
//
// Saving the file goes through lib/fileExport.ts, like every other export:
// Electron's native save dialog, Android's system "save as" picker, the
// browser's download. It used to write straight into Documents/SmartChef on
// Android, which needs a storage permission below API 30 that the app does
// not declare; the picker needs none, and lets the user put the file
// somewhere a file manager, a USB connection or a messaging app can reach.
// ════════════════════════════════════════════════════════════════════════

import { saveExportFile } from './fileExport';
import {
  decodeSetupFile,
  encodeSetupFile,
  setupFileName,
  type SetupFilePayload,
} from './setupConfigFile';
import {
  getGitRemoteConfig,
  getSyncInterval,
  getSyncMode,
  setGitRemoteConfig,
  setSyncInterval,
  setSyncMode,
  clearGitRemoteConfig,
} from './sync/syncSettings';

/** Where the exported file ended up, in whatever terms that platform can
 *  offer: an absolute path on Electron, the name the user gave it in the
 *  Android picker, and nothing meaningful on the web (the browser owns it). */
export interface SetupFileDestination {
  kind: 'electron' | 'android' | 'web';
  /** Human-readable, for "Saved to …". Absent on the web. */
  location?: string;
  fileName: string;
}

/** Everything portable about this device's Folder Sync setup.
 *
 *  The sync folder itself is not portable and is left out on purpose — see
 *  the header of setupConfigFile.ts. */
export async function buildSetupPayload(deviceName?: string | null): Promise<SetupFilePayload> {
  const [{ getSyncEngine, getWebDavConfig, getDropboxConfig, getLibraryKey }, { formatRecoveryKey }] = await Promise.all([
    import('./sync/syncSettings'), import('./changeLog/libraryStore'),
  ]);
  const [mode, interval, gitRemote, engine, webdav, dropbox, libraryKey] = await Promise.all([
    getSyncMode(),
    getSyncInterval(),
    getGitRemoteConfig(),
    getSyncEngine(),
    getWebDavConfig(),
    getDropboxConfig(),
    getLibraryKey(),
  ]);
  return {
    exportedAt: new Date().toISOString(),
    exportedBy: deviceName ?? undefined,
    sync: {
      mode,
      interval,
      gitRemote: gitRemote
        ? {
            url: gitRemote.url,
            username: gitRemote.username,
            token: gitRemote.token,
            corsProxy: gitRemote.corsProxy,
          }
        : null,
      engine,
      webdav: mode === 'webdav' && webdav ? webdav : null,
      dropbox: mode === 'dropbox' && dropbox ? dropbox : null,
      libraryKey: libraryKey ? formatRecoveryKey(libraryKey) : null,
    },
    cookbooks: await (await import('../services/sharedCookbooks.local')).listCookbooks(),
  };
}

/** Encrypts the current settings and writes the file. Resolves to null when
 *  the user cancelled the native dialog — a cancel is not an error. */
export async function exportSetupFile(
  passphrase: string,
  deviceName?: string | null,
): Promise<SetupFileDestination | null> {
  const payload = await buildSetupPayload(deviceName);
  const contents = await encodeSetupFile(payload, passphrase);
  const fileName = setupFileName();

  // Save only, no share sheet: the file carries a sync token, encrypted or
  // not, and the point is to put it somewhere the user chose, not to post it.
  const saved = await saveExportFile(
    { fileName, mimeType: 'application/octet-stream', data: contents },
    { dialogTitle: 'Save your SmartChef setup file' },
  );
  return saved ? { kind: saved.kind, location: saved.location, fileName } : null;
}

/** What applying an imported payload actually changed, for the summary the
 *  UI shows afterwards. */
export interface AppliedSetup {
  mode: SetupFilePayload['sync']['mode'];
  remoteUrl: string | null;
  hasToken: boolean;
  /** True when this device still has to be pointed at a folder itself. */
  needsSyncFolder: boolean;
}

/** Writes an imported payload into this device's settings.
 *
 *  Order matters: the git-remote config is written before the mode is
 *  switched, so a sync cycle that fires in between never sees "Git Remote
 *  mode, configured against nothing". */
export async function applySetupPayload(payload: SetupFilePayload): Promise<AppliedSetup> {
  const { mode, interval, gitRemote } = payload.sync;

  if (gitRemote) {
    await setGitRemoteConfig({
      url: gitRemote.url,
      username: gitRemote.username,
      // Explicit null rather than undefined: undefined means "keep whatever
      // token is already stored" to setGitRemoteConfig, which would quietly
      // leave a previous device's token in place on a re-import.
      token: gitRemote.token ?? null,
      corsProxy: gitRemote.corsProxy,
    });
  } else if (mode === 'folder') {
    // A folder-mode file is a statement that this device is not using a
    // remote. Leaving a half-configured one behind would keep showing its
    // URL in the settings card under a mode that never reads it.
    await clearGitRemoteConfig();
  }

  if (payload.sync.webdav) {
    const { setWebDavConfig } = await import('./sync/syncSettings');
    await setWebDavConfig(payload.sync.webdav);
  }
  if (payload.sync.dropbox) {
    const { setDropboxConfig } = await import('./sync/syncSettings');
    await setDropboxConfig(payload.sync.dropbox);
  }
  if (Array.isArray(payload.cookbooks) && payload.cookbooks.length > 0) {
    const { joinCookbooks } = await import('../services/sharedCookbooks.local');
    await joinCookbooks(payload.cookbooks);
  }
  if (payload.sync.libraryKey) {
    const [{ setLibraryKey }, { parseRecoveryKey }] = await Promise.all([import('./sync/syncSettings'), import('./changeLog/libraryStore')]);
    const key = parseRecoveryKey(payload.sync.libraryKey);
    if (key) await setLibraryKey(key);
  }
  // The library's other devices sync with v2: this one joins them. A device
  // being set up has nothing of its own to publish yet, so no whole-library
  // seed is needed — every later save is recorded in full the first time.
  if (payload.sync.engine === 'v2' || mode === 'webdav' || mode === 'dropbox') {
    const [{ setSyncEngine }, { setChangeLogEnabled }] = await Promise.all([
      import('./sync/syncSettings'), import('../services/changeLog.local'),
    ]);
    await setChangeLogEnabled(true);
    await setSyncEngine('v2');
  }

  await setSyncInterval(interval);
  await setSyncMode(mode);

  return {
    mode,
    remoteUrl: gitRemote?.url ?? null,
    hasToken: !!gitRemote?.token,
    needsSyncFolder: mode === 'folder',
  };
}

/** Reads a picked file, decrypts it and applies it in one step. Every
 *  failure arrives as a SetupFileError with a `kind` the caller can render. */
export async function importSetupFile(file: File, passphrase: string): Promise<AppliedSetup> {
  const payload = await decodeSetupFile(await file.text(), passphrase);
  return applySetupPayload(payload);
}
