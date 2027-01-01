// The folders the user keeps spaces in, and how the Agents list is grouped, kept in
// the page's storage so they are there the next time.
import { useEffect, useState } from 'react';
import type { ProgramState } from '@diptych/client/terminal/core.js';
import { readFolders, type SpaceFolder } from '@diptych/client/terminal/folders.js';

const FOLDERS = 'diptych.folders';
const AGENTS = 'diptych.agents';

function load<T>(key: string, read: (v: unknown) => T, fallback: T): T {
  try {
    return read(JSON.parse(localStorage.getItem(key) ?? 'null') as unknown);
  } catch {
    return fallback;
  }
}

function save(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage full or off: it lasts until the page closes
  }
}

/** The folders, kept as they change. The list reads them again when another page of the app changes them. */
export function useSpaceFolders(): [readonly SpaceFolder[], (next: readonly SpaceFolder[]) => void] {
  const [list, setList] = useState<readonly SpaceFolder[]>(() => load(FOLDERS, readFolders, []));
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === FOLDERS) setList(load(FOLDERS, readFolders, []));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const set = (next: readonly SpaceFolder[]) => {
    if (next === list) return;
    setList(next);
    save(FOLDERS, next);
  };
  return [list, set];
}

/** How the Agents list is drawn: by where they stand or by space, and which of the states are folded. */
export interface AgentsLook {
  by: 'state' | 'space';
  folded: ProgramState[];
}

const STATES: readonly ProgramState[] = ['blocked', 'error', 'done', 'working', 'idle'];

function readLook(v: unknown): AgentsLook {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  const folded = Array.isArray(o.folded) ? STATES.filter((s) => (o.folded as unknown[]).includes(s)) : [];
  return { by: o.by === 'space' ? 'space' : 'state', folded };
}

export function useAgentsLook(): [AgentsLook, (next: AgentsLook) => void] {
  const [look, setLook] = useState<AgentsLook>(() => load(AGENTS, readLook, readLook(null)));
  const set = (next: AgentsLook) => {
    setLook(next);
    save(AGENTS, next);
  };
  return [look, set];
}
