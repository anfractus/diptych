// The git branch of each space's folder, asked of the machine it is on and kept
// here, so the list of spaces and a pane's header show the same, and a list shown
// again has them at once.
import { useEffect, useState } from 'react';
import { folderKey } from '@diptych/client/terminal/workspaces.js';
import type { SpaceBranch } from '../shared/api.js';
import { api } from './api.js';

const cache = new Map<string, SpaceBranch>();
const listeners = new Set<() => void>();

/** Where a folder's branch is kept: its machine ('' for this computer) and the folder as the spaces key it. */
export const branchKey = (machine: string | undefined, folder: string): string => `${machine ?? ''}\u0000${folderKey(folder)}`;

export const branchOf = (machine: string | undefined, folder: string | undefined): SpaceBranch | undefined =>
  folder ? cache.get(branchKey(machine, folder)) : undefined;

/** Everything read so far, as a new map each time something changes. */
export const branchesNow = (): ReadonlyMap<string, SpaceBranch> => new Map(cache);

/** Asks git about these folders on a machine (at most 64 at a time); what comes back is kept and told. */
export function readBranches(machine: string | undefined, folders: string[]): void {
  if (folders.length === 0) return;
  api.terminals.branches(machine, folders.slice(0, 64)).then(
    (list) => {
      for (const b of list) cache.set(branchKey(machine, b.folder), b);
      for (const tell of listeners) tell();
    },
    () => undefined,
  );
}

/** Calls `tell` whenever a branch was read; returns how to stop. */
export function onBranches(tell: () => void): () => void {
  listeners.add(tell);
  return () => listeners.delete(tell);
}

/** One folder's branch: what is kept, asked again when the folder changes and when the window comes back. */
export function useBranch(machine: string | undefined, folder: string | undefined): SpaceBranch | undefined {
  const [, setTick] = useState(0);
  useEffect(() => onBranches(() => setTick((n) => n + 1)), []);
  useEffect(() => {
    if (!folder) return;
    const read = () => readBranches(machine, [folder]);
    if (!branchOf(machine, folder)) read();
    window.addEventListener('focus', read);
    return () => window.removeEventListener('focus', read);
  }, [machine, folder]);
  return branchOf(machine, folder);
}
