// Search across Diptych: the chats, the terminals and the programs in them, the
// extensions, and what can be done. Opened from the sidebar's Search, or with
// Ctrl+K (⌘K on macOS).
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { activityOf, cleanText } from '@diptych/client/terminal/activity.js';
import type { ProgramState } from '@diptych/client/terminal/core.js';
import type { Term, TermRef } from '@diptych/client/terminal/link.js';
import { agentName, workspacesOf } from '@diptych/client/terminal/workspaces.js';
import type { CatalogEntry, ChatSummary, ExtensionInfo } from '@diptych/protocol/types.js';
import type { TermGroup } from '../shared/api.js';
import { ChatIcon, CloseIcon, SearchIcon, TerminalIcon } from './icons.js';
import { ProviderLogo } from './ProviderLogo.js';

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
  icon: ReactNode;
  title: string;
  sub?: string;
  meta?: ReactNode;
  run: () => void;
}

interface Section {
  label: string;
  rows: Row[];
}

interface Props {
  chats: ChatSummary[];
  busyChats: ReadonlySet<string>;
  groups: TermGroup[];
  extensions: ExtensionInfo[];
  /** The catalog's extensions, once it has been loaded. */
  catalog: CatalogEntry[];
  actions: SearchAction[];
  onClose: () => void;
  onOpenChat: (id: string) => void;
  onOpenTerm: (ref: TermRef) => void;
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

const STATE_TEXT: Record<ProgramState, string> = { working: 'Working', blocked: 'Needs you', error: 'Failed', done: 'Done', idle: 'Idle' };
/** The ones that need the user first, then the ones at work. */
const STATE_RANK: Record<ProgramState, number> = { blocked: 0, error: 1, working: 2, done: 3, idle: 4 };

const refOf = (t: Term): TermRef => (t.machine ? { machine: t.machine, id: t.id } : { id: t.id });

export function SearchPalette(p: Props) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<Kind>('all');
  const [chosen, setChosen] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const now = useMemo(() => Date.now(), []);

  // The keys go to the search while it is open, and back to where they were after.
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    field.current?.focus();
    return () => {
      if (before?.isConnected) before.focus();
    };
  }, []);

  const q = query.trim().toLocaleLowerCase();
  const hit = (...texts: (string | undefined)[]) => !q || texts.some((t) => t?.toLocaleLowerCase().includes(q));

  const chatRows = useMemo<Row[]>(
    () =>
      [...p.chats]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((c) => ({
          key: `c:${c.id}`,
          icon: <ChatIcon size={15} />,
          title: c.title,
          meta: p.busyChats.has(c.id) ? <span className="sp-state working">Writing</span> : when(c.updatedAt, now),
          run: () => p.onOpenChat(c.id),
        })),
    [p.chats, p.busyChats, now, p.onOpenChat],
  );

  const termRows = useMemo<(Row & { words: string[] })[]>(() => {
    const rows: (Row & { words: string[]; rank: number })[] = [];
    for (const g of p.groups) {
      for (const w of workspacesOf(g.terminals, g.home)) {
        for (const t of w.terminals) {
          const status = activityOf(t);
          const name = cleanText(agentName(t, status));
          const where = cleanText(t.machine ? `${w.name} on ${t.machine}` : w.name);
          const state = status?.state;
          const meta = t.waiting ? 'Waiting' : state ? <span className={`sp-state ${state}`}>{STATE_TEXT[state]}</span> : t.status === 'exited' ? 'Ended' : 'Running';
          rows.push({ key: `t:${t.machine ?? ''}/${t.id}`, icon: <TerminalIcon size={15} />, title: name, sub: where, meta, run: () => p.onOpenTerm(refOf(t)), words: [name, where], rank: state ? STATE_RANK[state] : 5 });
        }
      }
    }
    return rows.sort((a, b) => a.rank - b.rank || a.title.localeCompare(b.title));
  }, [p.groups, p.onOpenTerm]);

  const extRows = useMemo<(Row & { words: string[] })[]>(() => {
    const installed = new Set(p.extensions.map((e) => e.id));
    const rows = p.extensions.map((e) => ({ id: e.id, name: e.name, publisher: e.publisher, description: e.description, mark: e.mark, installed: true }));
    for (const e of p.catalog) if (!installed.has(e.id)) rows.push({ id: e.id, name: e.name, publisher: e.publisher, description: e.description, mark: e.mark, installed: false });
    return rows.map((e) => ({
      key: `e:${e.id}`,
      icon: <ProviderLogo id={e.id} mark={e.mark} className="pmark sp-mark" />,
      title: e.name,
      sub: e.publisher,
      meta: e.installed ? 'Installed' : undefined,
      run: () => p.onOpenExt(e.id),
      words: [e.name, e.publisher, e.description],
    }));
  }, [p.extensions, p.catalog, p.onOpenExt]);

  const sections = useMemo<Section[]>(() => {
    const chats = chatRows.filter((r) => hit(r.title));
    const terms = termRows.filter((r) => hit(...r.words));
    const exts = extRows.filter((r) => hit(...r.words));
    if (kind === 'chats') return [{ label: '', rows: chats }];
    if (kind === 'terminals') return [{ label: '', rows: terms }];
    if (kind === 'extensions') return [{ label: '', rows: exts }];
    // All: a few of each, and what can be done once something is typed.
    const actions: Row[] = q
      ? p.actions
          .filter((a) => hit(a.title))
          .map((a) => ({ key: `a:${a.id}`, icon: a.icon, title: a.title, meta: a.keys, run: a.run }))
      : [];
    return [
      { label: 'Chats', rows: chats.slice(0, q ? 6 : 8) },
      { label: 'Terminals', rows: terms.slice(0, 5) },
      { label: 'Extensions', rows: q ? exts.slice(0, 4) : [] },
      { label: 'Actions', rows: actions.slice(0, 4) },
    ].filter((s) => s.rows.length);
  }, [chatRows, termRows, extRows, kind, q, p.actions]);
  const rows = useMemo(() => sections.flatMap((s) => s.rows), [sections]);

  useEffect(() => setChosen(0), [q, kind]);
  useEffect(() => {
    list.current?.querySelector('.sp-row.on')?.scrollIntoView({ block: 'nearest' });
  }, [chosen]);

  const run = (row: Row | undefined) => {
    if (!row) return;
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
      if (rows.length) setChosen((c) => (c + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length);
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      run(rows[chosen]);
    } else if (plain && e.key === 'ArrowLeft' && el.selectionStart === 0 && el.selectionEnd === 0) {
      // The arrows change the kind only where they would not move in the text.
      e.preventDefault();
      switchKind(-1);
    } else if (plain && e.key === 'ArrowRight' && el.selectionStart === el.value.length) {
      e.preventDefault();
      switchKind(1);
    }
  };

  let index = -1;
  const none = q ? `Nothing here is called “${query.trim()}”.` : kind === 'terminals' ? 'No terminals yet.' : kind === 'extensions' ? 'No extensions yet.' : 'Your chats will be here.';
  return (
    <div className="sp-backdrop" onMouseDown={(e) => e.target === e.currentTarget && p.onClose()}>
      <div className="sp" role="dialog" aria-modal="true" aria-label="Search">
        <div className="sp-head">
          <SearchIcon size={16} className="sp-glass" />
          <input
            ref={field}
            className="sp-field"
            value={query}
            placeholder="Search chats, terminals and extensions"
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
          {sections.map((s) => (
            <div key={s.label || kind} className="sp-group">
              {s.label ? <div className="sp-section">{s.label}</div> : null}
              {s.rows.map((r) => {
                const i = ++index;
                const on = i === chosen;
                return (
                  <div
                    key={r.key}
                    role="option"
                    aria-selected={on}
                    className={`sp-row${on ? ' on' : ''}`}
                    onMouseMove={() => !on && setChosen(i)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => run(r)}
                  >
                    <span className="sp-icon">{r.icon}</span>
                    <span className="sp-title">
                      {r.title}
                      {r.sub ? <span className="sp-sub"> · {r.sub}</span> : null}
                    </span>
                    {on ? <kbd className="sp-enter" aria-hidden="true">↵</kbd> : r.meta ? <span className="sp-meta">{r.meta}</span> : null}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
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
