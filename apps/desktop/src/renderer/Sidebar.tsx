import { ProviderLogo } from './ProviderLogo.js';
// The chosen section's list: the chats, or the terminals on every machine; the theme at the foot.
import { useState } from 'react';
import type { Term, TermRef } from '@diptych/client/terminal/link.js';
import type { Workspace } from '@diptych/client/terminal/workspaces.js';
import type { ChatSummary, ExtensionInfo } from '@diptych/protocol/types.js';
import type { CoreAbsent, FilesKind, InstallProgress, TermGroup } from '../shared/api.js';
import { api } from './api.js';
import { CloseIcon, FolderPlusIcon, MoonIcon, PlusIcon, SearchIcon } from './icons.js';
import { TerminalList } from './TerminalList.js';
import type { Theme } from './theme.js';

interface Props {
  /** Which list it shows. */
  activity: 'chat' | 'terminal' | 'extensions';
  extensions: ExtensionInfo[];
  /** The extension whose page is open: null for the catalog, undefined when the section is not shown. */
  shownExt: string | null | undefined;
  onOpenExt: (id: string | null) => void;
  groups: TermGroup[];
  /** Why there are no terminals, when diptych-core is not installed. */
  coreMissing: CoreAbsent | null;
  coreSetup: CoreSetup;
  onInstallCore: () => void;
  chats: ChatSummary[];
  busyChats: Set<string>;
  shownTerm: TermRef | null;
  currentChatId: string | null;
  theme: Theme;
  onTheme: (theme: Theme) => void;
  onNewChat: () => void;
  /** Opens the search, as Ctrl+K does. */
  onSearch: () => void;
  onOpenChat: (id: string) => void;
  onDeleteChat: (id: string) => void;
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

/** Installing diptych-core from the window. */
export interface CoreSetup {
  busy: boolean;
  progress?: InstallProgress;
  error?: string;
}

export const mod = () => (api.platform === 'darwin' ? '⌘' : 'Ctrl+');

/** Terminals need diptych-core: offer to install it, or say why not. */
function CoreSetupNote({ absent, setup, onInstall }: { absent: CoreAbsent; setup: CoreSetup; onInstall: () => void }) {
  if (!absent.canInstall) {
    return (
      <section className="group">
        <h2 className="group-head">Terminals</h2>
        <p className="side-note" title={absent.message}>
          {absent.message}
        </p>
      </section>
    );
  }
  const { progress } = setup;
  const pct = progress?.total ? Math.min(100, Math.floor((progress.received / progress.total) * 100)) : undefined;
  const label = setup.busy ? (pct === undefined ? 'Installing…' : `Installing… ${pct}%`) : setup.error ? 'Try again' : 'Install diptych-core';
  return (
    <section className="group core-setup" aria-label="Set up terminals">
      <h2 className="group-head">Terminals</h2>
      <div className="setup-card">
        <p className="setup-text">Terminals run in diptych-core, a small program that keeps them going after the window closes.</p>
        <button type="button" className="primary core-install" disabled={setup.busy} onClick={onInstall} title={`Installs its latest release in ${absent.folder}`}>
          {label}
        </button>
        {setup.busy && (
          <div className="core-progress" role="progressbar" aria-label="Installing diptych-core" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? 0}>
            <span style={{ width: `${pct ?? 0}%` }} />
          </div>
        )}
        {setup.error && (
          <p className="side-note bad" role="alert">
            {setup.error}
          </p>
        )}
        <p className="setup-text">
          Or{' '}
          <button type="button" className="text-link" onClick={() => api.openLink(absent.guide)}>
            install it yourself
          </button>
          .
        </p>
      </div>
    </section>
  );
}

export function Sidebar(p: Props) {
  const [deleting, setDeleting] = useState<string | null>(null);
  /** The machine a new space is asked for on: '' for this computer. */
  const [asking, setAsking] = useState<string | null>(null);
  const dark = p.theme === 'dark';
  // A chat not in the list yet is a new one: "New chat" is where you are.
  const drafting = p.currentChatId !== null && !p.chats.some((c) => c.id === p.currentChatId);
  return (
    <aside className="side" aria-label={p.activity === 'chat' ? 'Chats' : p.activity === 'extensions' ? 'Extensions' : 'Terminals'}>
      {p.activity === 'extensions' ? (
        <button type="button" className={`item new-chat${p.shownExt === null ? ' active' : ''}`} onClick={() => p.onOpenExt(null)} title="Browse the catalog">
          <SearchIcon />
          <span className="item-text">Browse</span>
        </button>
      ) : p.activity === 'chat' ? (
        <>
          <button type="button" className={`item new-chat${drafting ? ' active' : ''}`} onClick={p.onNewChat}>
            <PlusIcon />
            <span className="item-text">New chat</span>
            <kbd>{mod()}N</kbd>
          </button>
          <button type="button" className="item side-search-open" onClick={p.onSearch}>
            <SearchIcon />
            <span className="item-text">Search</span>
            <kbd>{mod()}K</kbd>
          </button>
        </>
      ) : (
        <>
          <button type="button" className="item new-chat new-terminal" disabled={Boolean(p.coreMissing)} onClick={() => void p.onNewTerm(undefined)}>
            <PlusIcon />
            <span className="item-text">New terminal</span>
          </button>
          <button type="button" className="item new-workspace" disabled={Boolean(p.coreMissing)} onClick={() => setAsking(asking === '' ? null : '')}>
            <FolderPlusIcon />
            <span className="item-text">New space</span>
          </button>
        </>
      )}
      <div className="side-scroll">
        {p.activity === 'extensions' ? (
          <section className="group">
            <h2 className="group-head">
              <span className="group-label">Installed</span>
            </h2>
            <ul>
              {p.extensions.map((e) => (
                <li key={e.id}>
                  <button type="button" className={`item ext-item${p.shownExt === e.id ? ' active' : ''}`} onClick={() => p.onOpenExt(e.id)}>
                    <ProviderLogo id={e.id} mark={e.mark} />
                    <span className="item-text">{e.name}</span>
                    {e.update ? <span className="item-note">update</span> : !e.status.configured ? <span className="item-note">{e.auth.type === 'none' ? 'not ready' : 'set up'}</span> : e.local ? <span className="item-note">folder</span> : null}
                  </button>
                </li>
              ))}
              {p.extensions.length === 0 ? <li className="side-note">No AI models yet. Pick some from the catalog.</li> : null}
            </ul>
          </section>
        ) : p.activity === 'terminal' ? (
          p.coreMissing ? (
            <CoreSetupNote absent={p.coreMissing} setup={p.coreSetup} onInstall={p.onInstallCore} />
          ) : (
            <TerminalList
              groups={p.groups}
              shownTerm={p.shownTerm}
              asking={asking}
              onAsk={setAsking}
              onNewTerm={p.onNewTerm}
              onPickFolder={p.onPickFolder}
              onOpenTerm={p.onOpenTerm}
              onOpenSpace={p.onOpenSpace}
              onMarkUnread={p.onMarkUnread}
              onOpenFiles={p.onOpenFiles}
            />
          )
        ) : (
          <section className="group">
            <h2 className="group-head">
              <span className="group-label">Recents</span>
            </h2>
            <ul>
              {p.chats.map((c) => (
                <li key={c.id} onMouseLeave={() => deleting === c.id && setDeleting(null)}>
                  <button type="button" className={`item chat-item${p.currentChatId === c.id ? ' active' : ''}`} onClick={() => p.onOpenChat(c.id)}>
                    <span className="item-text">{c.title}</span>
                    {p.busyChats.has(c.id) ? <span className="dot state-working" title="Writing a reply" /> : null}
                  </button>
                  <button
                    type="button"
                    className={`item-delete${deleting === c.id ? ' sure' : ''}`}
                    onClick={() => {
                      if (deleting === c.id) {
                        setDeleting(null);
                        p.onDeleteChat(c.id);
                      } else setDeleting(c.id);
                    }}
                    title="Delete chat"
                    aria-label="Delete chat"
                  >
                    {deleting === c.id ? 'Delete?' : <CloseIcon size={13} />}
                  </button>
                </li>
              ))}
              {p.chats.length === 0 ? <li className="side-note">Your chats will be here.</li> : null}
            </ul>
          </section>
        )}
      </div>
      <div className="side-foot">
        <div className="theme-row">
          <MoonIcon />
          <span id="dark-mode-label">Dark Mode</span>
          <button type="button" role="switch" aria-checked={dark} aria-labelledby="dark-mode-label" className="switch" onClick={() => p.onTheme(dark ? 'light' : 'dark')} />
        </div>
      </div>
    </aside>
  );
}
