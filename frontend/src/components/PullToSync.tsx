import { useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { isNative } from '../lib/api';
import { PULL_THRESHOLD, canPull, pullDistance } from '../lib/pullGesture';
import { syncOnPull } from '../lib/sync/syncOnPull';

type Phase = 'idle' | 'pulling' | 'syncing' | 'done' | 'not-set-up' | 'failed';

const SHOWN_FOR_MS: Partial<Record<Phase, number>> = { done: 1200, 'not-set-up': 4000, failed: 5000 };
const ICON: Record<Phase, string> = {
  idle: 'sync', pulling: 'sync', syncing: 'progress_activity', done: 'check', 'not-set-up': 'cloud_off', failed: 'cloud_off',
};

/** Pull the page (`page`) down from its top and let go to sync. Only in the
 *  apps: a browser has its own pull, which reloads. What the sync brings in
 *  reaches the open screen through useOnSynced(). */
export default function PullToSync({ page }: { page: RefObject<HTMLElement> }) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>('idle');
  const [distance, setDistance] = useState(0);
  const [reason, setReason] = useState('');
  const busy = useRef(false);

  useEffect(() => {
    const root = page.current;
    if (!root || !isNative()) return;
    let start: { x: number; y: number } | null = null;
    let pulled = 0;

    const move = (to: number) => {
      if (to === pulled) return;
      pulled = to;
      setDistance(to);
      setPhase(to > 0 ? 'pulling' : 'idle');
    };
    const onStart = (e: TouchEvent) => {
      start = null;
      if (busy.current || e.touches.length !== 1 || window.scrollY > 0) return;
      if (!canPull(e.target as HTMLElement, root, (el) => getComputedStyle(el))) return;
      start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    };
    const onMove = (e: TouchEvent) => {
      if (!start) return;
      if (e.touches.length !== 1 || window.scrollY > 0) { start = null; move(0); return; }
      move(pullDistance(e.touches[0].clientX - start.x, e.touches[0].clientY - start.y));
    };
    const onCancel = () => { start = null; move(0); };
    const onEnd = () => {
      if (!start) return;
      const go = pulled >= PULL_THRESHOLD;
      start = null;
      if (!go) { move(0); return; }
      pulled = 0;
      busy.current = true;
      setPhase('syncing');
      syncOnPull()
        .then(setPhase, (err) => {
          setReason(err instanceof Error ? err.message : '');
          setPhase('failed');
        })
        .finally(() => { busy.current = false; });
    };

    // The system's own stretch at the top would fight with the badge.
    const html = document.documentElement;
    const before = html.style.overscrollBehaviorY;
    html.style.overscrollBehaviorY = 'none';
    const passive = { passive: true };
    root.addEventListener('touchstart', onStart, passive);
    root.addEventListener('touchmove', onMove, passive);
    root.addEventListener('touchend', onEnd, passive);
    root.addEventListener('touchcancel', onCancel, passive);
    return () => {
      html.style.overscrollBehaviorY = before;
      root.removeEventListener('touchstart', onStart);
      root.removeEventListener('touchmove', onMove);
      root.removeEventListener('touchend', onEnd);
      root.removeEventListener('touchcancel', onCancel);
    };
  }, [page]);

  useEffect(() => {
    const ms = SHOWN_FOR_MS[phase];
    if (!ms) return;
    const timer = setTimeout(() => setPhase('idle'), ms);
    return () => clearTimeout(timer);
  }, [phase]);

  if (phase === 'idle') return null;

  const ready = distance >= PULL_THRESHOLD;
  const label = {
    pulling: ready ? t('pullToSync.release') : t('pullToSync.pull'),
    syncing: t('account.folderSync.syncing'),
    done: t('pullToSync.done'),
    'not-set-up': t('pullToSync.notSetUp'),
    failed: reason ? `${t('account.folderSync.syncFailed')}: ${reason}` : t('account.folderSync.syncFailed'),
  }[phase];

  return (
    <div
      role="status"
      className="fixed inset-x-0 z-40 flex justify-center px-6 pointer-events-none"
      style={{ top: 'var(--app-header-h)', transform: `translateY(${phase === 'pulling' ? distance - 48 : 12}px)`, transition: phase === 'pulling' ? undefined : 'transform 200ms' }}
    >
      <div className="flex items-center gap-2 max-w-md px-4 py-2 rounded-full bg-white dark:bg-zinc-800 border border-zinc-100 dark:border-zinc-700 shadow-lg text-xs font-bold text-zinc-700 dark:text-zinc-200">
        <span
          className={`material-symbols-outlined text-lg shrink-0 ${phase === 'failed' ? 'text-red-500' : 'text-primary'} ${phase === 'syncing' ? 'animate-spin' : ''}`}
          style={phase === 'pulling' ? { transform: `rotate(${distance * 3}deg)`, opacity: ready ? 1 : 0.5 } : undefined}
        >
          {ICON[phase]}
        </span>
        {label}
      </div>
    </div>
  );
}
