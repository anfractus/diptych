// Each space's panes, kept in the page's storage so they come back the next time.
// Only spaces split in more than one pane are kept.
import { leaves, readLayout, type PaneLayout } from '@diptych/client/terminal/panes.js';

const KEY = 'diptych.panes';
/** The most spaces whose panes are kept; the one used longest ago goes first. */
const MOST = 100;
const KEY_MAX = 5000;

/** Layouts by space: the machine's name (empty for this computer), U+0000, the space's key. */
export type Layouts = Map<string, PaneLayout>;

export const spaceId = (machine: string | undefined, key: string): string => `${machine ?? ''}\u0000${key}`;

export function loadLayouts(): Layouts {
  const out: Layouts = new Map();
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as unknown;
    if (!Array.isArray(v)) return out;
    for (const e of v.slice(-MOST)) {
      if (!Array.isArray(e) || typeof e[0] !== 'string' || e[0].length > KEY_MAX) continue;
      const l = readLayout(e[1]);
      if (l && leaves(l.root).length > 1) out.set(e[0], l);
    }
  } catch {
    // nothing kept
  }
  return out;
}

export function saveLayouts(all: Layouts): void {
  try {
    localStorage.setItem(KEY, JSON.stringify([...all].slice(-MOST)));
  } catch {
    // storage full or off: the panes last until the page closes
  }
}

/** The layouts with one space's changed and counted as used last; the same map when nothing changed. */
export function withLayout(all: Layouts, id: string, layout: PaneLayout | undefined): Layouts {
  const keep = layout && leaves(layout.root).length > 1 ? layout : undefined;
  if (all.get(id) === keep) return all;
  const next = new Map(all);
  next.delete(id);
  if (keep) next.set(id, keep);
  return next;
}
