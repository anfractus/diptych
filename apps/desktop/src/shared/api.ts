// What the window may ask of the main process, and what it hears back. The
// window has no Node: it reaches the chat service and diptych-core only
// through this, and the main process checks every request.
import type { Events, Methods } from '@diptych/protocol/rpc.js';
import type { ExtensionInfo, Settings, SettingsPatch, UsageSummary } from '@diptych/protocol/types.js';
import type { LinkState, Term, TermRef } from '@diptych/client/terminal/link.js';
import type { Preview } from '@diptych/client/files/browser.js';
import type { DiffView } from '@diptych/client/files/changes.js';
import type { Change } from '@diptych/client/files/git.js';
import type { Row, Sep } from '@diptych/client/files/tree.js';

/** Lines of a terminal's history the window keeps, and asks diptych-core for when it shows one. */
export const HISTORY_LINES = 10_000;

/** Chat service methods the window may call. Keys, sign-in and stopping the service are not among them. */
export const CHAT_METHODS = [
  'state.get',
  'chat.list',
  'chat.get',
  'chat.send',
  'chat.attachment',
  'chat.stop',
  'chat.delete',
  'settings.set',
  'models.list',
  'usage.summary',
  // The catalog lists only reviewed extensions, whose files are checked against it; a folder is added only from the main process.
  'extensions.list',
  'extensions.catalog',
  'extensions.install',
  'extensions.remove',
  // Models an extension downloads come from where it gets them; the service checks every name.
  'extensions.check',
  'extensions.library',
  'extensions.download',
  'extensions.cancelDownload',
  'extensions.removeModel',
] as const;
export type ChatMethod = (typeof CHAT_METHODS)[number];

/** Chat service events passed on to the window. */
export const CHAT_EVENTS = ['chat.updated', 'chat.delta', 'chat.deleted', 'settings.updated', 'extensions.updated', 'extensions.progress', 'warning'] as const;
export type ChatEventName = (typeof CHAT_EVENTS)[number];
export type ChatEvent = { [E in ChatEventName]: { event: E; params: Events[E] } }[ChatEventName];

export type Tone = 'info' | 'ok' | 'error';

/** The terminals of this computer or of one machine. */
export interface TermGroup {
  /** Undefined for this computer. */
  machine?: string;
  state: LinkState;
  /** Why the machine could not be reached. */
  error?: string;
  terminals: Term[];
  /** This computer's home folder: its terminals there share the `~` workspace. */
  home?: string;
}

/** A space's folder in git: the branch checked out and how far it is from its upstream. */
export interface SpaceBranch {
  folder: string;
  /** Undefined when the folder is not in a repository, or nothing is checked out by name. */
  branch?: string;
  /** Commits the branch has that its upstream lacks, and the other way round, when it has one. */
  ahead?: number;
  behind?: number;
}

export type AttachResult =
  | { state: 'running'; info: Term }
  | { state: 'ended'; info: Term; exitCode: number | null }
  /** It came back after a restart and runs nothing until it is resumed: there is no screen to show. */
  | { state: 'waiting'; info: Term };

/** What happens in the terminal on screen. `seq` is the number the window gave when it asked to see it. */
export type TermEvent =
  | { kind: 'data'; seq: number; data: Uint8Array }
  | { kind: 'exit'; seq: number; exitCode: number | null }
  | { kind: 'lost'; seq: number }
  | { kind: 'closed'; seq: number };

/** A folder tree, or what changed in a git repository. */
export type FilesKind = 'tree' | 'changes';

/** What the keys do in the file view. `parent`: up a folder. `switch`: from the tree to the changes, or back. */
export const FILES_ACTIONS = ['up', 'down', 'pageUp', 'pageDown', 'first', 'last', 'left', 'right', 'enter', 'refresh', 'parent', 'switch'] as const;
export type FilesAction = (typeof FILES_ACTIONS)[number];

interface FilesBase {
  /** A new number for each view opened. */
  id: number;
  /** Undefined for this computer. */
  machine?: string;
  root: string;
  /** The root as people know it: the home folder here as `~`. */
  label: string;
  sep: Sep;
  /** Changes are heard as they happen; otherwise only a refresh, or a look every few seconds, shows them. */
  watching: boolean;
}

/** What the tree makes. */
export type MakeKind = 'file' | 'folder';

/** The file view as it is now. Text in it comes from files and git: show it with safeText. */
/** Git's marks for the file tree. */
export interface FilesMarks {
  /** The folders whose changes are marked: the tree's own, when it is in a repository, and repositories opened in it. */
  repos: string[];
  /** A changed file's letter (`M`, `U`, `D`…), `•` for a folder holding changes, by path. */
  paths: Record<string, string>;
}

export type FilesState =
  | (FilesBase & {
      kind: 'tree';
      rows: Row[];
      selected?: string;
      /** There is a folder above the root. */
      parent: boolean;
      /** The preview is sent only when it changed; otherwise the last one stands. */
      previewChanged: boolean;
      preview: Preview | null;
      /** Git's marks; null outside a repository. Sent only when they changed; otherwise the last ones stand. */
      marksChanged: boolean;
      marks: FilesMarks | null;
      /** The name of what was copied, when it can be pasted here. */
      kept?: string;
    })
  | (FilesBase & {
      kind: 'changes';
      branch?: string;
      /** The commit checked out; undefined before the first commit. */
      head?: string;
      changes: Change[];
      truncated: boolean;
      /** Git answered at least once. */
      loaded: boolean;
      error?: string;
      /** Staged changes, and the rest: the window stages, unstages and commits them. */
      staged?: Change[];
      unstaged?: Change[];
      /** The selected change's key (`changeKey`): with staged and unstaged changes, its side and path. */
      selected?: string;
      /** The diff is sent only when it changed; otherwise the last one stands. */
      diffChanged: boolean;
      diff: DiffView | null;
    });

/** Why there are no terminals: diptych-core is not on this computer. */
export interface CoreAbsent {
  /** What to tell the user. */
  message: string;
  /** The app can install it from its latest release. */
  canInstall: boolean;
  /** Where it goes. */
  folder: string;
  /** The command that installs it from a terminal. */
  command: string;
  /** A page on installing it by hand. */
  guide: string;
}

/** How far installing diptych-core got. */
export interface InstallProgress {
  received: number;
  /** Bytes in all, when known. */
  total?: number;
}

/** The colors a window is drawn in. */
export type WindowTheme = 'light' | 'dark';

/** How tall the window's top row is: the system's window buttons fit it. */
export const TITLEBAR_HEIGHT = 46;

/** The settings window's pages. */
export const SETTINGS_PAGES = ['overview', 'accounts', 'costs', 'chats', 'appearance'] as const;
export type SettingsPageId = (typeof SETTINGS_PAGES)[number];

/** Where the settings sit over the main window's page, while they are open. */
export interface SettingsShown {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Their corners at the top and at the bottom. */
  radius: { top: number; bottom: number };
}

export interface DiptychApi {
  platform: string;
  /** Set for automated checks: the terminal is drawn so its text can be read. */
  testing: boolean;
  chat: {
    call<M extends ChatMethod>(method: M, params: Methods[M]['params']): Promise<Methods[M]['result']>;
    onEvent(fn: (e: ChatEvent) => void): () => void;
    /** The connection to the service was lost, or is back. */
    onStatus(fn: (status: 'lost' | 'back') => void): () => void;
  };
  terminals: {
    /** Why there are no terminals, when diptych-core is not installed. Looks for it again. */
    missing(): Promise<CoreAbsent | null>;
    /** Installs diptych-core from its latest release. Resolves to what to tell the user. */
    installCore(): Promise<string>;
    onInstall(fn: (p: InstallProgress) => void): () => void;
    /** The terminals as known now; changes come through onList. */
    list(): Promise<TermGroup[]>;
    onList(fn: (groups: TermGroup[]) => void): () => void;
    refresh(): void;
    /** `folder`: absolute, from the home folder, or `~/…`; the home folder when left out. */
    create(machine: string | undefined, cols: number, rows: number, folder?: string): Promise<TermRef>;
    /** Asks for a folder on this computer and starts a terminal there; null when none was chosen. */
    pickFolder(cols: number, rows: number): Promise<TermRef | null>;
    /** The git branch of each folder on a machine (at most 64), for the list of spaces. */
    branches(machine: string | undefined, folders: string[]): Promise<SpaceBranch[]>;
    /**
     * Shows a terminal under `seq`, a number the window gives each time it shows one. Each pane has
     * its own; events carry it. A terminal shown under `seq` before is taken off first.
     */
    attach(seq: number, ref: TermRef, cols: number, rows: number): Promise<AttachResult>;
    onEvent(fn: (e: TermEvent) => void): () => void;
    /** Key presses and pasted text for the terminal shown under `seq`; `binary` for bytes that are not UTF-8 (some mouse reports). */
    input(seq: number, data: string, binary?: boolean): void;
    resize(seq: number, cols: number, rows: number): void;
    /** Stops showing the terminal under `seq`, or every one when left out. */
    detach(seq?: number): void;
    kill(ref: TermRef): Promise<void>;
    resume(ref: TermRef, shell: boolean): Promise<void>;
    /** A notification about a terminal was clicked: show it. */
    onShow(fn: (ref: TermRef) => void): () => void;
  };
  /**
   * Files and changes. In the tree, entries are made, renamed, moved, copied
   * and moved to the Trash, each only as the tree lists it; nothing is deleted
   * for good or replaced, and `undo` takes changes back. In a repository,
   * changes can be staged, unstaged and committed.
   */
  files: {
    /** `where`: a folder, from the home folder when relative; the home folder when left out. `select`: an absolute path to start on. */
    open(kind: FilesKind, machine: string | undefined, where?: string, select?: string): Promise<FilesState | null>;
    /** The view as it changes; null once it is closed. */
    onState(fn: (state: FilesState | null) => void): () => void;
    select(path: string): Promise<void>;
    /** Opens or closes a folder of the tree. */
    toggle(path: string): Promise<void>;
    act(action: FilesAction): Promise<void>;
    /** Stages files as shown, all on one side, or unstages them when they are the staged ones. Refused when one moved on meanwhile. */
    stage(shown: Change[]): Promise<void>;
    /** Stages one hunk of the diff shown, or unstages it: `key` and `version` are the diff's, `hunk` its place there. */
    stageHunk(key: string, version: number, hunk: number): Promise<void>;
    /** Commits what is staged, which must still be `staged` as shown. Answers with the new commit's short name. */
    commit(message: string, staged: Change[]): Promise<string>;
    /** Makes an empty file or a folder named `name` in `folder`, the root or a folder of the tree, and selects it. */
    make(kind: MakeKind, folder: string, name: string): Promise<void>;
    /** Renames an entry of the tree within its folder. */
    rename(path: string, name: string): Promise<void>;
    /** Moves an entry of the tree into one of its folders. */
    move(path: string, folder: string): Promise<void>;
    /** A copy beside the entry, named like `notes copy.md`. */
    duplicate(path: string): Promise<void>;
    /** Keeps an entry to paste. */
    keep(path: string): Promise<void>;
    /** Pastes a copy of what was kept into `folder`. */
    paste(folder: string): Promise<void>;
    /** Moves an entry to the Trash. */
    trash(path: string): Promise<void>;
    /** Takes back the last change made to files; answers with what happened, or null when there was nothing. */
    undo(): Promise<string | null>;
    /** Shows an entry of a tree on this computer in the system's file manager. */
    reveal(path: string): Promise<void>;
    /** Opens a file of a tree on this computer with the system's app for it. Programs are not started. */
    openDefault(path: string): Promise<void>;
    /** Asks the user for files of this computer and adds copies to `folder`; answers with how many. */
    addFiles(folder: string): Promise<number>;
    close(): void;
  };
  onNotice(fn: (notice: { text: string; tone: Tone }) => void): () => void;
  /** Opens a web link in the browser. */
  openLink(url: string): void;
  copy(text: string): void;
  /** Opens the settings, where keys and sign-in live, at `page` when given. */
  openSettings(page?: SettingsPageId): void;
  closeSettings(): void;
  /** The settings asked for the Extensions section. */
  onShowExtensions(fn: () => void): () => void;
  /**
   * Lets the person pick a folder and adds the extension in it. The window never
   * sees the path; it hears the extension's name, or null if nothing was picked.
   */
  addExtensionFolder(): Promise<string | null>;
  /** The settings opened (where they are) or closed (null). */
  onSettings(fn: (shown: SettingsShown | null) => void): () => void;
  /** Draws the system's window buttons in the page's colors. */
  setWindowTheme(theme: WindowTheme): void;
  /** Dims the system's window buttons with the page, while something of its own (the search) sits over it. */
  dimWindowButtons(dimmed: boolean): void;
}

/** What the settings window may change besides keys and sign-in. */
export type PreferencesPatch = Pick<SettingsPatch, 'systemPrompt' | 'effort' | 'currency' | 'budget'>;

export interface AccountsState {
  /** The extensions added: what each is and whether it is set up. No keys. */
  extensions: ExtensionInfo[];
  settings: Settings;
  /** The extension whose sign-in is waiting for the browser, if any. */
  signingIn: string | null;
  /** The app's version. */
  version: string;
}

/** For an extension that takes several accounts: `add` signs in to another one, `account` to that one again. */
export interface SignInOptions {
  account?: string;
  add?: boolean;
}

/** How a sign-in ended. */
export interface SignInResult {
  ok: boolean;
  /** What to tell the user. */
  message: string;
}

/**
 * The settings window's own way to the main process, separate from the main
 * window's: keys and sign-in are reachable only from here, a page that shows
 * nothing from chats, terminals or other machines.
 */
export interface SettingsApi {
  platform: string;
  state(): Promise<AccountsState>;
  onState(fn: (state: AccountsState) => void): () => void;
  /** The app asked for a page of the window, already open. */
  onPage(fn: (page: SettingsPageId) => void): () => void;
  /** Saves a key. It goes to the service once and is never sent back. Answers with what to tell the user. */
  setKey(extension: string, key: string): Promise<string>;
  signIn(extension: string, options?: SignInOptions): Promise<SignInResult>;
  cancelSignIn(): Promise<void>;
  /** Signs out of the account in use, or of `account`. Answers with what to tell the user. */
  signOut(extension: string, account?: string): Promise<string>;
  /** Puts another of an extension's accounts in use: replies are written with it from the next one. */
  useAccount(extension: string, account: string): Promise<string>;
  /** Closes the settings and opens the Extensions section of the window. */
  showExtensions(): void;
  save(patch: PreferencesPatch): Promise<Settings>;
  /** Tokens, replies and costs by day and model, counted from saved chats. No text. */
  usage(): Promise<UsageSummary>;
  openLink(url: string): void;
  /** Closes the settings. */
  close(): void;
}
