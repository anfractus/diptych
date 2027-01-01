// Terminals gathered by the folder they started in, and the programs that say
// how they are doing, the ones that need the user first. No Node modules here:
// the desktop app's window may use it too.
import { activityOf, cleanText } from './activity.js';
import type { ProgramState, ProgramStatus, TerminalInfo } from './core.js';
import { terminalName } from './names.js';

/** What needs the user most comes first: waiting for them, failed, finished, working, then idle. */
export const ATTENTION: Record<ProgramState, number> = { blocked: 4, error: 3, done: 2, working: 1, idle: 0 };

/** The folder a terminal started in, with the terminals started there. */
export interface Workspace<T extends TerminalInfo = TerminalInfo> {
  /** The same for every terminal started in that folder. */
  key: string;
  /** What the list calls it: the folder's name, with its parent's when two share a name; `~` for the home folder. */
  name: string;
  /** Where a new terminal of the workspace starts; undefined for a home folder not known here. */
  folder?: string;
  terminals: T[];
  /** The most pressing state that its terminals' programs report. */
  state?: ProgramState;
}

/** A terminal whose program reports how it is doing. */
export interface Agent<T extends TerminalInfo = TerminalInfo> {
  terminal: T;
  status: ProgramStatus;
  /** What the list calls it (see `agentName`). */
  name: string;
  /** The workspace's key and name. */
  workspace: string;
  workspaceName: string;
}

const HOME = '~';
/** The key, and the name, of the workspace of the terminals in the home folder or in no folder known. */
export const HOME_WORKSPACE = HOME;

/** The same folder written the same way. Windows paths do not mind case, so theirs are compared in lower case. */
export function folderKey(folder: string): string {
  let f = folder.replace(/\\/g, '/');
  if (f.length > 1) f = f.replace(/\/+$/, '');
  if (/^[A-Za-z]:(\/|$)/.test(f) || f.startsWith('//')) f = f.toLowerCase();
  return f;
}

/** The folder a terminal started in, if it is not its machine's home folder. */
function startFolder(t: TerminalInfo): string | undefined {
  const cwd = t.cwd?.trim();
  return cwd && cwd !== '.' && cwd !== HOME ? cwd : undefined;
}

/** The last `count` parts of a path, as written. */
function lastParts(folder: string, count: number): string {
  const f = folder.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!f) return '/';
  const parts = f.split('/').filter(Boolean);
  return parts.slice(-count).join('/') || f;
}

/**
 * Gathers terminals by the folder they started in, in the order their first
 * terminal came. `home` is the home folder of the machine they run on, when it
 * is known; terminals started there, or started without a folder, share `~`.
 */
export function workspacesOf<T extends TerminalInfo>(terminals: readonly T[], home?: string): Workspace<T>[] {
  const homeKey = home ? folderKey(home) : undefined;
  const byKey = new Map<string, Workspace<T>>();
  for (const t of terminals) {
    const folder = startFolder(t);
    const key = folder && folderKey(folder) !== homeKey ? folderKey(folder) : HOME;
    let w = byKey.get(key);
    if (!w) {
      w = key === HOME ? { key, name: HOME, folder: home, terminals: [] } : { key, name: lastParts(folder!, 1), folder, terminals: [] };
      byKey.set(key, w);
    }
    w.terminals.push(t);
    const a = activityOf(t);
    if (a && (!w.state || ATTENTION[a.state] > ATTENTION[w.state])) w.state = a.state;
  }
  const list = [...byKey.values()];
  // Two folders of the same name: each is named with its parent too.
  const count = new Map<string, number>();
  for (const w of list) count.set(w.name, (count.get(w.name) ?? 0) + 1);
  for (const w of list) {
    if (w.key !== HOME && count.get(w.name)! > 1) w.name = lastParts(w.folder!, 2);
  }
  return list;
}

/**
 * What the list of agents calls a terminal: the name it was given, else the
 * program that reports (its `app`, rather than the shell it runs in), else what
 * the terminal is called anywhere else.
 */
export function agentName(t: TerminalInfo, status: ProgramStatus | undefined = activityOf(t)): string {
  if (t.name) return t.name;
  const app = cleanText(status?.app ?? t.program_status?.find((r) => r.app)?.app ?? '');
  return app || terminalName(t);
}

/**
 * The terminals whose programs report how they are doing, across workspaces:
 * the ones that need the user first, then the latest news.
 */
export function agentsOf<T extends TerminalInfo>(workspaces: readonly Workspace<T>[]): Agent<T>[] {
  const out: Agent<T>[] = [];
  for (const w of workspaces) {
    for (const t of w.terminals) {
      const status = activityOf(t);
      if (status) out.push({ terminal: t, status, name: agentName(t, status), workspace: w.key, workspaceName: w.name });
    }
  }
  return out.sort((a, b) => ATTENTION[b.status.state] - ATTENTION[a.status.state] || b.status.since - a.status.since);
}

/** The agents by where they stand, the states that need the user first; a state with no agent is left out. */
export function agentsByState<T extends TerminalInfo>(agents: readonly Agent<T>[]): { state: ProgramState; agents: Agent<T>[] }[] {
  const by = new Map<ProgramState, Agent<T>[]>();
  for (const a of agents) {
    const list = by.get(a.status.state);
    if (list) list.push(a);
    else by.set(a.status.state, [a]);
  }
  return [...by]
    .sort(([a], [b]) => ATTENTION[b] - ATTENTION[a])
    .map(([state, list]) => ({ state, agents: list.sort((x, y) => y.status.since - x.status.since) }));
}
