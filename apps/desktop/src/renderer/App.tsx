// The window: what is on screen, kept in step with the chat service and
// diptych-core through the main process.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Preview } from '@diptych/client/files/browser.js';
import type { DiffView } from '@diptych/client/files/changes.js';
import type { Term, TermRef } from '@diptych/client/terminal/link.js';
import { closePane, focusedPane, leaves, MAX_PANES, paneOf, place as placeTerm, prune, resizeSplit, sameRef, split, type SplitWay } from '@diptych/client/terminal/panes.js';
import { folderKey, HOME_WORKSPACE, workspacesOf, type Workspace } from '@diptych/client/terminal/workspaces.js';
import type { AttachmentInput, CatalogEntry, Chat, ChatSummary, DownloadState, ExtensionInfo, Settings } from '@diptych/protocol/types.js';
import type { CoreAbsent, FilesAction, FilesKind, FilesMarks, FilesState, SettingsShown, TermGroup, Tone } from '../shared/api.js';
import { api } from './api.js';
import { ActivityBar, type Activity } from './ActivityBar.js';
import { ChangesPane } from './ChangesPane.js';
import { ChatView } from './ChatView.js';
import { ExtensionsView, useCatalog, type ExtBusy } from './Extensions.js';
import { FilesPane } from './FilesPane.js';
import { Home, NoTerminal } from './Home.js';
import { BackIcon, ExtensionsIcon, ForwardIcon, GearIcon, HomeIcon, Logo, MoonIcon, PanelIcon, PlusIcon, TerminalIcon, ToneIcon } from './icons.js';
import { applyDelta, draftChat, withChat } from './chats.js';
import { SearchPalette } from './SearchPalette.js';
import { loadLayouts, saveLayouts, spaceId, withLayout } from './layouts.js';
import { doneSince, loadSeen, loadUnread, saveSeen, saveUnread, unreadAfter, withSeen, withUnread, type Unread } from './seen.js';
import { mod, Sidebar, type CoreSetup } from './Sidebar.js';
import { termKey } from './TerminalList.js';
import { TerminalView } from './TerminalView.js';
import { BarSlot } from './titlebar.js';
import { useSidebarHidden, useTheme } from './theme.js';
import { UsageBar, useUsage } from './UsageBar.js';

/** A section's page; the terminal section's shows the terminal open in it, if one is. */
type MainView = { kind: 'home' } | { kind: 'chat' } | { kind: 'terminal'; ref: TermRef | null } | { kind: 'extensions'; id: string | null };
/** The file view goes back to where it was opened from. It belongs to the terminal section. */
type View = MainView | { kind: 'files'; back: MainView };

const activityOf = (v: View): Activity => (v.kind === 'files' ? 'terminal' : v.kind);

/** A place back and forward go to: a view, and for a chat which one. The file view is not one. */
interface Place {
  view: MainView;
  chatId: string | null;
}
const placeKey = (p: Place): string => (p.view.kind === 'chat' ? `chat:${p.chatId}` : JSON.stringify(p.view));
/** How many places back are kept. */
const HISTORY = 50;
/** The file view, with the last preview or diff kept, since those are sent only when they change. */
interface FilesShown {
  state: FilesState;
  preview: Preview | null;
  diff: DiffView | null;
  /** The tree's git marks, also sent only when they change. */
  marks: FilesMarks | null;
}

function mergeFiles(prev: FilesShown | null, s: FilesState): FilesShown {
  const same = prev?.state.kind === s.kind && prev.state.id === s.id;
  if (s.kind === 'tree') {
    return {
      state: s,
      preview: s.previewChanged ? s.preview : same ? (prev?.preview ?? null) : null,
      diff: null,
      marks: s.marksChanged ? s.marks : same ? (prev?.marks ?? null) : null,
    };
  }
  return { state: s, preview: null, diff: s.diffChanged ? s.diff : same ? (prev?.diff ?? null) : null, marks: null };
}
type Boot = { kind: 'starting' } | { kind: 'ready' } | { kind: 'failed'; message: string };
interface Notice {
  id: number;
  text: string;
  tone: Tone;
}
interface Stream {
  chatId: string;
  index: number;
  seq: number;
}

/** The terminal's size before it is drawn, for starting a program. */
const START_SIZE = { cols: 120, rows: 32 };
/** A terminal just started may not be listed yet: its pane stays this long before it counts as gone. */
const FRESH_MS = 15000;

interface SpaceList {
  group: TermGroup;
  workspaces: Workspace<Term>[];
}

export function App() {
  const [boot, setBoot] = useState<Boot>({ kind: 'starting' });
  // The views put their bars in the window's top row.
  const [barSlot, setBarSlot] = useState<HTMLDivElement | null>(null);
  const [theme, setTheme] = useTheme();
  const [sideHidden, setSideHidden] = useSidebarHidden();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [extensions, setExtensions] = useState<ExtensionInfo[]>([]);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [busyChats, setBusyChats] = useState<Set<string>>(new Set());
  const [current, setCurrent] = useState<Chat>(draftChat);
  const [streamingIndex, setStreamingIndex] = useState<number | undefined>(undefined);
  const [connected, setConnected] = useState(true);
  const usage = useUsage(chats, connected && boot.kind === 'ready');
  const [groups, setGroups] = useState<TermGroup[]>([]);
  // A finished program stays done until its terminal has been on screen; the lists show `listed`.
  const [seen, setSeen] = useState(loadSeen);
  // An idle agent marked unread shows as done again, until the user looks at it.
  const [unread, setUnread] = useState<Unread>(loadUnread);
  const listed = useMemo(() => withUnread(withSeen(groups, seen), unread), [groups, seen, unread]);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  useEffect(() => saveSeen(seen, groupsRef.current), [seen]);
  useEffect(() => saveUnread(unread, groupsRef.current), [unread]);
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const on = () => setFocused(true);
    const off = () => setFocused(false);
    window.addEventListener('focus', on);
    window.addEventListener('blur', off);
    return () => {
      window.removeEventListener('focus', on);
      window.removeEventListener('blur', off);
    };
  }, []);
  const [coreMissing, setCoreMissing] = useState<CoreAbsent | null>(null);
  const [coreSetup, setCoreSetup] = useState<CoreSetup>({ busy: false });
  const coreMissingRef = useRef(coreMissing);
  coreMissingRef.current = coreMissing;
  const [view, setView] = useState<View>({ kind: 'home' });
  // Each space's panes, and the terminals started from here that may not be listed yet.
  const [layouts, setLayouts] = useState(loadLayouts);
  useEffect(() => saveLayouts(layouts), [layouts]);
  const fresh = useRef(new Map<string, number>());
  const spacesRef = useRef<SpaceList[]>([]);
  // The terminal last shown, for coming back to the terminal section; the same for an extension's page.
  const lastTerm = useRef<TermRef | null>(null);
  const lastExt = useRef<string | null>(null);
  const [catalog, loadCatalog] = useCatalog();
  const [downloads, setDownloads] = useState<DownloadState[]>([]);
  const [libraryTick, setLibraryTick] = useState(0);
  const onDownloads = useCallback((id: string, list: DownloadState[]) => {
    setDownloads((all) => [...all.filter((d) => d.extension !== id), ...list]);
  }, []);
  const [extBusy, setExtBusy] = useState<ExtBusy | null>(null);
  const [files, setFiles] = useState<FilesShown | null>(null);
  const [notices, setNotices] = useState<Notice[]>([]);
  // Where the settings sit over this page, while they are open.
  const [settingsAt, setSettingsAt] = useState<SettingsShown | null>(null);
  useEffect(() => api.onSettings(setSettingsAt), []);
  const currentIdRef = useRef(current.id);
  const streamRef = useRef<Stream | null>(null);
  const noticeId = useRef(0);

  const notify = useCallback((text: string, tone: Tone = 'info') => {
    const id = ++noticeId.current;
    setNotices((list) => [...list.slice(-3), { id, text, tone }]);
    setTimeout(() => setNotices((list) => list.filter((n) => n.id !== id)), tone === 'error' ? 10000 : 6000);
  }, []);

  /** Whether diptych-core is there; once it is, its terminals are shown. */
  const checkCore = useCallback(async () => {
    const why = await api.terminals.missing().catch(() => coreMissingRef.current);
    setCoreMissing(why);
    if (why) return;
    // The window may have been opened again: start from what is known, then look again.
    void api.terminals.list().then(setGroups, () => undefined);
    api.terminals.refresh();
  }, []);

  const installCore = useCallback(async () => {
    setCoreSetup({ busy: true });
    try {
      const said = await api.terminals.installCore();
      setCoreSetup({ busy: false });
      notify(said, 'ok');
      await checkCore();
    } catch (err) {
      setCoreSetup({ busy: false, error: (err as Error).message });
    }
  }, [checkCore, notify]);

  /** Puts a chat on screen, with the position of its reply if one is being written. */
  const showChat = useCallback((chat: Chat, streaming?: { index: number; seq: number }) => {
    currentIdRef.current = chat.id;
    streamRef.current = streaming ? { chatId: chat.id, index: streaming.index, seq: streaming.seq } : null;
    setStreamingIndex(streaming?.index);
    setCurrent(chat);
    setView({ kind: 'chat' });
  }, []);

  /** Loads the chat again from the service, for when an update was missed. */
  const resync = useCallback(
    (id: string) => {
      api.chat.call('chat.get', { id }).then(
        (snap) => {
          if (currentIdRef.current === id) showChat(snap.chat, snap.streaming);
        },
        () => undefined,
      );
    },
    [showChat],
  );

  const load = useCallback(async () => {
    setBoot({ kind: 'starting' });
    try {
      const st = await api.chat.call('state.get', {});
      setSettings(st.settings);
      setExtensions(st.extensions);
      setChats(st.chats);
      setBusyChats(new Set(st.streaming));
      setBoot({ kind: 'ready' });
      if (st.warnings.length) notify(st.warnings.join(' '), 'error');
    } catch (err) {
      setBoot({ kind: 'failed', message: (err as Error).message });
    }
  }, [notify]);

  // ---------- Chat service ----------
  useEffect(() => {
    void load();
    const offs = [
      api.chat.onEvent((e) => {
        if (e.event === 'chat.updated') {
          const { chat, streaming } = e.params;
          setChats((list) => withChat(list, chat));
          setBusyChats((set) => {
            if (Boolean(streaming) === set.has(chat.id)) return set;
            const next = new Set(set);
            if (streaming) next.add(chat.id);
            else next.delete(chat.id);
            return next;
          });
          if (chat.id !== currentIdRef.current) return;
          streamRef.current = streaming ? { chatId: chat.id, index: streaming.index, seq: streaming.seq } : null;
          setStreamingIndex(streaming?.index);
          setCurrent(chat);
        } else if (e.event === 'chat.delta') {
          const d = e.params;
          const s = streamRef.current;
          if (!s || s.chatId !== d.chatId || d.seq <= s.seq) return;
          if (d.seq !== s.seq + 1) return resync(d.chatId);
          s.seq = d.seq;
          setCurrent((c) => (c.id === d.chatId ? applyDelta(c, d) : c));
        } else if (e.event === 'chat.deleted') {
          const { id } = e.params;
          setChats((list) => list.filter((c) => c.id !== id));
          if (id === currentIdRef.current) {
            const fresh = draftChat();
            currentIdRef.current = fresh.id;
            streamRef.current = null;
            setStreamingIndex(undefined);
            setCurrent(fresh);
          }
        } else if (e.event === 'settings.updated') setSettings(e.params.settings);
        else if (e.event === 'extensions.updated') setExtensions(e.params.extensions);
        else if (e.event === 'extensions.progress') {
          const d = e.params;
          setDownloads((all) => {
            const rest = all.filter((old) => old.extension !== d.extension || old.model !== d.model);
            return d.state === 'downloading' ? [...rest, d] : rest;
          });
          if (d.state !== 'downloading') setLibraryTick((t) => t + 1);
          if (d.state === 'done') notify(`Downloaded ${d.model}.`, 'ok');
          if (d.state === 'failed') notify(d.message || `Could not download ${d.model}.`, 'error');
        } else if (e.event === 'warning') notify(e.params.message, 'error');
      }),
      api.chat.onStatus((status) => {
        if (status === 'lost') {
          setConnected(false);
          notify('Lost the connection to the Diptych service. Reconnecting…', 'error');
          return;
        }
        setConnected(true);
        setDownloads([]);
        setLibraryTick((t) => t + 1);
        api.chat.call('state.get', {}).then((st) => {
          setSettings(st.settings);
          setExtensions(st.extensions);
          setChats(st.chats);
          setBusyChats(new Set(st.streaming));
          notify(st.warnings.length ? st.warnings.join(' ') : 'Reconnected to the Diptych service.', st.warnings.length ? 'error' : 'ok');
          const id = currentIdRef.current;
          if (st.chats.some((c) => c.id === id)) resync(id);
          else {
            streamRef.current = null;
            setStreamingIndex(undefined);
          }
        }, () => undefined);
      }),
      api.onNotice((n) => notify(n.text, n.tone)),
    ];
    return () => offs.forEach((off) => off());
  }, [load, notify, resync]);

  // ---------- Terminals ----------
  useEffect(() => {
    const offs = [
      api.terminals.onList(setGroups),
      api.terminals.onShow((ref) => setView({ kind: 'terminal', ref })),
      // Every state comes this way, a newly opened view's too, in the order it was sent.
      api.files.onState((s) => {
        if (!s) {
          setFiles(null);
          setView((v) => (v.kind === 'files' ? v.back : v));
          return;
        }
        setFiles((prev) => mergeFiles(prev, s));
      }),
      api.terminals.onInstall((p) => setCoreSetup((s) => (s.busy ? { ...s, progress: p } : s))),
    ];
    void checkCore();
    const onFocus = () => {
      // diptych-core may have been installed elsewhere in the meantime.
      if (coreMissingRef.current) void checkCore();
      else api.terminals.refresh();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      offs.forEach((off) => off());
      window.removeEventListener('focus', onFocus);
    };
  }, [checkCore]);

  const newChat = useCallback(() => {
    const fresh = draftChat();
    showChat(fresh);
  }, [showChat]);

  const openChat = useCallback(
    (id: string) => {
      if (id === currentIdRef.current) {
        setView({ kind: 'chat' });
        return;
      }
      api.chat.call('chat.get', { id }).then(
        (snap) => showChat(snap.chat, snap.streaming),
        (err: Error) => notify(err.message, 'error'),
      );
    },
    [notify, showChat],
  );

  const deleteChat = useCallback(
    (id: string) => {
      api.chat.call('chat.delete', { id }).catch((err: Error) => notify(err.message, 'error'));
    },
    [notify],
  );

  const send = useCallback(
    async (text: string, attachments?: AttachmentInput[]): Promise<boolean> => {
      try {
        await api.chat.call('chat.send', attachments?.length ? { chatId: current.id, text, attachments } : { chatId: current.id, text });
        return true;
      } catch (err) {
        notify((err as Error).message, 'error');
        return false;
      }
    },
    [current.id, notify],
  );

  const stop = useCallback(() => {
    api.chat.call('chat.stop', { chatId: current.id }).catch(() => undefined);
  }, [current.id]);

  /** A terminal in `folder`, or the home folder, put on screen; whether it started. */
  const newTerm = useCallback(
    async (machine: string | undefined, folder?: string): Promise<boolean> => {
      try {
        const ref = await api.terminals.create(machine, START_SIZE.cols, START_SIZE.rows, folder);
        fresh.current.set(termKey(ref), Date.now());
        // In a space split in panes, it takes the place of the terminal in the pane with the keys.
        const g = spacesRef.current.find((x) => x.group.machine === machine);
        const key = folder === undefined ? HOME_WORKSPACE : folderKey(folder);
        const w = g?.workspaces.find((x) => x.key === key);
        if (w) {
          const id = spaceId(machine, w.key);
          setLayouts((all) => {
            const l = all.get(id);
            return l ? withLayout(all, id, placeTerm(l, ref)) : all;
          });
        }
        setView({ kind: 'terminal', ref });
        return true;
      } catch (err) {
        notify((err as Error).message, 'error');
        return false;
      }
    },
    [notify],
  );
  /** A folder chosen in the system's dialog, and a terminal there; whether one started. */
  const pickFolder = useCallback(async (): Promise<boolean> => {
    try {
      const ref = await api.terminals.pickFolder(START_SIZE.cols, START_SIZE.rows);
      if (ref) setView({ kind: 'terminal', ref });
      return Boolean(ref);
    } catch (err) {
      notify((err as Error).message, 'error');
      return false;
    }
  }, [notify]);

  // ---------- Extensions ----------
  const showExtensions = useCallback((id: string | null = null) => setView({ kind: 'extensions', id }), []);
  useEffect(() => api.onShowExtensions(() => showExtensions(null)), [showExtensions]);

  // Local programs can be started or stopped while the window is away.
  const checked = useRef(new Map<string, number>());
  const checkExtension = useCallback((id: string) => {
    checked.current.set(id, Date.now());
    return api.chat.call('extensions.check', { id });
  }, []);
  useEffect(() => {
    const check = () => {
      for (const ext of extensions) {
        if (ext.auth.type !== 'none' || Date.now() - (checked.current.get(ext.id) ?? 0) < 15000) continue;
        void checkExtension(ext.id).catch(() => undefined);
      }
    };
    for (const id of checked.current.keys()) if (!extensions.some((e) => e.id === id)) checked.current.delete(id);
    check();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, [extensions, checkExtension]);

  /** Chats go to an extension's first model. */
  const chooseFirstModel = useCallback(async (ext: ExtensionInfo): Promise<boolean> => {
    const models = await api.chat.call('models.list', { extension: ext.id });
    if (!models[0]) return false;
    await api.chat.call('settings.set', { patch: { provider: ext.id, model: models[0].id } });
    return true;
  }, []);

  const chatWithModel = async (ext: ExtensionInfo, model: string) => {
    try {
      await api.chat.call('settings.set', { patch: { provider: ext.id, model } });
      newChat();
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const chatWith = useCallback(
    async (ext: ExtensionInfo) => {
      try {
        if ((settings?.provider !== ext.id || !settings.model) && !(await chooseFirstModel(ext))) {
          if (ext.downloads) showExtensions(ext.id);
          return notify(ext.downloads ? 'Download a model to start chatting.' : `${ext.name} has no models to chat with yet.`, 'info');
        }
        newChat();
      } catch (err) {
        notify((err as Error).message, 'error');
      }
    },
    [newChat, notify, settings?.provider, settings?.model, chooseFirstModel, showExtensions],
  );

  const installExtension = useCallback(
    async (entry: CatalogEntry) => {
      const had = extensions.some((e) => e.id === entry.id);
      setExtBusy({ id: entry.id, what: 'install' });
      try {
        let list = await api.chat.call('extensions.install', { id: entry.id });
        if (list.find((e) => e.id === entry.id)?.auth.type === 'none') list = await checkExtension(entry.id);
        setExtensions(list);
        const ext = list.find((e) => e.id === entry.id);
        if (!ext) return;
        if (ext.downloads && (!ext.status.configured || !(await api.chat.call('models.list', { extension: ext.id })).length)) {
          showExtensions(ext.id);
          if (!settings?.model && !settings?.provider) await api.chat.call('settings.set', { patch: { provider: ext.id, model: '' } });
          return notify(ext.status.detail ?? 'Download a model to start chatting.', 'info');
        }
        if (had) notify(`${ext.name} is up to date, at ${ext.version}.`, 'ok');
        else if (ext.status.configured) {
          // With nothing else ready, chats start on it right away.
          if (!settings?.model || !list.find((e) => e.id === settings.provider)?.status.configured) await chooseFirstModel(ext).catch(() => false);
          notify(`Installed ${ext.name}. You can start chatting.`, 'ok');
        } else if (ext.auth.type === 'apiKey') notify(`Installed ${ext.name}. Add your API key to start: Set up opens Settings.`, 'ok');
        else if (ext.auth.type === 'signin') notify(`Installed ${ext.name}. Sign in to start: Set up opens Settings.`, 'ok');
        else notify(`Installed ${ext.name}.${ext.status.detail ? ` ${ext.status.detail}` : ''}`, 'ok');
      } catch (err) {
        notify((err as Error).message, 'error');
      } finally {
        setExtBusy(null);
      }
    },
    [extensions, notify, settings, chooseFirstModel, showExtensions, checkExtension],
  );

  const removeExtension = useCallback(
    async (ext: ExtensionInfo) => {
      setExtBusy({ id: ext.id, what: 'remove' });
      try {
        const list = await api.chat.call('extensions.remove', { id: ext.id });
        setExtensions(list);
        // Chats move to another extension that is ready.
        const other = settings?.provider === ext.id ? list.find((e) => e.status.configured) : undefined;
        if (other) await chooseFirstModel(other).catch(() => false);
        const kept = ext.auth.type === 'apiKey' ? ' Its key stays saved, for when you add it again.' : ext.auth.type === 'signin' ? ' You stay signed in, for when you add it again.' : '';
        notify(`Removed ${ext.name}.${kept}`, 'ok');
      } catch (err) {
        notify((err as Error).message, 'error');
      } finally {
        setExtBusy(null);
      }
    },
    [notify, settings?.provider, chooseFirstModel],
  );

  const addExtensionFolder = useCallback(async () => {
    try {
      const name = await api.addExtensionFolder();
      if (name) notify(`Added ${name}. Extensions from a folder are not reviewed: keep only those you trust.`, 'ok');
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  }, [notify]);

  // The catalog is read the first time the section is opened; after a failure, only when asked again.
  const catalogAsked = useRef(false);
  const extensionsShown = view.kind === 'extensions';
  useEffect(() => {
    if (!extensionsShown || catalogAsked.current) return;
    catalogAsked.current = true;
    loadCatalog();
  }, [extensionsShown, loadCatalog]);

  /** Go to an agent, space, terminal or chat (SearchPalette): the sidebar's Search and Ctrl+K open it. */
  const [searchOpen, setSearchOpen] = useState(false);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const openTermFromSearch = useCallback((ref: TermRef) => setView({ kind: 'terminal', ref }), []);
  // The search dims the page, the top row too: the window's buttons, which the system draws, dim with it.
  useEffect(() => api.dimWindowButtons(searchOpen), [searchOpen]);

  // Ctrl+N (⌘N on macOS) starts a chat, Ctrl+K searches the chats, Ctrl+, opens the settings.
  // A terminal with the keys keeps them.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = api.platform === 'darwin' ? e.metaKey : e.ctrlKey;
      if (!mod || e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() === 'n') {
        e.preventDefault();
        setSearchOpen(false);
        newChat();
      } else if (e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((open) => !open);
      } else if (e.key === ',') {
        e.preventDefault();
        api.openSettings();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [newChat]);

  // Esc closes the settings, should this page have the keys while they are open.
  useEffect(() => {
    if (!settingsAt) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      api.closeSettings();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [settingsAt]);

  // ---------- Files and changes ----------
  const openFiles = useCallback(
    async (kind: FilesKind, machine: string | undefined, where?: string, select?: string) => {
      try {
        const s = await api.files.open(kind, machine, where, select);
        if (s) setView((v) => (v.kind === 'files' ? v : { kind: 'files', back: v }));
      } catch (err) {
        notify((err as Error).message, 'error');
      }
    },
    [notify],
  );
  const closeFiles = useCallback(() => setView((v) => (v.kind === 'files' ? v.back : v)), []);
  const filesAct = useCallback((action: FilesAction) => void api.files.act(action).catch((err: Error) => notify(err.message, 'error')), [notify]);
  const filesSelect = useCallback((path: string) => void api.files.select(path).catch((err: Error) => notify(err.message, 'error')), [notify]);
  const filesToggle = useCallback((path: string) => void api.files.toggle(path).catch((err: Error) => notify(err.message, 'error')), [notify]);
  // Leaving the file view stops it: nothing is watched for a view no one sees.
  const filesShown = view.kind === 'files';
  useEffect(() => {
    if (filesShown) return;
    api.files.close();
    setFiles(null);
  }, [filesShown]);

  /** The terminal with the keys: the one in the focused pane. */
  const shownTerm = view.kind === 'terminal' ? view.ref : null;
  const infoOf = (r: TermRef) => listed.find((g) => g.machine === r.machine)?.terminals.find((t) => t.id === r.id);
  const shownInfo = shownTerm ? infoOf(shownTerm) : undefined;
  if (shownTerm) lastTerm.current = shownTerm;
  // The space of the terminal on screen: its terminals are the tabs above it.
  const spaces = useMemo<SpaceList[]>(() => listed.map((g) => ({ group: g, workspaces: workspacesOf(g.terminals, g.home) })), [listed]);
  spacesRef.current = spaces;
  const shownSpace = shownTerm ? spaces.find((s) => s.group.machine === shownTerm.machine)?.workspaces.find((w) => w.terminals.some((t) => t.id === shownTerm.id)) : undefined;

  // The panes of that space. A terminal just started is not listed yet: its space is the one whose panes have it.
  const shownSpaceId = !shownTerm ? undefined : shownSpace ? spaceId(shownTerm.machine, shownSpace.key) : [...layouts].find(([, l]) => paneOf(l, shownTerm))?.[0];
  const storedLayout = shownSpaceId ? layouts.get(shownSpaceId) : undefined;
  const shownGroup = shownTerm ? groups.find((g) => g.machine === shownTerm.machine) : undefined;
  // Panes whose terminal is gone go; the rest share their room.
  const keptLayout =
    storedLayout && shownTerm && shownGroup?.state === 'ready'
      ? prune(
          storedLayout,
          (r) => sameRef(r, shownTerm) || Date.now() - (fresh.current.get(termKey(r)) ?? -Infinity) < FRESH_MS || shownGroup.terminals.some((t) => t.id === r.id),
        )
      : storedLayout;
  const layout = shownTerm ? placeTerm(keptLayout, shownTerm) : undefined;
  // Kept only while the stored layout is still the one it came from: a split made in the
  // meantime is newer, and the next render works from it.
  useEffect(() => {
    if (shownSpaceId && layout) setLayouts((all) => (all.get(shownSpaceId) === storedLayout ? withLayout(all, shownSpaceId, layout) : all));
  }, [shownSpaceId, layout]);

  // The terminals on screen, in a window that has the user, have been seen: their done is over.
  const seenNow = (focused && layout ? leaves(layout.root) : []).flatMap((l) => {
    const raw = groups.find((g) => g.machine === l.ref.machine)?.terminals.find((t) => t.id === l.ref.id);
    const done = raw ? doneSince(raw) : undefined;
    return done === undefined ? [] : [[termKey(l.ref), done] as const];
  });
  const seenKey = seenNow.map(([k, d]) => `${k}=${d}`).join(' ');
  useEffect(() => {
    if (!seenNow.length) return;
    setSeen((cur) => {
      let next = cur;
      for (const [k, d] of seenNow) {
        if ((next.get(k) ?? -Infinity) >= d) continue;
        if (next === cur) next = new Map(cur);
        next.set(k, d);
      }
      return next;
    });
  }, [seenKey]);

  // A terminal marked unread is read once it is on screen again after being away.
  const shownKeys = focused && layout ? leaves(layout.root).map((l) => termKey(l.ref)) : [];
  const shownKeysText = shownKeys.join(' ');
  const shownKeysRef = useRef(shownKeys);
  shownKeysRef.current = shownKeys;
  useEffect(() => {
    const shown = new Set(shownKeys);
    setUnread((cur) => unreadAfter(cur, shown));
  }, [shownKeysText]);
  const markUnread = (ref: TermRef) => {
    const key = termKey(ref);
    setUnread((cur) => new Map(cur).set(key, { at: Date.now(), away: !shownKeysRef.current.includes(key) }));
  };

  /** A new terminal in the space's folder, in a new pane beside or below one. */
  const splitPane = async (way: SplitWay, paneId: string) => {
    if (!shownTerm || !layout) return;
    if (!shownSpaceId) {
      notify('This terminal is still starting. Split it in a moment.', 'info');
      return;
    }
    if (leaves(layout.root).length >= MAX_PANES) {
      notify(`A space shows at most ${MAX_PANES} terminals at once.`, 'info');
      return;
    }
    const from = shownTerm;
    const id = shownSpaceId;
    try {
      const ref = await api.terminals.create(from.machine, START_SIZE.cols, START_SIZE.rows, shownSpace && shownSpace.key !== HOME_WORKSPACE ? shownSpace.folder : undefined);
      fresh.current.set(termKey(ref), Date.now());
      setLayouts((all) => withLayout(all, id, split(placeTerm(all.get(id), from), paneId, way, ref)));
      setView({ kind: 'terminal', ref });
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };
  /** Takes a pane away; its terminal keeps running, in the tabs. */
  const closePaneIn = (paneId: string) => {
    if (!layout || !shownSpaceId) return;
    const next = closePane(layout, paneId);
    if (!next) return;
    setLayouts((all) => withLayout(all, shownSpaceId, next));
    setView({ kind: 'terminal', ref: focusedPane(next).ref });
  };
  const focusPane = (paneId: string) => {
    const leaf = layout && leaves(layout.root).find((l) => l.id === paneId);
    if (leaf) setView({ kind: 'terminal', ref: leaf.ref });
  };
  const resizePanes = (splitId: string, ratio: number) => {
    if (!shownSpaceId) return;
    setLayouts((all) => {
      const l = all.get(shownSpaceId);
      return l ? withLayout(all, shownSpaceId, resizeSplit(l, splitId, ratio)) : all;
    });
  };
  /** A terminal closed from its pane: the pane goes too, when it was not the only one. */
  const termClosed = (ref: TermRef) => {
    const at = layout ? paneOf(layout, ref) : undefined;
    // A tab not on screen: it leaves the tabs, and the screen stays as it is.
    if (layout && !at) return;
    const next = at && layout && leaves(layout.root).length > 1 ? closePane(layout, at.id) : undefined;
    if (next && shownSpaceId) {
      setLayouts((all) => withLayout(all, shownSpaceId, next));
      setView({ kind: 'terminal', ref: focusedPane(next).ref });
    } else setView({ kind: 'terminal', ref: null });
  };
  // Each space's terminal last on screen, to go back to when the space is opened.
  const lastInSpace = useRef(new Map<string, string>());
  if (shownTerm && shownSpace) lastInSpace.current.set(`${shownTerm.machine ?? ''}\u0000${shownSpace.key}`, termKey(shownTerm));
  const openSpace = useCallback((machine: string | undefined, w: Workspace<Term>) => {
    const last = lastInSpace.current.get(`${machine ?? ''}\u0000${w.key}`);
    const t = w.terminals.find((x) => termKey(x) === last) ?? w.terminals[0];
    if (t) setView({ kind: 'terminal', ref: machine ? { machine, id: t.id } : { id: t.id } });
  }, []);
  if (view.kind === 'extensions') lastExt.current = view.id;
  const activity = activityOf(view);
  const sideShown = activity !== 'home' && !sideHidden;

  // ---------- Back and forward ----------
  // Every new place goes on the way back and clears the way forward; going back or
  // forward moves between the two without adding to them.
  const history = useRef<{ back: Place[]; forward: Place[]; at: Place | null; moving: boolean }>({ back: [], forward: [], at: null, moving: false });
  const [, setHistoryTick] = useState(0);
  const place: Place | null = view.kind === 'files' ? null : { view, chatId: view.kind === 'chat' ? current.id : null };
  const placeNow = place ? placeKey(place) : null;
  useEffect(() => {
    const h = history.current;
    if (!place || (h.at && placeKey(h.at) === placeNow)) return;
    if (h.moving) h.moving = false;
    else {
      if (h.at) h.back = [...h.back, h.at].slice(-HISTORY);
      h.forward = [];
    }
    h.at = place;
    setHistoryTick((n) => n + 1);
  }, [placeNow]);

  const go = useCallback(
    (step: -1 | 1) => {
      const h = history.current;
      const to = (step < 0 ? h.back : h.forward).at(-1);
      if (!to || !h.at) return;
      if (step < 0) {
        h.back = h.back.slice(0, -1);
        h.forward = [...h.forward, h.at];
      } else {
        h.forward = h.forward.slice(0, -1);
        h.back = [...h.back, h.at];
      }
      h.moving = true;
      setHistoryTick((n) => n + 1);
      const v = to.view;
      if (v.kind === 'chat') {
        const id = to.chatId;
        if (id === currentIdRef.current) setView({ kind: 'chat' });
        else if (id && chats.some((c) => c.id === id)) {
          api.chat.call('chat.get', { id }).then(
            (snap) => showChat(snap.chat, snap.streaming),
            (err: Error) => {
              h.moving = false;
              notify(err.message, 'error');
            },
          );
        } else newChat(); // A new chat never sent, or one deleted since.
      } else if (v.kind === 'terminal') {
        const ref = v.ref;
        const known = ref && groups.some((g) => g.machine === ref.machine && g.terminals.some((t) => t.id === ref.id));
        setView({ kind: 'terminal', ref: known ? ref : null });
      } else setView(v);
    },
    [chats, groups, newChat, notify, showChat],
  );
  const canBack = history.current.back.length > 0;
  const canForward = history.current.forward.length > 0;

  // Alt+← and Alt+→ (⌘[ and ⌘] on macOS), and the mouse's back and forward buttons.
  // A terminal keeps the keys: many shells move by word with Alt and the arrows.
  useEffect(() => {
    const mac = api.platform === 'darwin';
    const onKey = (e: KeyboardEvent) => {
      if (e.shiftKey || e.ctrlKey || (mac ? e.altKey || !e.metaKey : e.metaKey || !e.altKey)) return;
      const step = e.key === (mac ? '[' : 'ArrowLeft') ? -1 : e.key === (mac ? ']' : 'ArrowRight') ? 1 : 0;
      if (!step || (document.activeElement instanceof Element && document.activeElement.closest('.xterm'))) return;
      e.preventDefault();
      go(step);
    };
    const onMouse = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      go(e.button === 3 ? -1 : 1);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mouseup', onMouse);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mouseup', onMouse);
    };
  }, [go]);

  /** A section from the strip on the left; the open one again shows or hides its list. */
  const pick = (a: Activity) => {
    if (a === activity && a !== 'home') {
      setSideHidden(!sideHidden);
      return;
    }
    if (a !== 'home') setSideHidden(false);
    if (a === 'home') setView({ kind: 'home' });
    else if (a === 'chat') setView({ kind: 'chat' });
    else if (a === 'extensions') {
      const last = lastExt.current;
      setView({ kind: 'extensions', id: last && (extensions.some((e) => e.id === last) || catalog.catalog?.entries.some((e) => e.id === last)) ? last : null });
    } else {
      const last = lastTerm.current;
      const known = last && groups.some((g) => g.machine === last.machine && g.terminals.some((t) => t.id === last.id));
      setView({ kind: 'terminal', ref: known ? last : null });
    }
  };

  if (boot.kind !== 'ready' || !settings) {
    return (
      <div className="boot">
        <div className="window-drag" />
        <div className="boot-card">
          <div className="logo-tile">
            <Logo size={30} />
          </div>
          {boot.kind === 'failed' ? (
            <>
              <h1>Diptych could not start</h1>
              <p>{boot.message}</p>
              <button type="button" className="primary" onClick={() => void load()}>
                Try again
              </button>
            </>
          ) : (
            <p className="muted">Starting the Diptych service…</p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={`app${sideShown ? '' : ' side-hidden'}`}>
      <header className="titlebar">
        <div className="tb-side">
          <span className="brand-name">Diptych</span>
          {/* Right after the name, whether the sidebar is shown or not; Home has none. */}
          {activity !== 'home' ? (
            <button
              type="button"
              className={`icon ${sideShown ? 'side-toggle' : 'side-show'}`}
              onClick={() => setSideHidden(sideShown)}
              title={sideShown ? 'Hide the sidebar' : 'Show the sidebar'}
              aria-label={sideShown ? 'Hide the sidebar' : 'Show the sidebar'}
            >
              <PanelIcon />
            </button>
          ) : null}
          <span className="tb-nav">
            <button type="button" className="icon nav-back" onClick={() => go(-1)} disabled={!canBack} aria-label="Back">
              <BackIcon size={18} />
            </button>
            <button type="button" className="icon nav-forward" onClick={() => go(1)} disabled={!canForward} aria-label="Forward">
              <ForwardIcon size={18} />
            </button>
          </span>
        </div>
        <div className="tb-main">
          <div className="tb-slot" ref={setBarSlot} />
        </div>
      </header>
      <ActivityBar activity={activity} onPick={pick} />
      <BarSlot.Provider value={barSlot}>
        {sideShown ? (
          <Sidebar
            activity={activity === 'chat' ? 'chat' : activity === 'extensions' ? 'extensions' : 'terminal'}
            extensions={extensions}
            shownExt={view.kind === 'extensions' ? view.id : undefined}
            onOpenExt={showExtensions}
            groups={listed}
            coreMissing={coreMissing}
            coreSetup={coreSetup}
            onInstallCore={() => void installCore()}
            chats={chats}
            busyChats={busyChats}
            shownTerm={shownTerm}
            currentChatId={view.kind === 'chat' ? current.id : null}
            theme={theme}
            onTheme={setTheme}
            onNewChat={newChat}
            onSearch={() => setSearchOpen(true)}
            onOpenChat={openChat}
            onDeleteChat={deleteChat}
            onNewTerm={newTerm}
            onPickFolder={pickFolder}
            onOpenTerm={(ref) => setView({ kind: 'terminal', ref })}
            onOpenSpace={openSpace}
            onMarkUnread={markUnread}
            onOpenFiles={(kind, machine, where) => void openFiles(kind, machine, where)}
          />
        ) : null}
        {view.kind === 'files' && files ? (
          files.state.kind === 'tree' ? (
            <FilesPane state={files.state} preview={files.preview} marks={files.marks} onAct={filesAct} onSelect={filesSelect} onToggle={filesToggle} onClose={closeFiles} onNotice={notify} />
          ) : (
            <ChangesPane state={files.state} diff={files.diff} onAct={filesAct} onSelect={filesSelect} onClose={closeFiles} onNotice={notify} />
          )
        ) : shownTerm && layout ? (
          <TerminalView
            layout={layout}
            infoOf={infoOf}
            tabs={shownSpace?.terminals ?? (shownInfo ? [shownInfo] : [])}
            space={shownSpace ? (shownTerm.machine ? `${shownSpace.name} on ${shownTerm.machine}` : shownSpace.name) : undefined}
            home={groups.find((g) => g.machine === shownTerm.machine)?.home}
            onOpenTerm={(ref) => setView({ kind: 'terminal', ref })}
            onFocusPane={focusPane}
            onNewTab={() => void newTerm(shownTerm.machine, shownSpace && shownSpace.key !== HOME_WORKSPACE ? shownSpace.folder : undefined)}
            onSplit={(way, paneId) => void splitPane(way, paneId)}
            onClosePane={closePaneIn}
            onResizeSplit={resizePanes}
            theme={theme}
            onNotice={notify}
            onClosed={termClosed}
            onOpenFiles={(kind) => void openFiles(kind, shownTerm.machine, shownInfo?.cwd)}
          />
        ) : view.kind === 'extensions' ? (
          <ExtensionsView
            id={view.id}
            extensions={extensions}
            catalog={catalog}
            busy={extBusy}
            onOpen={showExtensions}
            onReload={() => loadCatalog(true)}
            onInstall={(entry) => void installExtension(entry)}
            onRemove={(ext) => void removeExtension(ext)}
            onAddFolder={() => void addExtensionFolder()}
            onChat={(ext) => void chatWith(ext)}
            downloads={downloads}
            libraryTick={libraryTick}
            onNotice={notify}
            onDownloads={onDownloads}
            onChatModel={chatWithModel}
          />
        ) : view.kind === 'terminal' ? (
          <NoTerminal coreMissing={coreMissing} onNewTerm={() => void newTerm(undefined)} />
        ) : view.kind === 'home' ? (
          <Home
            usage={usage}
            settings={settings}
            extensions={extensions}
            chats={chats}
            busyChats={busyChats}
            groups={listed}
            coreMissing={coreMissing}
            onPick={pick}
            onNewChat={newChat}
            onOpenChat={openChat}
            onNewTerm={() => void newTerm(undefined)}
            onOpenTerm={(ref) => setView({ kind: 'terminal', ref })}
            onOpenFiles={() => void openFiles('tree', undefined)}
            onBrowseExtensions={() => showExtensions(null)}
          />
        ) : (
          <ChatView chat={current} streamingIndex={streamingIndex} settings={settings} extensions={extensions} connected={connected} onSend={send} onStop={stop} onNotice={notify} onBrowseExtensions={showExtensions} />
        )}
      </BarSlot.Provider>
      <UsageBar usage={usage} extensions={extensions} selected={settings.provider} />
      {searchOpen ? (
        <SearchPalette
          chats={chats}
          busyChats={busyChats}
          groups={listed}
          extensions={extensions}
          catalog={catalog.catalog?.entries ?? []}
          actions={[
            { id: 'new-chat', title: 'New chat', icon: <PlusIcon size={15} />, keys: `${mod()}N`, run: newChat },
            { id: 'new-terminal', title: 'New terminal', icon: <TerminalIcon size={15} />, run: coreMissing ? () => pick('terminal') : () => void newTerm(undefined) },
            { id: 'home', title: 'Go to Home', icon: <HomeIcon size={15} />, run: () => setView({ kind: 'home' }) },
            { id: 'extensions', title: 'Browse extensions', icon: <ExtensionsIcon size={15} />, run: () => showExtensions(null) },
            { id: 'settings', title: 'Open Settings', icon: <GearIcon size={15} />, keys: `${mod()},`, run: () => api.openSettings() },
            { id: 'theme', title: theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode', icon: <MoonIcon size={15} />, run: () => setTheme(theme === 'dark' ? 'light' : 'dark') },
          ]}
          first={view.kind === 'chat' ? 'chats' : undefined}
          onClose={closeSearch}
          onOpenChat={openChat}
          onOpenTerm={openTermFromSearch}
          onOpenSpace={openSpace}
          onOpenExt={showExtensions}
        />
      ) : null}
      <div className="notices" aria-live="polite">
        {notices.map((n) => (
          <div key={n.id} className={`notice ${n.tone}`}>
            <ToneIcon tone={n.tone} />
            <span className="notice-text">{n.text}</span>
          </div>
        ))}
      </div>
      {settingsAt ? (
        // The settings are drawn over this, in a page of their own; this dims the rest and closes them when clicked.
        <div
          className="scrim"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) api.closeSettings();
          }}
        >
          <div className="scrim-drag" />
          <div className="scrim-card" style={{ left: settingsAt.x, top: settingsAt.y, width: settingsAt.width, height: settingsAt.height, borderRadius: `${settingsAt.radius.top}px ${settingsAt.radius.top}px ${settingsAt.radius.bottom}px ${settingsAt.radius.bottom}px` }} />
        </div>
      ) : null}
    </div>
  );
}
