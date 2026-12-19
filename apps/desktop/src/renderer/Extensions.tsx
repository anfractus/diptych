import { ProviderLogo } from './ProviderLogo.js';
// The Extensions section: the catalog to browse, and a page for each extension,
// installed or not. Every AI model comes to Diptych as an extension.
import { useCallback, useState } from 'react';
import type { Billing, Catalog, CatalogEntry, DownloadState, ExtensionAuth, ExtensionInfo } from '@diptych/protocol/types.js';
import type { Tone } from '../shared/api.js';
import { api } from './api.js';
import { Card } from './cards.js';
import { ExtensionsIcon, FolderIcon, GridIcon, InfoIcon, RefreshIcon, SearchIcon, ToneIcon, VerifiedIcon } from './icons.js';
import { ModelLibrary } from './ModelLibrary.js';
import { CheckAgain, setupNote } from './ModelMenu.js';
import { Bar } from './titlebar.js';

/** The catalog as last read, and whether it is being read. */
export interface CatalogState {
  catalog: Catalog | null;
  loading: boolean;
  error?: string;
}

/** Reads the catalog from the service when asked; it keeps a copy for an hour. */
export function useCatalog(): [CatalogState, (refresh?: boolean) => void] {
  const [state, setState] = useState<CatalogState>({ catalog: null, loading: false });
  const load = useCallback((refresh = false) => {
    setState((s) => ({ ...s, loading: true, error: undefined }));
    api.chat.call('extensions.catalog', refresh ? { refresh: true } : {}).then(
      (catalog) => setState({ catalog, loading: false }),
      (err: Error) => setState((s) => ({ ...s, loading: false, error: err.message })),
    );
  }, []);
  return [state, load];
}

/** What is being done to an extension right now. */
export interface ExtBusy {
  id: string;
  what: 'install' | 'remove';
}

/** One extension as the section shows it: installed, in the catalog, or both. */
interface Item {
  id: string;
  name: string;
  publisher: string;
  description: string;
  mark: string;
  billing: Billing;
  auth: ExtensionAuth['type'];
  /** Reviewed and listed by its publisher's name; never one added from a folder. */
  verified: boolean;
  installed?: ExtensionInfo;
  entry?: CatalogEntry;
}

function itemsOf(extensions: ExtensionInfo[], catalog: Catalog | null): Item[] {
  const entries = catalog?.entries ?? [];
  const items: Item[] = extensions.map((e) => {
    const entry = entries.find((c) => c.id === e.id);
    return { id: e.id, name: e.name, publisher: e.publisher, description: e.description, mark: e.mark, billing: e.billing, auth: e.auth.type, verified: !e.local && (entry?.verified ?? false), installed: e, entry };
  });
  for (const c of entries) if (!extensions.some((e) => e.id === c.id)) items.push({ ...c, entry: c });
  return items;
}

const BILLING: Record<Billing, string> = { api: 'Pay as you go', plan: 'Your subscription', local: 'On this computer' };
const AUTH: Record<ExtensionAuth['type'], string> = { apiKey: 'API key', signin: 'Sign-in', none: 'Nothing to set up' };

interface Props {
  /** The extension whose page is open; null for the catalog. */
  id: string | null;
  extensions: ExtensionInfo[];
  catalog: CatalogState;
  busy: ExtBusy | null;
  onOpen: (id: string | null) => void;
  onReload: () => void;
  onInstall: (entry: CatalogEntry) => void;
  onRemove: (ext: ExtensionInfo) => void;
  onAddFolder: () => void;
  /** Starts a chat on one of its models. */
  onChat: (ext: ExtensionInfo) => void;
  downloads: DownloadState[];
  libraryTick: number;
  onNotice: (text: string, tone: Tone) => void;
  onDownloads: (id: string, list: DownloadState[]) => void;
  onChatModel: (ext: ExtensionInfo, model: string) => void;
}

function Verified() {
  return (
    <span className="ext-verified" title="Its publisher's identity has been confirmed">
      <VerifiedIcon size={13} />
      Verified
    </span>
  );
}

/** The main thing to do with an extension, and whether it is being done. */
function MainAction({ item, busy, onInstall, onChat, small }: { item: Item; busy: ExtBusy | null; onInstall: (e: CatalogEntry) => void; onChat: (e: ExtensionInfo) => void; small?: boolean }) {
  const ext = item.installed;
  const size = small ? ' small' : '';
  if (busy?.id === item.id) {
    return (
      <button type="button" className={`secondary${size}`} disabled>
        {busy.what === 'remove' ? 'Removing…' : ext ? 'Updating…' : 'Installing…'}
      </button>
    );
  }
  if (!ext) {
    if (item.entry?.unsupported) {
      return (
        <button type="button" className={`secondary${size}`} disabled title={item.entry.unsupported === 'newer' ? 'It needs a newer version of Diptych.' : 'It was made for an older version of Diptych.'}>
          Not for this version
        </button>
      );
    }
    return (
      <button type="button" className={`primary${size}`} disabled={Boolean(busy)} onClick={() => item.entry && onInstall(item.entry)}>
        Install
      </button>
    );
  }
  if (ext.update && item.entry) {
    return (
      <button type="button" className={`primary${size}`} disabled={Boolean(busy)} onClick={() => item.entry && onInstall(item.entry)}>
        Update to {ext.update}
      </button>
    );
  }
  if (!ext.status.configured && ext.auth.type !== 'none') {
    return (
      <button type="button" className={`primary${size}`} onClick={() => api.openSettings('accounts')}>
        Set up
      </button>
    );
  }
  if (!ext.status.configured) {
    return (
      <button type="button" className={`secondary${size}`} disabled title={ext.status.detail}>
        Not ready
      </button>
    );
  }
  return (
    <button type="button" className={`secondary${size}`} onClick={() => onChat(ext)}>
      New chat
    </button>
  );
}

function ExtCard({ item, busy, onOpen, onInstall, onChat }: { item: Item; busy: ExtBusy | null; onOpen: (id: string) => void; onInstall: (e: CatalogEntry) => void; onChat: (e: ExtensionInfo) => void }) {
  return (
    <article className="ext-card" aria-label={item.name} onClick={() => onOpen(item.id)}>
      <header className="ext-card-head">
        <ProviderLogo className="provider-mark" id={item.id} mark={item.mark} />
        <div className="ext-card-title">
          <h4>
            <button type="button" className="ext-name" onClick={() => onOpen(item.id)}>
              {item.name}
            </button>
          </h4>
          <p className="ext-by">
            <span className="ext-publisher">{item.publisher}</span>
            {item.verified ? <Verified /> : null}
          </p>
        </div>
        {item.installed ? <span className={`pill${item.installed.status.configured ? ' on' : ''}`}>{item.installed.update ? 'Update' : item.installed.status.configured ? 'Ready' : 'Installed'}</span> : null}
      </header>
      <p className="ext-desc">{item.description || item.id}</p>
      <footer className="ext-card-foot" onClick={(e) => e.stopPropagation()}>
        <span className="ext-tags">
          <span className="pill">{BILLING[item.billing]}</span>
          <span className="pill">{AUTH[item.auth]}</span>
        </span>
        <MainAction item={item} busy={busy} onInstall={onInstall} onChat={onChat} small />
      </footer>
    </article>
  );
}

function Browse(p: Props & { items: Item[] }) {
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const shown = q ? p.items.filter((i) => [i.name, i.publisher, i.description, i.id].some((s) => s.toLowerCase().includes(q))) : p.items;
  const installed = shown.filter((i) => i.installed);
  const rest = shown.filter((i) => !i.installed);
  const { catalog, loading, error } = p.catalog;
  const grid = (list: Item[]) => (
    <div className="ext-grid">
      {list.map((i) => (
        <ExtCard key={i.id} item={i} busy={p.busy} onOpen={p.onOpen} onInstall={p.onInstall} onChat={p.onChat} />
      ))}
    </div>
  );
  return (
    <>
      <header className="home-head">
        <h2>Extensions</h2>
        <p>Diptych comes without any AI. Add the models you want: each runs on its own and can read nothing but its own folder.</p>
      </header>
      <label className="ext-search">
        <SearchIcon size={15} />
        <input type="search" placeholder="Search extensions" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search extensions" />
      </label>
      {installed.length ? (
        <section aria-label="Installed">
          <h3 className="ext-section">Installed</h3>
          {grid(installed)}
        </section>
      ) : null}
      <section aria-label="In the catalog">
        <h3 className="ext-section">{installed.length ? 'More in the catalog' : 'In the catalog'}</h3>
        {error ? (
          <div className="ext-problem" role="alert">
            <ToneIcon tone="error" />
            <span>{error}</span>
            <button type="button" className="secondary small" onClick={p.onReload}>
              Try again
            </button>
          </div>
        ) : null}
        {rest.length ? grid(rest) : null}
        {error ? null : loading && !catalog ? (
          <p className="home-none">Reading the catalog…</p>
        ) : !rest.length ? (
          <p className="home-none">{q ? 'Nothing matches your search.' : !catalog ? '' : catalog.entries.length ? 'You have everything the catalog lists.' : 'Nothing is in the catalog yet.'}</p>
        ) : null}
      </section>
    </>
  );
}

function Page(p: Props & { item: Item }) {
  const { item } = p;
  const ext = item.installed;
  const [removing, setRemoving] = useState(false);
  const busyHere = p.busy?.id === item.id;
  return (
    <>
      <header className="ext-hero">
        <ProviderLogo className="provider-mark big" id={item.id} mark={item.mark} />
        <div className="ext-hero-text">
          <h2>{item.name}</h2>
          <p className="ext-by">
            <span className="ext-publisher">{item.publisher}</span>
            {item.verified ? <Verified /> : null}
            <span className="ext-version">{ext ? ext.version : item.entry?.version}</span>
          </p>
        </div>
        <div className="ext-hero-actions">
          <MainAction item={item} busy={p.busy} onInstall={p.onInstall} onChat={p.onChat} />
          {ext && !busyHere ? (
            removing ? (
              <button
                type="button"
                className="danger"
                onMouseLeave={() => setRemoving(false)}
                onClick={() => {
                  setRemoving(false);
                  p.onRemove(ext);
                }}
              >
                Remove it?
              </button>
            ) : (
              <button type="button" className="secondary" disabled={Boolean(p.busy)} onClick={() => setRemoving(true)}>
                Remove
              </button>
            )
          ) : null}
        </div>
      </header>
      {ext?.local ? (
        <p className="ext-note warn">
          <ToneIcon tone="warn" />
          Added from a folder. Nobody has reviewed it: keep it only if you trust where it came from.
        </p>
      ) : null}
      {!ext && item.entry?.unsupported ? (
        <p className="ext-note warn">
          <ToneIcon tone="warn" />
          {item.entry.unsupported === 'newer' ? `${item.name} needs a newer version of Diptych. Update Diptych to install it.` : `${item.name} was made for an older version of Diptych.`}
        </p>
      ) : null}
      {ext && !ext.status.configured ? (
        <p className="ext-note">
          <ToneIcon tone="info" />
          <span>{setupNote(ext)}</span>
          {ext.auth.type === 'none' ? <CheckAgain ext={ext} onNotice={p.onNotice} /> : null}
        </p>
      ) : null}
      {ext?.status.configured && ext.status.account ? (
        <p className="ext-note">
          <ToneIcon tone="ok" />
          {`Connected as ${ext.status.account}.${ext.status.detail ? ` ${ext.status.detail}` : ''}`}
        </p>
      ) : null}
      {ext?.downloads ? (
        <ModelLibrary ext={ext} downloads={p.downloads} tick={p.libraryTick} onNotice={p.onNotice} onDownloads={p.onDownloads} onChat={(model) => p.onChatModel(ext, model)} />
      ) : null}
      <div className="ov-grid two">
        <Card icon={<InfoIcon />} title="About">
          <p className="ext-about">{item.description || 'No description.'}</p>
          {item.entry?.homepage ? (
            <p className="ext-about">
              <button type="button" className="text-link" onClick={() => item.entry?.homepage && api.openLink(item.entry.homepage)}>
                Read more on its homepage
              </button>
            </p>
          ) : null}
        </Card>
        <Card icon={<GridIcon />} title="Details">
          <dl className="ext-facts">
            <dt>Identifier</dt>
            <dd>{item.id}</dd>
            <dt>Version</dt>
            <dd>{ext ? (ext.update ? `${ext.version}, ${ext.update} is out` : ext.version) : item.entry?.version}</dd>
            <dt>Publisher</dt>
            <dd>{item.publisher}</dd>
            <dt>License</dt>
            <dd>{ext?.license ?? item.entry?.license}</dd>
            <dt>Connects with</dt>
            <dd>{AUTH[item.auth]}</dd>
            <dt>Billing</dt>
            <dd>{BILLING[item.billing]}</dd>
            <dt>Source</dt>
            <dd>{ext ? (ext.local ? 'A folder on this computer' : 'The catalog') : 'The catalog'}</dd>
          </dl>
        </Card>
      </div>
    </>
  );
}

export function ExtensionsView(p: Props) {
  const items = itemsOf(p.extensions, p.catalog.catalog);
  const item = p.id ? items.find((i) => i.id === p.id) : undefined;
  return (
    <main className="view extensions">
      <Bar>
        <div className="crumbs">
          <ExtensionsIcon className="crumb-icon" />
          {item ? (
            <button type="button" className="crumb crumb-link" onClick={() => p.onOpen(null)}>
              Extensions
            </button>
          ) : (
            <span className="crumb">Extensions</span>
          )}
          <span className="slash">/</span>
          <h1 className="title">{item ? item.name : 'Browse'}</h1>
        </div>
        <div className="bar-right">
          <button type="button" className="secondary" onClick={p.onAddFolder} title="Add an extension from a folder on this computer. Those are not reviewed.">
            <FolderIcon />
            Add from folder
          </button>
          <button type="button" className="icon-btn" onClick={p.onReload} disabled={p.catalog.loading} title="Read the catalog again" aria-label="Read the catalog again">
            <RefreshIcon />
          </button>
        </div>
      </Bar>
      <div className="home-scroll">
        <div className="home-content">{item ? <Page key={item.id} {...p} item={item} /> : <Browse {...p} items={items} />}</div>
      </div>
    </main>
  );
}

