// The spaces on every machine: the terminals gathered by the folder they started
// in, each space one row with its git branch, in the folders the user keeps them
// in. Its terminals are tabs above the terminal on screen. Then the programs that
// report how they are doing, by where they stand.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { WAITING_MARK, activityOf, cleanText, describeActivity } from '@diptych/client/terminal/activity.js';
import type { ProgramState, ProgramStatus } from '@diptych/client/terminal/core.js';
import { FOLDER_NAME_MAX, addFolder, arrangeSpaces, folderOf, moveSpace, removeFolder, renameFolder, setFolderOpen, type SpaceFolder } from '@diptych/client/terminal/folders.js';
import type { Term, TermRef } from '@diptych/client/terminal/link.js';
import { HOME_WORKSPACE, agentsByState, agentsOf, workspacesOf, type Agent, type Workspace } from '@diptych/client/terminal/workspaces.js';
import type { FilesKind, SpaceBranch, TermGroup } from '../shared/api.js';
import { api } from './api.js';
import { branchKey, branchesNow, onBranches, readBranches } from './branches.js';
import { terminalName } from '@diptych/client/terminal/names.js';
import { ChangesIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, CloseIcon, FolderIcon, GroupIcon, HomeIcon, NewFolderIcon, PencilIcon, PlusIcon, TerminalIcon, TrashIcon } from './icons.js';
import { useAgentsLook, useSpaceFolders } from './spaceFolders.js';

/** A terminal's state as a colored dot, like a project's color. */
export function TermDot({ t }: { t: Term }) {
  if (t.waiting) {
    return (
      <span className="mark waiting" title="Waiting to run again">
        {WAITING_MARK}
      </span>
    );
  }
  const a = activityOf(t);
  if (a && a.state !== 'idle') return <span className={`dot state-${a.state}`} title={cleanText(describeActivity(a))} />;
  return <span className={`dot ${t.status === 'exited' ? 'ended' : 'idle'}`} />;
}

/** How long an agent has been as it is: <1m, 4m, 2h, 3d. */
export function sinceText(ms: number, now: number): string {
  const s = Math.max(0, (now - ms) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 60) return '<1m';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** The time, again every half minute, for text that says how long ago. */
function useClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/**
 * The coding agents whose mark the app has, by a word in the name they report: in a terminal,
 * Claude is its coding agent, and so is ChatGPT's. The marks come with their own ground.
 */
const AGENT_ART: [RegExp, string][] = [
  [/\bclaude\b/i, './agents/claude-code.svg'],
  [/\b(codex|chatgpt|openai)\b/i, './agents/codex.svg'],
  [/\bgemini\b/i, './providers/gemini.png'],
];

/** One of six colors a name always gets. */
function hueOf(text: string): number {
  let hash = 0;
  for (const ch of text) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return hash % 6;
}

/**
 * The mark of the program that reports: its own when the app has it, or else the
 * first letter of its name on a tile, in a color that name always gets.
 */
export function AgentMark({ name }: { name: string }) {
  const letter = [...name.trim()][0]?.toLocaleUpperCase() ?? '?';
  const art = AGENT_ART.find(([word]) => word.test(name))?.[1];
  if (art) {
    return (
      <span className="agent-mark art" aria-hidden="true">
        <img className="agent-art" src={art} alt="" />
      </span>
    );
  }
  return (
    <span className={`agent-mark hue-${hueOf(name)}`} aria-hidden="true">
      {letter}
    </span>
  );
}

type Tree = { group: TermGroup; workspaces: Workspace<Term>[] }[];

/** Git is asked about the spaces' branches again this often while the list is on screen. */
const BRANCH_MS = 30_000;

/** The branch of each space's folder, asked when the spaces change, when the window comes back and now and then. */
function useBranches(tree: Tree): ReadonlyMap<string, SpaceBranch> {
  const [branches, setBranches] = useState<ReadonlyMap<string, SpaceBranch>>(branchesNow);
  useEffect(() => onBranches(() => setBranches(branchesNow())), []);
  // What to ask, as text: a new list with the same folders asks nothing.
  const wanted = useMemo(
    () =>
      JSON.stringify(
        tree
          .filter(({ group: g }) => g.state === 'ready')
          .map(({ group: g, workspaces }) => [g.machine ?? '', workspaces.flatMap((w) => (w.folder ? [w.folder] : [])).slice(0, 64)] as const)
          .filter(([, folders]) => folders.length > 0),
      ),
    [tree],
  );
  useEffect(() => {
    const asks = JSON.parse(wanted) as [string, string[]][];
    if (asks.length === 0) return;
    const read = () => {
      for (const [machine, folders] of asks) readBranches(machine || undefined, folders);
    };
    read();
    const timer = setInterval(read, BRANCH_MS);
    window.addEventListener('focus', read);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', read);
    };
  }, [wanted]);
  return branches;
}

/** A folder as a space or a pane says it: from the home folder when it is in it. */
export function folderText(folder: string, home: string | undefined): string {
  if (home) {
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
    const f = norm(folder);
    const h = norm(home);
    const win = /^[a-z]:\//i.test(h);
    const same = (a: string, b: string) => (win ? a.toLowerCase() === b.toLowerCase() : a === b);
    if (same(f.slice(0, h.length), h) && (f.length === h.length || f[h.length] === '/')) {
      const rest = folder.slice(home.replace(/[\\/]+$/, '').length);
      return `~${rest}`;
    }
  }
  return folder;
}

interface Props {
  groups: TermGroup[];
  shownTerm: TermRef | null;
  /** The machine asked for a new space on: '' for this computer, null when none is. */
  asking: string | null;
  onAsk: (machine: string | null) => void;
  /** A terminal in `folder` (as typed, or a workspace's), or the home folder; whether it started. */
  onNewTerm: (machine: string | undefined, folder?: string) => Promise<boolean>;
  /** A folder on this computer chosen in the system's dialog, and a terminal there. */
  onPickFolder: () => Promise<boolean>;
  onOpenTerm: (ref: TermRef) => void;
  /** A space: the terminal of it last on screen, else its first. */
  onOpenSpace: (machine: string | undefined, space: Workspace<Term>) => void;
  /** An idle agent shows as done again, until its terminal is looked at. */
  onMarkUnread: (ref: TermRef) => void;
  /** `where`: a folder; the machine's home folder when left out. */
  onOpenFiles: (kind: FilesKind, machine: string | undefined, where?: string) => void;
}

function groupTitle(g: TermGroup, many: boolean): { label: string; note?: string; bad?: boolean } {
  if (!g.machine) return { label: many ? 'This computer' : 'Spaces' };
  if (g.state === 'connecting') return { label: g.machine, note: 'connecting…' };
  if (g.state === 'unreachable') return { label: g.machine, note: 'not reachable', bad: true };
  return { label: g.machine };
}

const refOf = (t: Term): TermRef => (t.machine ? { machine: t.machine, id: t.id } : { id: t.id });
/** Which terminal, across machines (link.js has the same, but the window cannot load it: it needs Node). */
export const termKey = (r: TermRef): string => (r.machine ? `${r.machine}/${r.id}` : r.id);

/** Asks for the folder of a new space: typed, or on this computer chosen in the system's dialog. */
function NewWorkspace({ machine, onDone, onNewTerm, onPickFolder }: { machine: string | undefined; onDone: () => void } & Pick<Props, 'onNewTerm' | 'onPickFolder'>) {
  const [folder, setFolder] = useState('');
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const run = async (start: () => Promise<boolean>) => {
    setBusy(true);
    const ok = await start();
    setBusy(false);
    // The field was off while it tried: the keys go back to it, to put the folder right or Esc.
    if (ok) onDone();
    else requestAnimationFrame(() => field.current?.focus());
  };
  return (
    <form
      className="ws-form"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => onNewTerm(machine, folder.trim() || undefined));
      }}
    >
      <div className="ws-form-row">
        <input
          ref={field}
          className="field"
          autoFocus
          value={folder}
          disabled={busy}
          spellCheck={false}
          placeholder={!machine && api.platform === 'win32' ? 'C:\\code\\web' : '~/code/web'}
          aria-label={machine ? `Folder on ${machine}` : 'Folder'}
          onChange={(e) => setFolder(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation();
            onDone();
          }}
        />
        {machine ? null : (
          <button type="button" className="icon" disabled={busy} onClick={() => void run(onPickFolder)} title="Choose a folder" aria-label="Choose a folder">
            <FolderIcon size={14} />
          </button>
        )}
      </div>
      <p className="ws-hint">{`Enter opens it; empty for ${machine ? 'its' : 'your'} home folder. Esc cancels.`}</p>
    </form>
  );
}

/**
 * A terminal's mark, for its tab and its pane: the mark of the program that reports
 * how it is doing, or else a terminal's.
 */
export function TermMark({ t }: { t: Term }) {
  const reporting = t.program_status ?? [];
  if (reporting.length === 0) return <TerminalIcon size={14} className="term-mark" />;
  const app = cleanText(activityOf(t)?.app ?? reporting.find((r) => r.app)?.app ?? '');
  return <AgentMark name={app || cleanText(terminalName(t))} />;
}

/** Where a terminal stands, after its name in a tab or a pane's header: nothing while it is only idle. */
export function TermState({ t }: { t: Term }) {
  if (t.waiting) {
    return (
      <span className="mark waiting" title="Waiting to run again">
        {WAITING_MARK}
      </span>
    );
  }
  if (t.status === 'exited') return <span className="dot ended" title="Ended" />;
  const a = activityOf(t);
  return a && a.state !== 'idle' ? <AgentState s={a} /> : null;
}

/** What an agent group is called, by the state of its agents. */
const STATE_LABEL: Record<ProgramState, string> = { blocked: 'Needs you', error: 'Failed', done: 'Done', working: 'Working', idle: 'Idle' };

/** Where an agent stands, at the end of its row. */
export function AgentState({ s }: { s: ProgramStatus }) {
  if (s.state === 'working') return <span className="agent-spin" aria-hidden="true" />;
  if (s.state === 'blocked') return <span className="agent-pill needs" title="Needs you">!</span>;
  if (s.state === 'error') return <span className="agent-pill failed" title="Failed">!</span>;
  if (s.state === 'done') return <span className="agent-dot" title="Done" />;
  return <span className="agent-ring" aria-hidden="true" />;
}

/** The agents by workspace, in the order they came: the workspace with the most pressing one first. */
function agentsByWorkspace(agents: Agent<Term>[]): { key: string; name: string; agents: Agent<Term>[] }[] {
  const out = new Map<string, { key: string; name: string; agents: Agent<Term>[] }>();
  for (const a of agents) {
    const machine = a.terminal.machine;
    const key = `${machine ?? ''}\u0000${a.workspace}`;
    let w = out.get(key);
    if (!w) out.set(key, (w = { key, name: machine ? `${a.workspaceName} on ${machine}` : a.workspaceName, agents: [] }));
    w.agents.push(a);
  }
  return [...out.values()];
}

/** A space's tile: the first letter of its name in a color it always gets, and how many agents it has. */
export function SpaceTile({ w, agents }: { w: Workspace<Term>; agents: number }) {
  const home = w.key === HOME_WORKSPACE;
  const last = cleanText(w.name).split('/').pop() ?? '';
  const letter = [...last.trim()][0]?.toLocaleUpperCase() ?? '?';
  return (
    <span className={`ws-tile ${home ? 'home' : `hue-${hueOf(w.key)}`}`} aria-hidden="true">
      {home ? <HomeIcon size={12} /> : letter}
      {agents > 0 ? <span className={`ws-badge state-${w.state ?? 'idle'}`}>{agents}</span> : null}
    </span>
  );
}

/** A folder's name, typed where the folder is: Enter or leaving the field keeps it, Esc does not. */
function FolderName({ initial, onDone }: { initial: string; onDone: (name: string | null) => void }) {
  const [name, setName] = useState(initial);
  const done = useRef(false);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(value?.trim() ? value : null);
  };
  return (
    <form
      className="folder-form"
      onSubmit={(e) => {
        e.preventDefault();
        finish(name);
      }}
    >
      <FolderIcon size={15} />
      <input
        className="field"
        autoFocus
        value={name}
        maxLength={FOLDER_NAME_MAX * 2}
        spellCheck={false}
        placeholder="Folder name"
        aria-label="Folder name"
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => finish(name)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          e.stopPropagation();
          finish(null);
        }}
      />
    </form>
  );
}

/** A menu where the list was right-clicked, kept inside the window. */
function SideMenu({ x, y, label, children }: { x: number; y: number; label: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    setAt({ left: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)), top: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) });
  }, [x, y]);
  return (
    <div ref={ref} className="pane-menu side-menu" role="menu" aria-label={label} style={at}>
      {children}
    </div>
  );
}

/** What was right-clicked. */
type MenuFor = { kind: 'space'; group: TermGroup; space: Workspace<Term>; folder?: string } | { kind: 'folder'; group: TermGroup; folder: SpaceFolder };
type MenuAt = { x: number; y: number } & MenuFor;

/** The folder being named: a new one on a machine ('' for this computer), maybe to put a space in, or one being renamed. */
type Naming = { machine: string; id?: string; with?: string };

/** The space being dragged, to a folder or out of one. */
type Dragging = { machine: string; key: string; from?: string };

export function TerminalList(p: Props) {
  const many = p.groups.some((g) => g.machine);
  const tree = useMemo(() => p.groups.map((g) => ({ group: g, workspaces: workspacesOf(g.terminals, g.home) })), [p.groups]);
  const agents = useMemo(() => agentsOf(tree.flatMap((x) => x.workspaces)), [tree]);
  const agentCount = useMemo(() => {
    const out = new Map<string, number>();
    for (const a of agents) {
      const k = `${a.terminal.machine ?? ''}\u0000${a.workspace}`;
      out.set(k, (out.get(k) ?? 0) + 1);
    }
    return out;
  }, [agents]);
  const [folders, setFolders] = useSpaceFolders();
  const [look, setLook] = useAgentsLook();
  const branches = useBranches(tree);
  const now = useClock();
  const shownKey = p.shownTerm ? termKey(p.shownTerm) : undefined;
  const [naming, setNaming] = useState<Naming | null>(null);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const drag = useRef<Dragging | null>(null);
  const [dropAt, setDropAt] = useState<string | null>(null);

  // The menu closes on a click elsewhere, Esc, or leaving the window.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Element && e.target.closest('.side-menu'))) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', close);
    };
  }, [menu]);

  const openMenu = (e: ReactMouseEvent, at: MenuFor) => {
    e.preventDefault();
    setMenu({ ...at, x: e.clientX, y: e.clientY });
  };

  const nameDone = (name: string | null) => {
    const n = naming;
    setNaming(null);
    if (!n || name === null) return;
    if (n.id) {
      setFolders(renameFolder(folders, n.id, name));
      return;
    }
    const made = addFolder(folders, n.machine, name);
    setFolders(made.id && n.with ? moveSpace(made.list, n.machine, n.with, made.id) : made.list);
  };

  const endDrag = () => {
    drag.current = null;
    setDropAt(null);
  };
  /** Where a dragged space can land: in a folder, or out of every folder with `to` undefined. */
  const dropZone = (machine: string, to: string | undefined) => {
    const here = `${machine}\u0000${to ?? ''}`;
    return {
      onDragOver: (e: DragEvent) => {
        const d = drag.current;
        if (!d || d.machine !== machine) return;
        // This place answers for the space, so the list around it does not: a space
        // let go where it already is stays there.
        e.stopPropagation();
        if (d.from === to) {
          if (dropAt !== null) setDropAt(null);
          return;
        }
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (dropAt !== here) setDropAt(here);
      },
      onDrop: (e: DragEvent) => {
        const d = drag.current;
        if (!d || d.machine !== machine) return;
        e.stopPropagation();
        if (d.from === to) return;
        e.preventDefault();
        setFolders(moveSpace(folders, machine, d.key, to));
        endDrag();
      },
    };
  };

  /** A space's row: its tile, its name, and its branch. */
  const spaceRow = (g: TermGroup, w: Workspace<Term>, folder?: string) => {
    const machine = g.machine ?? '';
    const active = w.terminals.some((t) => termKey(t) === shownKey);
    const b = w.folder ? branches.get(branchKey(g.machine, w.folder)) : undefined;
    const count = w.terminals.length;
    const n = agentCount.get(`${machine}\u0000${w.key}`) ?? 0;
    const where = w.key === HOME_WORKSPACE ? 'Home folder' : w.folder ? cleanText(folderText(w.folder, g.home)) : '';
    const tip = [where, `${count} terminal${count === 1 ? '' : 's'}${n ? `, ${n} agent${n === 1 ? '' : 's'}` : ''}`].filter(Boolean).join('\n');
    return (
      <li key={`${machine}:${w.key}`} className={`ws-row${folder ? ' in-folder' : ''}`} {...dropZone(machine, folder)}>
        <button
          type="button"
          className={`item ws-item${active ? ' active' : ''}`}
          data-terminals={count}
          draggable
          onDragStart={(e) => {
            drag.current = { machine, key: w.key, ...(folder ? { from: folder } : {}) };
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('application/x-diptych-space', w.key);
          }}
          onDragEnd={endDrag}
          onClick={() => p.onOpenSpace(g.machine, w)}
          onContextMenu={(e) => openMenu(e, { kind: 'space', group: g, space: w, ...(folder ? { folder } : {}) })}
          title={tip}
        >
          <SpaceTile w={w} agents={n} />
          <span className="item-text">{cleanText(w.name)}</span>
          {b?.branch ? (
            <span className="ws-meta">
              <span className="ws-branch">{cleanText(b.branch)}</span>
              {b.ahead ? <span className="ws-ahead" title={`${b.ahead} to push`}>↑{b.ahead}</span> : null}
              {b.behind ? <span className="ws-behind" title={`${b.behind} to pull`}>↓{b.behind}</span> : null}
            </span>
          ) : null}
        </button>
        <span className="item-actions">
          <button type="button" onClick={() => void p.onNewTerm(g.machine, w.folder)} title="New terminal here" aria-label="New terminal here">
            <PlusIcon size={14} />
          </button>
          {w.folder ? (
            <>
              <button type="button" onClick={() => p.onOpenFiles('tree', g.machine, w.folder)} title="Files in its folder" aria-label="Files">
                <FolderIcon size={14} />
              </button>
              <button type="button" onClick={() => p.onOpenFiles('changes', g.machine, w.folder)} title="What changed in its folder" aria-label="Changes">
                <ChangesIcon size={14} />
              </button>
            </>
          ) : null}
        </span>
      </li>
    );
  };

  /** A folder's row: its name, and when it is folded how many spaces it has and the most pressing state among them. */
  const folderRow = (g: TermGroup, f: SpaceFolder, spaces: Workspace<Term>[], state: ProgramState | undefined) => {
    const machine = g.machine ?? '';
    if (naming?.id === f.id) {
      return (
        <li key={`f:${f.id}`} className="folder-row">
          <FolderName initial={f.name} onDone={nameDone} />
        </li>
      );
    }
    const n = spaces.length;
    const holdsShown = !f.open && spaces.some((w) => w.terminals.some((t) => termKey(t) === shownKey));
    return (
      <li key={`f:${f.id}`} className={`folder-row${dropAt === `${machine}\u0000${f.id}` ? ' drop' : ''}`} {...dropZone(machine, f.id)}>
        <button
          type="button"
          className={`item folder-item${holdsShown ? ' active' : ''}`}
          aria-expanded={f.open}
          onClick={() => setFolders(setFolderOpen(folders, f.id, !f.open))}
          onContextMenu={(e) => openMenu(e, { kind: 'folder', group: g, folder: f })}
          title={`${n} space${n === 1 ? '' : 's'}`}
        >
          <FolderIcon size={15} />
          <span className="item-text">{f.name}</span>
          {f.open ? null : (
            <span className="folder-sum">
              {state && state !== 'idle' ? <span className={`dot state-${state}`} /> : null}
              <span className="folder-count">{n}</span>
            </span>
          )}
          {f.open ? <ChevronDownIcon size={13} className="folder-chev" /> : <ChevronRightIcon size={13} className="folder-chev" />}
        </button>
      </li>
    );
  };

  const form = (g: TermGroup) =>
    p.asking === (g.machine ?? '') ? <NewWorkspace machine={g.machine} onDone={() => p.onAsk(null)} onNewTerm={p.onNewTerm} onPickFolder={p.onPickFolder} /> : null;

  /** An agent's row: its mark, where it is and what it is called, how long it has been so, and where it stands. */
  const agentRow = (a: Agent<Term>, withSpace: boolean) => {
    const t = a.terminal;
    const key = termKey(t);
    const name = cleanText(a.name);
    const space = cleanText(t.machine ? `${a.workspaceName} on ${t.machine}` : a.workspaceName);
    return (
      <li key={`a:${key}`} className="agent-row">
        <button
          type="button"
          className={`item agent-item${key === shownKey ? ' active' : ''}`}
          data-state={a.status.state}
          onClick={() => p.onOpenTerm(refOf(t))}
          title={cleanText(describeActivity(a.status))}
        >
          <AgentMark name={cleanText(a.status.app ?? '') || name} />
          <span className="item-text">
            {withSpace ? (
              <>
                <span className="agent-space">{space}</span>
                {name === space ? null : <span className="agent-task">{` · ${name}`}</span>}
              </>
            ) : (
              name
            )}
          </span>
          <span className="agent-since">{sinceText(a.status.since, now)}</span>
          <AgentState s={a.status} />
        </button>
        {a.status.state === 'idle' ? <button type="button" className="agent-unread" onClick={() => p.onMarkUnread(refOf(t))} title="Mark unread" aria-label={`Mark ${name} unread`} /> : null}
      </li>
    );
  };

  const byState = useMemo(() => agentsByState(agents), [agents]);
  const foldState = (s: ProgramState) => setLook({ ...look, folded: look.folded.includes(s) ? look.folded.filter((x) => x !== s) : [...look.folded, s] });

  /** The menu's items: a space's shortcuts and where it is kept, or what a folder can do. */
  const menuItems = (m: MenuAt) => {
    const machine = m.group.machine ?? '';
    const act = (run: () => void) => () => {
      setMenu(null);
      run();
    };
    if (m.kind === 'folder') {
      return (
        <>
          <button type="button" role="menuitem" onClick={act(() => setNaming({ machine, id: m.folder.id }))}>
            <PencilIcon size={14} /> Rename
          </button>
          <button type="button" role="menuitem" onClick={act(() => setNaming({ machine }))}>
            <NewFolderIcon size={14} /> New folder
          </button>
          <hr />
          <button type="button" role="menuitem" onClick={act(() => setFolders(removeFolder(folders, m.folder.id)))} title="Its spaces stay, out of the folder.">
            <TrashIcon size={14} /> Delete folder
          </button>
        </>
      );
    }
    const w = m.space;
    const mine = folders.filter((f) => f.machine === machine);
    const inside = folderOf(folders, machine, w.key);
    return (
      <>
        <button type="button" role="menuitem" onClick={act(() => void p.onNewTerm(m.group.machine, w.folder))}>
          <PlusIcon size={14} /> New terminal here
        </button>
        {w.folder ? (
          <>
            <button type="button" role="menuitem" onClick={act(() => p.onOpenFiles('tree', m.group.machine, w.folder))}>
              <FolderIcon size={14} /> Files
            </button>
            <button type="button" role="menuitem" onClick={act(() => p.onOpenFiles('changes', m.group.machine, w.folder))}>
              <ChangesIcon size={14} /> Changes
            </button>
          </>
        ) : null}
        <hr />
        {mine.length ? <div className="menu-label">Move to folder</div> : null}
        {mine.map((f) => (
          <button key={f.id} type="button" role="menuitem" disabled={f.id === inside?.id} onClick={act(() => setFolders(moveSpace(folders, machine, w.key, f.id)))}>
            <FolderIcon size={14} /> <span className="menu-text">{f.name}</span>
            {f.id === inside?.id ? <CheckIcon size={13} className="menu-end" /> : null}
          </button>
        ))}
        <button type="button" role="menuitem" onClick={act(() => setNaming({ machine, with: w.key }))}>
          <NewFolderIcon size={14} /> New folder…
        </button>
        {inside ? (
          <button type="button" role="menuitem" onClick={act(() => setFolders(moveSpace(folders, machine, w.key)))}>
            <CloseIcon size={14} /> Remove from folder
          </button>
        ) : null}
      </>
    );
  };

  return (
    <>
      {tree.map(({ group: g, workspaces }) => {
        const head = groupTitle(g, many);
        const machine = g.machine ?? '';
        const asking = p.asking === machine;
        const rows = arrangeSpaces(workspaces, folders, machine);
        return (
          <section className="group spaces" key={machine} aria-label={head.label}>
            <h2 className="group-head">
              <span className="group-label">{head.label}</span>
              {head.note ? (
                <span className={`group-note${head.bad ? ' bad' : ''}`} title={g.error ? cleanText(g.error) : undefined}>
                  {head.note}
                </span>
              ) : null}
              <button type="button" className="icon push" onClick={() => setNaming(naming && !naming.id && naming.machine === machine ? null : { machine })} title="New folder" aria-label="New folder">
                <NewFolderIcon size={14} />
              </button>
              <button type="button" className="icon" onClick={() => p.onOpenFiles('tree', g.machine)} title={g.machine ? `Files on ${g.machine}` : 'Files in your home folder'} aria-label="Files">
                <FolderIcon size={14} />
              </button>
              {g.machine ? (
                <button type="button" className="icon" onClick={() => p.onAsk(asking ? null : (g.machine ?? null))} title={`New space on ${g.machine}`} aria-label={`New space on ${g.machine}`}>
                  <PlusIcon size={14} />
                </button>
              ) : null}
            </h2>
            {form(g)}
            <ul className={dropAt === `${machine}\u0000` ? 'drop' : undefined} {...dropZone(machine, undefined)}>
              {naming && !naming.id && naming.machine === machine ? (
                <li className="folder-row">
                  <FolderName initial="" onDone={nameDone} />
                </li>
              ) : null}
              {rows.map((r) => (r.kind === 'folder' ? [folderRow(g, r.folder, r.spaces, r.state), r.folder.open && r.spaces.length === 0 ? <li key={`e:${r.folder.id}`} className="side-note in-folder">Drag a space here.</li> : null] : spaceRow(g, r.space, r.folder)))}
              {workspaces.length === 0 && g.state !== 'connecting' && g.state !== 'unreachable' ? <li className="side-note">No spaces yet.</li> : null}
            </ul>
          </section>
        );
      })}
      <section className="group agents" aria-label="Agents">
        <h2 className="group-head">
          <span className="group-label">Agents</span>
          {agents.length ? <span className="group-note">{agents.length}</span> : null}
          <button
            type="button"
            className={`icon push${look.by === 'space' ? ' on' : ''}`}
            onClick={() => setLook({ ...look, by: look.by === 'state' ? 'space' : 'state' })}
            title={look.by === 'state' ? 'Group by space' : 'Group by state'}
            aria-label={look.by === 'state' ? 'Group by space' : 'Group by state'}
            aria-pressed={look.by === 'space'}
          >
            <GroupIcon size={14} />
          </button>
        </h2>
        {look.by === 'state'
          ? byState.map(({ state, agents: list }) => {
              const folded = look.folded.includes(state);
              return (
                <div key={state} className="agent-group" data-state={state}>
                  <button type="button" className="agent-head" aria-expanded={!folded} onClick={() => foldState(state)}>
                    <span className="agent-head-label">{STATE_LABEL[state]}</span>
                    <span className="agent-head-count">{list.length}</span>
                    {folded ? <ChevronRightIcon size={12} className="agent-head-chev" /> : <ChevronDownIcon size={12} className="agent-head-chev" />}
                  </button>
                  {folded ? null : <ul>{list.map((a) => agentRow(a, true))}</ul>}
                </div>
              );
            })
          : agentsByWorkspace(agents).map((w) => (
              <div key={w.key} className="agent-group">
                <div className="agent-ws">{cleanText(w.name)}</div>
                <ul>{w.agents.map((a) => agentRow(a, false))}</ul>
              </div>
            ))}
        {agents.length === 0 ? <p className="side-note">None reporting yet.</p> : null}
      </section>
      {menu ? (
        <SideMenu x={menu.x} y={menu.y} label={menu.kind === 'folder' ? menu.folder.name : cleanText(menu.space.name)}>
          {menuItems(menu)}
        </SideMenu>
      ) : null}
    </>
  );
}
