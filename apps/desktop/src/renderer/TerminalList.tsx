// The terminals on every machine, gathered in workspaces by the folder they
// started in, then the programs that report how they are doing, the ones that
// need the user first.
import { useMemo, useState } from 'react';
import { WAITING_MARK, activityOf, cleanText, describeActivity } from '@diptych/client/terminal/activity.js';
import type { Term, TermRef } from '@diptych/client/terminal/link.js';
import { terminalName } from '@diptych/client/terminal/names.js';
import { agentsOf, workspacesOf, type Workspace } from '@diptych/client/terminal/workspaces.js';
import type { FilesKind, TermGroup } from '../shared/api.js';
import { api } from './api.js';
import { ChangesIcon, ChevronDownIcon, ChevronRightIcon, FolderIcon, PlusIcon } from './icons.js';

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

interface Props {
  groups: TermGroup[];
  shownTerm: TermRef | null;
  /** The machine asked for a new workspace on: '' for this computer, null when none is. */
  asking: string | null;
  onAsk: (machine: string | null) => void;
  /** A terminal in `folder` (as typed, or a workspace's), or the home folder; whether it started. */
  onNewTerm: (machine: string | undefined, folder?: string) => Promise<boolean>;
  /** A folder on this computer chosen in the system's dialog, and a terminal there. */
  onPickFolder: () => Promise<boolean>;
  onOpenTerm: (ref: TermRef) => void;
  /** `where`: a folder; the machine's home folder when left out. */
  onOpenFiles: (kind: FilesKind, machine: string | undefined, where?: string) => void;
}

function groupTitle(g: TermGroup, many: boolean): { label: string; note?: string; bad?: boolean } {
  if (!g.machine) return { label: many ? 'This computer' : 'Workspaces' };
  if (g.state === 'connecting') return { label: g.machine, note: 'connecting…' };
  if (g.state === 'unreachable') return { label: g.machine, note: 'not reachable', bad: true };
  return { label: g.machine };
}

const refOf = (t: Term): TermRef => (t.machine ? { machine: t.machine, id: t.id } : { id: t.id });
/** Which terminal, across machines (link.js has the same, but the window cannot load it: it needs Node). */
const termKey = (r: TermRef): string => (r.machine ? `${r.machine}/${r.id}` : r.id);

/** Asks for the folder of a new workspace: typed, or on this computer chosen in the system's dialog. */
function NewWorkspace({ machine, onDone, onNewTerm, onPickFolder }: { machine: string | undefined; onDone: () => void } & Pick<Props, 'onNewTerm' | 'onPickFolder'>) {
  const [folder, setFolder] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (start: () => Promise<boolean>) => {
    setBusy(true);
    const ok = await start();
    setBusy(false);
    if (ok) onDone();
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
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const many = p.groups.some((g) => g.machine);
  const tree = useMemo(() => p.groups.map((g) => ({ group: g, workspaces: workspacesOf(g.terminals, g.home) })), [p.groups]);
  const agents = useMemo(() => agentsOf(tree.flatMap((x) => x.workspaces)), [tree]);
  const shownKey = p.shownTerm ? termKey(p.shownTerm) : undefined;
  const toggle = (key: string) =>
    setFolded((cur) => {
      const next = new Set(cur);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const workspaceRows = (g: TermGroup, w: Workspace<Term>) => {
    const key = `${g.machine ?? ''}:${w.key}`;
    // The workspace of the terminal on screen stays open.
    const showing = w.terminals.some((t) => termKey(t) === shownKey);
    const open = !folded.has(key) || showing;
    return [
      <li key={`w:${key}`} className="ws-row">
        <button type="button" className="item ws-item" aria-expanded={open} onClick={() => toggle(key)} title={w.folder ? cleanText(w.folder) : undefined}>
          {open ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
          <span className="item-text">{cleanText(w.name)}</span>
          {w.state && w.state !== 'idle' ? <span className={`dot state-${w.state}`} /> : null}
          <span className="item-note ws-count">{w.terminals.length}</span>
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
      </li>,
      ...(open
        ? w.terminals.map((t) => {
            const active = termKey(t) === shownKey;
            return (
              <li key={t.id} className="term-row">
                <button type="button" className={`item ws-term${active ? ' active' : ''}`} onClick={() => p.onOpenTerm(refOf(t))}>
                  <TermDot t={t} />
                  <span className="item-text">{cleanText(terminalName(t))}</span>
                  {t.status === 'exited' && !t.waiting ? <span className="item-note">ended</span> : null}
                </button>
                {t.cwd ? (
                  <span className="item-actions">
                    <button type="button" onClick={() => p.onOpenFiles('tree', g.machine, t.cwd)} title="Files in its folder" aria-label="Files">
                      <FolderIcon size={14} />
                    </button>
                    <button type="button" onClick={() => p.onOpenFiles('changes', g.machine, t.cwd)} title="What changed in its folder" aria-label="Changes">
                      <ChangesIcon size={14} />
                    </button>
                  </span>
                ) : null}
              </li>
            );
          })
        : []),
    ];
  };

  return (
    <>
      {tree.map(({ group: g, workspaces }) => {
        const head = groupTitle(g, many);
        const asking = p.asking === (g.machine ?? '');
        return (
          <section className="group" key={g.machine ?? ''}>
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
              <button type="button" className="icon" onClick={() => p.onAsk(asking ? null : (g.machine ?? ''))} title={g.machine ? `New workspace on ${g.machine}` : 'New workspace'} aria-label="New workspace">
                <PlusIcon size={14} />
              </button>
            </h2>
            {asking ? <NewWorkspace machine={g.machine} onDone={() => p.onAsk(null)} onNewTerm={p.onNewTerm} onPickFolder={p.onPickFolder} /> : null}
            <ul>
              {workspaces.flatMap((w) => workspaceRows(g, w))}
              {g.terminals.length === 0 && g.state !== 'connecting' && g.state !== 'unreachable' ? <li className="side-note">No terminals yet.</li> : null}
            </ul>
          </section>
        );
      })}
      <section className="group agents" aria-label="Agents">
        <h2 className="group-head">
          <span className="group-label">Agents</span>
        </h2>
        <ul>
          {agents.map((a) => {
            const t = a.terminal;
            const where = t.machine ? `${a.workspaceName} on ${t.machine}` : a.workspaceName;
            return (
              <li key={`a:${termKey(t)}`}>
                <button type="button" className="item agent-item" onClick={() => p.onOpenTerm(refOf(t))} title={cleanText(describeActivity(a.status))}>
                  <TermDot t={t} />
                  <span className="item-text">{cleanText(terminalName(t))}</span>
                  <span className="item-note agent-where">{cleanText(where)}</span>
                </button>
              </li>
            );
          })}
          {agents.length === 0 ? <li className="side-note">None reporting yet.</li> : null}
        </ul>
      </section>
    </>
  );
}
