// What changed in a git repository since the last commit: the files beside
// the changes in the selected one, one under the other or side by side.
// Staged changes are listed apart from the rest; files and hunks can be
// staged and unstaged, and what is staged committed. Files can be marked
// viewed, and the lines a diff left out shown.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DiffView } from '@diptych/client/files/changes.js';
import {
  CHANGE_MARK,
  CHANGE_WORD,
  COMMIT_MESSAGE_MAX,
  changeKey,
  changedWords,
  pairLines,
  unchangedAfter,
  unchangedBefore,
  type Change,
  type ChangeSide,
  type DiffLine,
  type FileDiff,
  type Hunk,
  type LinePair,
  type Span,
} from '@diptych/client/files/git.js';
import type { FilesAction, FilesState, Tone } from '../shared/api.js';
import { api } from './api.js';
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, ExpandIcon, FolderIcon, MinusIcon, PanelIcon, PlusIcon, RefreshIcon } from './icons.js';
import { safeText, shownLine } from './show.js';
import { Bar } from './titlebar.js';

type ChangesState = Extract<FilesState, { kind: 'changes' }>;

interface Props {
  state: ChangesState;
  diff: DiffView | null;
  onAct: (action: FilesAction) => void;
  onSelect: (key: string) => void;
  onClose: () => void;
  onNotice: (text: string, tone?: Tone) => void;
}

/** The most diff rows drawn; the rest of a very long diff is left out. */
const MAX_ROWS = 5000;
/** A diff area at least this wide shows the two sides next to each other, when the layout is left to the room. */
const SPLIT_WIDTH = 1000;
/** Lines left out that one click shows. */
const MORE_LINES = 80;
/** No gap opened yet. */
const NO_GAPS: ReadonlyMap<string, number> = new Map();

const KEYS: Record<string, FilesAction> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  Home: 'first',
  End: 'last',
  r: 'refresh',
  f: 'switch',
};

/** Commit messages being written, by repository, while the app is open. */
const drafts = new Map<string, string>();

/** What moving a change to the other side is called. */
const MOVE: Record<ChangeSide, string> = { unstaged: 'Stage', staged: 'Unstage' };

// ---------- How diffs are shown, kept between visits ----------

type Layout = 'unified' | 'split' | 'auto';

interface Prefs {
  layout: Layout;
  /** Long lines go on below; otherwise the diff scrolls sideways. */
  wrap: boolean;
  /** Every line of a file, not only those around its changes. */
  whole: boolean;
  /** The list of files beside the diff. */
  list: boolean;
}

const PREFS_KEY = 'diptych.diff';
const DEFAULT_PREFS: Prefs = { layout: 'auto', wrap: true, whole: false, list: true };

function readPrefs(): Prefs {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<Prefs>;
    return {
      layout: p.layout === 'unified' || p.layout === 'split' || p.layout === 'auto' ? p.layout : DEFAULT_PREFS.layout,
      wrap: typeof p.wrap === 'boolean' ? p.wrap : DEFAULT_PREFS.wrap,
      whole: typeof p.whole === 'boolean' ? p.whole : DEFAULT_PREFS.whole,
      list: typeof p.list === 'boolean' ? p.list : DEFAULT_PREFS.list,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

// ---------- Viewed files ----------

/** What a file was when it was marked viewed: the mark goes once it changes. */
interface Seen {
  status: string;
  /** Its diff, when that was on screen. */
  diff?: string;
}

/** Files marked viewed, by repository, while the app is open. */
const viewedBy = new Map<string, Map<string, Seen>>();

function statusMark(c: Change): string {
  return [c.kind, c.from ?? '', c.added ?? '', c.removed ?? '', c.binary ? 'b' : ''].join('|');
}

/** A short fingerprint of a diff's lines. */
function diffMark(diff: FileDiff): string {
  let h = 0x811c9dc5;
  const add = (text: string) => {
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
    h = Math.imul(h ^ 10, 0x01000193);
  };
  for (const hunk of diff.hunks) {
    add(`@@${hunk.oldStart},${hunk.newStart}`);
    for (const l of hunk.lines) add(l.kind[0] + l.text);
  }
  return (h >>> 0).toString(36);
}

// ---------- Rows ----------

function files(n: number): string {
  return `${n} ${n === 1 ? 'file' : 'files'}`;
}

/** A path as its name, and the folders it is in. */
function nameOf(path: string): { base: string; dir: string } {
  const p = safeText(path.endsWith('/') ? path.slice(0, -1) : path);
  const cut = p.lastIndexOf('/');
  return cut >= 0 ? { base: p.slice(cut + 1) + (path.endsWith('/') ? '/' : ''), dir: p.slice(0, cut) } : { base: p + (path.endsWith('/') ? '/' : ''), dir: '' };
}

function Counts({ c }: { c: Change }) {
  if (c.binary) return <span className="counts muted">bytes</span>;
  if (c.added === undefined) return null;
  return (
    <span className="counts">
      {c.added ? <span className="plus">+{c.added}</span> : null}
      {c.added && c.removed ? ' ' : null}
      {c.removed ? <span className="minus">−{c.removed}</span> : null}
      {!c.added && !c.removed ? <span className="muted">0</span> : null}
    </span>
  );
}

interface RowProps {
  c: Change;
  selected: boolean;
  viewed: boolean;
  onSelect: () => void;
  /** Stages or unstages it. */
  onMove?: () => void;
  busy: boolean;
}

function ChangeRow({ c, selected, viewed, onSelect, onMove, busy }: RowProps) {
  const path = safeText(c.path);
  const { base, dir } = nameOf(c.path);
  return (
    <div
      className={`row change${selected ? ' selected' : ''}${viewed ? ' viewed' : ''}`}
      onClick={onSelect}
      title={`${CHANGE_WORD[c.kind]}: ${c.from ? `${safeText(c.from)} → ` : ''}${path}${viewed ? ' (viewed)' : ''}`}
    >
      <span className="ch-seen">{viewed ? <CheckIcon size={12} /> : null}</span>
      <span className={`kind k-${c.kind}`}>{CHANGE_MARK[c.kind]}</span>
      <span className="name">
        <span className="ch-base">{base}</span>
        {dir ? <span className="dir">{dir}</span> : null}
      </span>
      <Counts c={c} />
      {onMove && c.side ? (
        <button
          type="button"
          className="row-act"
          disabled={busy}
          onClick={(e) => {
            e.stopPropagation();
            onMove();
          }}
          title={`${MOVE[c.side]} (Space)`}
          aria-label={`${MOVE[c.side]} ${path}`}
        >
          {c.side === 'unstaged' ? <PlusIcon size={13} /> : <MinusIcon size={13} />}
        </button>
      ) : null}
    </div>
  );
}

/** A line's text, with the words that changed in it marked. */
function Marked({ text, spans }: { text: string; spans: Span[] | undefined }) {
  // Control characters become one symbol each: the marks stay where they were.
  const shown = shownLine(text);
  if (!spans?.length) return <>{shown}</>;
  const out: ReactNode[] = [];
  let at = 0;
  spans.forEach(([from, to], i) => {
    if (from > at) out.push(shown.slice(at, from));
    out.push(
      <mark key={i} className="d-word">
        {shown.slice(from, to)}
      </mark>,
    );
    at = to;
  });
  if (at < shown.length) out.push(shown.slice(at));
  return <>{out}</>;
}

/** Removed lines and the lines added after them, paired as rows. */
interface Run {
  dels: DiffLine[];
  adds: DiffLine[];
  rows: LinePair[];
}

interface Shape {
  /** Each run of changed lines, by its first line. */
  runs: Map<DiffLine, Run>;
  /** The words that changed, in each line alike to the one it faces. */
  words: Map<DiffLine, Span[]>;
}

function shapeOf(diff: FileDiff): Shape {
  const runs = new Map<DiffLine, Run>();
  const words = new Map<DiffLine, Span[]>();
  for (const h of diff.hunks) {
    const lines = h.lines;
    let at = 0;
    while (at < lines.length) {
      if (lines[at]!.kind === 'context') {
        at++;
        continue;
      }
      const first = lines[at]!;
      const dels: DiffLine[] = [];
      const adds: DiffLine[] = [];
      while (lines[at]?.kind === 'del') dels.push(lines[at++]!);
      while (lines[at]?.kind === 'add') adds.push(lines[at++]!);
      const rows = pairLines(
        dels.map((l) => l.text),
        adds.map((l) => l.text),
      );
      runs.set(first, { dels, adds, rows });
      for (const r of rows) {
        if (!r.alike) continue;
        const found = changedWords(dels[r.removed!]!.text, adds[r.added!]!.text);
        if (!found) continue;
        words.set(dels[r.removed!]!, found[0]);
        words.set(adds[r.added!]!, found[1]);
      }
    }
  }
  return { runs, words };
}

/**
 * What the diff area shows, top to bottom: lines left out (with a button to
 * show them), the head of each hunk, and lines.
 */
type Item =
  | { kind: 'more'; gap: string; hidden: number; step: number; total: number }
  | { kind: 'hunk'; hunk: number; h: Hunk }
  | { kind: 'line'; line: DiffLine };

interface ItemsOptions {
  /** Every line of the file on the diff's new side, when known. */
  lines?: string[];
  /** Lines shown of each gap, by its name: `above-N` or `end`. */
  shown: ReadonlyMap<string, number>;
  whole: boolean;
}

function items(diff: FileDiff, { lines, shown, whole }: ItemsOptions): Item[] {
  const out: Item[] = [];
  const unchanged = (from: number, count: number, shift: number) => {
    for (let n = from; n < from + count; n++) out.push({ kind: 'line', line: { kind: 'context', text: lines![n - 1] ?? '', new: n, old: n + shift } });
  };
  /** A gap of `count` lines from `from`: the part asked for shown, from its top or from its bottom. */
  const gap = (name: string, from: number, count: number, shift: number, fromBottom: boolean) => {
    if (count <= 0) return;
    if (!lines) {
      out.push({ kind: 'more', gap: name, hidden: count, step: 0, total: count });
      return;
    }
    const k = whole ? count : Math.min(count, shown.get(name) ?? 0);
    const hidden = count - k;
    const more: Item = { kind: 'more', gap: name, hidden, step: Math.min(MORE_LINES, hidden), total: count };
    if (fromBottom) {
      if (hidden) out.push(more);
      unchanged(from + hidden, k, shift);
    } else {
      unchanged(from, k, shift);
      if (hidden) out.push(more);
    }
  };
  const whollyNew = diff.hunks.length === 1 && (diff.hunks[0]!.oldStart === 0 || diff.hunks[0]!.newStart === 0);
  diff.hunks.forEach((h, i) => {
    const u = unchangedBefore(diff, i);
    // Above the first hunk, the lines nearest to it come first.
    gap(`above-${i}`, u.from, u.count, u.shift, i === 0);
    if (!whollyNew) out.push({ kind: 'hunk', hunk: i, h });
    for (const line of h.lines) out.push({ kind: 'line', line });
  });
  if (lines && diff.hunks.length) {
    const u = unchangedAfter(diff, lines.length);
    gap('end', u.from, u.count, u.shift, false);
  }
  return out;
}

const SIGN = { add: '+', del: '−', context: ' ' } as const;

interface DiffProps {
  list: Item[];
  shape: Shape;
  split: boolean;
  wrap: boolean;
  /** The button of a hunk, when hunks can be staged alone. */
  action?: (hunk: number) => ReactNode;
  onMore: (gap: string, step: number) => void;
}

function MoreRow({ item, onMore }: { item: Extract<Item, { kind: 'more' }>; onMore: DiffProps['onMore'] }) {
  if (!item.step) return <div className="d-more static">⋯ {item.hidden} unchanged {item.hidden === 1 ? 'line' : 'lines'}</div>;
  const text = item.step < item.hidden ? `Show ${item.step} of ${item.hidden} unchanged lines` : `Show ${item.hidden} unchanged ${item.hidden === 1 ? 'line' : 'lines'}`;
  return (
    <div className="d-more">
      <button type="button" className="d-more-btn" onClick={() => onMore(item.gap, item.step)}>
        <ChevronRightIcon size={12} />
        {text}
      </button>
    </div>
  );
}

function HunkRow({ h, action }: { h: Hunk; action?: ReactNode }) {
  return (
    <div className="d-hunk">
      {action}
      <span className="d-hunk-at">
        @@ {h.oldStart} → {h.newStart}
      </span>
      {h.header ? <span className="d-hunk-head">{safeText(h.header)}</span> : null}
    </div>
  );
}

function Side({ line, which, words }: { line: DiffLine | undefined; which: 'old' | 'new'; words: Map<DiffLine, Span[]> }) {
  if (!line) {
    return (
      <>
        <span className="d-no empty" />
        <span className="d-text empty" />
      </>
    );
  }
  return (
    <>
      <span className={`d-no ${line.kind}`}>{(which === 'old' ? line.old : line.new) ?? ''}</span>
      <span className={`d-text ${line.kind}`}>
        <Marked text={line.text} spans={words.get(line)} />
      </span>
    </>
  );
}

/** The diff, one under the other or side by side: removed lines face the lines added in their place. */
function Diff({ list, shape, split, wrap, action, onMore }: DiffProps) {
  const { runs, words } = shape;
  const rows: ReactNode[] = [];
  let at = 0;
  while (at < list.length && rows.length < MAX_ROWS) {
    const it = list[at]!;
    if (it.kind === 'more') {
      rows.push(<MoreRow key={`m${at}`} item={it} onMore={onMore} />);
      at++;
    } else if (it.kind === 'hunk') {
      rows.push(<HunkRow key={`h${at}`} h={it.h} action={action?.(it.hunk)} />);
      at++;
    } else if (!split) {
      const l = it.line;
      rows.push(
        <div key={`l${at}`} className={`d-row ${l.kind}`}>
          <span className="d-no">{l.old ?? ''}</span>
          <span className="d-no">{l.new ?? ''}</span>
          <span className="d-sign">{SIGN[l.kind]}</span>
          <span className="d-text">
            <Marked text={l.text} spans={words.get(l)} />
          </span>
        </div>,
      );
      at++;
    } else if (it.line.kind === 'context') {
      rows.push(
        <div key={`l${at}`} className="d-row">
          <Side line={it.line} which="old" words={words} />
          <Side line={it.line} which="new" words={words} />
        </div>,
      );
      at++;
    } else {
      // A run of changed lines: each removed line faces the added line most like it.
      const run = runs.get(it.line);
      if (!run) {
        at++;
        continue;
      }
      run.rows.forEach((r, k) =>
        rows.push(
          <div key={`p${at}-${k}`} className="d-row">
            <Side line={r.removed === undefined ? undefined : run.dels[r.removed]} which="old" words={words} />
            <Side line={r.added === undefined ? undefined : run.adds[r.added]} which="new" words={words} />
          </div>,
        ),
      );
      at += run.dels.length + run.adds.length;
    }
  }
  return <div className={`diff ${split ? 'split' : 'unified'}${wrap ? '' : ' nowrap'}`}>{rows}</div>;
}

// ---------- Committing ----------

interface CommitProps {
  root: string;
  staged: Change[];
  /** What is being done to the repository now, if anything. */
  busy: Busy;
  onCommit: (message: string) => Promise<boolean>;
}

type Busy = 'stage' | 'commit' | null;

/** The message and the button that commits what is staged. */
function CommitBox({ root, staged, busy, onCommit }: CommitProps) {
  const [message, setMessage] = useState(() => drafts.get(root) ?? '');
  const ready = staged.length > 0 && message.trim() !== '' && busy === null;
  const set = (text: string) => {
    setMessage(text);
    if (text) drafts.set(root, text);
    else drafts.delete(root);
  };
  const commit = async () => {
    if (!ready) return;
    if (await onCommit(message)) set('');
  };
  return (
    <form
      className="commit-box"
      onSubmit={(e) => {
        e.preventDefault();
        void commit();
      }}
    >
      <textarea
        className="commit-msg"
        value={message}
        maxLength={COMMIT_MESSAGE_MAX}
        rows={3}
        spellCheck={false}
        placeholder="What the commit does"
        aria-label="Commit message"
        onChange={(e) => set(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void commit();
          }
        }}
      />
      <button type="submit" className="primary commit-btn" disabled={!ready} title={staged.length ? 'Commit what is staged (Ctrl+Enter)' : 'Stage changes to commit them'}>
        <CheckIcon size={14} />
        {busy === 'commit' ? 'Committing…' : staged.length ? `Commit ${files(staged.length)}` : 'Commit'}
      </button>
    </form>
  );
}

// ---------- The view ----------

export function ChangesPane({ state, diff, onAct, onSelect, onClose, onNotice }: Props) {
  const listRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const [prefs, setPrefs] = useState(readPrefs);
  const [roomy, setRoomy] = useState(false);
  /** A change to the repository is being made: nothing else starts meanwhile. */
  const [busy, setBusy] = useState<Busy>(null);
  /** Lines shown of the gaps of the file on screen, for the diff they were asked in. */
  const [opened, setOpened] = useState<{ of: string; shown: ReadonlyMap<string, number> }>({ of: '', shown: NO_GAPS });
  /** Bumped when a file is marked viewed or no longer is. */
  const [, setViewedTick] = useState(0);
  const split = prefs.layout === 'auto' ? roomy : prefs.layout === 'split';
  const stages = state.staged !== undefined && state.unstaged !== undefined;
  const staged = state.staged ?? [];
  const unstaged = state.unstaged ?? [];

  const setPref = <K extends keyof Prefs>(key: K, value: Prefs[K]) =>
    setPrefs((p) => {
      const next = { ...p, [key]: value };
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(next));
      } catch {
        // kept for this visit only
      }
      return next;
    });

  useEffect(() => {
    listRef.current?.focus();
  }, [state.id]);

  useEffect(() => {
    listRef.current?.querySelector('.row.selected')?.scrollIntoView({ block: 'nearest' });
  }, [state.selected, state.id, prefs.list]);

  useEffect(() => {
    const el = paneRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setRoomy(el.clientWidth >= SPLIT_WIDTH));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const rows = stages ? [...staged, ...unstaged] : state.changes;
  const index = rows.findIndex((x) => changeKey(x) === state.selected);
  const c = index >= 0 ? rows[index] : undefined;
  const d = diff && diff.key === state.selected ? diff : null;
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [d?.key]);

  // Viewed files of this repository; a mark goes once its file is not what it was.
  let viewed = viewedBy.get(state.root);
  if (!viewed) viewedBy.set(state.root, (viewed = new Map()));
  const isViewed = (x: Change) => viewed!.get(changeKey(x))?.status === statusMark(x);
  const shownMark = d?.diff && !d.loading ? diffMark(d.diff) : undefined;
  useEffect(() => {
    if (!d || !shownMark) return;
    const seen = viewed!.get(d.key);
    if (seen?.diff && seen.diff !== shownMark) {
      viewed!.delete(d.key);
      setViewedTick((n) => n + 1);
    }
  }, [d?.key, shownMark]);
  const viewedCount = rows.filter(isViewed).length;
  const toggleViewed = (x: Change) => {
    const key = changeKey(x);
    if (isViewed(x)) viewed!.delete(key);
    else viewed!.set(key, { status: statusMark(x), ...(d?.key === key && shownMark ? { diff: shownMark } : {}) });
    setViewedTick((n) => n + 1);
  };

  const parts = stages && Boolean(d?.parts);
  const diffOf = `${d?.key ?? ''}@${d?.version ?? ''}`;
  const shownGaps = opened.of === diffOf ? opened.shown : NO_GAPS;
  const shape = useMemo<Shape>(() => (d?.diff ? shapeOf(d.diff) : { runs: new Map(), words: new Map() }), [d?.diff]);
  const list = useMemo(() => (d?.diff ? items(d.diff, { lines: d.lines, shown: shownGaps, whole: prefs.whole }) : []), [d?.diff, d?.lines, shownGaps, prefs.whole]);
  const drawn = list.filter((x) => x.kind !== 'more').length;
  const showMore = (gap: string, step: number) => {
    const next = new Map(shownGaps);
    next.set(gap, (next.get(gap) ?? 0) + step);
    setOpened({ of: diffOf, shown: next });
  };

  let added = 0;
  let removed = 0;
  for (const x of state.changes) {
    added += x.added ?? 0;
    removed += x.removed ?? 0;
  }
  const branch = state.branch ?? (state.head ? `detached at ${state.head.slice(0, 7)}` : state.loaded && !state.error ? 'no commits yet' : '');
  const count = state.changes.length;

  /** Makes a change to the repository, one at a time; a refusal is told. */
  const run = async (fn: () => Promise<unknown>, doing: Busy = 'stage'): Promise<boolean> => {
    if (busy) return false;
    setBusy(doing);
    try {
      await fn();
      return true;
    } catch (err) {
      onNotice((err as Error).message, 'error');
      return false;
    } finally {
      setBusy(null);
      listRef.current?.focus({ preventScroll: true });
    }
  };
  const move = (shown: Change[]) => void run(() => api.files.stage(shown));
  const commit = (message: string) =>
    run(async () => {
      const short = await api.files.commit(message, staged);
      onNotice(short ? `Committed ${short}.` : 'Committed.', 'ok');
    }, 'commit');
  const hunkAction =
    parts && d?.version !== undefined && c?.side
      ? (hunk: number) => (
          <button type="button" className="hunk-act" disabled={busy !== null} onClick={() => void run(() => api.files.stageHunk(d.key, d.version!, hunk))}>
            {c.side === 'unstaged' ? 'Stage hunk' : 'Unstage hunk'}
          </button>
        )
      : undefined;

  let body: ReactNode;
  if (!c) body = <div className="pane-note">{state.loaded ? (count || rows.length ? 'Nothing selected.' : '') : 'Loading…'}</div>;
  else if (!d || (d.loading && !d.diff && !d.binary && !d.error && !d.note)) body = <div className="pane-note">Loading…</div>;
  else if (d.error) body = <div className="pane-note error">{d.error}</div>;
  else if (d.binary) body = <div className="pane-note">Not a text file.</div>;
  else if (d.note) body = <div className="pane-note">{safeText(d.note)}</div>;
  else if (!drawn) body = <div className="pane-note">{c.kind === 'untracked' || c.kind === 'added' ? 'An empty file.' : 'No line changed.'}</div>;
  else {
    body = (
      <>
        <Diff list={list} shape={shape} split={split} wrap={prefs.wrap} action={hunkAction} onMore={showMore} />
        {list.length > MAX_ROWS ? <div className="pane-note">The rest of this diff, {list.length - MAX_ROWS} more rows, is not shown.</div> : null}
      </>
    );
  }

  const section = (side: ChangeSide, shown: Change[]) => (
    <div className={`ch-section ${side}`} key={side}>
      <div className="ch-head">
        <span className="ch-title">{side === 'staged' ? 'Staged' : 'Not staged'}</span>
        <span className="ch-count">{shown.length}</span>
        <button
          type="button"
          className="ch-all"
          disabled={busy !== null || !shown.length}
          onClick={() => move(shown)}
          title={side === 'staged' ? 'Unstage all' : 'Stage all'}
          aria-label={side === 'staged' ? 'Unstage all' : 'Stage all'}
        >
          {side === 'staged' ? <MinusIcon size={13} /> : <PlusIcon size={13} />}
        </button>
      </div>
      {shown.map((x) => (
        <ChangeRow
          key={changeKey(x)}
          c={x}
          selected={changeKey(x) === state.selected}
          viewed={isViewed(x)}
          onSelect={() => onSelect(changeKey(x))}
          onMove={() => move([x])}
          busy={busy !== null}
        />
      ))}
    </div>
  );

  const fileList = (
    <div
      className="list ch-list"
      ref={listRef}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
          return;
        }
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const body = bodyRef.current;
        if (body && (e.key === 'PageUp' || e.key === 'PageDown' || (e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')))) {
          e.preventDefault();
          const page = body.clientHeight - 40;
          body.scrollBy({ top: e.key === 'ArrowUp' ? -60 : e.key === 'ArrowDown' ? 60 : e.key === 'PageUp' ? -page : page });
          return;
        }
        if (e.key === 's') {
          e.preventDefault();
          setPref('layout', split ? 'unified' : 'split');
          return;
        }
        if (e.key === 'v' && c) {
          e.preventDefault();
          toggleViewed(c);
          return;
        }
        if (e.key === ' ' && stages && c?.side) {
          e.preventDefault();
          move([c]);
          return;
        }
        const action = KEYS[e.key];
        if (!action) return;
        e.preventDefault();
        onAct(action);
      }}
    >
      {!state.loaded ? <div className="row note">Loading…</div> : null}
      {state.error ? <div className="row note error">{state.error}</div> : null}
      {state.loaded && !state.error && !count && !rows.length ? (
        <div className="empty-list">
          <div className="empty-title">No changes</div>
          <div>Nothing differs from the last commit.</div>
        </div>
      ) : null}
      {stages ? (
        <>
          {staged.length ? section('staged', staged) : null}
          {unstaged.length || (rows.length && !staged.length) ? section('unstaged', unstaged) : null}
        </>
      ) : (
        state.changes.map((x) => (
          <ChangeRow key={x.path} c={x} selected={x.path === state.selected} viewed={isViewed(x)} onSelect={() => onSelect(x.path)} busy={busy !== null} />
        ))
      )}
    </div>
  );

  const shownName = c ? nameOf(c.path) : undefined;
  const cViewed = c ? isViewed(c) : false;
  return (
    <main className="view files changes">
      <Bar>
        <div className="crumbs ch-crumbs">
          <button
            type="button"
            className={`icon-btn ch-list-btn${prefs.list ? ' on' : ''}`}
            onClick={() => setPref('list', !prefs.list)}
            title={prefs.list ? 'Hide the list of files' : 'Show the list of files'}
            aria-label={prefs.list ? 'Hide the list' : 'Show the list'}
            aria-pressed={prefs.list}
          >
            <PanelIcon size={15} />
          </button>
          <h1 className="ch-heading">Changes</h1>
          <span className="sub" title={safeText(state.root)}>
            {safeText(state.label)}
            {branch ? ` · ${safeText(branch)}` : ''}
            {state.machine ? ` · on ${state.machine}` : ''}
          </span>
          {count ? (
            <span className="status totals">
              {files(count)}
              {state.truncated ? '+' : ''} <span className="plus">+{added}</span> <span className="minus">−{removed}</span>
            </span>
          ) : null}
        </div>
        <div className="bar-right keep">
          {rows.length ? (
            <span className="status ch-viewed" title="Files marked viewed (V)">
              {viewedCount} / {rows.length} viewed
            </span>
          ) : null}
          {!state.watching ? <span className="status warn">Not watching for changes</span> : null}
          <div className="segmented" role="group" aria-label="Diff layout">
            <button type="button" className={prefs.layout === 'unified' ? 'on' : ''} onClick={() => setPref('layout', 'unified')} title="One under the other (S)">
              Unified
            </button>
            <button type="button" className={prefs.layout === 'split' ? 'on' : ''} onClick={() => setPref('layout', 'split')} title="Side by side (S)">
              Split
            </button>
            <button type="button" className={prefs.layout === 'auto' ? 'on' : ''} onClick={() => setPref('layout', 'auto')} title="Side by side when there is room">
              Auto
            </button>
          </div>
          <button
            type="button"
            className={`secondary ch-whole${prefs.whole ? ' on' : ''}`}
            onClick={() => setPref('whole', !prefs.whole)}
            aria-pressed={prefs.whole}
            title={prefs.whole ? 'Only the lines around the changes' : 'Every line of the file'}
          >
            <ExpandIcon size={14} /> Whole file
          </button>
          <span className="bar-sep" />
          <button type="button" className="icon-btn" onClick={() => onAct('refresh')} title="Ask git again (R)" aria-label="Refresh">
            <RefreshIcon size={15} />
          </button>
          <button type="button" className="icon-btn" onClick={() => onAct('switch')} title="The file in the folder tree (F)" aria-label="Files">
            <FolderIcon size={15} />
          </button>
          <button type="button" className="icon-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
            <CloseIcon size={15} />
          </button>
        </div>
      </Bar>
      <div className="ch-frame">
        <div className={`ch-card${prefs.list ? '' : ' no-list'}`}>
          {prefs.list ? (
            <div className="ch-side">
              {stages ? <CommitBox key={state.root} root={state.root} staged={staged} busy={busy} onCommit={commit} /> : null}
              {fileList}
            </div>
          ) : null}
          <div className="ch-pane" ref={paneRef}>
            {c && shownName ? (
              <div className="ch-file">
                <span className={`kind k-${c.kind}`}>{CHANGE_MARK[c.kind]}</span>
                <span className="ch-file-name" title={safeText(c.from ? `${c.from} → ${c.path}` : c.path)}>
                  {shownName.base}
                </span>
                {shownName.dir ? <span className="ch-file-dir">{shownName.dir}</span> : null}
                <span className="pane-facts">
                  {c.from ? `from ${safeText(c.from)} · ` : ''}
                  {c.side === 'staged' ? 'staged' : c.side === 'unstaged' ? 'not staged' : CHANGE_WORD[c.kind]}
                  {d?.truncated ? ' · only the start shown' : ''}
                </span>
                <span className="ch-fill" />
                <Counts c={c} />
                <span className="ch-pos">
                  {index + 1} / {rows.length}
                </span>
                <button type="button" className="ch-icon" disabled={index <= 0} onClick={() => onAct('up')} title="The file before (↑)" aria-label="Previous file">
                  <ChevronLeftIcon size={14} />
                </button>
                <button type="button" className="ch-icon" disabled={index >= rows.length - 1} onClick={() => onAct('down')} title="The next file (↓)" aria-label="Next file">
                  <ChevronRightIcon size={14} />
                </button>
                <span className="bar-sep" />
                <button type="button" className={`ch-toggle${prefs.wrap ? ' on' : ''}`} onClick={() => setPref('wrap', !prefs.wrap)} aria-pressed={prefs.wrap} title="Long lines go on below">
                  Wrap
                </button>
                <button type="button" className={`ch-toggle${cViewed ? ' on' : ''}`} onClick={() => toggleViewed(c)} aria-pressed={cViewed} title="Mark the file viewed until it changes (V)">
                  {cViewed ? (
                    <>
                      <CheckIcon size={13} /> Viewed
                    </>
                  ) : (
                    'Mark viewed'
                  )}
                </button>
                {stages && c.side ? (
                  <button type="button" className="ch-toggle ch-stage" disabled={busy !== null} onClick={() => move([c])} title={`${MOVE[c.side]} the whole file (Space)`}>
                    {c.side === 'unstaged' ? <PlusIcon size={13} /> : <MinusIcon size={13} />}
                    {c.side === 'unstaged' ? 'Stage file' : 'Unstage file'}
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className="pane-body" ref={bodyRef}>
              {body}
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
