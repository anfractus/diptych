// A program that finished is "done" until the user has looked at its terminal;
// after that it is only idle. What was seen is kept per terminal, by the time
// the record it saw took its state, so a program that finishes again is done again.
import type { Term } from '@diptych/client/terminal/link.js';
import type { TermGroup } from '../shared/api.js';
import { termKey } from './TerminalList.js';

const KEY = 'diptych.seen';
/** At most this many terminals are remembered; the oldest go first. */
const MAX = 300;

export type Seen = ReadonlyMap<string, number>;

export function loadSeen(): Map<string, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return new Map();
    return new Map(Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1])));
  } catch {
    return new Map();
  }
}

/**
 * Keeps what was seen, without the terminals that are gone from a machine whose list is known:
 * one still connecting, or out of reach, keeps its own.
 */
export function saveSeen(seen: Seen, groups: TermGroup[]): void {
  const kept = stillThere([...seen], groups);
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(kept.sort((a, b) => b[1] - a[1]).slice(0, MAX))));
  } catch {
    // Nothing is lost but this: done would show again after a restart.
  }
}

/** The entries whose terminal is still there, or is on a machine whose list is not known. */
function stillThere<T>(entries: [string, T][], groups: TermGroup[]): [string, T][] {
  const known = new Map(groups.filter((g) => g.state === 'ready' || g.state === 'stopped').map((g) => [g.machine ?? '', g]));
  return entries.filter(([key]) => {
    const at = key.indexOf('/');
    const g = known.get(at < 0 ? '' : key.slice(0, at));
    return !g || g.terminals.some((t) => termKey(t) === key);
  });
}

/** When the newest "done" of a terminal came, if it has one. */
export function doneSince(t: Term): number | undefined {
  let at: number | undefined;
  for (const r of t.program_status ?? []) if (r.state === 'done' && (at === undefined || r.since > at)) at = r.since;
  return at;
}

/** The terminals as the lists show them: a "done" already seen is idle. */
export function withSeen(groups: TermGroup[], seen: Seen): TermGroup[] {
  if (seen.size === 0) return groups;
  return groups.map((g) => {
    let changed = false;
    const terminals = g.terminals.map((t) => {
      const at = seen.get(termKey(t));
      if (at === undefined || !t.program_status?.some((r) => r.state === 'done' && r.since <= at)) return t;
      changed = true;
      return { ...t, program_status: t.program_status.map((r) => (r.state === 'done' && r.since <= at ? { ...r, state: 'idle' as const } : r)) };
    });
    return changed ? { ...g, terminals } : g;
  });
}

// An idle agent the user marks unread shows as done again, until its terminal is on
// screen after it was away from it: marked while on screen, it has to go and come back.
const UNREAD = 'diptych.unread';

export interface UnreadMark {
  /** When it was marked. */
  at: number;
  /** Whether its terminal has been off screen since. */
  away: boolean;
}

export type Unread = ReadonlyMap<string, UnreadMark>;

export function loadUnread(): Map<string, UnreadMark> {
  try {
    const raw = JSON.parse(localStorage.getItem(UNREAD) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return new Map();
    // A page that starts again has shown nothing yet: every mark is away.
    return new Map(
      Object.entries(raw)
        .filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1]))
        .map(([k, at]) => [k, { at, away: true }]),
    );
  } catch {
    return new Map();
  }
}

export function saveUnread(unread: Unread, groups: TermGroup[]): void {
  const kept = stillThere([...unread].map(([k, m]): [string, number] => [k, m.at]), groups);
  try {
    localStorage.setItem(UNREAD, JSON.stringify(Object.fromEntries(kept.sort((a, b) => b[1] - a[1]).slice(0, MAX))));
  } catch {
    // The marks last until the page closes.
  }
}

/** The terminals as the lists show them: an agent marked unread that is only idle is done. */
export function withUnread(groups: TermGroup[], unread: Unread): TermGroup[] {
  if (unread.size === 0) return groups;
  return groups.map((g) => {
    let changed = false;
    const terminals = g.terminals.map((t) => {
      const records = t.program_status ?? [];
      if (!unread.has(termKey(t)) || records.length === 0 || records.some((r) => r.state !== 'idle')) return t;
      changed = true;
      return { ...t, program_status: records.map((r) => ({ ...r, state: 'done' as const })) };
    });
    return changed ? { ...g, terminals } : g;
  });
}

/** The marks after the terminals on screen changed: the ones back on screen are read. The same map when none changed. */
export function unreadAfter(unread: Unread, shown: ReadonlySet<string>): Unread {
  let next: Map<string, UnreadMark> | undefined;
  for (const [k, m] of unread) {
    if (shown.has(k) === !m.away) continue;
    next ??= new Map(unread);
    if (m.away) next.delete(k);
    else next.set(k, { ...m, away: true });
  }
  return next ?? unread;
}
