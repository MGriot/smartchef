import React, { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { useNavigate, Link, useSearchParams } from 'react-router-dom';
import AppLayout from '../components/AppLayout';
import ImageUrlInput from '../components/ImageUrlInput';
import DiscoverSourcesCard from '../components/DiscoverSourcesCard';
import { useStore } from '../store/app.store';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n';
import ConflictsCard from '../components/sync/ConflictResolver';
import SharedCookbooksCard from '../components/sync/SharedCookbooks';
import DropboxConnect from '../components/sync/DropboxConnect';
import Modal, { ModalCancelButton, ModalSubmitButton } from '../components/Modal';
// Module-level helpers below take `t` as a parameter rather than reaching
// for a singleton: they are plain functions, not components, so there is no
// hook to call — and passing it keeps them re-rendering with the language.
import type { TFunction } from 'i18next';
import { stalePush } from '../lib/sync/syncStatus';
import type { SettingScope } from '../lib/sync/syncSettings';
import { ACCENT_SCHEME, getSetting } from '../lib/settingsRegistry';
import { applyAccentScheme } from '../lib/applySettings';
import type { StuckEntity } from '../services/syncReconcile.local';
import { useLanguages, useUiAndContentLanguage } from '../hooks/useLanguages';
import { hasUiBundle, isValidLanguageCode, languageLabel, normalizeLanguageCode } from '../lib/languages';
import { persistUiLang } from '../lib/uiLanguage';
import type { ThemeMode } from '../store/app.store';
import { apiFetch, isNative, getServerUrl } from '../lib/api';
import { AVATAR_PRESETS, DEFAULT_AVATAR, currentAvatarUrl } from '../lib/avatarPresets';
import { ResolvedImage } from '../components/CoverImage';
import type { StandaloneProfile } from '../lib/standalone';
import type { MigrationSummary } from '../lib/storageMigration';
import type { SyncResult, ReplacePreview } from '../lib/sync/gitSync';
import type { TransferProgress } from '../lib/sync/gitObjectTransport';
import type { SyncInterval, SyncIntervalUnit, GitRemoteAccessProblem, ConflictPolicy, SyncMode } from '../lib/sync/syncSettings';
import type { RemoteAccessKind, RemoteAccessResult } from '../lib/sync/remoteAccessProbe';
import { RemoteAccessNotice } from '../components/RemoteAccessNotice';
import { checkTokenShape } from '../lib/sync/tokenShape';
import { ExportSetupFileDialog, ImportSetupFileDialog } from '../components/SetupFileDialog';
import type { AppliedSetup } from '../lib/setupFileTransfer';
import { useFileExport } from '../hooks/useFileExport';
import LlmModelPicker from '../components/LlmModelPicker';
import type { LlmProvider } from '../lib/llmSettings';

// How each verdict reads. Only 'writable' is a success; the amber group is
// "this works for reading and will never upload", which is precisely the
// state that used to render as a green "credentials accepted".
const TEST_RESULT_TONE: Record<RemoteAccessKind, string> = {
  writable: 'text-emerald-700',
  'read-only': 'text-amber-700 dark:text-amber-300',
  'token-rejected': 'text-amber-700 dark:text-amber-300',
  'no-credentials': 'text-amber-700 dark:text-amber-300',
  'malformed-token': 'text-amber-700 dark:text-amber-300',
  'not-found': 'text-red-600',
  unreachable: 'text-red-600',
};

const TEST_RESULT_ICON: Record<RemoteAccessKind, string> = {
  writable: 'check_circle',
  'read-only': 'warning',
  'token-rejected': 'warning',
  'no-credentials': 'warning',
  'malformed-token': 'warning',
  'not-found': 'error',
  unreachable: 'error',
};

interface SyncPeer {
  deviceId: string;
  deviceName: string;
  lastSeenAt: string;
}

interface DeviceRecord {
  deviceId: string;
  deviceName: string;
  platform: 'android' | 'electron';
  lastSyncAt: string;
}

interface SyncStatus {
  enabled: boolean;
  deviceId: string;
  deviceName: string;
  lastSyncAt?: string | null;
  peers?: SyncPeer[];
}

interface SyncSummary {
  categories: number; tools: number; techniques: number; tags: number;
  ingredients: number; recipes: number;
  conflicts: string[];
}

// The entity types a sync cycle counts. Only the KEYS are listed here — the
// words come from `account.entity.*`, which is plural-aware, so "1 recipe"
// reads correctly in every language rather than being pluralised by an `s`
// this file appends itself.
const SYNC_SUMMARY_TYPES = ['categories', 'tools', 'techniques', 'tags', 'ingredients', 'recipes'] as const;

function SyncSummaryPanel({ summary }: { summary: SyncSummary }) {
  const { t } = useTranslation();
  const changes = SYNC_SUMMARY_TYPES
    .map((key) => ({ key, count: summary[key] }))
    .filter((c) => c.count > 0);

  return (
    <div className="mt-4 p-4 bg-zinc-50 dark:bg-zinc-900 rounded-2xl space-y-2">
      {changes.length === 0 && (summary.conflicts ?? []).length === 0 ? (
        <p className="text-xs text-zinc-400 dark:text-zinc-500 font-medium">{t('account.sync.nothingChanged')}</p>
      ) : (
        <>
          {changes.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {changes.map((c) => (
                <span key={c.key} className="px-2.5 py-1 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg text-[11px] font-bold text-zinc-600 dark:text-zinc-400">
                  {t(`account.entity.${c.key}`, { count: c.count })}
                </span>
              ))}
            </div>
          )}
          {(summary.conflicts ?? []).length > 0 && (
            <div className="space-y-1 pt-1">
              {summary.conflicts.map((msg, i) => (
                <p key={i} className="text-[11px] text-amber-700 leading-snug flex items-start gap-1.5">
                  <span className="material-symbols-outlined text-[13px] shrink-0 mt-px">warning</span>
                  {msg}
                </p>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** The singular entity names Structured Merge reports against, mapped to
 *  the plural-aware `account.entity.*` keys. An unknown type falls back to
 *  its own raw name rather than being guessed at with an English "s". */
/** A stuck entity's raw SQLite error, said in a sentence a cook can act on.
 *  The raw text is still in the console; this is the line on the screen. */
function stuckReason(t: TFunction, error: string): string {
  const e = error.toLowerCase();
  if (e.includes('unique constraint failed')) return t('account.folderSync.stuck.reasonDuplicateName');
  if (e.includes('foreign key constraint failed')) return t('account.folderSync.stuck.reasonMissingReference');
  return t('account.folderSync.stuck.reasonUnknown');
}

const ENTITY_TYPE_KEY: Record<string, string> = {
  recipe: 'recipes', ingredient: 'ingredients', tool: 'tools', tag: 'tags', technique: 'techniques', profile: 'profiles',
  category: 'categories', unit: 'units', setting: 'settings',
  menu: 'menus', shopping_list: 'shopping_lists', pantry_item: 'pantry', collection: 'collections', cook_log: 'cook_log',
};

/** "3 recipes, 5 ingredients" — the "which type" half of what a sync cycle
 *  pulled in, since a bare count doesn't say whether it was recipes,
 *  ingredients, or something else. Empty string (not "0 changes") when
 *  there's nothing to break down, so callers fall back to a plain count. */
function formatAppliedByType(t: TFunction, byType: Partial<Record<string, number>>): string {
  return Object.entries(byType)
    .filter(([, count]) => (count ?? 0) > 0)
    .map(([type, count]) => {
      const key = ENTITY_TYPE_KEY[type];
      return key ? t(`account.entity.${key}`, { count }) : `${count} ${type}`;
    })
    .join(', ');
}

// Diagnostic-only, not user-facing polish: "remote files this device's
// tree walk actually found" per entity type, independent of whether any
// of them ended up applied — see MergeBridgeResult.entityScanCounts for
// why. A type that's supposed to have entries but reads 0 here means the
// gap is upstream of Structured Merge entirely (the fetch, or which
// commit got resolved as "remote"), not the merge/write logic downstream.
function formatScanCounts(counts: Record<string, { remoteFiles: number; localFiles: number }>): string {
  return Object.entries(counts)
    .map(([type, c]) => `${type} ${c.remoteFiles}↓/${c.localFiles}↑`)
    .join(', ');
}

function formatRelativeTime(t: TFunction, iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.round(diffMs / 60000);
  if (mins < 1) return t('account.time.justNow');
  if (mins < 60) return t('account.time.minutesAgo', { count: mins });
  const hours = Math.round(mins / 60);
  if (hours < 24) return t('account.time.hoursAgo', { count: hours });
  return t('account.time.daysAgo', { count: Math.round(hours / 24) });
}

const SYNC_INTERVAL_PRESETS: SyncInterval[] = [
  { value: 5, unit: 'minutes' },
  { value: 30, unit: 'minutes' },
  { value: 1, unit: 'hours' },
  { value: 1, unit: 'days' },
  { value: 1, unit: 'weeks' },
];

const SYNC_INTERVAL_UNIT_ABBREV: Record<SyncIntervalUnit, string> = {
  minutes: 'm', hours: 'h', days: 'd', weeks: 'w', months: 'mo',
};

function formatSyncInterval(interval: SyncInterval): string {
  return `${interval.value}${SYNC_INTERVAL_UNIT_ABBREV[interval.unit]}`;
}

/** One labelled group of settings inside a card: an icon, a title, one
 *  sentence on what the group is for, then its controls. */
function SettingsGroup({ icon, title, hint, children }: { icon: string; title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="border-t border-zinc-100 dark:border-zinc-800 pt-6 first:border-t-0 first:pt-0">
      <div className="flex items-start gap-3 mb-4">
        <span className="material-symbols-outlined text-primary text-[20px] mt-0.5">{icon}</span>
        <div>
          <h3 className="text-sm font-black text-zinc-900 dark:text-zinc-100">{title}</h3>
          {hint && <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">{hint}</p>}
        </div>
      </div>
      <div className="space-y-5">{children}</div>
    </section>
  );
}

function FolderSyncCard() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [standalone, setStandalone] = useState(false);
  const [electron, setElectron] = useState(false);
  // Sync settings affect the whole shared library across every device, not
  // just this profile — only an admin profile may change them (mirrors the
  // same admin-only gating server mode already applies to Manage Users).
  const [isAdmin, setIsAdmin] = useState(false);
  const [syncMode, setSyncModeState] = useState<SyncMode>('folder');
  const [dropboxConnected, setDropboxConnected] = useState(false);
  const [webdavUrl, setWebdavUrl] = useState('');
  const [webdavUsername, setWebdavUsername] = useState('');
  const [webdavPassword, setWebdavPassword] = useState('');
  const [webdavPasswordSaved, setWebdavPasswordSaved] = useState(false);
  const [savingWebdav, setSavingWebdav] = useState(false);
  const [folderPath, setFolderPath] = useState<string | null>(null);
  const [gitRemoteUrl, setGitRemoteUrl] = useState('');
  const [gitRemoteUsername, setGitRemoteUsername] = useState('');
  const [gitRemoteToken, setGitRemoteToken] = useState('');
  const [gitRemoteTokenConfigured, setGitRemoteTokenConfigured] = useState(false);
  const [gitRemoteTokenTouched, setGitRemoteTokenTouched] = useState(false);
  const [gitRemoteCorsProxy, setGitRemoteCorsProxy] = useState('');
  // Recomputed on every keystroke, but only once the field has been
  // touched — a stored token this build cannot judge must not light up a
  // warning the user did not cause.
  const tokenShapeProblem = gitRemoteTokenTouched ? checkTokenShape(gitRemoteUrl, gitRemoteToken) : null;
  const [showCorsProxy, setShowCorsProxy] = useState(false);
  const [savingGitRemote, setSavingGitRemote] = useState(false);
  const [testingConnection, setTestingConnection] = useState(false);
  const [connectionTestResult, setConnectionTestResult] = useState<RemoteAccessResult | null>(null);
  // Loaded from Preferences rather than component state: the screen that
  // DETECTS a rejected token is first-run setup, which has no way to fix
  // it. This is where it gets fixed, so this is where it has to be shown.
  const [accessProblem, setAccessProblem] = useState<GitRemoteAccessProblem | null>(null);
  const [intervalValue, setIntervalValueState] = useState(5);
  const [intervalUnit, setIntervalUnitState] = useState<SyncIntervalUnit>('minutes');
  const [savingInterval, setSavingInterval] = useState(false);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [deviceName, setDeviceNameState] = useState('');
  const [savedDeviceName, setSavedDeviceName] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [pauseReason, setPauseReason] = useState<string | null>(null);
  // Distinct from lastSyncAt, which advances whenever a cycle COMPLETES —
  // including one that fetched perfectly and pushed nothing, which is
  // exactly the state that hid a week of failed pushes.
  const [lastPushAt, setLastPushAt] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  // Set once the effect below has read the sync settings, so the
  // non-admin card never flashes "not set up" on a configured device.
  const [configLoaded, setConfigLoaded] = useState(false);
  const [resyncingAll, setResyncingAll] = useState(false);
  const [resyncProgress, setResyncProgress] = useState<{ phase: string; done: number; total: number } | null>(null);
  const [repairing, setRepairing] = useState(false);
  const [repairMessage, setRepairMessage] = useState<string | null>(null);
  // Entities sync has given up on. A STANDING condition, so it is read from
  // sync_repair rather than from the last cycle's SyncResult — the old red
  // line only appeared on the syncs that happened to retry them, which is
  // also why the same handful of tools were re-reported forever.
  const [stuckEntities, setStuckEntities] = useState<StuckEntity[]>([]);
  const [retryingStuck, setRetryingStuck] = useState(false);
  // ADR 0006: how a field both devices changed differently is settled.
  const [conflictPolicy, setConflictPolicyState] = useState<ConflictPolicy>('newest');
  // Whether this choice is this device's alone or the library's default
  // for every device that has not made one of its own. Defaults to
  // 'device', which is how every existing install already behaves.
  const [policyScope, setPolicyScope] = useState<SettingScope>('device');
  // Sync v2 (docs/plans/2026-11-01-sync-v2-change-log.md): which engine
  // this device syncs with, and whether a switch is running.
  const [syncEngine, setSyncEngineState] = useState<'git' | 'v2'>('git');
  const [switchingEngine, setSwitchingEngine] = useState(false);
  // Sync v2 encryption: this device's recovery key (shown on request) and
  // whether a library it creates is encrypted.
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [showRecoveryKey, setShowRecoveryKey] = useState(false);
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');
  const [recoveryKeyNote, setRecoveryKeyNote] = useState<string | null>(null);
  const [encryptNew, setEncryptNewState] = useState(true);
  // "Replace with synced data" — preview first, then an explicit confirm.
  const [replacePreview, setReplacePreview] = useState<ReplacePreview | null>(null);
  const [preparingReplace, setPreparingReplace] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [replaceProgress, setReplaceProgress] = useState<{ done: number; total: number } | null>(null);
  const [replaceMessage, setReplaceMessage] = useState<string | null>(null);
  const [choosingFolder, setChoosingFolder] = useState(false);
  const [result, setResult] = useState<SyncResult | null>(null);
  const [progress, setProgress] = useState<TransferProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Setup File (lib/setupConfigFile.ts) — everything above, in one encrypted
  // file, so a second device doesn't mean retyping a repo URL and a token.
  const [exportingSetup, setExportingSetup] = useState(false);
  const [importingSetup, setImportingSetup] = useState(false);
  const [setupImported, setSetupImported] = useState<AppliedSetup | null>(null);

  const refreshDevices = async () => {
    const { listDeviceRecords } = await import('../lib/sync/gitSync');
    setDevices(await listDeviceRecords());
  };

  /** Re-reads exactly what a Setup File import can change, so the card shows
   *  the imported values instead of the ones it loaded at mount. */
  const reloadSyncSettings = async () => {
    const { getSyncMode, getGitRemoteConfig, getSyncInterval, getConflictPolicy, hasConflictPolicyOverride } = await import('../lib/sync/syncSettings');
    const [mode, interval, gitRemoteConfig, policy, overridden] = await Promise.all([
      getSyncMode(),
      getSyncInterval(),
      getGitRemoteConfig(),
      getConflictPolicy(),
      hasConflictPolicyOverride(),
    ]);
    setSyncModeState(mode);
    setConflictPolicyState(policy);
    const { getSyncEngine } = await import('../lib/sync/syncSettings');
    setSyncEngineState(await getSyncEngine());
    setPolicyScope(overridden ? 'device' : 'all-devices');
    setIntervalValueState(interval.value);
    setIntervalUnitState(interval.unit);
    setGitRemoteUrl(gitRemoteConfig?.url ?? '');
    setGitRemoteUsername(gitRemoteConfig?.username ?? '');
    setGitRemoteCorsProxy(gitRemoteConfig?.corsProxy ?? '');
    setShowCorsProxy(!!gitRemoteConfig?.corsProxy);
    setGitRemoteTokenConfigured(!!gitRemoteConfig?.token);
    // An imported token is a brand-new credential, so any problem recorded
    // against the previous one is stale: keep it off the screen until this
    // device has actually tried the new one.
    setGitRemoteToken('');
    setGitRemoteTokenTouched(false);
    setConnectionTestResult(null);
    await refreshSyncHealth();
  };

  // No platform guard: this used to early-return on Electron, on the
  // reasoning that desktop has no separate mirror step to pause. The state
  // is plain Preferences and the banner below is ordinary markup, so both
  // work identically there — and the guard is what let a desktop fail to
  // push for a week while showing nothing at all.
  const refreshSyncHealth = async () => {
    const [{ getSyncPauseReason }, { getLastPushAt }, { getGitRemoteAccessProblem }] = await Promise.all([
      import('../lib/sync/androidMirror'),
      import('../lib/sync/gitSync'),
      import('../lib/sync/syncSettings'),
    ]);
    const [reason, pushedAt, problem] = await Promise.all([
      getSyncPauseReason(),
      getLastPushAt(),
      getGitRemoteAccessProblem(),
    ]);
    setPauseReason(reason);
    setLastPushAt(pushedAt);
    setAccessProblem(problem);
    const { listStuckEntities } = await import('../services/syncReconcile.local');
    setStuckEntities(await listStuckEntities().catch(() => []));
  };

  const handleRetryStuck = async () => {
    setRetryingStuck(true);
    try {
      const { retryStuckEntities } = await import('../services/syncReconcile.local');
      await retryStuckEntities();
      await refreshSyncHealth();
    } finally {
      setRetryingStuck(false);
    }
  };

  useEffect(() => {
    Promise.all([
      import('../lib/standalone').then(({ isStandaloneMode }) => isStandaloneMode()),
      import('../lib/electronBridge').then(({ isElectron }) => isElectron()),
    ]).then(async ([isStandalone, isElectronApp]) => {
      setStandalone(isStandalone);
      setElectron(isElectronApp);
      if (!isStandalone) return;
      const { getActiveProfile } = await import('../lib/standalone');
      setIsAdmin((await getActiveProfile())?.role === 'admin');
      const { getLastSyncAt, getDeviceId, getDeviceName } = await import('../lib/sync/gitSync');
      const { getSyncMode, getGitRemoteConfig, getSyncInterval } = await import('../lib/sync/syncSettings');
      setLastSyncAt(await getLastSyncAt());
      await refreshSyncHealth();
      setDeviceId(await getDeviceId());
      const name = await getDeviceName();
      setDeviceNameState(name);
      setSavedDeviceName(name);
      const interval = await getSyncInterval();
      setIntervalValueState(interval.value);
      setIntervalUnitState(interval.unit);

      const mode = await getSyncMode();
      setSyncModeState(mode);
      const { getSyncEngine, getWebDavConfig, getDropboxConfig, getLibraryKey, getEncryptNewLibrary } = await import('../lib/sync/syncSettings');
      setDropboxConnected(!!(await getDropboxConfig()));
      setSyncEngineState(await getSyncEngine());
      setEncryptNewState(await getEncryptNewLibrary());
      const libraryKey = await getLibraryKey();
      if (libraryKey) setRecoveryKey((await import('../lib/changeLog/libraryStore')).formatRecoveryKey(libraryKey));
      const webdav = await getWebDavConfig();
      if (webdav) {
        setWebdavUrl(webdav.url);
        setWebdavUsername(webdav.username);
        setWebdavPasswordSaved(!!webdav.password);
      }
      const gitRemoteConfig = await getGitRemoteConfig();
      if (gitRemoteConfig) {
        setGitRemoteUrl(gitRemoteConfig.url);
        setGitRemoteUsername(gitRemoteConfig.username ?? '');
        setGitRemoteCorsProxy(gitRemoteConfig.corsProxy ?? '');
        setShowCorsProxy(!!gitRemoteConfig.corsProxy);
        setGitRemoteTokenConfigured(!!gitRemoteConfig.token);
      }

      if (mode === 'folder') {
        await refreshDevices();
        if (isElectronApp) {
          const { getElectronFolder } = await import('../lib/gitfs');
          setFolderPath(await getElectronFolder().catch(() => null));
        } else {
          const { getMirrorState, getSyncPauseReason } = await import('../lib/sync/androidMirror');
          const state = await getMirrorState();
          setFolderPath(state?.treeDisplayName ?? null);
          setPauseReason(await getSyncPauseReason());
        }
      }
      setConfigLoaded(true);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSyncNow = async () => {
    setSyncing(true);
    setError(null);
    setProgress(null);
    try {
      const { syncNow } = await import('../lib/sync/gitSync');
      const r = await syncNow((p) => setProgress(p));
      setResult(r);
      setLastSyncAt(r.lastSyncAt);
      if (syncMode === 'folder') await Promise.all([refreshDevices(), refreshSyncHealth()]);
      else await refreshSyncHealth();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.folderSync.syncFailed'));
    } finally {
      setSyncing(false);
      setProgress(null);
    }
  };

  // A freshly (re-)chosen target has no way to know about rows this device
  // already had before Folder Sync (or this specific sync bug fix) ever
  // existed — normal create/update calls only ever touch the one row
  // involved, so nothing retroactively "catches up" an old row on its own.
  // Re-writing every local row's entity file here means picking a new
  // folder always leaves it correctly populated, not just newly-edited
  // rows — including recovering from a sync target that got wiped/
  // corrupted (as happened testing this against Google Drive earlier).
  // Reused for a git-remote mode switch/reconfigure too — a device newly
  // pointed at a different backend has exactly the same "does this target
  // already reflect everything I have" problem a new folder does.
  // onProgress fires after every single row across all six entity types —
  // a device with a large, never-before-pushed library (recipes especially,
  // each needing its own extra ingredients/steps/tools queries) can take a
  // real while here, with nothing else in the UI otherwise showing it's
  // doing anything until the push phase starts afterward.
  const resyncAllLocalData = async (onProgress?: (phase: string, done: number, total: number) => void) => {
    const [{ resyncAllRecipes }, { resyncAllIngredients, resyncAllTools }, { resyncAllProfiles }, { resyncAllTags }, { resyncAllTechniques }] = await Promise.all([
      import('../services/recipes.local'),
      import('../services/ingredients.local'),
      import('../services/profiles.local'),
      import('../services/tags.local'),
      import('../services/techniques.local'),
    ]);
    await resyncAllIngredients((done, total) => onProgress?.('ingredients', done, total));
    await resyncAllTools((done, total) => onProgress?.('tools', done, total));
    await resyncAllTags((done, total) => onProgress?.('tags', done, total));
    await resyncAllTechniques((done, total) => onProgress?.('techniques', done, total));
    await resyncAllRecipes((done, total) => onProgress?.('recipes', done, total));
    await resyncAllProfiles((done, total) => onProgress?.('profiles', done, total));
  };

  // Exposed as its own button (not just triggered implicitly by Change
  // Folder/Save & Sync) so a device that's already configured can force a
  // full re-serialize+push on demand — e.g. right after updating to a
  // build that fixed a resync gap (tags/techniques were missing entirely
  // until this same release), without needing to re-enter its Sync Folder
  // or Git Remote settings just to trigger one.
  const handleResyncAll = async () => {
    setResyncingAll(true);
    setError(null);
    setResyncProgress(null);
    try {
      await resyncAllLocalData((phase, done, total) => setResyncProgress({ phase, done, total }));
      setResyncProgress(null);
      await handleSyncNow();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.folderSync.couldNotResync'));
    } finally {
      setResyncingAll(false);
      setResyncProgress(null);
    }
  };

  // Recovers from a real, now-fixed bug: an entity's row could get created
  // successfully during a sync while its whole-array fields (steps/
  // ingredients/toolIds) silently failed to write (a global-id collision
  // in writeArrayField() — see gitSync.ts's repairLocalStorage() for the
  // full story). This device's own git history already has the correct
  // data; ordinary Sync Now won't re-trigger the write on its own once
  // there's nothing new from the remote side to pull, so this is the
  // actual fix, not "sync again" (which the failedEntities message below
  // used to suggest, before this button existed to do the right thing).
  const handleRepairLocalStorage = async () => {
    setRepairing(true);
    setError(null);
    setRepairMessage(null);
    try {
      const { repairLocalStorage } = await import('../lib/sync/gitSync');
      const outcome = await repairLocalStorage();
      setRepairMessage(
        outcome.repaired > 0
          ? t('account.folderSync.repaired', { count: outcome.repaired })
          : t('account.folderSync.nothingToRepair')
      );
      if (outcome.failedEntities.length > 0) {
        setError(t('account.folderSync.repairFailedSome', { count: outcome.failedEntities.length }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.folderSync.couldNotRepair'));
    } finally {
      setRepairing(false);
    }
  };

  const handleSyncEngineChange = async (engine: 'git' | 'v2') => {
    if (engine === syncEngine) return;
    if (engine === 'v2' && !window.confirm(t('account.folderSync.engine.confirmSwitch'))) return;
    setSwitchingEngine(true);
    setError(null);
    try {
      const runner = await import('../lib/sync/syncV2Runner');
      if (engine === 'v2') {
        const r = await runner.switchToSyncV2();
        setResult(r);
        setLastSyncAt(r.lastSyncAt);
      } else {
        await runner.switchBackToGit();
      }
      setSyncEngineState(engine);
      const { getLibraryKey } = await import('../lib/sync/syncSettings');
      const libraryKey = await getLibraryKey();
      if (libraryKey) setRecoveryKey((await import('../lib/changeLog/libraryStore')).formatRecoveryKey(libraryKey));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.folderSync.syncFailed'));
    } finally {
      setSwitchingEngine(false);
    }
  };

  const handleSaveRecoveryKey = async () => {
    const [{ parseRecoveryKey, formatRecoveryKey }, { setLibraryKey }] = await Promise.all([
      import('../lib/changeLog/libraryStore'), import('../lib/sync/syncSettings'),
    ]);
    const key = parseRecoveryKey(recoveryKeyInput);
    if (!key) { setRecoveryKeyNote(t('account.folderSync.encryption.invalidKey')); return; }
    await setLibraryKey(key);
    setRecoveryKey(formatRecoveryKey(key));
    setRecoveryKeyInput('');
    setRecoveryKeyNote(t('account.folderSync.encryption.keySaved'));
    await handleSyncNow();
  };

  const handleEncryptNewChange = async (on: boolean) => {
    setEncryptNewState(on);
    const { setEncryptNewLibrary } = await import('../lib/sync/syncSettings');
    await setEncryptNewLibrary(on);
  };

  const handleConflictPolicyChange = async (policy: ConflictPolicy, scope: SettingScope = policyScope) => {
    setConflictPolicyState(policy);
    setPolicyScope(scope);
    const { setConflictPolicy } = await import('../lib/sync/syncSettings');
    await setConflictPolicy(policy, scope);
    if (policy === 'newest') {
      // Switching to automatic settles what is already waiting, too —
      // otherwise the card would keep asking about the old backlog.
      const { autoResolveConflictsNow } = await import('../lib/sync/gitSync');
      await autoResolveConflictsNow();
    }
  };

  const handlePrepareReplace = async () => {
    setPreparingReplace(true);
    setError(null);
    setReplaceMessage(null);
    try {
      const { previewReplaceFromRemote } = await import('../lib/sync/gitSync');
      setReplacePreview(await previewReplaceFromRemote());
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.folderSync.replace.couldNotReplace'));
    } finally {
      setPreparingReplace(false);
    }
  };

  const handleConfirmReplace = async () => {
    setReplacePreview(null);
    setReplacing(true);
    setError(null);
    setReplaceProgress(null);
    try {
      const { replaceLocalWithRemote } = await import('../lib/sync/gitSync');
      const outcome = await replaceLocalWithRemote((done, total) => setReplaceProgress({ done, total }));
      const applied = Object.values(outcome.applied).reduce((n, c) => n + c, 0);
      setReplaceMessage(t('account.folderSync.replace.done', { count: applied, discarded: outcome.discarded }));
      if (outcome.failedEntities.length > 0) {
        setError(t('account.folderSync.failedEntities', {
          count: outcome.failedEntities.length,
          types: outcome.failedEntities.map((f) => f.entityType).join(', '),
        }));
      }
      await refreshSyncHealth();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.folderSync.replace.couldNotReplace'));
    } finally {
      setReplacing(false);
      setReplaceProgress(null);
    }
  };

  const handleChangeFolder = async () => {
    setChoosingFolder(true);
    setError(null);
    try {
      const { pickAndPersistSyncFolder } = await import('../lib/syncFolderPicker');
      const picked = await pickAndPersistSyncFolder();
      if (picked) {
        if (electron) {
          const { resetSyncRepoInit } = await import('../lib/sync/gitSync');
          resetSyncRepoInit();
        }
        setFolderPath(picked.displayName);
        await resyncAllLocalData();
        await handleSyncNow();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.folderSync.couldNotChangeFolder'));
    } finally {
      setChoosingFolder(false);
    }
  };

  const handleSaveDeviceName = async () => {
    const trimmed = deviceName.trim();
    if (!trimmed || trimmed === savedDeviceName) return;
    setSavingName(true);
    try {
      const { setDeviceName } = await import('../lib/sync/gitSync');
      await setDeviceName(trimmed);
      setSavedDeviceName(trimmed);
      await handleSyncNow(); // so devices/<id>.json and the list below reflect it right away
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.folderSync.couldNotSaveDeviceName'));
    } finally {
      setSavingName(false);
    }
  };

  const handleSelectMode = async (mode: SyncMode) => {
    setSyncModeState(mode);
    setError(null);
    setConnectionTestResult(null);
    // WebDAV and Dropbox are saved with their forms (each needs a sign-in
    // before it can sync).
    if (mode === 'webdav' || mode === 'dropbox') return;
    const { setSyncMode } = await import('../lib/sync/syncSettings');
    await setSyncMode(mode);
    if (mode === 'folder' && folderPath) await handleSyncNow();
  };

  /** WebDAV syncs only with sync v2, so saving it also moves this device
   *  onto v2 when it isn't there yet. */
  const handleSaveWebdav = async () => {
    setSavingWebdav(true);
    setError(null);
    try {
      const { setWebDavConfig, setSyncMode, getSyncEngine } = await import('../lib/sync/syncSettings');
      await setWebDavConfig({ url: webdavUrl.trim(), username: webdavUsername.trim(), password: webdavPassword ? webdavPassword : undefined });
      if (webdavPassword) { setWebdavPasswordSaved(true); setWebdavPassword(''); }
      await setSyncMode('webdav');
      if ((await getSyncEngine()) === 'v2') {
        await handleSyncNow();
      } else {
        const runner = await import('../lib/sync/syncV2Runner');
        const r = await runner.switchToSyncV2();
        setResult(r);
        setLastSyncAt(r.lastSyncAt);
        setSyncEngineState('v2');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.folderSync.syncFailed'));
    } finally {
      setSavingWebdav(false);
    }
  };

  /** Dropbox, like WebDAV, syncs only with sync v2: once signed in, this
   *  device moves onto v2 when it isn't there yet. */
  const handleDropboxConnected = async () => {
    setError(null);
    setDropboxConnected(true);
    try {
      const { setSyncMode, getSyncEngine } = await import('../lib/sync/syncSettings');
      await setSyncMode('dropbox');
      if ((await getSyncEngine()) === 'v2') {
        await handleSyncNow();
      } else {
        const runner = await import('../lib/sync/syncV2Runner');
        const r = await runner.switchToSyncV2();
        setResult(r);
        setLastSyncAt(r.lastSyncAt);
        setSyncEngineState('v2');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.folderSync.syncFailed'));
    }
  };

  const handleTestConnection = async () => {
    setTestingConnection(true);
    setConnectionTestResult(null);
    try {
      const [{ probeGitRemoteAccess, persistableProblem }, { getGitRemoteConfig, setGitRemoteAccessProblem }] =
        await Promise.all([import('../lib/sync/remoteAccessProbe'), import('../lib/sync/syncSettings')]);
      // Falls back to the SAVED token when the field was left blank. Passing
      // null here — which is what this did — is how the button managed to
      // test anonymously and then report "credentials accepted" about a
      // token it had never sent.
      const saved = await getGitRemoteConfig();
      const result = await probeGitRemoteAccess({
        url: gitRemoteUrl.trim(),
        username: gitRemoteUsername.trim() || null,
        token: gitRemoteTokenTouched ? (gitRemoteToken.trim() || null) : (saved?.token ?? null),
        corsProxy: gitRemoteCorsProxy.trim() || null,
      });
      setConnectionTestResult(result);
      const problem = persistableProblem(result);
      await setGitRemoteAccessProblem(problem);
      setAccessProblem(problem);
    } finally {
      setTestingConnection(false);
    }
  };

  const handleSaveGitRemote = async () => {
    setSavingGitRemote(true);
    setError(null);
    try {
      const { setGitRemoteConfig } = await import('../lib/sync/syncSettings');
      await setGitRemoteConfig({
        url: gitRemoteUrl.trim(),
        username: gitRemoteUsername.trim() || null,
        // undefined (untouched) leaves whatever token is already saved
        // alone — same leave-blank-to-keep pattern as the AI Provider
        // card's API keys.
        token: gitRemoteTokenTouched ? (gitRemoteToken.trim() || null) : undefined,
        corsProxy: gitRemoteCorsProxy.trim() || null,
      });
      if (gitRemoteTokenTouched) {
        setGitRemoteTokenConfigured(!!gitRemoteToken.trim());
        setGitRemoteToken('');
        setGitRemoteTokenTouched(false);
      }
      await resyncAllLocalData();
      await handleSyncNow();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.folderSync.couldNotSaveGitRemote'));
    } finally {
      setSavingGitRemote(false);
    }
  };

  const handleSaveInterval = async (value: number, unit: SyncIntervalUnit) => {
    setSavingInterval(true);
    try {
      const { setSyncInterval, syncIntervalToMinutes } = await import('../lib/sync/syncSettings');
      const interval: SyncInterval = { value, unit };
      await setSyncInterval(interval);
      const { applySyncIntervalChange } = await import('../lib/sync/gitSync');
      applySyncIntervalChange(syncIntervalToMinutes(interval));
      setIntervalValueState(value);
      setIntervalUnitState(unit);
    } finally {
      setSavingInterval(false);
    }
  };

  if (!standalone) return null;

  // Non-admin profiles can still see sync status and trigger a manual sync
  // (that's just using the existing configuration), but changing WHERE this
  // library syncs to, its credentials, its interval, or device management
  // affects every device sharing this library — reserved for an admin.
  if (!isAdmin) {
    // A non-admin cannot set sync up, so on a device where nobody has, a
    // "Sync now" button would only ever fail: say who can set it up instead.
    const configured = syncMode === 'folder' ? !!folderPath : syncMode === 'git-remote' ? !!gitRemoteUrl : syncMode === 'dropbox' ? dropboxConnected : !!webdavUrl;
    const tone = !configured ? 'idle' : pauseReason || error ? 'warn' : lastSyncAt ? 'ok' : 'idle';
    return (
      <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-10 shadow-sm border border-zinc-100 dark:border-zinc-800 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center gap-4">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <span
              className={`shrink-0 w-11 h-11 rounded-2xl flex items-center justify-center ${
                tone === 'ok'
                  ? 'bg-primary/10 text-primary'
                  : tone === 'warn'
                    ? 'bg-amber-50 text-amber-600 dark:bg-amber-950/40 dark:text-amber-400'
                    : 'bg-zinc-100 text-zinc-400 dark:bg-zinc-800 dark:text-zinc-500'
              }`}
            >
              <span className={`material-symbols-outlined text-[22px] ${syncing ? 'animate-spin' : ''}`}>
                {tone === 'warn' ? 'sync_problem' : configured ? 'sync' : 'sync_disabled'}
              </span>
            </span>
            <div className="min-w-0">
              <h2 className="text-lg font-black text-zinc-900 dark:text-zinc-100 leading-tight">{t('account.folderSync.syncHeading')}</h2>
              <p className="text-sm text-zinc-400 dark:text-zinc-500 font-medium mt-0.5">
                {lastSyncAt
                  ? t('account.folderSync.lastSyncedAt', { when: formatRelativeTime(t, lastSyncAt) })
                  : t('account.folderSync.neverSynced')}
              </p>
            </div>
          </div>
          {configLoaded && configured && (
            <button
              type="button"
              onClick={handleSyncNow}
              disabled={syncing}
              className="shrink-0 w-full sm:w-auto flex items-center justify-center gap-2 px-5 py-3 bg-primary text-white rounded-2xl font-black text-sm hover:bg-primary/90 transition-all active:scale-[0.98] disabled:opacity-60"
            >
              <span className={`material-symbols-outlined text-lg ${syncing ? 'animate-spin' : ''}`}>sync</span>
              {syncing ? t('account.folderSync.syncing') : t('account.folderSync.syncNow')}
            </button>
          )}
        </div>

        {configLoaded && !configured && (
          <p className="text-sm text-zinc-600 dark:text-zinc-300 bg-zinc-50 dark:bg-zinc-800/60 rounded-2xl px-4 py-3">
            {t('account.folderSync.notConfiguredNonAdmin')}
          </p>
        )}

        {pauseReason && (
          <p className="text-xs text-amber-700 bg-amber-50 dark:bg-amber-950/30 dark:text-amber-300 rounded-xl px-4 py-3 flex items-start gap-2">
            <span className="material-symbols-outlined text-[16px] shrink-0">warning</span>
            {t('account.folderSync.syncPaused', { reason: pauseReason })}
          </p>
        )}

        {syncing && progress && (
          <div className="space-y-1">
            <p className="text-xs text-zinc-500 dark:text-zinc-400 font-medium">
              {progress.phase === 'push' ? t('account.folderSync.uploading') : t('account.folderSync.downloading')}{' — '}
              {t('account.folderSync.objectProgress', { done: progress.done, count: progress.total })}
            </p>
            <div className="h-1.5 w-full bg-zinc-100 dark:bg-zinc-800 rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full transition-all ${progress.phase === 'push' ? 'bg-primary' : 'bg-sky-500'}`}
                style={{ width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 100}%` }}
              />
            </div>
          </div>
        )}
        {error && <p className="text-sm text-red-600 dark:text-red-400 font-medium">{error}</p>}

        <p className="flex items-start gap-2 text-xs text-zinc-400 dark:text-zinc-500 border-t border-zinc-100 dark:border-zinc-800 pt-4">
          <span className="material-symbols-outlined text-[16px] shrink-0">lock</span>
          <span>{t('account.folderSync.adminOnlyNote')}</span>
        </p>
      </div>
    );
  }

  return (
    <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-10 shadow-sm border border-zinc-100 dark:border-zinc-800">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="text-lg font-black text-zinc-900 dark:text-zinc-100">{t('account.folderSync.heading')}</h2>
          {/* Trans-free on purpose: the emphasis is decoration, and splitting
              the sentence into three translatable fragments to keep it would
              make the whole thing harder to translate than it is to read. */}
          <p className="text-sm text-zinc-400 dark:text-zinc-500 font-medium mt-1">
            {t('account.folderSync.subtitle')}{' '}
            {t('account.folderSync.subtitleCrossRef', { card: t('account.storageMode.heading') })}
          </p>
        </div>
      </div>

      <div className="space-y-8">
        {pauseReason && (
          <p className="text-xs text-amber-700 bg-amber-50 dark:bg-amber-950/30 dark:text-amber-300 rounded-xl px-4 py-3 flex items-start gap-2">
            <span className="material-symbols-outlined text-[16px] shrink-0">warning</span>
            {t('account.folderSync.syncPaused', { reason: pauseReason })}
          </p>
        )}

        {/* Survives a reload and a restart, unlike pauseReason: a device
            that can read but not write never fails loudly enough to set
            one. */}
        <RemoteAccessNotice kind={accessProblem} />

        {/* Shown whether or not anything is currently failing: a push time
            that has stopped advancing is the durable signal, where the
            banner above only lasts until something clears it. */}
        {stalePush(lastSyncAt, lastPushAt) && (
          <p className="text-xs text-amber-700 bg-amber-50 dark:bg-amber-950/30 dark:text-amber-300 rounded-xl px-4 py-3 flex items-start gap-2">
            <span className="material-symbols-outlined text-[16px] shrink-0">cloud_off</span>
            <span>{t('account.folderSync.stalePush', { when: new Date(lastPushAt!).toLocaleString(i18n.language) })}</span>
          </p>
        )}

        <SettingsGroup icon="sync" title={t('account.syncGroups.status.title')}>
          <p className="text-sm text-zinc-700 dark:text-zinc-300">
            <span className="font-bold">{t('account.folderSync.lastSync')}:</span>{' '}
            {lastSyncAt ? new Date(lastSyncAt).toLocaleString(i18n.language) : t('account.folderSync.never')}
          </p>
          {error && <p className="text-sm text-red-600 font-medium">{error}</p>}
          {resyncingAll && resyncProgress && (
            <div className="space-y-1">
              <p className="text-xs text-zinc-500 dark:text-zinc-400 font-medium">
                {t('account.folderSync.resyncProgress', { phase: resyncProgress.phase, done: resyncProgress.done, total: resyncProgress.total })}
              </p>
              <div className="h-1.5 w-full bg-zinc-100 dark:bg-zinc-800 rounded-full overflow-hidden">
                <div
                  className="h-full rounded-full transition-all bg-amber-500"
                  style={{ width: `${resyncProgress.total ? Math.round((resyncProgress.done / resyncProgress.total) * 100) : 100}%` }}
                />
              </div>
            </div>
          )}
          {resyncingAll && !resyncProgress && !syncing && (
            <p className="text-xs text-zinc-500 dark:text-zinc-400 font-medium">{t('account.folderSync.preparingResync')}</p>
          )}
          {syncing && progress && (
            <div className="space-y-1">
              <p className="text-xs text-zinc-500 dark:text-zinc-400 font-medium">
                {progress.phase === 'push' ? t('account.folderSync.uploading') : t('account.folderSync.downloading')}{' — '}
                {t('account.folderSync.objectProgress', { done: progress.done, count: progress.total })}
              </p>
              <div className="h-1.5 w-full bg-zinc-100 dark:bg-zinc-800 rounded-full overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all ${progress.phase === 'push' ? 'bg-primary' : 'bg-sky-500'}`}
                  style={{ width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 100}%` }}
                />
              </div>
            </div>
          )}
          {!syncing && result && (
            <p className="text-xs text-zinc-500 dark:text-zinc-400 font-medium">
              {result.pushedObjects > 0 && `${t('account.folderSync.uploadedObjects', { count: result.pushedObjects })} `}
              {result.pulledObjects > 0 && `${t('account.folderSync.downloadedObjects', { count: result.pulledObjects })} `}
              {result.pushedObjects === 0 && result.pulledObjects === 0 && `${t('account.folderSync.nothingTransferred')} `}
              {result.applied > 0
                ? t('account.folderSync.appliedFromOthers', {
                    what: formatAppliedByType(t, result.appliedByType) || t('account.folderSync.changeCount', { count: result.applied }),
                  })
                : t('account.folderSync.nothingNew')}
              {result.committed ? ` ${t('account.folderSync.ownChangesCommitted')}` : ''}
              {result.autoResolved > 0 ? ` ${t('account.folderSync.autoResolvedFields', { count: result.autoResolved })}` : ''}
              {result.conflicts > 0 ? ` ${t('account.folderSync.fieldsNeedReview', { count: result.conflicts })}` : ''}
            </p>
          )}
          {!syncing && result && result.failedEntities.length > 0 && (
            <p className="text-xs text-amber-600 font-medium">
              {t('account.folderSync.failedEntities', {
                count: result.failedEntities.length,
                types: result.failedEntities.map((f) => f.entityType).join(', '),
              })}
            </p>
          )}
          {stuckEntities.length > 0 && (
            <div className="rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50/60 dark:bg-red-950/20 p-3 space-y-2">
              <p className="text-xs font-bold text-red-700 dark:text-red-400">
                {t('account.folderSync.stuck.title', { count: stuckEntities.length })}
              </p>
              <ul className="space-y-1">
                {stuckEntities.slice(0, 8).map((e) => (
                  <li key={`${e.entityType}:${e.entityId}`} className="text-xs text-red-700/90 dark:text-red-300/90">
                    <span className="font-medium">{t(`account.entityLabel.${e.entityType}`, { defaultValue: e.entityType })}</span>
                    {e.displayName ? ` "${e.displayName}"` : ''} — {stuckReason(t, e.error)}
                  </li>
                ))}
                {stuckEntities.length > 8 && (
                  <li className="text-xs text-red-700/70 dark:text-red-300/70">
                    {t('account.folderSync.stuck.andMore', { count: stuckEntities.length - 8 })}
                  </li>
                )}
              </ul>
              <button
                onClick={handleRetryStuck}
                disabled={retryingStuck}
                className="text-xs font-bold text-red-700 dark:text-red-400 underline disabled:opacity-50"
              >
                {retryingStuck ? t('account.folderSync.stuck.retrying') : t('account.folderSync.stuck.tryAgain')}
              </button>
            </div>
          )}
          {!syncing && result && Object.keys(result.entityScanCounts).length > 0 && (
            <p className="text-[11px] text-zinc-400 dark:text-zinc-500 font-mono">
              {t('account.folderSync.scanCounts')} {formatScanCounts(result.entityScanCounts)}
            </p>
          )}
          {!repairing && repairMessage && <p className="text-xs text-zinc-500 dark:text-zinc-400 font-medium">{repairMessage}</p>}
          {replacing && (
            <p className="text-xs text-zinc-500 dark:text-zinc-400 font-medium">
              {replaceProgress
                ? t('account.folderSync.replace.progress', { done: replaceProgress.done, total: replaceProgress.total })
                : t('account.folderSync.replace.preparing')}
            </p>
          )}
          {!replacing && replaceMessage && <p className="text-xs text-primary font-medium">{replaceMessage}</p>}
          <div className="flex gap-3 flex-wrap">
            <button
              type="button"
              onClick={handleSyncNow}
              disabled={syncing}
              className="flex items-center justify-center gap-2 px-6 py-3 bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 rounded-2xl font-black text-sm hover:bg-zinc-800 dark:hover:bg-white transition-all active:scale-[0.98] disabled:opacity-50"
            >
              <span className={`material-symbols-outlined text-lg ${syncing ? 'animate-spin' : ''}`}>sync</span>
              {syncing ? t('account.folderSync.syncing') : t('account.folderSync.syncNow')}
            </button>
            <button
              type="button"
              onClick={() => navigate('/sync-history')}
              className="flex items-center justify-center gap-2 px-6 py-3 bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 rounded-2xl font-black text-sm hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-all active:scale-[0.98]"
            >
              <span className="material-symbols-outlined text-lg">history</span>
              {t('account.folderSync.history')}
            </button>
          </div>
        </SettingsGroup>

        <SettingsGroup icon="cloud" title={t('account.syncGroups.where.title')} hint={t('account.syncGroups.where.hint')}>
          <div>
            <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.syncMode')}</label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => handleSelectMode('folder')}
                className={`text-left p-4 rounded-2xl border transition-colors ${syncMode === 'folder' ? 'border-primary bg-primary/5' : 'border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800'}`}
              >
                <p className="text-sm font-black text-zinc-900 dark:text-zinc-100">{t('account.folderSync.modeFolder')}</p>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                  {electron
                    ? t('account.folderSync.modeFolderHintDesktop')
                    : t('account.folderSync.modeFolderHintAndroid')}
                </p>
              </button>
              <button
                type="button"
                onClick={() => handleSelectMode('git-remote')}
                className={`text-left p-4 rounded-2xl border transition-colors ${syncMode === 'git-remote' ? 'border-primary bg-primary/5' : 'border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800'}`}
              >
                <p className="text-sm font-black text-zinc-900 dark:text-zinc-100">{t('account.folderSync.modeGitRemote')}</p>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">{t('account.folderSync.modeGitRemoteHint')}</p>
              </button>
              <button
                type="button"
                onClick={() => handleSelectMode('webdav')}
                className={`text-left p-4 rounded-2xl border transition-colors ${syncMode === 'webdav' ? 'border-primary bg-primary/5' : 'border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800'}`}
              >
                <p className="text-sm font-black text-zinc-900 dark:text-zinc-100">{t('account.folderSync.webdav.mode')}</p>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">{t('account.folderSync.webdav.modeHint')}</p>
              </button>
              <button
                type="button"
                onClick={() => handleSelectMode('dropbox')}
                className={`text-left p-4 rounded-2xl border transition-colors ${syncMode === 'dropbox' ? 'border-primary bg-primary/5' : 'border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800'}`}
              >
                <p className="text-sm font-black text-zinc-900 dark:text-zinc-100">{t('account.folderSync.dropbox.mode')}</p>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">{t('account.folderSync.dropbox.modeHint')}</p>
              </button>
            </div>
          </div>

          {syncMode === 'dropbox' ? (
            <DropboxConnect onConnected={handleDropboxConnected} onDisconnected={() => setDropboxConnected(false)} />
          ) : syncMode === 'webdav' ? (
            <div className="space-y-4 bg-zinc-50 dark:bg-zinc-900 rounded-2xl p-5">
              <div>
                <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.webdav.url')}</label>
                <input
                  type="url"
                  value={webdavUrl}
                  onChange={(e) => setWebdavUrl(e.target.value)}
                  placeholder="https://cloud.example.com/remote.php/dav/files/you/SmartChef"
                  className="w-full bg-white dark:bg-zinc-900 rounded-xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium px-4 py-2.5 text-sm"
                />
                <p className="text-xs text-zinc-400 dark:text-zinc-500 mt-1.5">{t('account.folderSync.webdav.urlHint')}</p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.username')}</label>
                  <input
                    type="text"
                    value={webdavUsername}
                    onChange={(e) => setWebdavUsername(e.target.value)}
                    autoComplete="username"
                    className="w-full bg-white dark:bg-zinc-900 rounded-xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium px-4 py-2.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.webdav.password')}</label>
                  <input
                    type="password"
                    value={webdavPassword}
                    onChange={(e) => setWebdavPassword(e.target.value)}
                    autoComplete="new-password"
                    placeholder={webdavPasswordSaved ? t('account.folderSync.webdav.passwordKept') : ''}
                    className="w-full bg-white dark:bg-zinc-900 rounded-xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium px-4 py-2.5 text-sm"
                  />
                </div>
              </div>
              <p className="text-xs text-zinc-400 dark:text-zinc-500">{t('account.folderSync.webdav.passwordHint')}</p>
              <button
                type="button"
                onClick={handleSaveWebdav}
                disabled={savingWebdav || !webdavUrl.trim() || !webdavUsername.trim() || (!webdavPassword && !webdavPasswordSaved)}
                className="flex items-center justify-center gap-2 px-4 py-2.5 bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 rounded-xl font-black text-xs hover:bg-zinc-800 dark:hover:bg-white transition-all active:scale-[0.98] disabled:opacity-50"
              >
                <span className="material-symbols-outlined text-base">cloud_sync</span>
                {savingWebdav ? t('account.folderSync.webdav.saving') : t('account.folderSync.webdav.save')}
              </button>
            </div>
          ) : syncMode === 'folder' ? (
            <div className="flex gap-8 flex-wrap">
              <div className="min-w-0">
                <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-1">{t('account.folderSync.syncFolder')}</p>
                <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100 truncate max-w-xs" title={folderPath ?? undefined}>{folderPath ?? t('account.folderSync.noFolderChosen')}</p>
              </div>
              <div className="self-end">
                <button
                  type="button"
                  onClick={handleChangeFolder}
                  disabled={choosingFolder}
                  className="flex items-center justify-center gap-2 px-4 py-2.5 bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 rounded-xl font-black text-xs hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-all active:scale-[0.98] disabled:opacity-50"
                >
                  <span className="material-symbols-outlined text-base">folder_open</span>
                  {choosingFolder ? t('account.folderSync.choosing') : folderPath ? t('account.folderSync.changeFolder') : t('account.folderSync.chooseFolder')}
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4 bg-zinc-50 dark:bg-zinc-900 rounded-2xl p-5">
              <div>
                <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.repositoryUrl')}</label>
                <input
                  type="text"
                  value={gitRemoteUrl}
                  onChange={(e) => setGitRemoteUrl(e.target.value)}
                  placeholder="https://github.com/you/smartchef-sync.git"
                  className="w-full bg-white dark:bg-zinc-900 rounded-xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium px-4 py-2.5 text-sm"
                />
                <p className="text-xs text-zinc-400 dark:text-zinc-500 mt-1.5">
                  {t('account.folderSync.repositoryUrlHint')}
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.username')}</label>
                  <input
                    type="text"
                    value={gitRemoteUsername}
                    onChange={(e) => setGitRemoteUsername(e.target.value)}
                    placeholder={t('account.folderSync.usernamePlaceholder')}
                    className="w-full bg-white dark:bg-zinc-900 rounded-xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium px-4 py-2.5 text-sm"
                  />
                </div>
                <ProviderKeyInput
                  label={t('account.folderSync.accessToken')}
                  placeholder={t('account.folderSync.accessTokenPlaceholder')}
                  value={gitRemoteToken}
                  hasKey={gitRemoteTokenConfigured}
                  touched={gitRemoteTokenTouched}
                  onChange={(v, t) => { setGitRemoteToken(v); setGitRemoteTokenTouched(t); }}
                />
                {/* Advisory only — Save stays enabled. See tokenShape.ts for
                    why a hard block would be the worse failure. */}
                {tokenShapeProblem && (
                  <p className="text-xs text-amber-700 dark:text-amber-300 flex items-start gap-2">
                    <span className="material-symbols-outlined text-[16px] shrink-0">warning</span>
                    {tokenShapeProblem.message}
                  </p>
                )}
              </div>
              {showCorsProxy ? (
                <div>
                  <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.corsProxy')}</label>
                  <input
                    type="text"
                    value={gitRemoteCorsProxy}
                    onChange={(e) => setGitRemoteCorsProxy(e.target.value)}
                    placeholder={t('account.folderSync.corsProxyPlaceholder')}
                    className="w-full bg-white dark:bg-zinc-900 rounded-xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium px-4 py-2.5 text-sm"
                  />
                  <p className="text-xs text-zinc-400 dark:text-zinc-500 mt-1.5">
                    {t('account.folderSync.corsProxyHint')}
                  </p>
                </div>
              ) : (
                <button type="button" onClick={() => setShowCorsProxy(true)} className="text-xs font-bold text-zinc-400 dark:text-zinc-500 hover:text-zinc-600 dark:hover:text-zinc-400">
                  {t('account.folderSync.corsProxyToggle')}
                </button>
              )}
              {connectionTestResult && (
                <p className={`text-xs font-medium flex items-start gap-2 ${TEST_RESULT_TONE[connectionTestResult.kind]}`}>
                  <span className="material-symbols-outlined text-[16px] shrink-0">{TEST_RESULT_ICON[connectionTestResult.kind]}</span>
                  {connectionTestResult.message}
                </p>
              )}
              <div className="flex gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={handleTestConnection}
                  disabled={testingConnection || !gitRemoteUrl.trim()}
                  className="flex items-center justify-center gap-2 px-4 py-2.5 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-400 rounded-xl font-black text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-all active:scale-[0.98] disabled:opacity-50"
                >
                  <span className={`material-symbols-outlined text-base ${testingConnection ? 'animate-spin' : ''}`}>wifi_tethering</span>
                  {testingConnection ? t('account.folderSync.testing') : t('account.folderSync.testConnection')}
                </button>
                <button
                  type="button"
                  onClick={handleSaveGitRemote}
                  disabled={savingGitRemote || !gitRemoteUrl.trim()}
                  className="flex items-center justify-center gap-2 px-4 py-2.5 bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 rounded-xl font-black text-xs hover:bg-zinc-800 dark:hover:bg-white transition-all active:scale-[0.98] disabled:opacity-50"
                >
                  <span className="material-symbols-outlined text-base">{savingGitRemote ? 'sync' : 'save'}</span>
                  {savingGitRemote ? t('common.saving') : t('account.folderSync.saveAndSync')}
                </button>
              </div>
            </div>
          )}
        </SettingsGroup>

        <SettingsGroup icon="tune" title={t('account.syncGroups.how.title')} hint={t('account.syncGroups.how.hint')}>
          <div>
            <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.engine.label')}</label>
            <div role="radiogroup" className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {(['git', 'v2'] as const).map((engine) => {
                const active = syncEngine === engine;
                return (
                  <button
                    key={engine}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={switchingEngine || syncing || (engine === 'git' && (syncMode === 'webdav' || syncMode === 'dropbox'))}
                    onClick={() => void handleSyncEngineChange(engine)}
                    className={`text-left rounded-2xl border-2 p-3 transition-colors disabled:opacity-50 ${active ? 'border-primary bg-primary/5' : 'border-zinc-100 dark:border-zinc-800 hover:border-zinc-200 dark:hover:border-zinc-700'}`}
                  >
                    <span className="flex items-center gap-2 text-sm font-black text-zinc-900 dark:text-zinc-100">
                      <span className="material-symbols-outlined text-[18px] text-primary">{engine === 'git' ? 'history' : 'bolt'}</span>
                      {t(`account.folderSync.engine.${engine}`)}
                    </span>
                    <span className="block text-xs text-zinc-500 dark:text-zinc-400 mt-1">
                      {t(`account.folderSync.engine.${engine}Hint`)}
                    </span>
                  </button>
                );
              })}
            </div>
            {switchingEngine && <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1.5">{t('account.folderSync.engine.switching')}</p>}
          </div>

          {syncEngine === 'v2' && (
            <div>
              <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.encryption.label')}</label>
              {recoveryKey ? (
                <div className="space-y-2">
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('account.folderSync.encryption.hint')}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="min-w-0 break-all rounded-xl bg-zinc-50 dark:bg-zinc-900 px-3 py-2 text-xs font-mono text-zinc-800 dark:text-zinc-200">
                      {showRecoveryKey ? recoveryKey : '•'.repeat(24)}
                    </code>
                    <button type="button" onClick={() => setShowRecoveryKey((v) => !v)} className="px-3 py-1.5 rounded-full text-xs font-bold border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300">
                      {showRecoveryKey ? t('account.folderSync.encryption.hide') : t('account.folderSync.encryption.show')}
                    </button>
                    {showRecoveryKey && (
                      <button type="button" onClick={() => void navigator.clipboard?.writeText(recoveryKey)} className="px-3 py-1.5 rounded-full text-xs font-bold border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300">
                        {t('account.folderSync.encryption.copy')}
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <label className="flex items-start gap-2 text-sm text-zinc-700 dark:text-zinc-300">
                  <input type="checkbox" className="mt-1 h-4 w-4 accent-primary" checked={encryptNew} onChange={(e) => void handleEncryptNewChange(e.target.checked)} />
                  <span>
                    <span className="font-bold">{t('account.folderSync.encryption.encryptNew')}</span>
                    <span className="block text-xs text-zinc-500 dark:text-zinc-400">{t('account.folderSync.encryption.encryptNewHint')}</span>
                  </span>
                </label>
              )}
              <div className="flex flex-wrap gap-2 mt-3">
                <input
                  type="text"
                  value={recoveryKeyInput}
                  onChange={(e) => { setRecoveryKeyInput(e.target.value); setRecoveryKeyNote(null); }}
                  placeholder={t('account.folderSync.encryption.enterKey')}
                  autoComplete="off"
                  spellCheck={false}
                  className="min-w-0 flex-1 bg-zinc-50 dark:bg-zinc-900 rounded-xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-mono px-3 py-2 text-xs"
                />
                <button type="button" onClick={() => void handleSaveRecoveryKey()} disabled={!recoveryKeyInput.trim()} className="px-4 py-2 bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 rounded-xl font-black text-xs disabled:opacity-50">
                  {t('account.folderSync.encryption.useKey')}
                </button>
              </div>
              {recoveryKeyNote && <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1.5">{recoveryKeyNote}</p>}
            </div>
          )}

          <div>
            <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.automaticSync')}</label>
            <div className="flex items-center gap-2 flex-wrap">
              {SYNC_INTERVAL_PRESETS.map((preset) => {
                const active = intervalValue === preset.value && intervalUnit === preset.unit;
                return (
                  <button
                    key={`${preset.value}-${preset.unit}`}
                    type="button"
                    onClick={() => handleSaveInterval(preset.value, preset.unit)}
                    disabled={savingInterval}
                    className={`px-3 py-1.5 rounded-full text-xs font-black transition-colors disabled:opacity-50 ${active ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900' : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-700'}`}
                  >
                    {formatSyncInterval(preset)}
                  </button>
                );
              })}
              <div className="flex items-center gap-1.5 ml-1">
                <input
                  type="number"
                  min={1}
                  value={intervalValue}
                  onChange={(e) => setIntervalValueState(Math.max(1, Number(e.target.value) || 1))}
                  onBlur={() => handleSaveInterval(intervalValue, intervalUnit)}
                  className="w-16 bg-zinc-50 dark:bg-zinc-900 rounded-lg border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-bold px-2 py-1.5 text-xs text-center"
                />
                <select
                  value={intervalUnit}
                  onChange={(e) => {
                    const unit = e.target.value as SyncIntervalUnit;
                    setIntervalUnitState(unit);
                    handleSaveInterval(intervalValue, unit);
                  }}
                  disabled={savingInterval}
                  className="bg-zinc-50 dark:bg-zinc-900 rounded-lg border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-bold px-2 py-1.5 text-xs disabled:opacity-50"
                >
                  <option value="minutes">{t('account.folderSync.unitMinutes')}</option>
                  <option value="hours">{t('account.folderSync.unitHours')}</option>
                  <option value="days">{t('account.folderSync.unitDays')}</option>
                  <option value="weeks">{t('account.folderSync.unitWeeks')}</option>
                  <option value="months">{t('account.folderSync.unitMonths')}</option>
                </select>
              </div>
            </div>
            <p className="text-xs text-zinc-400 dark:text-zinc-500 mt-1.5">{t('account.folderSync.automaticSyncHint')}</p>
          </div>

          <div>
            <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.conflictPolicy.label')}</label>
            <div role="radiogroup" className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {(['newest', 'ask'] as ConflictPolicy[]).map((policy) => {
                const active = conflictPolicy === policy;
                return (
                  <button
                    key={policy}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => handleConflictPolicyChange(policy)}
                    className={`text-left rounded-2xl border-2 p-3 transition-colors ${active ? 'border-primary bg-primary/5' : 'border-zinc-100 dark:border-zinc-800 hover:border-zinc-200 dark:hover:border-zinc-700'}`}
                  >
                    <span className="flex items-center gap-2 text-sm font-black text-zinc-900 dark:text-zinc-100">
                      <span className="material-symbols-outlined text-[18px] text-primary">{policy === 'newest' ? 'auto_fix_high' : 'rule'}</span>
                      {t(`account.folderSync.conflictPolicy.${policy}`)}
                    </span>
                    <span className="block text-xs text-zinc-500 dark:text-zinc-400 mt-1">{t(`account.folderSync.conflictPolicy.${policy}Hint`)}</span>
                  </button>
                );
              })}
            </div>
            <div role="radiogroup" aria-label={t('account.folderSync.settingScope.label')} className="flex flex-wrap gap-2 mt-2">
              {(['device', 'all-devices'] as SettingScope[]).map((scope) => (
                <button
                  key={scope}
                  type="button"
                  role="radio"
                  aria-checked={policyScope === scope}
                  onClick={() => void handleConflictPolicyChange(conflictPolicy, scope)}
                  className={`px-3 py-1.5 rounded-full text-xs font-bold border transition-colors ${
                    policyScope === scope
                      ? 'border-primary bg-primary/10 text-primary'
                      : 'border-zinc-200 dark:border-zinc-700 text-zinc-500 dark:text-zinc-400 hover:border-zinc-300'
                  }`}
                >
                  {t(`account.folderSync.settingScope.${scope === 'device' ? 'thisDevice' : 'allDevices'}`)}
                </button>
              ))}
            </div>
            <p className="text-xs text-zinc-400 dark:text-zinc-500 mt-1.5">{t('account.folderSync.settingScope.hint')}</p>
          </div>
        </SettingsGroup>

        <SettingsGroup icon="devices" title={t('account.syncGroups.devices.title')} hint={t('account.syncGroups.devices.hint')}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
          <div>
            <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-1">{t('account.folderSync.deviceName')}</label>
            <div className="flex gap-2">
              <input
                type="text"
                value={deviceName}
                onChange={(e) => setDeviceNameState(e.target.value)}
                onBlur={handleSaveDeviceName}
                placeholder={deviceId ?? ''}
                className="flex-1 bg-zinc-50 dark:bg-zinc-900 rounded-xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium px-4 py-2.5 text-sm"
              />
              {savingName && <span className="material-symbols-outlined text-lg text-zinc-400 dark:text-zinc-500 animate-spin self-center">sync</span>}
            </div>
          </div>

          <div className="flex gap-8 flex-wrap self-end pb-1">
            <div>
              <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-1">{t('account.folderSync.thisDevice')}</p>
              <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100">{deviceId ?? '—'}</p>
            </div>
          </div>
          </div>

          {syncMode === 'folder' && devices.length > 0 && (
            <div>
              <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.knownDevices')}</p>
              <div className="space-y-1.5">
                {devices.map((d) => (
                  <div key={d.deviceId} className="flex items-center justify-between px-4 py-2.5 bg-zinc-50 dark:bg-zinc-900 rounded-xl">
                    <span className="text-sm font-bold text-zinc-700 dark:text-zinc-300">
                      {d.deviceName}
                      {d.deviceId === deviceId && <span className="text-zinc-400 dark:text-zinc-500 font-medium"> {t('account.folderSync.thisDeviceSuffix')}</span>}
                    </span>
                    <span className="text-xs text-zinc-400 dark:text-zinc-500">{formatRelativeTime(t, d.lastSyncAt)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {syncMode === 'git-remote' && (
            <p className="text-xs text-zinc-400 dark:text-zinc-500">
              {t('account.folderSync.knownDevicesUnavailable')}
            </p>
          )}

          <div>
            <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.setupFile.label')}</label>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setExportingSetup(true)}
                className="flex items-center justify-center gap-2 px-4 py-2.5 bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 rounded-xl font-black text-xs hover:bg-zinc-800 dark:hover:bg-white transition-all active:scale-[0.98]"
              >
                <span className="material-symbols-outlined text-base">lock</span>
                {t('account.setupFile.exportButton')}
              </button>
              <button
                type="button"
                onClick={() => { setSetupImported(null); setImportingSetup(true); }}
                className="flex items-center justify-center gap-2 px-4 py-2.5 bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 rounded-xl font-black text-xs hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-all active:scale-[0.98]"
              >
                <span className="material-symbols-outlined text-base">upload_file</span>
                {t('account.setupFile.importButton')}
              </button>
            </div>
            <p className="text-xs text-zinc-400 dark:text-zinc-500 mt-1.5">
              {t('account.setupFile.hint')}
            </p>
            {setupImported && (
              <p className="text-xs font-bold text-primary mt-2">
                {t('account.setupFile.applied', {
                  what: setupImported.mode === 'git-remote'
                    ? `${t('account.folderSync.modeGitRemote')} — ${setupImported.remoteUrl}`
                    : t('account.setupFile.appliedFolderMode'),
                })}
                {setupImported.needsSyncFolder && ` ${t('account.setupFile.appliedNeedsFolder')}`}
              </p>
            )}
          </div>
        </SettingsGroup>

        {/* Tools for when something went wrong, folded away so the everyday
            settings above stay short. */}
        <details className="group border-t border-zinc-100 dark:border-zinc-800 pt-6">
          <summary className="flex items-start gap-3 cursor-pointer list-none">
            <span className="material-symbols-outlined text-primary text-[20px] mt-0.5">build</span>
            <span className="flex-1">
              <span className="block text-sm font-black text-zinc-900 dark:text-zinc-100">{t('account.syncGroups.troubleshooting.title')}</span>
              <span className="block text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">{t('account.syncGroups.troubleshooting.hint')}</span>
            </span>
            <span className="material-symbols-outlined text-zinc-400 transition-transform group-open:rotate-180">expand_more</span>
          </summary>
          <div className="space-y-5 mt-5">
            <div className="space-y-3">
              <div className="flex gap-3 flex-wrap">
              <button
                type="button"
                onClick={handleResyncAll}
                disabled={resyncingAll || syncing}
                title={t('account.folderSync.resyncAllHint')}
                className="flex items-center justify-center gap-2 px-6 py-3 bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 rounded-2xl font-black text-sm hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-all active:scale-[0.98] disabled:opacity-50"
              >
                <span className={`material-symbols-outlined text-lg ${resyncingAll ? 'animate-spin' : ''}`}>refresh</span>
                {resyncingAll ? t('account.folderSync.resyncing') : t('account.folderSync.resyncAll')}
              </button>
              <button
                type="button"
                onClick={handleRepairLocalStorage}
                disabled={repairing || syncing || resyncingAll}
                title={t('account.folderSync.repairHint')}
                className="flex items-center justify-center gap-2 px-6 py-3 bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 rounded-2xl font-black text-sm hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-all active:scale-[0.98] disabled:opacity-50"
              >
                <span className={`material-symbols-outlined text-lg ${repairing ? 'animate-spin' : ''}`}>build</span>
                {repairing ? t('account.folderSync.repairing') : t('account.folderSync.repairLocalData')}
              </button>
              </div>
              <p className="text-xs text-zinc-500 dark:text-zinc-400"><span className="font-bold">{t('account.folderSync.resyncAll')}:</span> {t('account.folderSync.resyncAllHint')}</p>
              <p className="text-xs text-zinc-500 dark:text-zinc-400"><span className="font-bold">{t('account.folderSync.repairLocalData')}:</span> {t('account.folderSync.repairHint')}</p>
            </div>
            {/* Deliberately apart from the everyday buttons above and styled as a
                danger action: it discards this device's own library. */}
            <div className="rounded-2xl border border-red-100 dark:border-red-900/40 bg-red-50/50 dark:bg-red-950/20 p-4 space-y-3">
              <div>
                <p className="text-sm font-black text-red-700 dark:text-red-300">{t('account.folderSync.replace.title')}</p>
                <p className="text-xs text-red-700/80 dark:text-red-300/80 mt-1">{t('account.folderSync.replace.hint')}</p>
              </div>
              <button
                type="button"
                onClick={handlePrepareReplace}
                disabled={preparingReplace || replacing || syncing || resyncingAll || repairing}
                className="flex items-center justify-center gap-2 px-5 py-2.5 bg-white dark:bg-zinc-900 border border-red-200 dark:border-red-900/60 text-red-600 dark:text-red-400 rounded-2xl font-black text-sm hover:bg-red-50 dark:hover:bg-red-950/40 transition-all active:scale-[0.98] disabled:opacity-50"
              >
                <span className={`material-symbols-outlined text-lg ${preparingReplace || replacing ? 'animate-spin' : ''}`}>{preparingReplace || replacing ? 'sync' : 'cloud_download'}</span>
                {preparingReplace ? t('account.folderSync.replace.checking') : replacing ? t('account.folderSync.replace.replacing') : t('account.folderSync.replace.button')}
              </button>
            </div>
          </div>
        </details>
      </div>

      <Modal
        open={replacePreview !== null}
        onClose={() => setReplacePreview(null)}
        title={t('account.folderSync.replace.confirmTitle')}
        subtitle={t('account.folderSync.replace.confirmSubtitle')}
        footer={
          <>
            <ModalCancelButton onClick={() => setReplacePreview(null)}>{t('common.cancel')}</ModalCancelButton>
            <ModalSubmitButton type="button" onClick={handleConfirmReplace}>{t('account.folderSync.replace.confirm')}</ModalSubmitButton>
          </>
        }
      >
        {replacePreview && (
          <div className="space-y-4">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[10px] font-black uppercase tracking-widest text-zinc-400">
                  <th className="text-left py-1.5" />
                  <th className="text-right py-1.5">{t('account.folderSync.replace.thisDevice')}</th>
                  <th className="text-right py-1.5">{t('account.folderSync.replace.synced')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {(Object.keys(replacePreview.remote) as Array<keyof ReplacePreview['remote']>).map((type) => (
                  <tr key={type}>
                    <td className="py-2 font-bold text-zinc-700 dark:text-zinc-300">{t(`account.conflicts.entityTypesPlural.${type}`)}</td>
                    <td className="py-2 text-right tabular-nums text-zinc-500">{replacePreview.local[type]}</td>
                    <td className="py-2 text-right tabular-nums font-black text-zinc-900 dark:text-zinc-100">{replacePreview.remote[type]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="text-sm text-red-600 dark:text-red-400 font-medium">{t('account.folderSync.replace.warning')}</p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('account.folderSync.replace.kept')}</p>
          </div>
        )}
      </Modal>

      <ExportSetupFileDialog
        open={exportingSetup}
        onClose={() => setExportingSetup(false)}
        deviceName={savedDeviceName || deviceId}
      />
      <ImportSetupFileDialog
        open={importingSetup}
        onClose={() => setImportingSetup(false)}
        onImported={(applied) => {
          setSetupImported(applied);
          void reloadSyncSettings();
        }}
      />
    </div>
  );
}

function OfflineDownloadsCard() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [count, setCount] = useState<number | null>(null);

  useEffect(() => {
    import('../lib/offlineStore').then(({ listDownloadedRecipes }) => listDownloadedRecipes()).then((r) => setCount(r.length)).catch(() => setCount(0));
  }, []);

  return (
    <button
      type="button"
      onClick={() => navigate('/downloads')}
      className="w-full flex items-center justify-between gap-4 bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-10 shadow-sm border border-zinc-100 dark:border-zinc-800 text-left hover:border-zinc-200 dark:hover:border-zinc-700 transition-colors"
    >
      <div>
        <h2 className="text-lg font-black text-zinc-900 dark:text-zinc-100">{t('account.offlineDownloads.heading')}</h2>
        <p className="text-sm text-zinc-400 dark:text-zinc-500 font-medium mt-1">
          {count === null
            ? t('common.loading')
            : count === 0
              ? t('account.offlineDownloads.empty')
              : t('account.offlineDownloads.count', { count })}
        </p>
      </div>
      <span className="material-symbols-outlined text-zinc-400 dark:text-zinc-500">chevron_right</span>
    </button>
  );
}

function SyncCard() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSummary, setLastSummary] = useState<SyncSummary | null>(null);

  const fetchStatus = async () => {
    try {
      const res = await apiFetch('/api/sync-folder/status');
      const json = await res.json();
      if (res.ok) setStatus(json.data);
    } catch {
      // best-effort — leave status as-is
    }
  };

  useEffect(() => { fetchStatus(); }, []);

  const handleSyncNow = async () => {
    setSyncing(true);
    setError(null);
    try {
      const res = await apiFetch('/api/sync-folder/sync-now', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : t('account.folderSync.syncFailed'));
      setLastSummary(json.data.imported);
      await fetchStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.folderSync.syncFailed'));
    } finally {
      setSyncing(false);
    }
  };

  if (!status) return null;

  return (
    <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-10 shadow-sm border border-zinc-100 dark:border-zinc-800">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="text-lg font-black text-zinc-900 dark:text-zinc-100">{t('account.multiDeviceSync.heading')}</h2>
          <p className="text-sm text-zinc-400 dark:text-zinc-500 font-medium mt-1">
            {status.enabled
              ? t('account.multiDeviceSync.enabledSubtitle')
              : t('account.multiDeviceSync.disabledSubtitle')}
          </p>
        </div>
        <span className={`px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-widest ${status.enabled ? 'bg-primary/10 text-primary' : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-400 dark:text-zinc-500'}`}>
          {status.enabled ? t('account.multiDeviceSync.enabled') : t('account.multiDeviceSync.disabled')}
        </span>
      </div>

      {status.enabled && (
        <div className="space-y-5">
          <div className="flex gap-8">
            <div>
              <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-1">{t('account.folderSync.thisDevice')}</p>
              <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100">{status.deviceName}</p>
            </div>
            <div>
              <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-1">{t('account.folderSync.lastSync')}</p>
              <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100">{status.lastSyncAt ? formatRelativeTime(t, status.lastSyncAt) : t('account.folderSync.never')}</p>
            </div>
          </div>

          <div>
            <p className="text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.knownDevices')}</p>
            {!status.peers || status.peers.length === 0 ? (
              <p className="text-sm text-zinc-400 dark:text-zinc-500">{t('account.multiDeviceSync.noPeers')}</p>
            ) : (
              <div className="space-y-1.5">
                {status.peers.map((p) => (
                  <div key={p.deviceId} className="flex items-center justify-between px-4 py-2.5 bg-zinc-50 dark:bg-zinc-900 rounded-xl">
                    <span className="text-sm font-bold text-zinc-700 dark:text-zinc-300">{p.deviceName}</span>
                    <span className="text-xs text-zinc-400 dark:text-zinc-500">{formatRelativeTime(t, p.lastSeenAt)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {error && <p className="text-sm text-red-600 font-medium">{error}</p>}
          <button
            type="button"
            onClick={handleSyncNow}
            disabled={syncing}
            className="flex items-center justify-center gap-2 px-6 py-3 bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 rounded-2xl font-black text-sm hover:bg-zinc-800 dark:hover:bg-white transition-all active:scale-[0.98] disabled:opacity-50"
          >
            <span className={`material-symbols-outlined text-lg ${syncing ? 'animate-spin' : ''}`}>sync</span>
            {syncing ? t('account.folderSync.syncing') : t('account.folderSync.syncNow')}
          </button>
          {lastSummary && <SyncSummaryPanel summary={lastSummary} />}
        </div>
      )}
    </div>
  );
}

interface LlmConfig {
  provider: string;
  hasAnthropicKey: boolean;
  hasGeminiKey: boolean;
  hasOpenaiKey: boolean;
  ollamaUrl: string | null;
  /** Optional per-provider model override; absent in server mode. */
  models?: Record<string, string | null>;
}

const PROVIDER_LABELS: Record<string, string> = {
  ollama: 'Ollama',
  anthropic: 'Anthropic',
  gemini: 'Google Gemini',
  openai: 'OpenAI',
};

// One config field per provider — an API key for the three cloud
// providers, or a base URL for local Ollama (host/port, e.g. when it's
// running on another machine on the LAN rather than this one). Keeping
// this in one place is what makes the card below "one relevant field,
// however the provider needs it configured" instead of every provider's
// key sitting on screen regardless of which one is actually selected.
const PROVIDER_KEY_META: Record<string, { labelKey: string; placeholder: string }> = {
  anthropic: { labelKey: 'account.llm.keyAnthropic', placeholder: 'sk-ant-...' },
  gemini: { labelKey: 'account.llm.keyGemini', placeholder: 'AIza...' },
  openai: { labelKey: 'account.llm.keyOpenai', placeholder: 'sk-...' },
};

function ProviderKeyInput({
  label, placeholder, value, hasKey, touched, onChange,
}: {
  label: string; placeholder: string; value: string; hasKey: boolean; touched: boolean;
  onChange: (value: string, touched: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <div>
      <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{label}</label>
      <div className="relative">
        <input
          type="password"
          value={value}
          onChange={(e) => onChange(e.target.value, true)}
          placeholder={hasKey && !touched ? t('account.llm.keyConfigured') : placeholder}
          className="w-full bg-zinc-50 dark:bg-zinc-900 rounded-2xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium p-4 pr-24"
        />
        {hasKey && !touched && (
          <button
            type="button"
            onClick={() => onChange('', true)}
            className="absolute right-4 top-1/2 -translate-y-1/2 text-xs font-bold text-zinc-400 dark:text-zinc-500 hover:text-red-600 transition-colors"
          >
            {t('account.llm.removeKey')}
          </button>
        )}
      </div>
      {/* The placeholder alone was the only sign a secret was stored, and a
          narrow field cut it off — say it in words, under the field. */}
      {!touched && (
        <p className={`mt-1.5 flex items-center gap-1 text-xs font-bold ${hasKey ? 'text-emerald-600 dark:text-emerald-400' : 'text-zinc-400 dark:text-zinc-500'}`}>
          <span className="material-symbols-outlined text-sm" aria-hidden="true">{hasKey ? 'check_circle' : 'radio_button_unchecked'}</span>
          {hasKey ? t('account.llm.keySaved') : t('account.llm.keyNotSaved')}
        </p>
      )}
    </div>
  );
}

const PROVIDER_KEY_STATE_KEYS = ['anthropic', 'gemini', 'openai'] as const;
type CloudProvider = (typeof PROVIDER_KEY_STATE_KEYS)[number];

function LlmProviderCard() {
  const { t } = useTranslation();
  const [provider, setProvider] = useState('ollama');
  const [hasKey, setHasKey] = useState<Record<CloudProvider, boolean>>({ anthropic: false, gemini: false, openai: false });
  const [keyValue, setKeyValue] = useState<Record<CloudProvider, string>>({ anthropic: '', gemini: '', openai: '' });
  const [keyTouched, setKeyTouched] = useState<Record<CloudProvider, boolean>>({ anthropic: false, gemini: false, openai: false });
  const [ollamaUrl, setOllamaUrl] = useState('');
  const [savedOllamaUrl, setSavedOllamaUrl] = useState('');
  // Blank means "whatever this build defaults to for the provider". Worth
  // a field because a model can be retired or overloaded long before a new
  // installer could ship a different constant.
  const [model, setModel] = useState('');
  const [savedModel, setSavedModel] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [models, setModels] = useState<Record<string, string | null>>({});
  // Only standalone mode answers with `models`, and only it can list a
  // provider's models: the server has no such endpoint.
  const [canListModels, setCanListModels] = useState(false);

  useEffect(() => {
    apiFetch('/api/auth/llm-config')
      .then((res) => res.json())
      .then((json: { data?: LlmConfig }) => {
        if (json.data) {
          setProvider(json.data.provider);
          setHasKey({ anthropic: json.data.hasAnthropicKey, gemini: json.data.hasGeminiKey, openai: json.data.hasOpenaiKey });
          setOllamaUrl(json.data.ollamaUrl ?? '');
          setSavedOllamaUrl(json.data.ollamaUrl ?? '');
          setModels(json.data.models ?? {});
          setCanListModels(json.data.models !== undefined);
          const current = json.data.models?.[json.data.provider] ?? '';
          setModel(current);
          setSavedModel(current);
        }
      })
      // Not swallowed: a failure here used to leave the card silently
      // showing its defaults (provider "ollama", no key) as if that were
      // the saved configuration, so the only sign anything was wrong came
      // later, from Save.
      .catch((err) => setError(err instanceof Error ? err.message : t('account.llm.couldNotLoad')))
      .finally(() => setLoaded(true));
  }, []);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const body: Record<string, unknown> = { llmProvider: provider };
      for (const p of PROVIDER_KEY_STATE_KEYS) {
        if (keyTouched[p]) body[`${p}ApiKey`] = keyValue[p];
      }
      if (ollamaUrl !== savedOllamaUrl) body.ollamaUrl = ollamaUrl;
      if (model !== savedModel) body.llmModels = { [provider]: model };
      const res = await apiFetch('/api/auth/account', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : t('common.failedToSave'));
      setHasKey((prev) => {
        const next = { ...prev };
        for (const p of PROVIDER_KEY_STATE_KEYS) if (keyTouched[p]) next[p] = !!keyValue[p];
        return next;
      });
      setKeyValue((prev) => {
        const next = { ...prev };
        for (const p of PROVIDER_KEY_STATE_KEYS) if (keyTouched[p]) next[p] = '';
        return next;
      });
      setKeyTouched({ anthropic: false, gemini: false, openai: false });
      setSavedOllamaUrl(ollamaUrl);
      setSavedModel(model);
      setModels((prev) => ({ ...prev, [provider]: model || null }));
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.failedToSave'));
    } finally {
      setSaving(false);
    }
  };

  if (!loaded) return null;

  const cloudProvider = provider !== 'ollama' ? (provider as CloudProvider) : null;

  return (
    <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-10 shadow-sm border border-zinc-100 dark:border-zinc-800">
      <div className="mb-6">
        <h2 className="text-lg font-black text-zinc-900 dark:text-zinc-100">{t('account.llm.heading')}</h2>
        <p className="text-sm text-zinc-400 dark:text-zinc-500 font-medium mt-1">
          {t('account.llm.subtitle')}
        </p>
      </div>

      <div className="space-y-5">
        <div>
          <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.llm.provider')}</label>
          <select
            value={provider}
            onChange={(e) => {
              setProvider(e.target.value);
              const saved = models[e.target.value] ?? '';
              setModel(saved);
              setSavedModel(saved);
            }}
            className="w-full bg-zinc-50 dark:bg-zinc-900 rounded-2xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium p-4 appearance-none cursor-pointer"
          >
            <option value="ollama">{t('account.llm.providerOllama')}</option>
            <option value="anthropic">Anthropic (Claude)</option>
            <option value="gemini">Google (Gemini)</option>
            <option value="openai">OpenAI (ChatGPT)</option>
          </select>
        </div>

        {cloudProvider && (
          <p className="text-xs text-amber-700 bg-amber-50 rounded-xl px-4 py-3 flex items-start gap-2">
            <span className="material-symbols-outlined text-[16px] shrink-0">info</span>
            {t('account.llm.cloudWarning', { provider: PROVIDER_LABELS[provider] })}
          </p>
        )}

        {/* Exactly one config field, matching whichever provider is selected above —
            an API key for a cloud provider, a base URL for local Ollama — rather than
            showing all four regardless of what's actually in use. */}
        {cloudProvider ? (
          <ProviderKeyInput
            label={t(PROVIDER_KEY_META[cloudProvider].labelKey)}
            placeholder={PROVIDER_KEY_META[cloudProvider].placeholder}
            value={keyValue[cloudProvider]}
            hasKey={hasKey[cloudProvider]}
            touched={keyTouched[cloudProvider]}
            onChange={(v, t) => {
              setKeyValue((prev) => ({ ...prev, [cloudProvider]: v }));
              setKeyTouched((prev) => ({ ...prev, [cloudProvider]: t }));
            }}
          />
        ) : (
          <div>
            <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.llm.ollamaUrl')}</label>
            <input
              type="text"
              value={ollamaUrl}
              onChange={(e) => setOllamaUrl(e.target.value)}
              placeholder={t('account.llm.ollamaUrlPlaceholder')}
              className="w-full bg-zinc-50 dark:bg-zinc-900 rounded-2xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium p-4"
            />
            <p className="text-xs text-zinc-400 dark:text-zinc-500 mt-2">
              {t('account.llm.ollamaUrlHint')}
            </p>
          </div>
        )}

        <LlmModelPicker
          provider={provider as LlmProvider}
          value={model}
          onChange={setModel}
          canListLive={canListModels}
          typedKey={cloudProvider && keyTouched[cloudProvider] ? keyValue[cloudProvider] : undefined}
          hasSavedKey={cloudProvider ? hasKey[cloudProvider] : false}
          ollamaUrl={ollamaUrl}
        />

        {error && <p className="text-sm text-red-600 font-medium">{error}</p>}
        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="flex items-center justify-center gap-2 px-6 py-3 bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 rounded-2xl font-black text-sm hover:bg-zinc-800 dark:hover:bg-white transition-all active:scale-[0.98] disabled:opacity-50"
        >
          <span className="material-symbols-outlined text-lg">{saving ? 'sync' : saved ? 'check' : 'save'}</span>
          {saving ? t('common.saving') : saved ? t('common.saved') : t('common.save')}
        </button>
      </div>
    </div>
  );
}

function ManageUsersCard() {
  const { t } = useTranslation();
  return (
    <Link
      to="/manage-users"
      className="flex items-center justify-between bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-10 shadow-sm border border-zinc-100 dark:border-zinc-800 hover:border-zinc-200 dark:hover:border-zinc-700 transition-colors"
    >
      <div>
        <h2 className="text-lg font-black text-zinc-900 dark:text-zinc-100">{t('account.manageUsers.heading')}</h2>
        <p className="text-sm text-zinc-400 dark:text-zinc-500 font-medium mt-1">{t('account.manageUsers.subtitle')}</p>
      </div>
      <span className="material-symbols-outlined text-zinc-300 dark:text-zinc-600">chevron_right</span>
    </Link>
  );
}

function BackupCard() {
  const { t } = useTranslation();
  const [exporting, setExporting] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSummary, setLastSummary] = useState<SyncSummary | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const { exportFile, sheet: exportSheet } = useFileExport();

  const handleExport = async () => {
    setExporting(true);
    setError(null);
    try {
      const res = await apiFetch('/api/backup/export', { timeoutMs: 120_000 });
      const json = await res.json();
      if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : t('account.backup.exportFailed'));
      await exportFile({
        fileName: `smartchef-backup-${new Date().toISOString().slice(0, 10)}.json`,
        mimeType: 'application/json',
        data: JSON.stringify(json.data, null, 2),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.backup.exportFailed'));
    } finally {
      setExporting(false);
    }
  };

  const handleRestoreFile = async (file: File) => {
    setRestoring(true);
    setError(null);
    setLastSummary(null);
    try {
      const text = await file.text();
      let snapshot: unknown;
      try {
        snapshot = JSON.parse(text);
      } catch {
        throw new Error(t('account.backup.notValidJson'));
      }
      const res = await apiFetch('/api/backup/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(snapshot),
        timeoutMs: 60_000,
      });
      const json = await res.json();
      if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : t('account.backup.restoreFailed'));
      setLastSummary(json.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.backup.restoreFailed'));
    } finally {
      setRestoring(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  return (
    <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-10 shadow-sm border border-zinc-100 dark:border-zinc-800">
      {exportSheet}
      <div className="mb-6">
        <h2 className="text-lg font-black text-zinc-900 dark:text-zinc-100">{t('account.backup.heading')}</h2>
        <p className="text-sm text-zinc-400 dark:text-zinc-500 font-medium mt-1">
          {t('account.backup.subtitle')}
        </p>
      </div>

      <div className="flex flex-wrap gap-4">
        <button
          type="button"
          onClick={handleExport}
          disabled={exporting}
          className="flex items-center justify-center gap-2 px-6 py-3 bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 rounded-2xl font-black text-sm hover:bg-zinc-800 dark:hover:bg-white transition-all active:scale-[0.98] disabled:opacity-50"
        >
          <span className={`material-symbols-outlined text-lg ${exporting ? 'animate-spin' : ''}`}>
            {exporting ? 'sync' : 'download'}
          </span>
          {exporting ? t('account.backup.exporting') : t('account.backup.exportButton')}
        </button>

        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={restoring}
          className="flex items-center justify-center gap-2 px-6 py-3 bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 rounded-2xl font-black text-sm hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-all active:scale-[0.98] disabled:opacity-50"
        >
          <span className={`material-symbols-outlined text-lg ${restoring ? 'animate-spin' : ''}`}>
            {restoring ? 'sync' : 'upload_file'}
          </span>
          {restoring ? t('account.backup.restoring') : t('account.backup.restoreButton')}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) handleRestoreFile(f); }}
        />
      </div>

      {error && <p className="mt-4 text-sm text-red-600 font-medium">{error}</p>}
      {lastSummary && <SyncSummaryPanel summary={lastSummary} />}
    </div>
  );
}

function StandaloneProfileCard() {
  const { t } = useTranslation();
  const setAccount = useStore((s) => s.setAccount);
  const account = useStore((s) => s.account);
  const [name, setName] = useState('');
  const [savedName, setSavedName] = useState('');
  const [avatarUrl, setAvatarUrl] = useState('');
  const [savedAvatarUrl, setSavedAvatarUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    import('../lib/standalone').then(({ getActiveProfile }) => getActiveProfile()).then((profile) => {
      setName(profile?.name ?? '');
      setSavedName(profile?.name ?? '');
      setAvatarUrl(currentAvatarUrl(profile?.avatarUrl ?? ''));
      setSavedAvatarUrl(currentAvatarUrl(profile?.avatarUrl ?? ''));
    });
  }, []);

  const dirty = name.trim() !== savedName || avatarUrl !== savedAvatarUrl;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || !dirty) return;
    setSaving(true);
    setError(null);
    try {
      const { setStandaloneName, setStandaloneAvatar } = await import('../lib/standalone');
      if (trimmed !== savedName) await setStandaloneName(trimmed);
      if (avatarUrl !== savedAvatarUrl) await setStandaloneAvatar(avatarUrl);
      setSavedName(trimmed);
      setSavedAvatarUrl(avatarUrl);
      if (account) setAccount({ ...account, name: trimmed, avatarUrl: avatarUrl || undefined });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.profile.couldNotSaveName'));
    } finally {
      setSaving(false);
    }
  };

  // Signing out drops to the "who's cooking?" picker (ProfilePicker.tsx),
  // where you pick another profile or make a new one — it keeps standalone
  // mode, the local library and the Sync Folder exactly as they are, and
  // only clears which profile *this device* is currently using.
  //
  // This used to call clearStandaloneProfile(), which also forgets that the
  // device is in offline mode at all — so signing out threw you back to
  // first-run's "Connect to a server / Use offline on this device" screen
  // and made every sign-out look like a decision about where your library
  // lives. That decision is now an admin one, made once, in StorageModeCard
  // below.
  const handleLogout = async () => {
    const { clearActiveProfile } = await import('../lib/standalone');
    await clearActiveProfile();
    window.location.href = '/';
  };

  return (
    <form onSubmit={handleSave} className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-10 shadow-sm border border-zinc-100 dark:border-zinc-800 space-y-6">
      <div>
        <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.profile.name')}</label>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="w-full bg-zinc-50 dark:bg-zinc-900 rounded-2xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium p-4"
        />
        <p className="text-xs text-zinc-400 dark:text-zinc-500 mt-2">
          {t('account.profile.noPasswordHint')}
        </p>
      </div>
      <div>
        <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.profile.avatar')}</label>
        {AVATAR_PRESETS.length > 0 && (
          <div className="flex flex-wrap gap-3 mb-4">
            {AVATAR_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setAvatarUrl(preset)}
                className={`w-12 h-12 rounded-full overflow-hidden shrink-0 transition-all ${avatarUrl === preset ? 'ring-4 ring-primary' : 'ring-2 ring-transparent hover:ring-zinc-200 dark:hover:ring-zinc-700'}`}
              >
                <img src={preset} alt="" className="w-full h-full object-cover" />
              </button>
            ))}
          </div>
        )}
        <span className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.profile.ownImage')}</span>
        <ImageUrlInput value={avatarUrl} onChange={setAvatarUrl} />
      </div>
      {error && <p className="text-sm text-red-600 font-medium">{error}</p>}
      <div className="flex gap-4 pt-2">
        <button
          type="submit"
          disabled={saving || !name.trim() || !dirty}
          className="px-8 py-4 bg-primary text-white rounded-2xl font-black shadow-lg shadow-primary/20 hover:bg-primary/90 transition-all active:scale-[0.98] disabled:opacity-50 flex items-center justify-center gap-2"
        >
          <span className="material-symbols-outlined text-lg">{saving ? 'sync' : saved ? 'check' : 'save'}</span>
          {saving ? t('common.saving') : saved ? t('common.saved') : t('account.profile.saveChanges')}
        </button>
        <button
          type="button"
          onClick={handleLogout}
          title={t('account.profile.logOutHint')}
          className="px-6 py-4 bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 rounded-2xl font-black hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-all active:scale-[0.98]"
        >
          {t('account.profile.logOut')}
        </button>
      </div>
    </form>
  );
}

/** Admin-only list of every profile on this shared library — promote/demote
 *  and delete, mirroring server mode's ManageUsersCard/ManageUsers.tsx.
 *  Renders nothing for a non-admin active profile (same gating pattern as
 *  `{!standalone && account?.role === 'admin' && <ManageUsersCard />}` below). */
function AllProfilesCard() {
  const { t } = useTranslation();
  const [activeProfile, setActiveProfile] = useState<StandaloneProfile | null>(null);
  const [profiles, setProfiles] = useState<StandaloneProfile[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [newAvatar, setNewAvatar] = useState(DEFAULT_AVATAR);
  const [creating, setCreating] = useState(false);

  const reload = () => {
    import('../lib/standalone').then(async ({ getActiveProfile, listStandaloneProfiles }) => {
      setActiveProfile(await getActiveProfile());
      setProfiles(await listStandaloneProfiles());
    });
  };

  useEffect(() => { reload(); }, []);

  if (activeProfile?.role !== 'admin') return null;

  const handlePromote = async (p: StandaloneProfile, role: 'admin' | 'user') => {
    setBusyId(p.id);
    setError(null);
    try {
      const { setProfileRole } = await import('../lib/standalone');
      await setProfileRole(p.id, role);
      reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.profiles.couldNotChangeRole'));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (p: StandaloneProfile) => {
    if (!window.confirm(t('account.profiles.confirmRemove', { name: p.name }))) return;
    setBusyId(p.id);
    setError(null);
    try {
      const { removeProfile } = await import('../lib/standalone');
      await removeProfile(p.id);
      reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.profiles.couldNotRemove'));
    } finally {
      setBusyId(null);
    }
  };

  // Adds the profile to the shared library without switching this device
  // to it — see createLibraryProfile() in lib/standalone.ts.
  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    setCreating(true);
    setError(null);
    try {
      const { createLibraryProfile } = await import('../lib/standalone');
      await createLibraryProfile(trimmed, newAvatar || null);
      setNewName('');
      setNewAvatar(DEFAULT_AVATAR);
      setAdding(false);
      reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.profiles.couldNotCreate'));
    } finally {
      setCreating(false);
    }
  };

  const otherAdmins = (profiles ?? []).filter((p) => p.role === 'admin').length;

  return (
    <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-10 shadow-sm border border-zinc-100 dark:border-zinc-800">
      <div className="mb-6 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-lg font-black text-zinc-900 dark:text-zinc-100">{t('account.profiles.heading')}</h2>
          <p className="text-sm text-zinc-400 dark:text-zinc-500 font-medium mt-1">{t('account.profiles.subtitle')}</p>
        </div>
        {!adding && (
          <button
            type="button"
            onClick={() => { setError(null); setAdding(true); }}
            className="flex items-center gap-1.5 shrink-0 px-4 py-2 bg-primary text-white rounded-full text-xs font-black hover:bg-primary/90 transition-colors"
          >
            <span className="material-symbols-outlined text-[16px]">person_add</span>
            {t('account.profiles.addProfile')}
          </button>
        )}
      </div>
      {adding && (
        <form onSubmit={handleCreate} className="sc-panel p-5 mb-4 space-y-4">
          <div>
            <label className="sc-label mb-2">{t('account.profile.name')}</label>
            <input
              type="text"
              autoFocus
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={t('account.profiles.namePlaceholder')}
              className="sc-field-inset"
            />
            <p className="sc-hint mt-2">
              {t('account.profiles.addHint')}
            </p>
          </div>
          <div>
            <label className="sc-label mb-2">{t('account.profile.avatar')}</label>
            {AVATAR_PRESETS.length > 0 && (
              <div className="flex flex-wrap gap-2 mb-3">
                {AVATAR_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setNewAvatar(preset)}
                    className={`w-10 h-10 rounded-full overflow-hidden shrink-0 transition-all ${newAvatar === preset ? 'ring-4 ring-primary' : 'ring-2 ring-transparent hover:ring-zinc-200 dark:hover:ring-zinc-700'}`}
                  >
                    <img src={preset} alt="" className="w-full h-full object-cover" />
                  </button>
                ))}
              </div>
            )}
            <ImageUrlInput value={newAvatar} onChange={setNewAvatar} />
          </div>
          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => { setAdding(false); setNewName(''); setError(null); }}
              className="flex-1 py-3 rounded-2xl bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 font-black hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors"
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              disabled={creating || !newName.trim()}
              className="flex-[2] py-3 rounded-2xl bg-primary text-white font-black shadow-lg shadow-primary/20 hover:bg-primary/90 transition-all active:scale-[0.98] disabled:opacity-50"
            >
              {creating ? t('account.profiles.adding') : t('account.profiles.addProfile')}
            </button>
          </div>
        </form>
      )}

      {profiles === null ? (
        <p className="text-sm text-zinc-400 dark:text-zinc-500">{t('common.loading')}</p>
      ) : (
        <div className="space-y-2">
          {profiles.map((p) => {
            const isSelf = p.id === activeProfile.id;
            const isLastAdmin = p.role === 'admin' && otherAdmins <= 1;
            return (
              <div key={p.id} className="flex items-center gap-3 px-4 py-3 bg-zinc-50 dark:bg-zinc-900 rounded-xl">
                <span className="w-8 h-8 rounded-full overflow-hidden bg-zinc-200 dark:bg-zinc-700 shrink-0 flex items-center justify-center">
                  {p.avatarUrl ? (
                    <ResolvedImage src={p.avatarUrl} className="w-full h-full object-cover" />
                  ) : (
                    <span className="material-symbols-outlined text-sm text-zinc-400 dark:text-zinc-500">person</span>
                  )}
                </span>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100 truncate">{p.name}{isSelf ? ` ${t('account.profiles.youSuffix')}` : ''}</p>
                </div>
                <span className={`px-2.5 py-1 rounded-full text-[10px] font-black uppercase tracking-widest shrink-0 ${p.role === 'admin' ? 'bg-primary/10 text-primary' : 'bg-zinc-200 dark:bg-zinc-700 text-zinc-500 dark:text-zinc-400'}`}>
                  {p.role === 'admin' ? t('account.profiles.roleAdmin') : t('account.profiles.roleUser')}
                </span>
                {!isSelf && (
                  <button
                    type="button"
                    onClick={() => handlePromote(p, p.role === 'admin' ? 'user' : 'admin')}
                    disabled={busyId === p.id || (p.role === 'admin' && isLastAdmin)}
                    title={
                      p.role === 'admin' && isLastAdmin
                        ? t('account.profiles.cannotDemoteLastAdmin')
                        : p.role === 'admin'
                          ? t('account.profiles.demoteHint', { name: p.name })
                          : t('account.profiles.promoteHint', { name: p.name })
                    }
                    className="px-3 py-1.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400 text-[10px] font-black uppercase tracking-widest hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors shrink-0 disabled:opacity-50"
                  >
                    {busyId === p.id ? '…' : p.role === 'admin' ? t('account.profiles.demote') : t('account.profiles.promote')}
                  </button>
                )}
                {!isSelf && (
                  <button
                    type="button"
                    onClick={() => handleDelete(p)}
                    disabled={busyId === p.id || (p.role === 'admin' && isLastAdmin)}
                    title={p.role === 'admin' && isLastAdmin ? t('account.profiles.cannotDeleteLastAdmin') : t('account.profiles.removeHint', { name: p.name })}
                    className="w-8 h-8 rounded-full bg-red-50 text-red-400 flex items-center justify-center hover:bg-red-100 transition-colors shrink-0 disabled:opacity-50"
                  >
                    <span className="material-symbols-outlined text-sm">{busyId === p.id ? 'sync' : 'delete'}</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {error && <p className="mt-4 text-sm text-red-600 font-medium">{error}</p>}
    </div>
  );
}


/** Where this device keeps the library — offline SQLite, or a SmartChef
 *  server — and the only place that choice can be changed after first run.
 *
 *  Admin-only and native-only. It used to be re-asked implicitly, by
 *  signing out: standalone's Log Out cleared the "this device is offline"
 *  flag and dropped everyone back on the first-run chooser, so a decision
 *  about where a household's whole library lives sat behind a button any
 *  user pressed to hand the tablet to someone else. Sign-out now just
 *  returns to the profile picker; moving the library is this card, and it
 *  copies the data across instead of silently leaving it behind. */
function StorageModeCard() {
  const { t } = useTranslation();
  const account = useStore((s) => s.account);
  const [standalone, setStandalone] = useState<boolean | null>(null);
  const [serverUrl, setServerUrlState] = useState<string | null>(null);

  const [mode, setMode] = useState<'idle' | 'toServer' | 'toOffline' | 'done'>('idle');
  const [url, setUrl] = useState('https://');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [stage, setStage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<SyncSummary | null>(null);

  useEffect(() => {
    import('../lib/standalone').then(({ isStandaloneMode }) => isStandaloneMode()).then(setStandalone);
    getServerUrl().then(setServerUrlState);
  }, []);

  // Web has neither a local SQLite library nor a configurable server URL,
  // so there is nothing to move between.
  if (!isNative() || standalone === null) return null;
  if (account?.role !== 'admin') return null;

  const reset = () => {
    setMode('idle');
    setError(null);
    setStage(null);
    setPassword('');
    setSummary(null);
  };

  // Full reload rather than a state update: which backend apiFetch talks to
  // is decided once at App.tsx boot, and every page still mounted is
  // holding data from the old one. Deliberately NOT automatic — the switch
  // has already happened by this point, and the summary of what moved is
  // worth reading before the app restarts underneath it.
  const finish = () => { window.location.href = '/'; };

  const run = async (migrate: () => Promise<MigrationSummary>) => {
    setBusy(true);
    setError(null);
    try {
      setSummary((await migrate()) as SyncSummary);
      setMode('done');
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.storageMode.couldNotMove'));
    } finally {
      setStage(null);
      setBusy(false);
    }
  };

  const handleToServer = async (e: React.FormEvent) => {
    e.preventDefault();
    const { migrateOfflineToServer } = await import('../lib/storageMigration');
    await run(() => migrateOfflineToServer({ url, username, password, onStage: setStage }));
  };

  const handleToOffline = async () => {
    const { migrateServerToOffline } = await import('../lib/storageMigration');
    await run(() => migrateServerToOffline({ onStage: setStage }));
  };

  return (
    <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-10 shadow-sm border border-zinc-100 dark:border-zinc-800">
      <div className="mb-6">
        <h2 className="text-lg font-black text-zinc-900 dark:text-zinc-100">{t('account.storageMode.heading')}</h2>
        <p className="text-sm text-zinc-400 dark:text-zinc-500 font-medium mt-1">
          {t('account.storageMode.subtitle')}
        </p>
      </div>

      <div className="flex items-center gap-3 p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-800/60 mb-6">
        <span className="material-symbols-outlined text-primary">{standalone ? 'smartphone' : 'dns'}</span>
        <div className="min-w-0">
          <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100">
            {standalone ? t('account.storageMode.currentOffline') : t('account.storageMode.currentServer')}
          </p>
          <p className="text-xs text-zinc-400 dark:text-zinc-500 truncate">
            {standalone ? t('account.storageMode.currentOfflineHint') : (serverUrl || t('account.storageMode.thisOrigin'))}
          </p>
        </div>
      </div>

      {mode === 'idle' && (
        <button
          type="button"
          onClick={() => { setError(null); setMode(standalone ? 'toServer' : 'toOffline'); }}
          className="flex items-center gap-2 px-6 py-3 bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 rounded-2xl font-black text-sm hover:opacity-90 transition-all active:scale-[0.98]"
        >
          <span className="material-symbols-outlined text-lg">swap_horiz</span>
          {standalone ? t('account.storageMode.moveToServer') : t('account.storageMode.moveToOffline')}
        </button>
      )}

      {mode === 'toServer' && (
        <form onSubmit={handleToServer} className="sc-panel p-5 space-y-4">
          <p className="sc-hint">{t('account.storageMode.toServerHint')}</p>
          <div>
            <label className="sc-label mb-2">{t('account.storageMode.serverAddress')}</label>
            <input
              type="url" value={url} onChange={(e) => setUrl(e.target.value)}
              placeholder="https://smartchef.your-tailnet.ts.net"
              autoCapitalize="none" className="sc-field-inset"
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="sc-label mb-2">{t('account.folderSync.username')}</label>
              <input
                type="text" value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())}
                autoCapitalize="none" className="sc-field-inset"
              />
            </div>
            <div>
              <label className="sc-label mb-2">{t('account.storageMode.password')}</label>
              <input
                type="password" value={password} onChange={(e) => setPassword(e.target.value)}
                className="sc-field-inset"
              />
            </div>
          </div>
          <p className="sc-hint">{t('account.storageMode.photosNote')}</p>
          <div className="flex gap-3">
            <button
              type="button" onClick={reset} disabled={busy}
              className="flex-1 py-3 rounded-2xl bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 font-black hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors disabled:opacity-50"
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit" disabled={busy || !url.trim() || !username.trim() || !password}
              className="flex-[2] py-3 rounded-2xl bg-primary text-white font-black shadow-lg shadow-primary/20 hover:bg-primary/90 transition-all active:scale-[0.98] disabled:opacity-50"
            >
              {busy ? (stage ?? t('account.storageMode.moving')) : t('account.storageMode.copyAndSwitch')}
            </button>
          </div>
        </form>
      )}

      {mode === 'toOffline' && (
        <div className="sc-panel p-5 space-y-4">
          <p className="sc-hint">{t('account.storageMode.toOfflineHint')}</p>
          <div className="flex gap-3">
            <button
              type="button" onClick={reset} disabled={busy}
              className="flex-1 py-3 rounded-2xl bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 font-black hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors disabled:opacity-50"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button" onClick={handleToOffline} disabled={busy}
              className="flex-[2] py-3 rounded-2xl bg-primary text-white font-black shadow-lg shadow-primary/20 hover:bg-primary/90 transition-all active:scale-[0.98] disabled:opacity-50"
            >
              {busy ? (stage ?? t('account.storageMode.moving')) : t('account.storageMode.copyAndSwitch')}
            </button>
          </div>
        </div>
      )}

      {mode === 'done' && (
        <div className="sc-panel p-5 space-y-4">
          <p className="text-sm font-bold text-zinc-900 dark:text-zinc-100">
            {standalone ? t('account.storageMode.doneOnServer') : t('account.storageMode.doneOffline')}
          </p>
          {summary && <SyncSummaryPanel summary={summary} />}
          <button
            type="button"
            onClick={finish}
            className="w-full py-3 rounded-2xl bg-primary text-white font-black shadow-lg shadow-primary/20 hover:bg-primary/90 transition-all active:scale-[0.98]"
          >
            {t('account.storageMode.restart')}
          </button>
        </div>
      )}

      {error && <p className="mt-4 text-sm text-red-600 font-medium">{error}</p>}
    </div>
  );
}

const THEME_OPTIONS: { mode: ThemeMode; labelKey: string; icon: string }[] = [
  { mode: 'light', labelKey: 'account.appearance.light', icon: 'light_mode' },
  { mode: 'dark', labelKey: 'account.appearance.dark', icon: 'dark_mode' },
  { mode: 'system', labelKey: 'account.appearance.system', icon: 'contrast' },
];

/** The swatches are the scheme's own primary/tool/technique, so the picker
 *  shows the actual palette rather than a name. Values mirror theme.css —
 *  a small duplication, but the alternative is reading computed styles for
 *  a scheme that is not currently applied. */
const ACCENT_SCHEMES: { id: string; swatches: [string, string, string] }[] = [
  { id: 'garden', swatches: ['#006C49', '#D97706', '#0284C7'] },
  { id: 'ember', swatches: ['#B03A1A', '#7C6F1E', '#2E6F8E'] },
  { id: 'indigo', swatches: ['#4338CA', '#C2410C', '#0F766E'] },
  { id: 'plum', swatches: ['#86198F', '#A16207', '#1D4ED8'] },
];

function AppearanceCard() {
  const { t } = useTranslation();
  const themeMode = useStore((s) => s.themeMode);
  const setThemeMode = useStore((s) => s.setThemeMode);
  const [accent, setAccent] = useState<string>(() => getSetting<string>(ACCENT_SCHEME));

  const handleAccent = (scheme: string) => {
    // Applied before it is saved, for the same reason the theme is: the
    // colours changing IS the feedback, and it must not wait on SQLite.
    setAccent(scheme);
    applyAccentScheme(scheme);
    void import('../services/settings.local')
      .then(({ setSetting }) => setSetting(ACCENT_SCHEME, scheme))
      .catch((err) => console.warn('SmartChef: saving the accent scheme failed:', err));
  };

  return (
    <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-10 shadow-sm border border-zinc-100 dark:border-zinc-800">
      <div className="mb-6">
        <h2 className="text-lg font-black text-zinc-900 dark:text-zinc-100">{t('account.appearance.heading')}</h2>
        <p className="text-sm text-zinc-400 dark:text-zinc-500 font-medium mt-1">{t('account.appearance.subtitle')}</p>
      </div>
      <div className="flex gap-2 bg-zinc-50 dark:bg-zinc-950 rounded-2xl p-1.5">
        {THEME_OPTIONS.map((opt) => (
          <button
            key={opt.mode}
            type="button"
            onClick={() => setThemeMode(opt.mode)}
            className={`flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-xl font-black text-xs transition-all ${
              themeMode === opt.mode
                ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-sm'
                : 'text-zinc-400 dark:text-zinc-500 hover:text-zinc-600 dark:hover:text-zinc-300'
            }`}
          >
            <span className="material-symbols-outlined text-[16px]">{opt.icon}</span>
            {t(opt.labelKey)}
          </button>
        ))}
      </div>

      <p className="sc-label mt-6 mb-2">{t('account.appearance.accentLabel')}</p>
      <div role="radiogroup" aria-label={t('account.appearance.accentLabel')} className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {ACCENT_SCHEMES.map((scheme) => (
          <button
            key={scheme.id}
            type="button"
            role="radio"
            aria-checked={accent === scheme.id}
            onClick={() => handleAccent(scheme.id)}
            className={`flex flex-col items-start gap-2 rounded-2xl border-2 p-3 transition-colors ${
              accent === scheme.id
                ? 'border-primary bg-primary/5'
                : 'border-zinc-100 dark:border-zinc-800 hover:border-zinc-200 dark:hover:border-zinc-700'
            }`}
          >
            <span className="flex gap-1" aria-hidden="true">
              {scheme.swatches.map((hex) => (
                <span key={hex} className="w-4 h-4 rounded-full border border-black/5" style={{ backgroundColor: hex }} />
              ))}
            </span>
            <span className="text-xs font-black text-zinc-900 dark:text-zinc-100">
              {t(`account.appearance.accent.${scheme.id}`)}
            </span>
          </button>
        ))}
      </div>
      <p className="text-xs text-zinc-400 dark:text-zinc-500 font-medium mt-2 leading-relaxed">
        {t('account.appearance.accentHint')}
      </p>
    </div>
  );
}

function LanguagesCard() {
  const { t, i18n } = useTranslation();
  const { languages, hidden, add, remove, hide, unhide, canHide } = useLanguages();
  const [showHidden, setShowHidden] = useState(false);
  const contentLang = useStore((s) => s.contentLang);
  const setContentLang = useStore((s) => s.setContentLang);
  const accountId = useStore((s) => s.account?.id);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);

  // The main picker below moves the interface and the content language together,
  // which is the right default for the common case. This is the escape
  // hatch for the case it doesn't cover: reading recipes in one language
  // while keeping the app's own chrome in another. Stored per account
  // (lib/uiLanguage.ts), so two profiles sharing a device each keep theirs.
  const uiLang = languages.some((l) => l.hasUiBundle && l.code === i18n.language)
    ? i18n.language
    : 'en';

  // The one place to pick the language now that the header has no picker:
  // the same app + content switch the header used to make.
  const handleLanguageChange = useUiAndContentLanguage();

  const handleUiLangChange = (code: string) => {
    if (!persistUiLang(code, accountId)) return;
    void i18n.changeLanguage(code);
  };

  const preview = isValidLanguageCode(draft) ? languageLabel(draft) : null;

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    const code = draft.trim();
    if (!code) return;
    if (!isValidLanguageCode(code)) {
      setError(t('languages.invalidCode'));
      return;
    }
    add(code);
    setDraft('');
    setError(null);
  };

  const handleRemove = (code: string) => {
    // Removing the language currently being read would leave every screen
    // asking the backend for a language no longer in the picker, so fall
    // back to English first.
    if (normalizeLanguageCode(code) === normalizeLanguageCode(contentLang)) setContentLang('en');
    // A custom language leaves the list outright; a bundled one is hidden,
    // because the shipped four are a fact about the build and cannot be
    // un-shipped. Both disappear from every picker, which is what the user
    // is actually asking for.
    if (hasUiBundle(code)) hide(code);
    else remove(code);
  };

  return (
    <div className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-10 shadow-sm border border-zinc-100 dark:border-zinc-800">
      <div className="mb-6">
        <h2 className="text-lg font-black text-zinc-900 dark:text-zinc-100">{t('languages.heading')}</h2>
        <p className="text-sm text-zinc-400 dark:text-zinc-500 font-medium mt-1">{t('languages.subtitle')}</p>
      </div>

      <div className="mb-6">
        <label htmlFor="app-language" className="sc-label mb-2 block">{t('languages.appLabel')}</label>
        <select
          id="app-language"
          value={contentLang}
          onChange={(e) => handleLanguageChange(e.target.value)}
          className="w-full sm:max-w-xs border-none bg-zinc-50 dark:bg-zinc-950 rounded-xl px-4 py-3 text-sm font-bold focus:ring-2 focus:ring-primary/20"
        >
          {languages.map((l) => (
            <option key={l.code} value={l.code}>{l.label}</option>
          ))}
        </select>
        <p className="text-xs text-zinc-400 dark:text-zinc-500 font-medium mt-2 leading-relaxed">
          {t('languages.appHint')}
        </p>
      </div>

      <div className="mb-6">
        <label htmlFor="ui-language" className="sc-label mb-2 block">{t('languages.interfaceLabel')}</label>
        <select
          id="ui-language"
          value={uiLang}
          onChange={(e) => handleUiLangChange(e.target.value)}
          className="w-full sm:max-w-xs border-none bg-zinc-50 dark:bg-zinc-950 rounded-xl px-4 py-3 text-sm font-bold focus:ring-2 focus:ring-primary/20"
        >
          {languages.filter((l) => l.hasUiBundle).map((l) => (
            <option key={l.code} value={l.code}>{l.label}</option>
          ))}
        </select>
        <p className="text-xs text-zinc-400 dark:text-zinc-500 font-medium mt-2 leading-relaxed">
          {t('languages.interfaceHint')}
        </p>
      </div>

      <p className="sc-label mb-2">{t('languages.contentHeading')}</p>
      <div className="flex flex-wrap gap-2 mb-5">
        {languages.map((l) => (
          <span
            key={l.code}
            className={`inline-flex items-center gap-2 pl-3 pr-2 py-1.5 rounded-full text-xs font-bold border ${
              l.hasUiBundle
                ? 'bg-zinc-50 dark:bg-zinc-950 text-zinc-500 dark:text-zinc-400 border-zinc-200 dark:border-zinc-700'
                : 'bg-primary/8 text-primary border-primary/20'
            }`}
          >
            {l.label}
            <span className="opacity-50 font-mono text-[10px] uppercase">{l.code}</span>
            {canHide(l.code) ? (
              <button
                type="button"
                onClick={() => handleRemove(l.code)}
                title={l.hasUiBundle ? t('languages.hide') : t('languages.remove')}
                className="w-5 h-5 rounded-full flex items-center justify-center hover:bg-primary/15 transition-colors"
              >
                <span className="material-symbols-outlined text-[14px]">close</span>
              </button>
            ) : (
              // English alone cannot go: it is what every missing
              // translation falls back to.
              <span title={t('languages.englishRequired')} className="material-symbols-outlined text-[14px] opacity-50">lock</span>
            )}
          </span>
        ))}
      </div>

      {hidden.length > 0 && (
        <div className="mb-5">
          <button
            type="button"
            onClick={() => setShowHidden((v) => !v)}
            className="text-xs font-bold text-zinc-400 dark:text-zinc-500 hover:text-primary transition-colors inline-flex items-center gap-1"
          >
            <span className="material-symbols-outlined text-[14px]">{showHidden ? 'expand_less' : 'expand_more'}</span>
            {t('languages.hiddenCount', { count: hidden.length })}
          </button>
          {showHidden && (
            <>
              <div className="flex flex-wrap gap-2 mt-3">
                {hidden.map((l) => (
                  <button
                    key={l.code}
                    type="button"
                    onClick={() => unhide(l.code)}
                    title={t('languages.unhide')}
                    className="inline-flex items-center gap-2 pl-3 pr-2 py-1.5 rounded-full text-xs font-bold border border-dashed border-zinc-300 dark:border-zinc-700 text-zinc-400 dark:text-zinc-500 hover:border-primary/40 hover:text-primary transition-colors"
                  >
                    {l.label}
                    <span className="opacity-50 font-mono text-[10px] uppercase">{l.code}</span>
                    <span className="material-symbols-outlined text-[14px]">add</span>
                  </button>
                ))}
              </div>
              <p className="text-xs text-zinc-400 dark:text-zinc-500 font-medium mt-2 leading-relaxed">
                {t('languages.hiddenHint')}
              </p>
            </>
          )}
        </div>
      )}

      <form onSubmit={handleAdd} className="flex flex-wrap items-start gap-2">
        <div className="flex-1 min-w-[180px]">
          <input
            value={draft}
            onChange={(e) => { setDraft(e.target.value); setError(null); }}
            placeholder={t('languages.codePlaceholder')}
            aria-label={t('languages.addLabel')}
            className="w-full border-none bg-zinc-50 dark:bg-zinc-950 rounded-xl px-4 py-3 text-sm font-medium focus:ring-2 focus:ring-primary/20"
          />
          {/* Resolving the name as they type is what makes a bare code
              trustworthy — you can see "pt" really is Portuguese before adding it. */}
          {preview && !error && (
            <p className="text-xs text-zinc-400 dark:text-zinc-500 font-medium mt-1.5 px-1">{preview}</p>
          )}
          {error && <p className="text-xs text-red-500 font-bold mt-1.5 px-1">{error}</p>}
        </div>
        <button
          type="submit"
          disabled={!draft.trim()}
          className="px-5 py-3 bg-primary text-white rounded-xl font-bold text-sm disabled:opacity-40 transition-all active:scale-95"
        >
          {t('languages.add')}
        </button>
      </form>

      <p className="text-xs text-zinc-400 dark:text-zinc-500 font-medium mt-4 leading-relaxed">
        {t('languages.note')}
      </p>
    </div>
  );
}

/** The Account page's sections. Each card lives in exactly one; the tab is
 *  in the URL (?tab=ai) so other pages can link straight to a section. */
const ACCOUNT_SECTIONS = [
  { id: 'sync', icon: 'sync' },
  { id: 'profile', icon: 'person' },
  { id: 'appearance', icon: 'palette' },
  { id: 'ai', icon: 'auto_awesome' },
  { id: 'data', icon: 'database' },
  { id: 'about', icon: 'info' },
] as const;

const REPO_URL = 'https://github.com/MGriot/smartchef';
type AccountTab = typeof ACCOUNT_SECTIONS[number]['id'];

/** Which build this is — the desktop app asks Electron for the installed
 *  version, every other platform shows the one baked in at build time. */
function AboutCard() {
  const { t } = useTranslation();
  const [version, setVersion] = useState<string>(__APP_VERSION__);
  useEffect(() => {
    window.smartchefElectron?.getAppVersion?.().then((v) => { if (v) setVersion(v); }).catch(() => {});
  }, []);
  const platform = window.smartchefElectron
    ? t('account.about.platformDesktop')
    : Capacitor.getPlatform() === 'android'
      ? t('account.about.platformAndroid')
      : t('account.about.platformWeb');
  const rows: Array<[string, React.ReactNode]> = [
    [t('account.about.version'), version],
    [t('account.about.platform'), platform],
    [t('account.about.author'), 'Matteo Griot'],
    [t('account.about.license'), 'MIT'],
    [t('account.about.source'), <a href={REPO_URL} target="_blank" rel="noreferrer" className="underline text-emerald-600 dark:text-emerald-400 break-all">github.com/MGriot/smartchef</a>],
    [t('account.about.releases'), <a href={`${REPO_URL}/releases`} target="_blank" rel="noreferrer" className="underline text-emerald-600 dark:text-emerald-400 break-all">github.com/MGriot/smartchef/releases</a>],
  ];
  return (
    <section>
      <h2 className="text-lg font-black text-zinc-900 dark:text-zinc-100">{t('account.about.heading')}</h2>
      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
        {rows.map(([label, value]) => (
          <React.Fragment key={label}>
            <dt className="text-zinc-500 dark:text-zinc-400">{label}</dt>
            <dd className="font-bold text-zinc-900 dark:text-zinc-100 min-w-0">{value}</dd>
          </React.Fragment>
        ))}
      </dl>
    </section>
  );
}

export default function Account() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const tab: AccountTab = ACCOUNT_SECTIONS.some((x) => x.id === searchParams.get('tab')) ? searchParams.get('tab') as AccountTab : 'sync';
  const selectTab = (id: AccountTab) => setSearchParams((prev) => { const next = new URLSearchParams(prev); next.set('tab', id); return next; }, { replace: true });
  const account = useStore((s) => s.account);
  const setAccount = useStore((s) => s.setAccount);
  const [standalone, setStandalone] = useState<boolean | null>(null);

  useEffect(() => {
    import('../lib/standalone').then(({ isStandaloneMode }) => isStandaloneMode()).then(setStandalone);
  }, []);

  const [name, setName] = useState(account?.name ?? '');
  const [username, setUsername] = useState(account?.username ?? '');
  const [avatarUrl, setAvatarUrl] = useState(currentAvatarUrl(account?.avatarUrl ?? ''));
  const [password, setPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const body: Record<string, unknown> = { name, avatarUrl: avatarUrl || null };
      if (username !== account?.username) body.username = username;
      if (password) body.password = password;
      const res = await apiFetch('/api/auth/account', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : t('common.failedToSave'));
      if (account) setAccount({ ...account, name, username: username.toLowerCase(), avatarUrl: avatarUrl || undefined });
      setPassword('');
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.failedToSave'));
    } finally {
      setSaving(false);
    }
  };

  const handleLogout = async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' });
    setAccount(null);
    window.location.href = '/';
  };

  return (
    <AppLayout>
      <div className="px-4 sm:px-10 py-6 sm:py-10 max-w-7xl mx-auto">
        <div className="mb-6 sm:mb-10">
          <button
            onClick={() => navigate(-1)}
            className="flex items-center gap-1.5 text-zinc-400 dark:text-zinc-500 hover:text-zinc-600 dark:hover:text-zinc-400 text-sm font-bold mb-4 sm:mb-6 transition-colors"
          >
            <span className="material-symbols-outlined text-[18px]">arrow_back</span>
            {t('common.back')}
          </button>
          <h1 className="text-3xl sm:text-4xl font-black text-zinc-900 dark:text-zinc-100 tracking-tighter">{t('common.account')}</h1>
        </div>


      {/* Sections. The page used to show every card at once in two
          columns; grouped, each section is short enough to read through.
          On a phone the five chips wrapped into three rows that pushed the
          content below the fold, so there they scroll as one row instead,
          bleeding to the screen edge so the cut-off chip reads as "more". */}
      <nav aria-label={t('account.sections.label')} className="mb-3 -mx-4 sm:mx-0">
        <div role="tablist" className="flex gap-2 overflow-x-auto scrollbar-hide px-4 sm:px-0 sm:flex-wrap sm:overflow-visible snap-x">
          {ACCOUNT_SECTIONS.map(({ id, icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={(e) => { selectTab(id); e.currentTarget.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' }); }}
              className={`shrink-0 snap-start flex items-center gap-2 px-4 py-2.5 rounded-full text-sm font-black whitespace-nowrap transition-colors ${
                tab === id ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900' : 'bg-white dark:bg-zinc-900 text-zinc-500 dark:text-zinc-400 border border-zinc-100 dark:border-zinc-800 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              <span className="material-symbols-outlined text-[18px]">{icon}</span>
              {t(`account.sections.${id}.label`)}
            </button>
          ))}
        </div>
      </nav>
      <p className="text-sm text-zinc-500 dark:text-zinc-400 mb-6 sm:mb-8 max-w-3xl">{t(`account.sections.${tab}.hint`)}</p>

      <div role="tabpanel" className="max-w-4xl space-y-6 sm:space-y-8">
        {tab === 'sync' && (
          <>
            {standalone && <ConflictsCard />}
            <FolderSyncCard />
            <SyncCard />
            {standalone && <SharedCookbooksCard />}
            {isNative() && !standalone && <OfflineDownloadsCard />}
          </>
        )}
        {tab === 'profile' && (
          <>
            {standalone === null ? null : standalone ? (
              <StandaloneProfileCard />
            ) : (
            <form onSubmit={handleSave} className="bg-white dark:bg-zinc-900 rounded-3xl sm:rounded-[40px] p-5 sm:p-10 shadow-sm border border-zinc-100 dark:border-zinc-800 space-y-6">
              <div>
                <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.profile.name')}</label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full bg-zinc-50 dark:bg-zinc-900 rounded-2xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium p-4"
                />
              </div>
              <div>
                <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.folderSync.username')}</label>
                <input
                  type="text"
                  autoCapitalize="none"
                  value={username}
                  onChange={(e) => setUsername(e.target.value.toLowerCase())}
                  className="w-full bg-zinc-50 dark:bg-zinc-900 rounded-2xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium p-4"
                />
              </div>
              <div>
                <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.profile.avatar')}</label>
                <div className="flex flex-wrap gap-3 mb-4">
                  {AVATAR_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setAvatarUrl(preset)}
                      className={`w-12 h-12 rounded-full overflow-hidden shrink-0 transition-all ${avatarUrl === preset ? 'ring-4 ring-primary' : 'ring-2 ring-transparent hover:ring-zinc-200 dark:hover:ring-zinc-700'}`}
                    >
                      <img src={preset} alt="" className="w-full h-full object-cover" />
                    </button>
                  ))}
                </div>
                <span className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.profile.ownImage')}</span>
                <ImageUrlInput value={avatarUrl} onChange={setAvatarUrl} />
              </div>
              <div>
                <label className="block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2">{t('account.serverAccount.newPassword')}</label>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full bg-zinc-50 dark:bg-zinc-900 rounded-2xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium p-4"
                />
              </div>
              {error && <p className="text-sm text-red-600 font-medium">{error}</p>}
              <div className="flex gap-4 pt-2">
                <button
                  type="submit"
                  disabled={saving || !name}
                  className="px-8 py-4 bg-primary text-white rounded-2xl font-black shadow-lg shadow-primary/20 hover:bg-primary/90 transition-all active:scale-[0.98] disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  <span className="material-symbols-outlined text-lg">{saving ? 'sync' : saved ? 'check' : 'save'}</span>
                  {saving ? t('common.saving') : saved ? t('common.saved') : t('account.profile.saveChanges')}
                </button>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="px-6 py-4 bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 rounded-2xl font-black hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-all active:scale-[0.98]"
                >
                  {t('account.profile.logOut')}
                </button>
              </div>
            </form>
            )}
            {standalone && <AllProfilesCard />}
            {!standalone && account?.role === 'admin' && <ManageUsersCard />}
          </>
        )}
        {tab === 'appearance' && (
          <>
            <AppearanceCard />
            <LanguagesCard />
          </>
        )}
        {tab === 'ai' && (
          <>
            <LlmProviderCard />
            <DiscoverSourcesCard />
          </>
        )}
        {tab === 'data' && (
          <>
            <BackupCard />
            <StorageModeCard />
          </>
        )}
        {tab === 'about' && <AboutCard />}
      </div>
      </div>
    </AppLayout>
  );
}
