// The file view for the window: a folder tree with a preview, or what changed
// in a git repository, one at a time, on this computer or on a machine. In the
// tree, files and folders are made, renamed, moved, copied and moved to the
// Trash, only ever as the window showed them, and Ctrl+Z takes each change
// back; nothing is deleted for good and nothing is replaced. In a repository,
// changes can be staged, unstaged and committed, each as the window showed it.
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { copyName, nameProblem } from '@diptych/client/files/actions.js';
import { FileBrowser, describeError, type BrowserLink } from '@diptych/client/files/browser.js';
import { ChangesView } from '@diptych/client/files/changes.js';
import { readMarks, type GitMarks } from '@diptych/client/files/marks.js';
import { formatSize } from '@diptych/client/files/text.js';
import { isInside, joinPath, parentPath, type Sep } from '@diptych/client/files/tree.js';
import type { Change } from '@diptych/client/files/git.js';
import { CoreChannel, CoreErrorCode, type CoreError, type FolderList } from '@diptych/client/terminal/core.js';
import type { FilesAction, FilesKind, FilesState } from '../shared/api.js';

type View = FileBrowser | ChangesView;

/** While a view keeps changing, the window hears of it at most this often. */
const SEND_MS = 16;
/** Entries moved by page up and page down. */
const PAGE = 20;
/** Changes Ctrl+Z can take back, the latest last. */
const UNDO_MAX = 50;
/** Git is asked again for the tree's marks this often, and this long after a change made here. */
const MARKS_POLL_MS = 4000;
const MARKS_SOON_MS = 150;
/** The biggest file added to a machine from here: it goes in one request. */
export const ADD_REMOTE_MAX = 4 << 20;
/** The most files added at once. */
export const ADD_MAX = 100;

/** Something done to files from here, which Ctrl+Z takes back. */
type Done = { machine: string | undefined; sep: Sep } & (
  | { kind: 'moved'; from: string; to: string }
  | { kind: 'trashed'; path: string }
  | { kind: 'made'; path: string }
);

/** What Windows starts rather than opens, beside what PATHEXT names. */
const WINDOWS_PROGRAMS = ['.exe', '.com', '.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.msi', '.msp', '.msc', '.scr', '.pif', '.cpl', '.hta', '.lnk', '.url', '.reg', '.inf', '.jar', '.appref-ms', '.application', '.gadget', '.scf', '.sys', '.dll', '.appx', '.msix', '.appinstaller'];
/** …and what macOS and Linux start. */
const UNIX_PROGRAMS = ['.app', '.command', '.tool', '.terminal', '.pkg', '.mpkg', '.workflow', '.action', '.scpt', '.applescript', '.sh', '.bash', '.zsh', '.fish', '.jar', '.desktop', '.appimage', '.run', '.bin', '.deb', '.rpm', '.flatpakref', '.webloc', '.inetloc', '.fileloc'];

/**
 * A file the system would start as a program rather than open in an app:
 * the window asks to open files, never to run them. A link is judged by what
 * it points to; on macOS and Linux a file anyone may run counts as a program.
 */
export async function startsProgram(file: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  let real = file;
  let st: fs.Stats;
  try {
    real = await fs.promises.realpath(file);
    st = await fs.promises.stat(real);
  } catch {
    return true;
  }
  if (st.isDirectory()) return platform === 'darwin' && /\.(app|pkg|mpkg|workflow|action)$/i.test(real);
  const ext = nodePath.extname(real).toLowerCase();
  if (platform === 'win32') {
    const more = (env.PATHEXT ?? '').split(';').map((e) => e.trim().toLowerCase()).filter(Boolean);
    return WINDOWS_PROGRAMS.includes(ext) || more.includes(ext);
  }
  return UNIX_PROGRAMS.includes(ext) || (st.mode & 0o111) !== 0;
}

/** The last part of a path. */
function nameOf(path: string, sep: Sep): string {
  const parent = parentPath(path, sep);
  return parent === undefined ? path : path.slice(parent.length + (parent.endsWith(sep) ? 0 : 1));
}

/** A name of the tree, quoted for a message. */
function quoted(path: string, sep: Sep): string {
  return `“${nameOf(path, sep)}”`;
}

/**
 * Where a view opens. A machine's diptych-core takes paths from its home
 * folder. Here, `~` is the home folder, and so is no path at all: a window
 * has no folder it was started in.
 */
export function folderPath(machine: string | undefined, where: string | undefined, home = os.homedir()): string {
  const fromHome = where === '~' || where?.startsWith('~/') || where?.startsWith('~\\');
  const rest = where && fromHome ? where.slice(2) : where;
  if (machine) return rest || '.';
  if (!where) return home;
  return fromHome ? nodePath.join(home, rest ?? '') : nodePath.resolve(home, where);
}

/** A folder as people know it: the home folder here as `~`. */
export function folderLabel(root: string, machine: string | undefined, home = os.homedir()): string {
  if (machine) return root;
  return root === home || root.startsWith(home + nodePath.sep) ? `~${root.slice(home.length)}` : root;
}

export class FilesHub {
  private view: View | null = null;
  private id = 0;
  private openSeq = 0;
  /** What the window last got, so a long preview or diff is sent only when it changed. */
  private sentPreview: unknown = undefined;
  private sentDiff: unknown = undefined;
  private timer: NodeJS.Timeout | undefined;
  private done: Done[] = [];
  /** What was copied, to paste. */
  private kept: { machine: string | undefined; path: string; name: string; folder: boolean } | null = null;
  /** The tree's git marks; undefined outside a repository or before git answered. */
  private marks: GitMarks | undefined;
  private sentMarks: unknown = undefined;
  /** The open folders holding a `.git` that git was last asked about, to ask again when they change. */
  private marksAsked = '';
  private marksChan: CoreChannel | null = null;
  private marksTimer: NodeJS.Timeout | undefined;
  private marksSeq = 0;

  constructor(
    private readonly linkOf: (machine: string | undefined) => Promise<BrowserLink>,
    private readonly send: (state: FilesState | null) => void,
    private readonly home = os.homedir(),
  ) {}

  /**
   * Opens a folder's tree, or the changes in the git repository it is in. `select` is an
   * absolute path to start on. Answers with the view, or null when something else was asked for meanwhile.
   */
  async open(kind: FilesKind, machine: string | undefined, where: string | undefined, select?: string): Promise<FilesState | null> {
    const seq = ++this.openSeq;
    const link = await this.linkOf(machine);
    const path = folderPath(machine, where, this.home);
    let made: View | null = null;
    const onChange = () => {
      if (made && this.view === made) this.schedule();
    };
    try {
      made = kind === 'tree' ? await FileBrowser.open(link, path, onChange, select) : await ChangesView.open(link, path, onChange, select, { stages: true, lines: true });
    } catch (err) {
      // Something else was asked for meanwhile: this answer is old news.
      if (seq !== this.openSeq) return null;
      throw new Error(describeError(err, machine, kind === 'tree' ? 'show files' : 'show changes'));
    }
    if (seq !== this.openSeq) {
      made.close();
      return null;
    }
    this.view?.close();
    this.view = made;
    this.id++;
    this.sentPreview = undefined;
    this.sentDiff = undefined;
    this.stopMarks();
    if (made instanceof FileBrowser) this.scheduleMarks(0);
    clearTimeout(this.timer);
    this.timer = undefined;
    const state = this.snapshot();
    if (state) this.send(state);
    return state;
  }

  select(path: string): void {
    this.view?.select(path);
  }

  /** Opens or closes a folder of the tree, selecting it. */
  async toggle(path: string): Promise<void> {
    const v = this.view;
    if (!(v instanceof FileBrowser)) return;
    v.select(path);
    const row = v.selectedRow();
    if (!row) return;
    if (row.folder && row.expanded) v.collapse(path);
    else if (row.folder || row.entry.kind === 'link') await v.expand(path);
  }

  async act(action: FilesAction): Promise<void> {
    const v = this.view;
    if (!v) return;
    const moves: Partial<Record<FilesAction, number>> = { up: -1, down: 1, pageUp: -PAGE, pageDown: PAGE, first: -Infinity, last: Infinity };
    const by = moves[action];
    if (by !== undefined) return v.move(Number.isFinite(by) ? by : by < 0 ? -1e9 : 1e9);
    if (action === 'refresh') {
      if (v instanceof FileBrowser) this.scheduleMarks(0);
      return v.refresh();
    }
    if (v instanceof FileBrowser) {
      if (action === 'left') return v.left();
      if (action === 'right') return v.right();
      if (action === 'enter') return v.activate();
      // Up a folder, with the folder it came from selected.
      if (action === 'parent') {
        const up = parentPath(v.root, v.sep);
        if (up) await this.open('tree', v.machine, up, v.root);
        return;
      }
      // The changes in the repository of the selected entry, starting on it.
      if (action === 'switch') await this.open('changes', v.machine, v.selectedFolder(), v.selected);
      return;
    }
    // The selected file in the folder tree.
    if (action === 'switch') {
      const c = v.selectedChange();
      await this.open('tree', v.machine, v.root, c ? v.absolute(c.path) : undefined);
    }
  }

  /** The changes open now; staging and committing need them. */
  private changes(): ChangesView {
    if (this.view instanceof ChangesView) return this.view;
    throw new Error('The changes are not open.');
  }

  async stage(shown: Change[]): Promise<void> {
    return this.changes().stage(shown);
  }

  async stageHunk(key: string, version: number, hunk: number): Promise<void> {
    return this.changes().stageHunk(key, version, hunk);
  }

  async commit(message: string, staged: Change[]): Promise<string> {
    return this.changes().commit(message, staged);
  }

  // ---------- Changing files ----------

  /** The tree open now: files are changed only from it. */
  private tree(): FileBrowser {
    if (this.view instanceof FileBrowser) return this.view;
    throw new Error('The files are not open.');
  }

  /** An entry as the tree lists it: nothing the window did not see is touched. */
  private shown(path: string) {
    const row = this.tree().entryRow(path);
    if (!row) throw new Error('That is no longer in the list.');
    return row;
  }

  /** A folder to put something in: the root, or a folder the tree lists. */
  private folderShown(folder: string): void {
    const v = this.tree();
    if (folder !== v.root && !v.entryRow(folder)?.folder) throw new Error('That folder is no longer in the list.');
  }

  private checkName(name: string, sep: Sep): void {
    const problem = nameProblem(name, sep);
    if (problem) throw new Error(problem);
  }

  private async call<T>(machine: string | undefined, method: string, params: object): Promise<T> {
    try {
      const ch = await (await this.linkOf(machine)).connect(true);
      return await ch.request<T>(method, params);
    } catch (err) {
      throw new Error(describeError(err, machine, 'change files'));
    }
  }

  /** The names in a folder, read when the tree has not. */
  private async namesIn(v: FileBrowser, folder: string): Promise<string[]> {
    return v.namesIn(folder) ?? (await this.call<FolderList>(v.machine, 'file.list', { path: folder })).entries.map((e) => e.name);
  }

  private remember(done: Done): void {
    this.done.push(done);
    if (this.done.length > UNDO_MAX) this.done.shift();
  }

  /** After a change: the tree shows `path`, and git is asked again. */
  private async changed(v: FileBrowser, path: string): Promise<void> {
    if (this.view !== v) return;
    this.scheduleMarks(MARKS_SOON_MS);
    await v.reveal(path);
    // The window hears of it before the answer, so it can go on from what it shows.
    if (this.view === v) this.flush();
  }

  /** Makes an empty file or a folder named `name` in `folder`, and selects it. */
  async make(kind: 'file' | 'folder', folder: string, name: string): Promise<void> {
    const v = this.tree();
    this.folderShown(folder);
    this.checkName(name, v.sep);
    const path = joinPath(folder, name, v.sep);
    if (kind === 'folder') await this.call(v.machine, 'file.mkdir', { path });
    else await this.call(v.machine, 'file.write', { path, content: '', create_new: true });
    this.remember({ kind: 'made', machine: v.machine, sep: v.sep, path });
    await this.changed(v, path);
  }

  /** Renames an entry within its folder. */
  async rename(path: string, name: string): Promise<void> {
    const v = this.tree();
    this.shown(path);
    this.checkName(name, v.sep);
    const to = joinPath(parentPath(path, v.sep) ?? v.root, name, v.sep);
    if (to === path) return;
    await this.call(v.machine, 'file.rename', { path, to });
    this.remember({ kind: 'moved', machine: v.machine, sep: v.sep, from: path, to });
    await this.changed(v, to);
  }

  /** Moves an entry into another folder of the tree, keeping its name. */
  async move(path: string, folder: string): Promise<void> {
    const v = this.tree();
    const row = this.shown(path);
    this.folderShown(folder);
    if (parentPath(path, v.sep) === folder) return;
    if (folder === path || isInside(folder, path, v.sep)) throw new Error('A folder cannot go inside itself.');
    const to = joinPath(folder, row.name, v.sep);
    await this.call(v.machine, 'file.rename', { path, to });
    this.remember({ kind: 'moved', machine: v.machine, sep: v.sep, from: path, to });
    await this.changed(v, to);
  }

  /** A copy beside the entry, named like `notes copy.md`. */
  async duplicate(path: string): Promise<void> {
    const v = this.tree();
    const row = this.shown(path);
    const folder = parentPath(path, v.sep) ?? v.root;
    const to = joinPath(folder, copyName(row.name, await this.namesIn(v, folder), v.sep, row.folder), v.sep);
    await this.call(v.machine, 'file.copy', { path, to });
    this.remember({ kind: 'made', machine: v.machine, sep: v.sep, path: to });
    await this.changed(v, to);
  }

  /** Keeps an entry to paste later, on the same machine. */
  keep(path: string): void {
    const v = this.tree();
    const row = this.shown(path);
    this.kept = { machine: v.machine, path, name: row.name, folder: row.folder };
    this.schedule();
  }

  /** Pastes a copy of what was kept into `folder`, named apart from what is there. */
  async paste(folder: string): Promise<void> {
    const v = this.tree();
    this.folderShown(folder);
    const k = this.kept;
    if (!k) throw new Error('Copy a file or a folder first.');
    if (k.machine !== v.machine) throw new Error(k.machine ? `That was copied on ${k.machine}: paste it there.` : 'That was copied on this computer: paste it there.');
    if (folder === k.path || isInside(folder, k.path, v.sep)) throw new Error('A folder cannot go inside itself.');
    const to = joinPath(folder, copyName(k.name, await this.namesIn(v, folder), v.sep, k.folder), v.sep);
    await this.call(v.machine, 'file.copy', { path: k.path, to });
    this.remember({ kind: 'made', machine: v.machine, sep: v.sep, path: to });
    await this.changed(v, to);
  }

  /** Moves an entry to the Trash, from where Ctrl+Z puts it back. */
  async trash(path: string): Promise<void> {
    const v = this.tree();
    this.shown(path);
    await this.call(v.machine, 'file.trash', { path });
    this.remember({ kind: 'trashed', machine: v.machine, sep: v.sep, path });
    await this.changed(v, path);
  }

  /**
   * Copies files of this computer, chosen by the user outside the window,
   * into `folder`; a name already there gets a copy's name. Answers with how
   * many were added.
   */
  async addFiles(folder: string, sources: string[]): Promise<number> {
    const v = this.tree();
    this.folderShown(folder);
    if (sources.length > ADD_MAX) throw new Error(`Add at most ${ADD_MAX} files at once.`);
    const names = await this.namesIn(v, folder);
    let last: string | undefined;
    for (const source of sources) {
      const name = copyName(nodePath.basename(source), names, v.sep);
      names.push(name);
      const to = joinPath(folder, name, v.sep);
      if (!v.machine) await this.call(undefined, 'file.copy', { path: source, to });
      else {
        const st = await fs.promises.stat(source);
        if (!st.isFile()) throw new Error(`“${name}” is not a file.`);
        if (st.size > ADD_REMOTE_MAX) throw new Error(`“${name}” is ${formatSize(st.size)}: files up to ${formatSize(ADD_REMOTE_MAX)} go to a machine from here.`);
        const content = (await fs.promises.readFile(source)).toString('base64');
        await this.call(v.machine, 'file.write', { path: to, content, encoding: 'base64', create_new: true });
      }
      this.remember({ kind: 'made', machine: v.machine, sep: v.sep, path: to });
      last = to;
    }
    if (last) await this.changed(v, last);
    return sources.length;
  }

  /** Takes back the last change made here. Answers with what happened, or null when there was nothing. */
  async undo(): Promise<string | null> {
    const d = this.done.pop();
    if (!d) return null;
    const sep = d.sep;
    let back: string;
    let said: string;
    if (d.kind === 'moved') {
      await this.call(d.machine, 'file.rename', { path: d.to, to: d.from });
      back = d.from;
      said = parentPath(d.from, sep) === parentPath(d.to, sep) ? `Renamed ${quoted(d.to, sep)} back to ${quoted(d.from, sep)}.` : `Moved ${quoted(d.from, sep)} back.`;
    } else if (d.kind === 'trashed') {
      await this.call(d.machine, 'file.restore', { path: d.path });
      back = d.path;
      said = `Put ${quoted(d.path, sep)} back from the Trash.`;
    } else {
      await this.call(d.machine, 'file.trash', { path: d.path });
      back = d.path;
      said = `Moved ${quoted(d.path, sep)} to the Trash.`;
    }
    const v = this.view;
    if (v instanceof FileBrowser && v.machine === d.machine && isInside(back, v.root, v.sep)) await this.changed(v, back);
    return said;
  }

  /** An entry of the tree on this computer, for the system to show or open. */
  localEntry(path: string): { path: string; folder: boolean } {
    const v = this.tree();
    if (v.machine) throw new Error(`That is on ${v.machine}, not on this computer.`);
    return { path, folder: this.shown(path).folder };
  }

  // ---------- Git marks ----------

  private scheduleMarks(ms = MARKS_POLL_MS): void {
    clearTimeout(this.marksTimer);
    this.marksTimer = setTimeout(() => void this.readMarks(), ms);
  }

  private stopMarks(): void {
    this.marksSeq++;
    clearTimeout(this.marksTimer);
    this.marksTimer = undefined;
    this.marks = undefined;
    this.sentMarks = undefined;
    this.marksAsked = '';
    this.marksChan?.close();
    this.marksChan = null;
  }

  /** Open folders of the tree, below its top, that hold a `.git`: repositories opened in it. */
  private repoFolders(v: FileBrowser): string[] {
    return [...v.expanded].filter((f) => f !== v.root && v.folders.get(f)?.entries?.some((e) => e.name === '.git')).sort();
  }

  private async readMarks(): Promise<void> {
    const v = this.view;
    if (!(v instanceof FileBrowser)) return;
    const seq = ++this.marksSeq;
    const inner = this.repoFolders(v);
    this.marksAsked = inner.join('\0');
    let marks: GitMarks | undefined;
    try {
      // A connection of its own, so git never holds up the tree.
      let ch = this.marksChan;
      if (!ch?.open) {
        ch = await CoreChannel.open((await this.linkOf(v.machine)).target(), { start: false });
        // The view went away meanwhile: nothing keeps this connection.
        if (seq !== this.marksSeq || this.view !== v) return ch.close();
        this.marksChan = ch;
      }
      marks = await readMarks(ch, v.root, v.sep, inner);
    } catch (err) {
      // A diptych-core that cannot run commands shows no marks.
      if ((err as CoreError).code === CoreErrorCode.unknownMethod) return;
      marks = undefined;
    }
    if (seq !== this.marksSeq || this.view !== v) return;
    if (JSON.stringify(marks) !== JSON.stringify(this.marks)) {
      this.marks = marks;
      this.schedule();
    }
    this.scheduleMarks();
  }

  close(): void {
    this.openSeq++;
    this.stopMarks();
    clearTimeout(this.timer);
    this.timer = undefined;
    const v = this.view;
    this.view = null;
    if (v) {
      v.close();
      this.send(null);
    }
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => this.flush(), SEND_MS);
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const state = this.snapshot();
    if (state) this.send(state);
  }

  private snapshot(): FilesState | null {
    const v = this.view;
    if (!v) return null;
    const base = { id: this.id, machine: v.machine, root: v.root, label: folderLabel(v.root, v.machine, this.home), sep: v.sep, watching: v.watching };
    if (v instanceof FileBrowser) {
      const changed = v.preview !== this.sentPreview;
      this.sentPreview = v.preview;
      // A repository opened or closed in the tree: git is asked about it soon.
      const repos = this.repoFolders(v).join('\0');
      if (this.marksTimer && repos !== this.marksAsked) {
        this.marksAsked = repos;
        this.scheduleMarks(MARKS_SOON_MS);
      }
      const marksChanged = this.marks !== this.sentMarks;
      this.sentMarks = this.marks;
      return {
        ...base,
        kind: 'tree',
        rows: v.rows(),
        selected: v.selected,
        parent: parentPath(v.root, v.sep) !== undefined,
        previewChanged: changed,
        preview: changed ? (v.preview ?? null) : null,
        marksChanged,
        marks: marksChanged ? (this.marks ?? null) : null,
        ...(this.kept && this.kept.machine === v.machine ? { kept: this.kept.name } : {}),
      };
    }
    const changed = v.diff !== this.sentDiff;
    this.sentDiff = v.diff;
    return {
      ...base,
      kind: 'changes',
      branch: v.branch,
      head: v.head,
      changes: v.changes,
      ...(v.stages ? { staged: v.staged, unstaged: v.unstaged } : {}),
      truncated: v.truncated,
      loaded: v.loaded,
      error: v.error,
      selected: v.selected,
      diffChanged: changed,
      diff: changed ? (v.diff ?? null) : null,
    };
  }
}
