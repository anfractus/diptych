// The spaces on every machine: the terminals gathered by the folder they started
// in, each space one row with its git branch. Its terminals are tabs above the
// terminal on screen. Then the programs that report how they are doing.
import { useEffect, useMemo, useRef, useState } from 'react';
import { WAITING_MARK, activityOf, cleanText, describeActivity } from '@diptych/client/terminal/activity.js';
import type { ProgramStatus } from '@diptych/client/terminal/core.js';
import type { Term, TermRef } from '@diptych/client/terminal/link.js';
import { HOME_WORKSPACE, agentsOf, workspacesOf, type Agent, type Workspace } from '@diptych/client/terminal/workspaces.js';
import type { FilesKind, SpaceBranch, TermGroup } from '../shared/api.js';
import { api } from './api.js';
import { BranchIcon, ChangesIcon, CheckIcon, FolderIcon, PlusIcon } from './icons.js';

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
function sinceText(ms: number, now: number): string {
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

/**
 * The mark of the program that reports: its own when the app has it, or else the
 * first letter of its name on a tile, in a color that name always gets.
 */
function AgentMark({ name }: { name: string }) {
  const letter = [...name.trim()][0]?.toLocaleUpperCase() ?? '?';
  const art = AGENT_ART.find(([word]) => word.test(name))?.[1];
  if (art) {
    return (
      <span className="agent-mark art" aria-hidden="true">
        <img className="agent-art" src={art} alt="" />
      </span>
    );
  }
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return (
    <span className={`agent-mark hue-${hash % 6}`} aria-hidden="true">
      {letter}
    </span>
  );
}

/** Where an agent stands, at the end of its row. */
function AgentState({ s }: { s: ProgramStatus }) {
  if (s.state === 'working') return <span className="agent-spin" aria-hidden="true" />;
  if (s.state === 'blocked') return <span className="agent-badge needs">Needs you</span>;
  if (s.state === 'error') return <span className="agent-badge failed">Failed</span>;
  if (s.state === 'done') return <CheckIcon size={13} className="agent-done" />;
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

type Tree = { group: TermGroup; workspaces: Workspace<Term>[] }[];

/** Git is asked about the spaces' branches again this often while the list is on screen. */
const BRANCH_MS = 30_000;
/** Branches already read, so a list shown again has them at once. */
const branchCache = new Map<string, SpaceBranch>();
const branchKey = (machine: string | undefined, folder: string) => `${machine ?? ''}\u0000${folder}`;

/** The branch of each space's folder, asked when the spaces change, when the window comes back and now and then. */
function useBranches(tree: Tree): ReadonlyMap<string, SpaceBranch> {
  const [branches, setBranches] = useState<ReadonlyMap<string, SpaceBranch>>(() => new Map(branchCache));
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
    let live = true;
    const read = () => {
      for (const [machine, folders] of asks) {
        api.terminals.branches(machine || undefined, folders).then(
          (list) => {
            for (const b of list) branchCache.set(branchKey(machine || undefined, b.folder), b);
            if (live) setBranches(new Map(branchCache));
          },
          () => undefined,
        );
      }
    };
    read();
    const timer = setInterval(read, BRANCH_MS);
    window.addEventListener('focus', read);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener('focus', read);
    };
  }, [wanted]);
  return branches;
}

/** A folder as the second line of a space says it: from the home folder when it is in it. */
function folderText(folder: string, home: string | undefined): string {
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

export function TerminalList(p: Props) {
  const many = p.groups.some((g) => g.machine);
  const tree = useMemo(() => p.groups.map((g) => ({ group: g, workspaces: workspacesOf(g.terminals, g.home) })), [p.groups]);
  const agents = useMemo(() => agentsOf(tree.flatMap((x) => x.workspaces)), [tree]);
  const agentGroups = useMemo(() => agentsByWorkspace(agents), [agents]);
  const branches = useBranches(tree);
  const now = useClock();
  const shownKey = p.shownTerm ? termKey(p.shownTerm) : undefined;

  /** A space's row: its state and name, and under them its branch, or else where it is. */
  const spaceRow = (g: TermGroup, w: Workspace<Term>) => {
    const active = w.terminals.some((t) => termKey(t) === shownKey);
    const b = w.folder ? branches.get(branchKey(g.machine, w.folder)) : undefined;
    const home = w.key === HOME_WORKSPACE;
    const count = w.terminals.length;
    return (
      <li key={`${g.machine ?? ''}:${w.key}`} className="ws-row">
        <button
          type="button"
          className={`item ws-item${active ? ' active' : ''}`}
          onClick={() => p.onOpenSpace(g.machine, w)}
          title={w.folder ? cleanText(w.folder) : undefined}
        >
          <span className="ws-line">
            {w.state && w.state !== 'idle' ? <span className={`dot state-${w.state}`} /> : <span className="dot idle" />}
            <span className="item-text">{cleanText(w.name)}</span>
            <span className="item-note ws-count" title={`${count} terminal${count === 1 ? '' : 's'}`}>
              {count}
            </span>
          </span>
          <span className="ws-sub">
            {b?.branch ? (
              <>
                <BranchIcon size={12} />
                <span className="ws-branch">{cleanText(b.branch)}</span>
                {b.ahead ? <span className="ws-ahead" title={`${b.ahead} to push`}>↑{b.ahead}</span> : null}
                {b.behind ? <span className="ws-behind" title={`${b.behind} to pull`}>↓{b.behind}</span> : null}
              </>
            ) : (
              <span className="ws-where">{home ? 'Home folder' : w.folder ? cleanText(folderText(w.folder, g.home)) : ''}</span>
            )}
          </span>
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

  const form = (g: TermGroup) =>
    p.asking === (g.machine ?? '') ? <NewWorkspace machine={g.machine} onDone={() => p.onAsk(null)} onNewTerm={p.onNewTerm} onPickFolder={p.onPickFolder} /> : null;

  return (
    <>
      {tree.map(({ group: g, workspaces }) => {
        const head = groupTitle(g, many);
        const asking = p.asking === (g.machine ?? '');
        return (
          <section className="group spaces" key={g.machine ?? ''} aria-label={head.label}>
            <h2 className="group-head">
              <span className="group-label">{head.label}</span>
              {head.note ? (
                <span className={`group-note${head.bad ? ' bad' : ''}`} title={g.error ? cleanText(g.error) : undefined}>
                  {head.note}
                </span>
              ) : null}
              <button type="button" className="icon push" onClick={() => p.onOpenFiles('tree', g.machine)} title={g.machine ? `Files on ${g.machine}` : 'Files in your home folder'} aria-label="Files">
                <FolderIcon size={14} />
              </button>
              {g.machine ? (
                <button type="button" className="icon" onClick={() => p.onAsk(asking ? null : (g.machine ?? null))} title={`New space on ${g.machine}`} aria-label={`New space on ${g.machine}`}>
                  <PlusIcon size={14} />
                </button>
              ) : null}
            </h2>
            {form(g)}
            <ul>
              {workspaces.map((w) => spaceRow(g, w))}
              {workspaces.length === 0 && g.state !== 'connecting' && g.state !== 'unreachable' ? <li className="side-note">No spaces yet.</li> : null}
            </ul>
          </section>
        );
      })}
      <section className="group agents" aria-label="Agents">
        <h2 className="group-head">
          <span className="group-label">Agents</span>
        </h2>
        <ul>
          {agentGroups.map((w) => (
            <li key={w.key} className="agent-group">
              <div className="agent-ws">{cleanText(w.name)}</div>
              <ul>
                {w.agents.map((a) => {
                  const t = a.terminal;
                  const key = termKey(t);
                  return (
                    <li key={`a:${key}`}>
                      <button
                        type="button"
                        className={`item agent-item${key === shownKey ? ' active' : ''}`}
                        data-state={a.status.state}
                        onClick={() => p.onOpenTerm(refOf(t))}
                        title={cleanText(describeActivity(a.status))}
                      >
                        <AgentMark name={cleanText(a.status.app ?? '') || cleanText(a.name)} />
                        <span className="item-text">{cleanText(a.name)}</span>
                        <span className="agent-since">{sinceText(a.status.since, now)}</span>
                        <AgentState s={a.status} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
          {agents.length === 0 ? <li className="side-note">None reporting yet.</li> : null}
        </ul>
      </section>
    </>
  );
}
