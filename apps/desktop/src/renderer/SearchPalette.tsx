// Search across Diptych: the agents by where they stand, the terminals and the
// chats, and once something is typed the spaces, the extensions and what can be
// done; or one kind alone. Opened from the sidebar's Search, or with Ctrl+K (⌘K on macOS).
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { cleanText } from '@diptych/client/terminal/activity.js';
import type { ProgramState, ProgramStatus } from '@diptych/client/terminal/core.js';
import type { Term, TermRef } from '@diptych/client/terminal/link.js';
import { terminalName } from '@diptych/client/terminal/names.js';
import { HOME_WORKSPACE, agentsByState, agentsOf, workspacesOf, type Agent, type Workspace } from '@diptych/client/terminal/workspaces.js';
import type { CatalogEntry, ChatSummary, ExtensionInfo } from '@diptych/protocol/types.js';
import type { TermGroup } from '../shared/api.js';
import { ChatIcon, ChevronRightIcon, CloseIcon, SearchIcon } from './icons.js';
import { ProviderLogo } from './ProviderLogo.js';
import { SpaceTile, TermMark, folderText, sinceText } from './TerminalList.js';

type Kind = 'all' | 'chats' | 'terminals' | 'extensions';
const KINDS: { id: Kind; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'chats', label: 'Chats' },
  { id: 'terminals', label: 'Terminals' },
  { id: 'extensions', label: 'Extensions' },
];

/** Something that can be done from the search: it is listed under All when its name is typed. */
export interface SearchAction {
  id: string;
  title: string;
  icon: ReactNode;
  keys?: string;
  run: () => void;
}

interface Row {
  key: string;
  icon?: ReactNode;
  title: string;
  sub?: ReactNode;
  meta?: ReactNode;
  /** What an agent said last: shown under the list while its row is chosen. */
  preview?: { from: string; text: string };
  run: () => void;
  /** A group's heading that folds it: choosing it opens or folds the group and leaves the search open. */
  fold?: boolean;
}

/** A row and the words it is found by. */
type Found = Row & { words: (string | undefined)[] };

interface Group {
  /** An agent state, or what the group holds. */
  id: ProgramState | 'spaces' | 'terminals' | 'chats' | 'extensions' | 'actions';
  label: string;
  rows: Row[];
  /** The heading row of a group that folds. */
  fold?: Row;
  count: number;
}

interface Props {
  chats: ChatSummary[];
  busyChats: ReadonlySet<string>;
  groups: TermGroup[];
  extensions: ExtensionInfo[];
  /** The catalog's extensions, once it has been loaded. */
  catalog: CatalogEntry[];
  actions: SearchAction[];
  /** Under All, the chats come first when the search is opened in the Chat section. */
  first?: 'chats';
  onClose: () => void;
  onOpenChat: (id: string) => void;
  onOpenTerm: (ref: TermRef) => void;
  onOpenSpace: (machine: string | undefined, space: Workspace<Term>) => void;
  onOpenExt: (id: string) => void;
}

/** Just now, 5 min ago, 3 hours ago, Yesterday, 4 days ago, then the date. */
function when(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const min = Math.max(0, Math.floor((now - t) / 60_000));
  if (min < 1) return 'Just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return h === 1 ? '1 hour ago' : `${h} hours ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return d === 1 ? 'Yesterday' : `${d} days ago`;
  return new Date(t).toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
}

/** The agent groups' names, the pressing ones first; the idle agents are folded at the end. */
const STATE_GROUPS: { state: ProgramState; label: string }[] = [
  { state: 'blocked', label: 'Needs you' },
  { state: 'error', label: 'Failed' },
  { state: 'done', label: 'Done' },
  { state: 'working', label: 'Working' },
];
/** What a waiting agent is waiting for, at the end of its row. */
const WAITING_WORD: Record<NonNullable<ProgramStatus['kind']>, string> = { permission: 'Approval', question: 'Question', auth: 'Sign-in' };
/** This many recent chats are listed before anything is typed. */
const RECENT_CHATS = 8;
/** At most this many extensions are listed for what is typed. */
const MAX_EXTENSIONS = 6;

const refOf = (t: Term): TermRef => (t.machine ? { machine: t.machine, id: t.id } : { id: t.id });

/** The parts of a row's second line: each once, and none that repeats its title. */
function subOf(title: string, parts: (string | undefined)[]): string {
  const seen = new Set([title.toLocaleLowerCase()]);
  const out: string[] = [];
  for (const part of parts) {
    const text = part?.trim();
    if (!text || seen.has(text.toLocaleLowerCase())) continue;
    seen.add(text.toLocaleLowerCase());
    out.push(text);
  }
  return out.join(' · ');
}

/** The program a terminal started with, as its file's name: pwsh, zsh, node. */
function programOf(t: Term): string {
  const file = t.argv[0]?.split(/[\\/]/).pop() ?? '';
  return cleanText(file.replace(/\.(exe|cmd|bat|com)$/i, ''));
}

/** A space's name as the search says it: with its machine, when it is on one. */
const spaceName = (name: string, machine: string | undefined) => cleanText(machine ? `${name} on ${machine}` : name);

function agentRow(a: Agent<Term>, now: number, open: (ref: TermRef) => void): Found {
  const s = a.status;
  const t = a.terminal;
  const app = cleanText(s.app ?? '');
  const title = cleanText(s.title ?? '') || cleanText(a.name);
  const where = spaceName(a.workspaceName, t.machine);
  const term = cleanText(terminalName(t));
  const working = s.state === 'working' || s.state === 'blocked';
  const word = s.state === 'blocked' && s.kind ? WAITING_WORD[s.kind] : working && s.progress !== undefined ? `${s.progress}%` : '';
  const msg = s.msg ? cleanText(s.msg) : '';
  return {
    key: `t:${t.machine ?? ''}/${t.id}`,
    icon: <TermMark t={t} />,
    title,
    sub: subOf(title, [where, term, app]),
    meta: (
      <>
        {word ? <span className={`sp-word state-${s.state}`}>{word}</span> : null}
        <span className="sp-age">{sinceText(s.since, now)}</span>
      </>
    ),
    preview: msg ? { from: app || cleanText(a.name), text: msg } : undefined,
    run: () => open(refOf(t)),
    words: [title, a.name, app, term, where, msg],
  };
}

export function SearchPalette(p: Props) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<Kind>('all');
  const [chosenKey, setChosenKey] = useState<string | null>(null);
  const [idleOpen, setIdleOpen] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const pointer = useRef({ x: -1, y: -1 });
  const now = Date.now();

  // The keys go to the search while it is open, and back to where they were after.
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    field.current?.focus();
    return () => {
      if (before?.isConnected) before.focus();
    };
  }, []);

  const q = query.trim().toLocaleLowerCase();

  // Every space on every machine, its terminals, and the agents among them.
  const places = useMemo(() => p.groups.map((g) => ({ group: g, spaces: workspacesOf(g.terminals, g.home) })), [p.groups]);

  // The agents' ages are worked out again whenever the terminals change.
  const agentRows = useMemo(() => {
    const agents = places.flatMap((x) => agentsOf(x.spaces));
    const out = new Map<ProgramState, Found[]>();
    for (const { state, agents: list } of agentsByState(agents)) {
      // The one waiting longest comes first: its question is the one to answer.
      if (state === 'blocked') list.sort((a, b) => a.status.since - b.status.since);
      out.set(state, list.map((a) => agentRow(a, now, p.onOpenTerm)));
    }
    return out;
  }, [places, p.onOpenTerm]);

  const termRows = useMemo<Found[]>(() => {
    const rows: Found[] = [];
    for (const { group: g, spaces } of places) {
      for (const w of spaces) {
        const where = spaceName(w.name, g.machine);
        for (const t of w.terminals) {
          if ((t.program_status ?? []).length > 0) continue;
          const title = cleanText(terminalName(t));
          const program = programOf(t);
          const meta = t.waiting ? <span className="sp-word">Waiting to run</span> : t.status === 'exited' ? <span className="sp-word">Ended</span> : undefined;
          rows.push({ key: `t:${t.machine ?? ''}/${t.id}`, icon: <TermMark t={t} />, title, sub: subOf(title, [where, program]), meta, run: () => p.onOpenTerm(refOf(t)), words: [title, where, program] });
        }
      }
    }
    return rows;
  }, [places, p.onOpenTerm]);

  const spaceRows = useMemo<Found[]>(
    () =>
      places.flatMap(({ group: g, spaces }) =>
        spaces.map((w) => {
          const title = spaceName(w.name, g.machine);
          const folder = w.key === HOME_WORKSPACE ? 'Home folder' : w.folder ? cleanText(folderText(w.folder, g.home)) : undefined;
          const count = w.terminals.length === 1 ? '1 terminal' : `${w.terminals.length} terminals`;
          return { key: `s:${g.machine ?? ''}/${w.key}`, icon: <SpaceTile w={w} agents={0} />, title, sub: subOf(title, [folder, count]), run: () => p.onOpenSpace(g.machine, w), words: [title, folder] };
        }),
      ),
    [places, p.onOpenSpace],
  );

  const chatRows = useMemo<Found[]>(
    () =>
      [...p.chats]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((c) => ({
          key: `c:${c.id}`,
          icon: <ChatIcon size={16} />,
          title: c.title,
          sub: p.busyChats.has(c.id) ? <span className="sp-word state-working">Writing a reply</span> : when(c.updatedAt, now),
          run: () => p.onOpenChat(c.id),
          words: [c.title],
        })),
    [p.chats, p.busyChats, p.onOpenChat],
  );

  const extRows = useMemo<Found[]>(() => {
    const installed = new Set(p.extensions.map((e) => e.id));
    const all = [...p.extensions.map((e) => ({ ...e, installed: true })), ...p.catalog.filter((e) => !installed.has(e.id)).map((e) => ({ ...e, installed: false }))];
    return all.map((e) => ({
      key: `e:${e.id}`,
      icon: <ProviderLogo id={e.id} mark={e.mark} className="pmark sp-logo" />,
      title: e.name,
      sub: subOf(e.name, [e.publisher, e.installed ? 'Installed' : 'In the catalog']),
      run: () => p.onOpenExt(e.id),
      words: [e.name, e.publisher, e.description],
    }));
  }, [p.extensions, p.catalog, p.onOpenExt]);

  const groups = useMemo<Group[]>(() => {
    const hit = (r: Found) => !q || r.words.some((t) => t?.toLocaleLowerCase().includes(q));
    const make = (id: Group['id'], label: string, rows: Row[]): Group => ({ id, label, rows, count: rows.length });
    const all = kind === 'all';
    // The chats alone, and the extensions alone, are one list with no heading.
    if (kind === 'chats') return [make('chats', '', chatRows.filter(hit))].filter((g) => g.rows.length);
    if (kind === 'extensions') return [make('extensions', '', extRows.filter(hit))].filter((g) => g.rows.length);
    const agents = STATE_GROUPS.map(({ state, label }) => make(state, label, (agentRows.get(state) ?? []).filter(hit)));
    const rest = [make('spaces', 'Spaces', q ? spaceRows.filter(hit) : []), make('terminals', 'Terminals', termRows.filter(hit))];
    const out: Group[] = [];
    if (all) {
      const chats = make('chats', 'Chats', q ? chatRows.filter(hit) : chatRows.slice(0, RECENT_CHATS));
      const actions: Row[] = q
        ? p.actions
            .filter((a) => a.title.toLocaleLowerCase().includes(q))
            .map((a) => ({ key: `a:${a.id}`, icon: a.icon, title: a.title, meta: a.keys ? <kbd className="sp-keys">{a.keys}</kbd> : undefined, run: a.run }))
        : [];
      out.push(
        ...(p.first === 'chats' ? [chats, ...agents, ...rest] : [...agents, ...rest, chats]),
        make('extensions', 'Extensions', q ? extRows.filter(hit).slice(0, MAX_EXTENSIONS) : []),
        make('actions', 'Actions', actions),
      );
    } else out.push(...agents, ...rest);
    // The idle agents, folded until they are asked for; what is typed finds them folded or not.
    const idle = (agentRows.get('idle') ?? []).filter(hit);
    if (idle.length && q) out.push(make('idle', 'Idle', idle));
    else if (idle.length) {
      const fold: Row = { key: 'fold:idle', title: 'Idle', fold: true, run: () => setIdleOpen((open) => !open) };
      out.push({ id: 'idle', label: 'Idle', rows: idleOpen ? idle : [], fold, count: idle.length });
    }
    return out.filter((g) => g.rows.length || g.fold);
  }, [agentRows, chatRows, spaceRows, termRows, extRows, q, kind, idleOpen, p.actions, p.first]);

  const rows = useMemo(() => groups.flatMap((g) => (g.fold ? [g.fold, ...g.rows] : g.rows)), [groups]);
  const chosen = Math.max(0, rows.findIndex((r) => r.key === chosenKey));
  const chosenRow = rows[chosen];

  useEffect(() => setChosenKey(null), [q, kind]);
  // The chosen row is kept in sight, and with it its group's heading when it is the group's first.
  useEffect(() => {
    const row = list.current?.querySelector('.sp-row.on, .sp-fold.on');
    const head = row?.previousElementSibling;
    if (head?.classList.contains('sp-section')) head.scrollIntoView({ block: 'nearest' });
    row?.scrollIntoView({ block: 'nearest' });
  }, [chosen, chosenKey, q, kind]);

  /**
   * The row under the mouse is chosen when the mouse moves, not when the list moves under
   * it: the browser reports that as a move too, at the same place. The first report only
   * says where the mouse rests, which may be where the search opened.
   */
  const hover = (e: MouseEvent, key: string) => {
    const first = pointer.current.x < 0;
    const still = e.clientX === pointer.current.x && e.clientY === pointer.current.y;
    pointer.current = { x: e.clientX, y: e.clientY };
    if (!first && !still && key !== chosenRow?.key) setChosenKey(key);
  };

  const run = (row: Row | undefined) => {
    if (!row) return;
    if (row.fold) {
      setChosenKey(row.key);
      row.run();
      return;
    }
    p.onClose();
    row.run();
  };

  const switchKind = (step: 1 | -1) => {
    const i = KINDS.findIndex((k) => k.id === kind);
    setKind(KINDS[(i + step + KINDS.length) % KINDS.length].id);
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const el = e.currentTarget;
    const plain = !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      p.onClose();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (rows.length) setChosenKey(rows[(chosen + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length].key);
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      run(chosenRow);
    } else if (plain && e.key === 'ArrowLeft' && el.selectionStart === 0 && el.selectionEnd === 0) {
      // The arrows change the kind only where they would not move in the text.
      e.preventDefault();
      switchKind(-1);
    } else if (plain && e.key === 'ArrowRight' && el.selectionStart === el.value.length) {
      e.preventDefault();
      switchKind(1);
    }
  };

  // The preview's place is kept while any row listed has something to show, so the list does not jump.
  const previews = rows.some((r) => r.preview);
  let index = -1;
  const none = q
    ? `Nothing here is called “${query.trim()}”.`
    : kind === 'chats'
      ? 'Your chats will be here.'
      : kind === 'terminals'
        ? 'No terminals yet.'
        : kind === 'extensions'
          ? 'No extensions yet.'
          : 'Nothing to go to yet. Start a chat or a terminal.';
  return (
    <div className="sp-backdrop" onMouseDown={(e) => e.target === e.currentTarget && p.onClose()}>
      <div className="sp" role="dialog" aria-modal="true" aria-label="Search">
        <div className="sp-head">
          <SearchIcon size={16} className="sp-glass" />
          <input
            ref={field}
            className="sp-field"
            value={query}
            placeholder="Search agents, terminals, chats and extensions"
            aria-label="Search"
            spellCheck={false}
            role="combobox"
            aria-expanded="true"
            aria-controls="sp-list"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
          />
          <button type="button" className="icon sp-close" onClick={p.onClose} aria-label="Close the search">
            <CloseIcon size={15} />
          </button>
        </div>
        <div className="sp-tabs" role="tablist" aria-label="What to search">
          {KINDS.map((k) => (
            <button
              key={k.id}
              type="button"
              role="tab"
              tabIndex={-1}
              aria-selected={kind === k.id}
              className={`sp-tab${kind === k.id ? ' on' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setKind(k.id)}
            >
              {k.label}
            </button>
          ))}
        </div>
        <div className="sp-list" id="sp-list" role="listbox" aria-label="Results" ref={list}>
          {rows.length === 0 ? <div className="sp-empty">{none}</div> : null}
          {groups.map((g) => {
            const count = <span className="sp-count">{g.count}</span>;
            let head: ReactNode;
            if (g.fold) {
              const i = ++index;
              const on = i === chosen;
              const open = g.rows.length > 0;
              head = (
                <div
                  role="option"
                  aria-selected={on}
                  aria-expanded={open}
                  className={`sp-section sp-fold${on ? ' on' : ''}${open ? ' open' : ''}`}
                  onMouseMove={(e) => hover(e, g.fold!.key)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => run(g.fold)}
                >
                  <ChevronRightIcon size={12} className="sp-chevron" />
                  <span className="sp-label">{g.label}</span>
                  {count}
                </div>
              );
            } else {
              const marker = g.id === 'working' ? <span className="agent-spin sp-spin" aria-hidden="true" /> : g.id === 'blocked' || g.id === 'error' || g.id === 'done' ? <span className="sp-dot" aria-hidden="true" /> : null;
              head = (
                <div className="sp-section">
                  {marker}
                  <span className="sp-label">{g.label}</span>
                  {count}
                </div>
              );
            }
            return (
              <div key={g.id} className="sp-group" data-group={g.id}>
                {g.label ? head : null}
                {g.rows.map((r) => {
                  const i = ++index;
                  const on = i === chosen;
                  return (
                    <div
                      key={r.key}
                      role="option"
                      aria-selected={on}
                      className={`sp-row${on ? ' on' : ''}${r.sub ? '' : ' one'}`}
                      onMouseMove={(e) => hover(e, r.key)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => run(r)}
                    >
                      <span className="sp-icon">{r.icon}</span>
                      <span className="sp-text">
                        <span className="sp-title">{r.title}</span>
                        {r.sub ? <span className="sp-sub">{r.sub}</span> : null}
                      </span>
                      {r.meta ? (
                        <span className="sp-meta">{r.meta}</span>
                      ) : on ? (
                        <kbd className="sp-enter" aria-hidden="true">
                          ↵
                        </kbd>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
        {previews ? (
          <div className="sp-preview" aria-live="polite">
            {chosenRow?.preview ? (
              <>
                <div className="sp-preview-from">Preview · {chosenRow.preview.from}</div>
                <div className="sp-preview-text">{chosenRow.preview.text}</div>
              </>
            ) : (
              <div className="sp-preview-from">Nothing to preview</div>
            )}
          </div>
        ) : null}
        <div className="sp-foot" aria-hidden="true">
          <span>
            Open <kbd>↵</kbd>
          </span>
          <span>
            Move <kbd>↑</kbd>
            <kbd>↓</kbd>
          </span>
          <span>
            Switch type <kbd>←</kbd>
            <kbd>→</kbd>
          </span>
          <span className="sp-foot-end">
            Close <kbd>Esc</kbd>
          </span>
        </div>
      </div>
    </div>
  );
}
