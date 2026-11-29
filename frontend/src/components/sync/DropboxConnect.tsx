import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createPkceCodes, dropboxAuthorizeUrl, exchangeDropboxCode, type PkceCodes } from '../../lib/changeLog/dropboxStore';
import {
  BUILT_IN_DROPBOX_APP_KEY, clearDropboxConfig, getDropboxAppKey, getDropboxConfig, setDropboxConfig,
} from '../../lib/sync/syncSettings';

const inputClass = 'w-full bg-white dark:bg-zinc-900 rounded-xl border-none focus:ring-2 focus:ring-primary/20 text-zinc-900 dark:text-zinc-100 font-medium px-4 py-2.5 text-sm';
const labelClass = 'block text-[10px] font-black text-zinc-400 dark:text-zinc-500 uppercase tracking-widest mb-2';
const primaryButton = 'flex items-center justify-center gap-2 px-4 py-2.5 bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 rounded-xl font-black text-xs hover:bg-zinc-800 dark:hover:bg-white transition-all active:scale-[0.98] disabled:opacity-50';
const secondaryButton = 'flex items-center justify-center gap-2 px-4 py-2.5 bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 border border-zinc-200 dark:border-zinc-700 rounded-xl font-black text-xs hover:bg-zinc-100 dark:hover:bg-zinc-700 transition-all disabled:opacity-50';

/** Account → Sync & sharing, Dropbox chosen: sign in, or show that this
 *  device is signed in. Sign-in is the no-redirect PKCE flow
 *  (lib/changeLog/dropboxStore.ts): Dropbox's page shows a code to paste
 *  here. `onConnected` saves the mode and starts syncing, as WebDAV's Save
 *  does; `onDisconnected` lets the page update what it shows. */
export default function DropboxConnect({ onConnected, onDisconnected }: {
  onConnected: () => Promise<void>;
  onDisconnected?: () => void;
}) {
  const { t } = useTranslation();
  const [connected, setConnected] = useState<boolean | null>(null);
  const [appKey, setAppKey] = useState('');
  const [ownApp, setOwnApp] = useState(false);
  const [pkce, setPkce] = useState<PkceCodes | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      const key = await getDropboxAppKey();
      setAppKey(key);
      setOwnApp(!!key && key !== BUILT_IN_DROPBOX_APP_KEY);
      setConnected(!!(await getDropboxConfig()));
    })();
  }, []);

  // A fresh verifier per page visit; the link below carries its challenge.
  useEffect(() => {
    if (connected === false && !pkce) void createPkceCodes().then(setPkce);
  }, [connected, pkce]);

  const key = appKey.trim();

  const connect = async () => {
    if (!pkce || !key) return;
    setBusy(true);
    setError(null);
    try {
      const refreshToken = await exchangeDropboxCode(key, code, pkce.verifier);
      await setDropboxConfig({ appKey: key, refreshToken });
      setConnected(true);
      setCode('');
      await onConnected();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.folderSync.dropbox.failed'));
      // A code works once: the next attempt needs a new consent page.
      setPkce(null);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    await clearDropboxConfig();
    setConnected(false);
    setPkce(null);
    onDisconnected?.();
  };

  if (connected === null) return null;

  if (connected) {
    return (
      <div className="space-y-3 bg-zinc-50 dark:bg-zinc-900 rounded-2xl p-5">
        <p className="flex items-center gap-2 text-sm font-bold text-zinc-800 dark:text-zinc-100">
          <span className="material-symbols-outlined text-lg text-emerald-600 dark:text-emerald-400">check_circle</span>
          {t('account.folderSync.dropbox.connected')}
        </p>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('account.folderSync.dropbox.connectedHint')}</p>
        <button type="button" onClick={disconnect} className={secondaryButton}>
          <span className="material-symbols-outlined text-base">logout</span>
          {t('account.folderSync.dropbox.disconnect')}
        </button>
      </div>
    );
  }

  const authorizeUrl = pkce && key ? dropboxAuthorizeUrl(key, pkce.challenge) : null;

  return (
    <div className="space-y-4 bg-zinc-50 dark:bg-zinc-900 rounded-2xl p-5">
      {(ownApp || !BUILT_IN_DROPBOX_APP_KEY) && (
        <div>
          <label htmlFor="dropbox-app-key" className={labelClass}>{t('account.folderSync.dropbox.appKey')}</label>
          <input id="dropbox-app-key" type="text" value={appKey} onChange={(e) => setAppKey(e.target.value)} autoComplete="off" spellCheck={false} className={inputClass} />
          <p className="text-xs text-zinc-400 dark:text-zinc-500 mt-1.5">{t('account.folderSync.dropbox.appKeyHint')}</p>
        </div>
      )}

      <div className="space-y-2">
        <p className="text-sm font-bold text-zinc-800 dark:text-zinc-100">{t('account.folderSync.dropbox.step1')}</p>
        {authorizeUrl ? (
          <a href={authorizeUrl} target="_blank" rel="noopener noreferrer" className={`${primaryButton} w-fit`}>
            <span className="material-symbols-outlined text-base">open_in_new</span>
            {t('account.folderSync.dropbox.open')}
          </a>
        ) : (
          <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('account.folderSync.dropbox.needAppKey')}</p>
        )}
      </div>

      <div className="space-y-2">
        <label htmlFor="dropbox-code" className="block text-sm font-bold text-zinc-800 dark:text-zinc-100">{t('account.folderSync.dropbox.step2')}</label>
        <input id="dropbox-code" type="text" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" spellCheck={false} className={inputClass} />
        <button type="button" onClick={connect} disabled={busy || !pkce || !key || !code.trim()} className={primaryButton}>
          <span className="material-symbols-outlined text-base">cloud_sync</span>
          {busy ? t('account.folderSync.dropbox.connecting') : t('account.folderSync.dropbox.connect')}
        </button>
      </div>

      {error && <p className="text-xs font-bold text-red-600 dark:text-red-400">{error}</p>}
      <p className="text-xs text-zinc-400 dark:text-zinc-500">{t('account.folderSync.dropbox.privacyHint')}</p>
    </div>
  );
}
