// How the terminals on screen share it: a tree of panes, each split in two,
// side by side or one above the other, with one terminal in each leaf. Plain
// data and no Node module, so the desktop window can use it.

/** A terminal: its machine (none for this computer) and its id. */
export interface PaneRef {
  machine?: string;
  id: string;
}

export interface PaneLeaf {
  kind: 'pane';
  id: string;
  ref: PaneRef;
}

export interface PaneSplit {
  kind: 'split';
  id: string;
  /** `row`: side by side; `column`: one above the other. */
  dir: 'row' | 'column';
  /** The first one's share, from 0 to 1. */
  ratio: number;
  a: PaneNode;
  b: PaneNode;
}

export type PaneNode = PaneLeaf | PaneSplit;

export interface PaneLayout {
  root: PaneNode;
  /** The pane with the keys. */
  focus: string;
}

/** Where a new pane goes: to the right of the one split, or below it. */
export type SplitWay = 'right' | 'down';
export type Direction = 'left' | 'right' | 'up' | 'down';

/** The most panes on screen at once. */
export const MAX_PANES = 16;
const MIN_RATIO = 0.05;
const MAX_RATIO = 0.95;
const ID = /^[ps](\d{1,6})$/;
const TERM_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MACHINE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function sameRef(a: PaneRef, b: PaneRef): boolean {
  return a.id === b.id && (a.machine || undefined) === (b.machine || undefined);
}

function copyRef(r: PaneRef): PaneRef {
  return r.machine ? { machine: r.machine, id: r.id } : { id: r.id };
}

/** The panes, from the top left. */
export function leaves(node: PaneNode): PaneLeaf[] {
  return node.kind === 'pane' ? [node] : [...leaves(node.a), ...leaves(node.b)];
}

function walk(node: PaneNode, fn: (n: PaneNode) => void): void {
  fn(node);
  if (node.kind === 'split') {
    walk(node.a, fn);
    walk(node.b, fn);
  }
}

/** The highest number in the ids, so new ones are new. */
function lastId(layout: PaneLayout): number {
  let most = 0;
  walk(layout.root, (n) => {
    const m = ID.exec(n.id);
    if (m) most = Math.max(most, Number(m[1]));
  });
  return most;
}

/** Each pane changed by `fn`; the same tree when none changed. */
function mapLeaves(node: PaneNode, fn: (leaf: PaneLeaf) => PaneNode): PaneNode {
  if (node.kind === 'pane') return fn(node);
  const a = mapLeaves(node.a, fn);
  const b = mapLeaves(node.b, fn);
  return a === node.a && b === node.b ? node : { ...node, a, b };
}

/** One pane, with one terminal. */
export function single(ref: PaneRef): PaneLayout {
  return { root: { kind: 'pane', id: 'p1', ref: copyRef(ref) }, focus: 'p1' };
}

export function focusedPane(layout: PaneLayout): PaneLeaf {
  const all = leaves(layout.root);
  return all.find((l) => l.id === layout.focus) ?? all[0]!;
}

export function paneOf(layout: PaneLayout, ref: PaneRef): PaneLeaf | undefined {
  return leaves(layout.root).find((l) => sameRef(l.ref, ref));
}

/**
 * Puts a terminal on screen: the pane already showing it gets the keys;
 * otherwise it takes the place of the terminal in the pane with the keys.
 */
export function place(layout: PaneLayout | undefined, ref: PaneRef): PaneLayout {
  if (!layout) return single(ref);
  const at = paneOf(layout, ref);
  if (at) return at.id === layout.focus ? layout : { ...layout, focus: at.id };
  const into = focusedPane(layout);
  return { root: mapLeaves(layout.root, (l) => (l.id === into.id ? { ...l, ref: copyRef(ref) } : l)), focus: into.id };
}

/** Splits a pane in two; the new one, to its right or below it, shows `ref` and gets the keys. */
export function split(layout: PaneLayout, paneId: string, way: SplitWay, ref: PaneRef): PaneLayout {
  if (leaves(layout.root).length >= MAX_PANES) return layout;
  const n = lastId(layout);
  const added: PaneLeaf = { kind: 'pane', id: `p${n + 1}`, ref: copyRef(ref) };
  let found = false;
  const root = mapLeaves(layout.root, (l) => {
    if (l.id !== paneId) return l;
    found = true;
    return { kind: 'split', id: `s${n + 2}`, dir: way === 'right' ? 'row' : 'column', ratio: 0.5, a: l, b: added };
  });
  return found ? { root, focus: added.id } : layout;
}

/**
 * Takes a pane away; the one beside it takes its room. Its terminal keeps
 * running. Undefined when it was the only one.
 */
export function closePane(layout: PaneLayout, paneId: string): PaneLayout | undefined {
  let next: string | undefined;
  const drop = (node: PaneNode): PaneNode | null => {
    if (node.kind === 'pane') return node.id === paneId ? null : node;
    const a = drop(node.a);
    const b = drop(node.b);
    // The keys go to the nearest pane on the side that stays.
    if (!a && b) next ??= leaves(b)[0]!.id;
    if (a && !b) next ??= leaves(a).at(-1)!.id;
    if (!a) return b;
    if (!b) return a;
    return a === node.a && b === node.b ? node : { ...node, a, b };
  };
  const root = drop(layout.root);
  if (!root) return undefined;
  const focus = layout.focus === paneId ? (next ?? leaves(root)[0]!.id) : layout.focus;
  return { root, focus };
}

/** Moves the line between the two sides of a split. */
export function resizeSplit(layout: PaneLayout, splitId: string, ratio: number): PaneLayout {
  if (!Number.isFinite(ratio)) return layout;
  const r = Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio));
  const change = (node: PaneNode): PaneNode => {
    if (node.kind === 'pane') return node;
    if (node.id === splitId) return node.ratio === r ? node : { ...node, ratio: r };
    const a = change(node.a);
    const b = change(node.b);
    return a === node.a && b === node.b ? node : { ...node, a, b };
  };
  const root = change(layout.root);
  return root === layout.root ? layout : { ...layout, root };
}

/** Takes away the panes whose terminal is gone; undefined when none is left. */
export function prune(layout: PaneLayout, keep: (ref: PaneRef) => boolean): PaneLayout | undefined {
  let out: PaneLayout | undefined = layout;
  for (const l of leaves(layout.root)) {
    if (!out) break;
    if (!keep(l.ref)) out = closePane(out, l.id);
  }
  return out;
}

/** A part of the screen, as shares of its width and height. */
export interface PaneRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PaneGeometry {
  panes: Map<string, PaneRect>;
  /** Each split, with the room its two sides share. */
  splits: { id: string; dir: 'row' | 'column'; ratio: number; rect: PaneRect }[];
}

/** Where each pane is, and each line between two sides. */
export function geometry(node: PaneNode, rect: PaneRect = { x: 0, y: 0, w: 1, h: 1 }, out: PaneGeometry = { panes: new Map(), splits: [] }): PaneGeometry {
  if (node.kind === 'pane') {
    out.panes.set(node.id, rect);
    return out;
  }
  out.splits.push({ id: node.id, dir: node.dir, ratio: node.ratio, rect });
  if (node.dir === 'row') {
    const w = rect.w * node.ratio;
    geometry(node.a, { ...rect, w }, out);
    geometry(node.b, { ...rect, x: rect.x + w, w: rect.w - w }, out);
  } else {
    const h = rect.h * node.ratio;
    geometry(node.a, { ...rect, h }, out);
    geometry(node.b, { ...rect, y: rect.y + h, h: rect.h - h }, out);
  }
  return out;
}

/** The pane next to one, that way: the nearest, then the one most in line with it. */
export function neighbor(layout: PaneLayout, paneId: string, way: Direction): string | undefined {
  const { panes } = geometry(layout.root);
  const from = panes.get(paneId);
  if (!from) return undefined;
  const flat = way === 'left' || way === 'right';
  const mid = (r: PaneRect) => (flat ? r.y + r.h / 2 : r.x + r.w / 2);
  let best: string | undefined;
  let bestScore = Infinity;
  for (const [id, r] of panes) {
    if (id === paneId) continue;
    const gap =
      way === 'left' ? from.x - (r.x + r.w) : way === 'right' ? r.x - (from.x + from.w) : way === 'up' ? from.y - (r.y + r.h) : r.y - (from.y + from.h);
    const overlap = flat ? Math.min(from.y + from.h, r.y + r.h) - Math.max(from.y, r.y) : Math.min(from.x + from.w, r.x + r.w) - Math.max(from.x, r.x);
    if (gap < -1e-9 || overlap <= 1e-9) continue;
    const score = gap * 1000 + Math.abs(mid(from) - mid(r));
    if (score < bestScore) {
      best = id;
      bestScore = score;
    }
  }
  return best;
}

/** A layout read back from storage, when it is one; anything else gives undefined. */
export function readLayout(v: unknown): PaneLayout | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const seen = new Set<string>();
  const shown = new Set<string>();
  let count = 0;
  const node = (n: unknown, depth: number): PaneNode | undefined => {
    if (!n || typeof n !== 'object' || depth > MAX_PANES) return undefined;
    const x = n as Record<string, unknown>;
    if (typeof x.id !== 'string' || !ID.test(x.id) || seen.has(x.id)) return undefined;
    seen.add(x.id);
    if (x.kind === 'pane') {
      const r = x.ref as Record<string, unknown> | undefined;
      if (!r || typeof r.id !== 'string' || !TERM_ID.test(r.id)) return undefined;
      if (r.machine !== undefined && (typeof r.machine !== 'string' || !MACHINE.test(r.machine))) return undefined;
      // A terminal is in one pane at most.
      const ref = `${r.machine ?? ''}/${r.id}`;
      if (shown.has(ref) || ++count > MAX_PANES) return undefined;
      shown.add(ref);
      return { kind: 'pane', id: x.id, ref: r.machine ? { machine: r.machine as string, id: r.id } : { id: r.id } };
    }
    if (x.kind !== 'split' || (x.dir !== 'row' && x.dir !== 'column') || typeof x.ratio !== 'number' || !Number.isFinite(x.ratio)) return undefined;
    const a = node(x.a, depth + 1);
    const b = a && node(x.b, depth + 1);
    if (!a || !b) return undefined;
    return { kind: 'split', id: x.id, dir: x.dir, ratio: Math.min(MAX_RATIO, Math.max(MIN_RATIO, x.ratio)), a, b };
  };
  const root = node(o.root, 0);
  if (!root) return undefined;
  const all = leaves(root);
  return { root, focus: typeof o.focus === 'string' && all.some((l) => l.id === o.focus) ? o.focus : all[0]!.id };
}
