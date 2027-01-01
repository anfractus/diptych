// What changed in a git repository since the last commit: the files beside
// the changes in the selected one, one under the other or side by side.
// Staged changes are listed apart from the rest; files and hunks can be
// staged and unstaged, and what is staged committed.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DiffView } from '@diptych/client/files/changes.js';
import {
  CHANGE_MARK,
  CHANGE_WORD,
  COMMIT_MESSAGE_MAX,
  changeKey,
  splitRows,
  unifiedRows,
  type Change,
  type ChangeSide,
  type DiffLine,
  type Gap,
} from '@diptych/client/files/git.js';
import type { FilesAction, FilesState, Tone } from '../shared/api.js';
import { api } from './api.js';
import { ChangesIcon, CheckIcon, FolderIcon, MinusIcon, PlusIcon, RefreshIcon } from './icons.js';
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
/** A diff area at least this wide shows the two sides next to each other unless told otherwise. */
const SPLIT_WIDTH = 1000;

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

function files(n: number): string {
  return `${n} ${n === 1 ? 'file' : 'files'}`;
}

function Counts({ c }: { c: Change }) {
  if (c.binary) return <span className="counts muted">bytes</span>;
  if (c.added === undefined) return null;
  return (
    <span className="counts">
      <span className="plus">+{c.added}</span> <span className="minus">−{c.removed}</span>
    </span>
  );
}

interface RowProps {
  c: Change;
  selected: boolean;
  onSelect: () => void;
  /** Stages or unstages it. */
  onMove?: () => void;
  busy: boolean;
}

function ChangeRow({ c, selected, onSelect, onMove, busy }: RowProps) {
  const path = safeText(c.path);
  const cut = path.lastIndexOf('/');
  return (
    <div className={`row change${selected ? ' selected' : ''}`} onClick={onSelect} title={`${CHANGE_WORD[c.kind]}: ${c.from ? `${safeText(c.from)} → ` : ''}${path}`}>
      <span className={`kind k-${c.kind}`}>{CHANGE_MARK[c.kind]}</span>
      <span className="name">
        {cut >= 0 ? <span className="dir">{path.slice(0, cut + 1)}</span> : null}
        {path.slice(cut + 1)}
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

function GapRow({ gap, wide, action }: { gap: Gap; wide: number; action?: ReactNode }) {
  return (
    <div className={`d-gap${action ? ' with-act' : ''}`} style={{ gridColumn: `1 / span ${wide}` }}>
      <span className="d-gap-text">
        {gap.skipped ? '⋯ ' : ''}line {gap.line}
        {gap.header ? <span className="d-gap-head">{safeText(gap.header)}</span> : null}
      </span>
      {action}
    </div>
  );
}

const SIGN = { add: '+', del: '−', context: ' ' } as const;

type HunkAction = (hunk: number) => ReactNode;

function Unified({ rows, action }: { rows: ReturnType<typeof unifiedRows>; action?: HunkAction }) {
  return (
    <div className="diff unified">
      {rows.map((r, i) =>
        r.kind === 'gap' ? (
          <GapRow key={i} gap={r} wide={4} action={action?.(r.hunk)} />
        ) : (
          <div key={i} className={`d-row ${r.line.kind}`}>
            <span className="d-no">{r.line.old ?? ''}</span>
            <span className="d-no">{r.line.new ?? ''}</span>
            <span className="d-sign">{SIGN[r.line.kind]}</span>
            <span className="d-text">{shownLine(r.line.text)}</span>
          </div>
        ),
      )}
    </div>
  );
}

function Side({ line, which }: { line: DiffLine | undefined; which: 'old' | 'new' }) {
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
      <span className={`d-text ${line.kind}`}>{shownLine(line.text)}</span>
    </>
  );
}

function SideBySide({ rows, action }: { rows: ReturnType<typeof splitRows>; action?: HunkAction }) {
  return (
    <div className="diff split">
      {rows.map((r, i) =>
        r.kind === 'gap' ? (
          <GapRow key={i} gap={r} wide={4} action={action?.(r.hunk)} />
        ) : (
          <div key={i} className="d-row">
            <Side line={r.left} which="old" />
            <Side line={r.right} which="new" />
          </div>
        ),
      )}
    </div>
  );
}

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

export function ChangesPane({ state, diff, onAct, onSelect, onClose, onNotice }: Props) {
  const listRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  /** Side by side when chosen; when not chosen, when there is room. */
  const [chosenSplit, setChosenSplit] = useState<boolean | null>(null);
  const [roomy, setRoomy] = useState(false);
  /** A change to the repository is being made: nothing else starts meanwhile. */
  const [busy, setBusy] = useState<Busy>(null);
  const split = chosenSplit ?? roomy;
  const stages = state.staged !== undefined && state.unstaged !== undefined;
  const staged = state.staged ?? [];
  const unstaged = state.unstaged ?? [];

  useEffect(() => {
    listRef.current?.focus();
  }, [state.id]);

  useEffect(() => {
    listRef.current?.querySelector('.row.selected')?.scrollIntoView({ block: 'nearest' });
  }, [state.selected, state.id]);

  useEffect(() => {
    const el = paneRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setRoomy(el.clientWidth >= SPLIT_WIDTH));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const rows = stages ? [...staged, ...unstaged] : state.changes;
  const c = rows.find((x) => changeKey(x) === state.selected);
  const d = diff && diff.key === state.selected ? diff : null;
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [d?.key]);

  const parts = stages && Boolean(d?.parts);
  const oneRows = useMemo(() => (d?.diff && !split ? unifiedRows(d.diff, { everyHunk: parts }) : []), [d?.diff, split, parts]);
  const sideRows = useMemo(() => (d?.diff && split ? splitRows(d.diff, { everyHunk: parts }) : []), [d?.diff, split, parts]);
  const drawn = split ? sideRows.length : oneRows.length;

  let added = 0;
  let removed = 0;
  for (const x of state.changes) {
    added += x.added ?? 0;
    removed += x.removed ?? 0;
  }
  const branch = state.branch ?? (state.head ? `detached at ${state.head.slice(0, 7)}` : state.loaded && !state.error ? 'no commits yet' : '');
  const count = state.changes.length;

  const toggleSplit = () => {
    const next = !split;
    // Back to what the room suggests: follow the room again.
    setChosenSplit(next === roomy ? null : next);
  };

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
  const hunkAction: HunkAction | undefined =
    parts && d?.version !== undefined && c?.side
      ? (hunk) => (
          <button type="button" className="hunk-act" disabled={busy !== null} onClick={() => void run(() => api.files.stageHunk(d.key, d.version!, hunk))}>
            {c.side === 'unstaged' ? <PlusIcon size={12} /> : <MinusIcon size={12} />}
            {c.side === 'unstaged' ? 'Stage this part' : 'Unstage this part'}
          </button>
        )
      : undefined;

  let body: React.ReactNode;
  if (!c) body = <div className="pane-note">{state.loaded ? (count || rows.length ? 'Nothing selected.' : '') : 'Loading…'}</div>;
  else if (!d || (d.loading && !d.diff && !d.binary && !d.error && !d.note)) body = <div className="pane-note">Loading…</div>;
  else if (d.error) body = <div className="pane-note error">{d.error}</div>;
  else if (d.binary) body = <div className="pane-note">Not a text file.</div>;
  else if (d.note) body = <div className="pane-note">{safeText(d.note)}</div>;
  else if (!drawn) body = <div className="pane-note">{c.kind === 'untracked' || c.kind === 'added' ? 'An empty file.' : 'No line changed.'}</div>;
  else {
    body = (
      <>
        {split ? <SideBySide rows={sideRows.slice(0, MAX_ROWS)} action={hunkAction} /> : <Unified rows={oneRows.slice(0, MAX_ROWS)} action={hunkAction} />}
        {drawn > MAX_ROWS ? <div className="pane-note">The rest of this diff, {drawn - MAX_ROWS} more lines, is not shown.</div> : null}
      </>
    );
  }

  const section = (side: ChangeSide, list: Change[]) => (
    <div className={`ch-section ${side}`} key={side}>
      <div className="ch-head">
        <span className="ch-title">{side === 'staged' ? 'Staged' : 'Changes'}</span>
        <span className="ch-count">{list.length}</span>
        <button type="button" className="ch-all" disabled={busy !== null || !list.length} onClick={() => move(list)}>
          {side === 'staged' ? 'Unstage all' : 'Stage all'}
        </button>
      </div>
      {list.map((x) => (
        <ChangeRow key={changeKey(x)} c={x} selected={changeKey(x) === state.selected} onSelect={() => onSelect(changeKey(x))} onMove={() => move([x])} busy={busy !== null} />
      ))}
    </div>
  );

  const list = (
    <div
      className="list"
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
          toggleSplit();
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
        state.changes.map((x) => <ChangeRow key={x.path} c={x} selected={x.path === state.selected} onSelect={() => onSelect(x.path)} busy={busy !== null} />)
      )}
    </div>
  );

  return (
    <main className="view files changes">
      <Bar>
        <div className="crumbs">
          <ChangesIcon className="crumb-icon" />
          <span className="crumb">Changes</span>
          <span className="slash">/</span>
          <h1 className="title" title={safeText(state.root)}>
            <span className="sub">
              {branch ? `${safeText(branch)} · ` : ''}
              {safeText(state.label)}
              {state.machine ? ` · on ${state.machine}` : ''}
            </span>
          </h1>
        </div>
        <div className="bar-right keep">
          {count ? (
            <span className="status totals">
              {files(count)}
              {state.truncated ? '+' : ''} <span className="plus">+{added}</span> <span className="minus">−{removed}</span>
            </span>
          ) : null}
          {!state.watching ? <span className="status warn">Not watching for changes</span> : null}
          <div className="segmented" role="group" aria-label="Diff layout">
            <button type="button" className={!split ? 'on' : ''} onClick={() => split && toggleSplit()} title="One under the other (S)">
              Unified
            </button>
            <button type="button" className={split ? 'on' : ''} onClick={() => !split && toggleSplit()} title="Side by side (S)">
              Side by side
            </button>
          </div>
          <button type="button" className="icon-btn" onClick={() => onAct('refresh')} title="Ask git again (R)" aria-label="Refresh">
            <RefreshIcon />
          </button>
          <button type="button" className="secondary" onClick={() => onAct('switch')} title="The file in the folder tree (F)">
            <FolderIcon size={15} /> Files
          </button>
          <button type="button" className="secondary" onClick={onClose} title="Close (Esc)">
            Close
          </button>
        </div>
      </Bar>
      <div className="files-split">
        {stages ? (
          <div className="changes-side">
            <CommitBox key={state.root} root={state.root} staged={staged} busy={busy} onCommit={commit} />
            {list}
          </div>
        ) : (
          list
        )}
        <div className="pane" ref={paneRef}>
          {c ? (
            <div className="pane-head">
              <span className="pane-path">{safeText(c.from ? `${c.from} → ${c.path}` : c.path)}</span>
              <span className="pane-facts">
                {CHANGE_WORD[c.kind]}
                {c.side === 'staged' ? ' · staged' : c.side === 'unstaged' ? ' · not staged' : ''}
                {c.added !== undefined && (c.added || c.removed) ? (
                  <>
                    {' · '}
                    <span className="plus">+{c.added}</span> <span className="minus">−{c.removed}</span>
                  </>
                ) : null}
                {d?.truncated ? ' · only the start shown' : ''}
              </span>
              {stages && c.side ? (
                <button type="button" className="secondary small" disabled={busy !== null} onClick={() => move([c])} title={`${MOVE[c.side]} the whole file (Space)`}>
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
    </main>
  );
}
