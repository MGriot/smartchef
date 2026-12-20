import { useEffect, useRef } from 'react';
import { getSyncStatus, subscribeSyncStatus } from '../lib/sync/syncStatus';

/** Runs `refetch` when a sync brought something in, so a screen that was
 *  already open shows it. Never for a sync that changed nothing. Refetch
 *  quietly: no loading state over what is being read, nothing the user is
 *  typing replaced. */
export function useOnSynced(refetch: () => void): void {
  const latest = useRef(refetch);
  useEffect(() => { latest.current = refetch; });
  useEffect(() => {
    let seen = getSyncStatus().appliedRevision;
    return subscribeSyncStatus(({ appliedRevision }) => {
      if (appliedRevision === seen) return;
      seen = appliedRevision;
      latest.current();
    });
  }, []);
}
