// What the file tree may do to files: the names it accepts, the name a copy
// takes, and how a change in git is marked. No Node modules: the desktop
// window uses this too.
import type { ChangeKind } from './git.js';
import type { Sep } from './tree.js';

/** The longest name taken for a file or a folder. */
export const NAME_MAX = 255;

/** Names Windows keeps for devices, with or without an extension. */
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * Why `name` cannot name a file or a folder on a machine whose paths use
 * `sep`, or undefined when it can. Only a name: never a path.
 */
export function nameProblem(name: string, sep: Sep): string | undefined {
  if (!name.trim()) return 'Give it a name.';
  if (name.length > NAME_MAX) return `A name can be at most ${NAME_MAX} characters.`;
  if (name === '.' || name === '..') return `“${name}” cannot name a file.`;
  // Control characters, and the ones that turn text around or hide in it.
  if (/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(name)) return 'A name cannot hold control characters.';
  if (name.includes('/')) return 'A name cannot hold /.';
  if (sep === '\\') {
    const bad = /[\\<>:"|?*]/.exec(name);
    if (bad) return `A name cannot hold ${bad[0]}.`;
    if (/[. ]$/.test(name)) return 'A name cannot end with a dot or a space.';
    if (DEVICE.test(name)) return `“${name}” is kept for a device.`;
  }
  return undefined;
}

/** The two names are the same entry's on a machine whose paths use `sep`. */
export function sameName(a: string, b: string, sep: Sep): boolean {
  return sep === '\\' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * The name a copy of `name` takes beside `taken`: `notes copy.md`, then
 * `notes copy 2.md`. A folder keeps dots in its name.
 */
export function copyName(name: string, taken: Iterable<string>, sep: Sep, folder = false): string {
  const names = [...taken];
  const free = (n: string) => !names.some((t) => sameName(t, n, sep));
  if (free(name)) return name;
  const dot = folder ? -1 : name.lastIndexOf('.');
  // A name that only starts with a dot, such as `.env`, has no extension.
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  const base = stem.replace(/ copy( \d+)?$/, '');
  for (let n = 1; ; n++) {
    const next = `${base} copy${n === 1 ? '' : ` ${n}`}${ext}`;
    if (free(next)) return next;
  }
}

/** The part of a file's name to select when it is renamed: all but its extension. */
export function stemLength(name: string, folder: boolean): number {
  const dot = folder ? -1 : name.lastIndexOf('.');
  return dot > 0 ? dot : name.length;
}

/** How the tree marks a file that git sees changed. */
export const CHANGE_MARK: Record<ChangeKind, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  untracked: 'U',
  conflict: '!',
  typechange: 'T',
};

/** The mark of a folder that holds a change. */
export const FOLDER_MARK = '•';
