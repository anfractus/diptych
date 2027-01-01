// Folders the user keeps spaces in, in the desktop app's list of spaces. A folder
// holds spaces by their keys, so a space that closes and opens again on the same
// project is back in its folder. No Node modules here: the window uses it.
import type { ProgramState, TerminalInfo } from './core.js';
import { ATTENTION, type Workspace } from './workspaces.js';

export interface SpaceFolder {
  id: string;
  /** The machine whose spaces it holds: '' for this computer. */
  machine: string;
  name: string;
  open: boolean;
  /** The keys of its spaces, in no particular order: the list keeps the spaces' own. */
  spaces: string[];
}

/** A row of the list of one machine's spaces: a folder, or a space in one or on its own. */
export type SpaceRow<T extends TerminalInfo = TerminalInfo> =
  | { kind: 'folder'; folder: SpaceFolder; spaces: Workspace<T>[]; state?: ProgramState }
  | { kind: 'space'; space: Workspace<T>; folder?: string };

export const MAX_FOLDERS = 60;
export const MAX_FOLDER_SPACES = 300;
export const FOLDER_NAME_MAX = 60;

const ID = /^f[0-9a-z]{1,16}$/;
const MACHINE = /^$|^[a-z0-9][a-z0-9-]{0,31}$/;

/** A name as a folder keeps it: one line, no control characters, not too long; empty if nothing is left. */
export function folderName(name: string): string {
  return [...name.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()]
    .slice(0, FOLDER_NAME_MAX)
    .join('')
    .trim();
}

/** Folders as they were kept, checked: what does not fit is left out, and a space is in one folder at most. */
export function readFolders(v: unknown): SpaceFolder[] {
  if (!Array.isArray(v)) return [];
  const out: SpaceFolder[] = [];
  const ids = new Set<string>();
  const placed = new Set<string>();
  for (const x of v.slice(0, MAX_FOLDERS)) {
    if (!x || typeof x !== 'object') continue;
    const o = x as Record<string, unknown>;
    if (typeof o.id !== 'string' || !ID.test(o.id) || ids.has(o.id)) continue;
    if (typeof o.machine !== 'string' || !MACHINE.test(o.machine)) continue;
    const name = typeof o.name === 'string' ? folderName(o.name) : '';
    if (!name) continue;
    const spaces: string[] = [];
    for (const s of Array.isArray(o.spaces) ? o.spaces.slice(0, MAX_FOLDER_SPACES) : []) {
      if (typeof s !== 'string' || !s || s.length > 4096 || placed.has(`${o.machine}\u0000${s}`)) continue;
      placed.add(`${o.machine}\u0000${s}`);
      spaces.push(s);
    }
    ids.add(o.id);
    out.push({ id: o.id, machine: o.machine, name, open: o.open !== false, spaces });
  }
  return out;
}

/** A folder id not yet taken. */
function newId(list: readonly SpaceFolder[]): string {
  const taken = new Set(list.map((f) => f.id));
  for (let n = list.length + 1; ; n++) {
    const id = `f${n.toString(36)}`;
    if (!taken.has(id)) return id;
  }
}

/** A new open folder on a machine, after its others; the same list when the name is empty or there are too many. */
export function addFolder(list: readonly SpaceFolder[], machine: string, name: string): { list: readonly SpaceFolder[]; id?: string } {
  const clean = folderName(name);
  if (!clean || list.length >= MAX_FOLDERS) return { list };
  const id = newId(list);
  return { list: [...list, { id, machine, name: clean, open: true, spaces: [] }], id };
}

export function renameFolder(list: readonly SpaceFolder[], id: string, name: string): readonly SpaceFolder[] {
  const clean = folderName(name);
  const f = list.find((x) => x.id === id);
  if (!clean || !f || f.name === clean) return list;
  return list.map((x) => (x.id === id ? { ...x, name: clean } : x));
}

/** The folder is gone; its spaces are on their own again. */
export function removeFolder(list: readonly SpaceFolder[], id: string): readonly SpaceFolder[] {
  return list.some((x) => x.id === id) ? list.filter((x) => x.id !== id) : list;
}

export function setFolderOpen(list: readonly SpaceFolder[], id: string, open: boolean): readonly SpaceFolder[] {
  const f = list.find((x) => x.id === id);
  if (!f || f.open === open) return list;
  return list.map((x) => (x.id === id ? { ...x, open } : x));
}

/**
 * A space moves into a folder of its machine (out of any other it was in), or out of
 * every folder with `to` undefined. The same list when nothing changes.
 */
export function moveSpace(list: readonly SpaceFolder[], machine: string, space: string, to?: string): readonly SpaceFolder[] {
  const target = to === undefined ? undefined : list.find((f) => f.id === to && f.machine === machine);
  if (to !== undefined && !target) return list;
  if (target?.spaces.includes(space)) return list;
  if (target && target.spaces.length >= MAX_FOLDER_SPACES) return list;
  let changed = false;
  const next = list.map((f) => {
    if (f.machine !== machine) return f;
    if (f === target) {
      changed = true;
      return { ...f, spaces: [...f.spaces, space] };
    }
    if (!f.spaces.includes(space)) return f;
    changed = true;
    return { ...f, spaces: f.spaces.filter((s) => s !== space) };
  });
  return changed ? next : list;
}

/** The folder of a space on a machine, if it is in one. */
export function folderOf(list: readonly SpaceFolder[], machine: string, space: string): SpaceFolder | undefined {
  return list.find((f) => f.machine === machine && f.spaces.includes(space));
}

/**
 * One machine's spaces as the list draws them: its folders first, each followed by its
 * spaces when it is open, then the spaces in no folder. Spaces keep their own order.
 * A folder also says the most pressing state among its spaces, for when it is folded.
 */
export function arrangeSpaces<T extends TerminalInfo>(workspaces: readonly Workspace<T>[], list: readonly SpaceFolder[], machine: string): SpaceRow<T>[] {
  const rows: SpaceRow<T>[] = [];
  const placed = new Set<string>();
  for (const folder of list) {
    if (folder.machine !== machine) continue;
    const keys = new Set(folder.spaces);
    const spaces = workspaces.filter((w) => keys.has(w.key) && !placed.has(w.key));
    for (const w of spaces) placed.add(w.key);
    let state: ProgramState | undefined;
    for (const w of spaces) if (w.state && (!state || ATTENTION[w.state] > ATTENTION[state])) state = w.state;
    rows.push({ kind: 'folder', folder, spaces, ...(state ? { state } : {}) });
    if (folder.open) for (const space of spaces) rows.push({ kind: 'space', space, folder: folder.id });
  }
  for (const space of workspaces) if (!placed.has(space.key)) rows.push({ kind: 'space', space });
  return rows;
}
