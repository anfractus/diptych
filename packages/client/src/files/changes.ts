// What changed in a git repository on one machine, since the last commit:
// the files, and the changes in the selected one. Git runs through the
// machine's diptych-core, on a connection of its own so a slow command never
// holds up the terminals, and the view keeps up as files change.
import os from 'node:os';
import nodePath from 'node:path';
import {
  CoreChannel,
  CoreErrorCode,
  WatchStream,
  type CoreError,
  type FileReadResult,
  type WatchEvent,
} from '../terminal/core.js';
import { PREVIEW_BYTES, describeError, type BrowserLink } from './browser.js';
import {
  COMMIT_MESSAGE_MAX,
  EMPTY_TREE,
  addedFile,
  changeKey,
  gitArgv,
  hunkPatch,
  parseDiff,
  parseNumstat,
  parseStatus,
  sameChange,
  splitPatch,
  stageableParts,
  withCounts,
  type Change,
  type ChangeSide,
  type FileDiff,
  type PatchParts,
} from './git.js';
import { safeText, splitLines } from './text.js';
import { isInside, joinPath, parentPath, sepOf, type Sep } from './tree.js';

/** What `command.run` answers. */
export interface RunResult {
  exit_code?: number;
  timed_out: boolean;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
}

/** Changes heard of are gathered this long before git is asked again. */
const STATUS_DELAY_MS = 200;
/** Git is asked at most this often. */
const STATUS_GAP_MS = 500;
/** Git is also asked this often, for changes no watch sees, such as files in new folders. */
const POLL_MS = 5000;
/** …and this often while nothing is watched. */
const POLL_UNWATCHED_MS = 2000;
/** A diff is read this long after the selection moves, so passing over files reads nothing. */
const DIFF_DELAY_MS = 120;
const DIFF_BYTES = 4 << 20;
const STATUS_BYTES = 8 << 20;
const GIT_TIMEOUT_MS = 30000;
/** A commit runs the repository's hooks, which may take a while. */
const COMMIT_TIMEOUT_MS = 10 * 60000;

const WATCH_RETRY_MS = 3000;
/** The most folders watched at once. */
const MAX_WATCHED = 200;

export interface DiffView {
  /** The change it shows. */
  path: string;
  /** Which of the changes, as `changeKey` gives it. */
  key: string;
  /** The staged side, or the rest; unset when the two are shown together. */
  side?: ChangeSide;
  /** A new number whenever the lines shown change: a hunk is named by it and its place. */
  version?: number;
  /** Its hunks can be staged, or unstaged, one at a time. */
  parts?: boolean;
  loading: boolean;
  diff?: FileDiff;
  binary?: boolean;
  /** Only the start of it is shown. */
  truncated?: boolean;
  error?: string;
  /** Why there are no lines to show, when that is no error. */
  note?: string;
  /**
   * With `lines`: every line of the file on the side the diff goes to (what
   * is staged, or the working folder), so the lines it left out can be shown.
   * Unset when the file is too big, or changed since the diff was read.
   */
  lines?: string[];
  /** The first row in view. */
  scroll: number;
}

/** A path as people know it: the home folder of this computer as `~`. */
function shown(path: string, machine: string | undefined): string {
  if (machine) return path === '.' ? 'The home folder' : path;
  const home = os.homedir();
  return path === home || path.startsWith(home + nodePath.sep) ? `~${path.slice(home.length)}` : path;
}

/** Why git failed, from what it wrote, safe to show. */
function gitError(r: RunResult): string {
  if (r.timed_out) return 'Git took too long to answer.';
  const line = r.stderr.split('\n').map((s) => s.trim()).find(Boolean);
  if (!line) return `Git ended with exit code ${r.exit_code ?? 'unknown'}.`;
  const text = safeText(line.replace(/^(fatal|error):\s*/i, ''));
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function describe(err: unknown, machine: string | undefined): string {
  const e = err as CoreError;
  if (e?.code === CoreErrorCode.startFailed && /^(diptych-core:\s*)?cannot find git\b/.test(String(e.message))) {
    return `Git is not installed ${machine ? `on ${machine}` : 'on this computer'}.`;
  }
  return describeError(err, machine, 'show changes');
}

/** Paths git gives are relative, with `/`, on every system. */
export function nativeOf(path: string, sep: Sep): string {
  return sep === '\\' ? path.replace(/\//g, '\\') : path;
}

export interface ChangesOptions {
  /**
   * Tell staged changes from the rest, in `staged` and `unstaged`, and
   * let them be staged, unstaged and committed. Otherwise the view only reads,
   * and shows every change against the last commit.
   */
  stages?: boolean;
  /** Read each shown file as a whole too, for `DiffView.lines`. */
  lines?: boolean;
}

/** A file's diff as git wrote it, kept to stage its hunks from. */
interface RawDiff {
  key: string;
  text: string;
  parts: PatchParts;
  version: number;
}

export class ChangesView {
  readonly sep: Sep;
  readonly stages: boolean;
  /** Each shown file is read as a whole too. */
  readonly wholeFiles: boolean;
  branch: string | undefined;
  /** The commit checked out; undefined before the first commit. */
  head: string | undefined;
  /** What differs from the last commit, staged or not. */
  changes: Change[] = [];
  /** With `stages`: what is staged, and what is not yet. */
  staged: Change[] = [];
  unstaged: Change[] = [];
  /** More changes than git's answer could hold. */
  truncated = false;
  /** Git was asked at least once. */
  loaded = false;
  error: string | undefined;
  selected: string | undefined;
  diff: DiffView | undefined;
  /** Changes are heard as they happen; otherwise git is asked every few seconds. */
  watching = false;
  private chan: CoreChannel;
  private emptyTree: string | undefined;
  /** A read of git's status going on, and the reads it will do after. */
  private reading: Promise<void> | undefined;
  private again = false;
  private raw: RawDiff | undefined;
  /** Changes to the repository, one after another. */
  private writes: Promise<unknown> = Promise.resolve();
  /** Where the selection was, for when its change goes away. */
  private lastSide: ChangeSide | undefined;
  private lastSideIndex = 0;
  private lastRead = 0;
  private statusTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private diffTimer: NodeJS.Timeout | undefined;
  private diffSeq = 0;
  /** The selected file was heard to change. */
  private diffStale = false;
  private watch: WatchStream | null = null;
  private watchKey = '';
  private watchTimer: NodeJS.Timeout | undefined;
  private watchSeq = 0;
  private noWatch = false;
  /** A watch of every changed file's folder failed: only the top folders are watched. */
  private watchFew = false;
  private lastIndex = 0;
  private wanted: string | undefined;
  private closed = false;

  private constructor(
    private readonly link: BrowserLink,
    readonly root: string,
    private readonly gitDir: string,
    chan: CoreChannel,
    private readonly onChange: () => void,
    options: ChangesOptions = {},
  ) {
    this.sep = sepOf(root);
    this.chan = chan;
    this.stages = options.stages === true;
    this.wholeFiles = options.lines === true;
  }

  /**
   * Opens the repository `folder` is in: absolute, or relative to the
   * machine's home folder. `select` is the absolute path of a file to start on.
   */
  static async open(link: BrowserLink, folder: string, onChange: () => void, select?: string, options?: ChangesOptions): Promise<ChangesView> {
    // The server is started, and the way to reach it is known, before a connection of its own.
    await link.connect(true);
    const chan = await CoreChannel.open(link.target(), { start: true });
    try {
      const r = await run(chan, folder, ['rev-parse', '--show-toplevel', '--absolute-git-dir']);
      if (r.exit_code !== 0) {
        if (/not a git repository/i.test(r.stderr)) {
          throw new Error(`${shown(folder, link.machine)}${link.machine ? ` on ${link.machine}` : ''} is not in a git repository.`);
        }
        throw new Error(gitError(r));
      }
      const [top, dir] = r.stdout.split('\n').map((s) => s.trim());
      // Inside the repository's own folder, or one without files.
      if (!top || !dir) throw new Error(`${shown(folder, link.machine)} is not in a git working folder.`);
      const sep = sepOf(top);
      const view = new ChangesView(link, nativeOf(top, sep), nativeOf(dir, sep), chan, onChange, options);
      view.wanted = select;
      await view.readStatus();
      view.schedulePoll();
      return view;
    } catch (err) {
      chan.close();
      throw err instanceof Error && !(err as CoreError).code ? err : new Error(describe(err, link.machine));
    }
  }

  get machine(): string | undefined {
    return this.link.machine;
  }

  /** A change's file, as an absolute path of its machine. */
  absolute(path: string): string {
    return joinPath(this.root, nativeOf(path, this.sep), this.sep);
  }

  /** Windows does not tell `C:\Code` from `c:\code`. */
  private samePath(a: string, b: string): boolean {
    return this.sep === '\\' ? a.toLowerCase() === b.toLowerCase() : a === b;
  }

  /** The changes in the order they are listed: with `stages`, the staged ones first. */
  rows(): Change[] {
    return this.stages ? [...this.staged, ...this.unstaged] : this.changes;
  }

  selectedChange(): Change | undefined {
    return this.rows().find((c) => changeKey(c) === this.selected);
  }

  /** Selects a change by its key: its path, with `stages` also its side (`changeKey`). */
  select(key: string): void {
    if (this.selected === key) return;
    this.selected = key;
    this.remember();
    this.scheduleDiff();
    this.onChange();
  }

  /** Moves the selection by `delta` files. */
  move(delta: number): void {
    const rows = this.rows();
    if (!rows.length) return;
    const at = rows.findIndex((c) => changeKey(c) === this.selected);
    const next = rows[Math.max(0, Math.min(rows.length - 1, (at < 0 ? 0 : at) + delta))]!;
    this.select(changeKey(next));
  }

  /** Where the selection is, for when its change goes away. */
  private remember(): void {
    const rows = this.rows();
    const at = rows.findIndex((c) => changeKey(c) === this.selected);
    if (at < 0) return;
    this.lastIndex = at;
    const c = rows[at]!;
    this.lastSide = c.side;
    if (c.side) this.lastSideIndex = (c.side === 'staged' ? this.staged : this.unstaged).indexOf(c);
  }

  /** Scrolls the diff by `delta` rows, of `total`. */
  scrollDiff(delta: number, total: number): void {
    const d = this.diff;
    if (!d) return;
    const scroll = Math.max(0, Math.min(Math.max(0, total - 1), d.scroll + delta));
    if (scroll === d.scroll) return;
    this.diff = { ...d, scroll };
    this.onChange();
  }

  /** Asks git again, and reads the selected file's changes again. */
  refresh(): void {
    this.diffStale = true;
    void this.readStatus();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.statusTimer);
    clearTimeout(this.pollTimer);
    clearTimeout(this.diffTimer);
    clearTimeout(this.watchTimer);
    this.watch?.close();
    this.watch = null;
    this.chan.close();
  }

  // ---------- Git ----------

  private async channel(): Promise<CoreChannel> {
    if (!this.chan.open) this.chan = await CoreChannel.open(this.link.target(), { start: false });
    return this.chan;
  }

  private async git(args: string[], maxOutput = 1 << 20, more: RunMore = {}): Promise<RunResult> {
    return run(await this.channel(), this.root, args, maxOutput, more);
  }

  /** What to compare with: the commit checked out, or nothing before the first one. */
  private async base(head: string | undefined): Promise<string> {
    if (head) return head;
    if (!this.emptyTree) {
      const r = await this.git(['rev-parse', '--show-object-format']);
      this.emptyTree = r.stdout.trim() === 'sha256' ? EMPTY_TREE.sha256 : EMPTY_TREE.sha1;
    }
    return this.emptyTree;
  }

  /**
   * Asks git what changed; asked again while it answers, it asks once more
   * after. Resolves once git was asked after the call.
   */
  private readStatus(): Promise<void> {
    if (this.reading) {
      this.again = true;
      return this.reading;
    }
    this.reading = (async () => {
      try {
        do {
          this.again = false;
          this.lastRead = Date.now();
          await this.readStatusOnce();
        } while (this.again && !this.closed);
      } finally {
        this.reading = undefined;
      }
    })();
    return this.reading;
  }

  private async readStatusOnce(): Promise<void> {
    let changes: Change[];
    let staged: Change[] = [];
    let unstaged: Change[] = [];
    let head: string | undefined;
    let branch: string | undefined;
    let truncated: boolean;
    try {
      const s = await this.git(['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--find-renames'], STATUS_BYTES);
      if (s.exit_code !== 0) throw new Error(gitError(s));
      const status = parseStatus(s.stdout);
      head = status.head;
      branch = status.branch;
      truncated = s.stdout_truncated;
      const base = await this.base(head);
      const counts = async (args: string[]) => {
        const n = await this.git(['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', ...args, '--'], STATUS_BYTES);
        return n.exit_code === 0 ? parseNumstat(n.stdout) : new Map();
      };
      changes = withCounts(status.changes, await counts(['--find-renames', base]));
      if (this.stages) {
        staged = withCounts(status.staged, await counts(['--cached', '--find-renames', base]));
        // The working folder against what is staged.
        unstaged = withCounts(status.unstaged, await counts([]));
      }
    } catch (err) {
      if (this.closed) return;
      this.error = err instanceof Error && !(err as CoreError).code ? err.message : describe(err, this.machine);
      this.loaded = true;
      this.onChange();
      return;
    }
    if (this.closed) return;
    const before = this.selectedChange();
    const headMoved = this.loaded && head !== this.head;
    this.error = undefined;
    this.loaded = true;
    this.head = head;
    this.branch = branch;
    this.truncated = truncated;
    this.changes = changes;
    this.staged = staged;
    this.unstaged = unstaged;
    this.keepSelection();
    const now = this.selectedChange();
    const same = before && now && before.path === now.path && JSON.stringify(before) === JSON.stringify(now);
    if (!same || headMoved || this.diffStale || this.diff?.error) {
      this.diffStale = false;
      this.scheduleDiff(!before || before.path === now?.path ? 0 : DIFF_DELAY_MS);
    }
    this.scheduleWatch();
    this.onChange();
  }

  /** The selected file went away: select the one now in its place. */
  private keepSelection(): void {
    const wanted = this.wanted;
    this.wanted = undefined;
    const rows = this.rows();
    // What is not staged yet comes first: that is where a file is worked on.
    const look = this.stages ? [...this.unstaged, ...this.staged] : rows;
    const pick = wanted ? look.find((c) => this.samePath(this.absolute(c.path), wanted) || (c.from && this.samePath(this.absolute(c.from), wanted))) : undefined;
    if (pick) this.selected = changeKey(pick);
    if (rows.some((c) => changeKey(c) === this.selected)) return this.remember();
    // Staged or unstaged, the next change on the same side, when there is one.
    const same = this.lastSide === 'staged' ? this.staged : this.lastSide === 'unstaged' ? this.unstaged : [];
    const next = same.length ? same[Math.min(this.lastSideIndex, same.length - 1)] : rows[Math.min(this.lastIndex, rows.length - 1)];
    this.selected = next ? changeKey(next) : undefined;
    this.remember();
  }

  private scheduleDiff(ms = DIFF_DELAY_MS): void {
    clearTimeout(this.diffTimer);
    this.diffTimer = setTimeout(() => void this.loadDiff(), ms);
  }

  /** The git command that gives a change's diff, with the file names a patch needs. */
  private async diffArgs(c: Change): Promise<string[]> {
    const paths = c.from ? [c.from, c.path] : [c.path];
    const common = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '-U3', '--src-prefix=a/', '--dst-prefix=b/'];
    if (c.side === 'staged') return [...common, '--cached', await this.base(this.head), '--', ...paths];
    // The working folder against what is staged; a conflict against the last commit, as git has no one diff of it.
    if (c.side === 'unstaged' && c.kind !== 'conflict') return [...common, '--', ...paths];
    return [...common, await this.base(this.head), '--', ...paths];
  }

  private async loadDiff(): Promise<void> {
    const c = this.selectedChange();
    if (!c) {
      this.raw = undefined;
      if (this.diff) {
        this.diff = undefined;
        this.diffSeq++;
        this.onChange();
      }
      return;
    }
    const key = changeKey(c);
    const seq = ++this.diffSeq;
    const old = this.diff?.key === key ? this.diff : undefined;
    // While the same file is read again, its changes stay on screen.
    this.diff = { ...(old ?? {}), path: c.path, key, side: c.side, loading: true, scroll: old?.scroll ?? 0 };
    if (!old) this.onChange();
    const shown = { path: c.path, key, side: c.side, loading: false, scroll: 0 };
    let next: DiffView;
    let raw: RawDiff | undefined;
    try {
      if (c.kind === 'untracked' && c.path.endsWith('/')) {
        // Git lists a folder only when it holds a repository of its own.
        next = { ...shown, note: 'A folder with a git repository of its own.' };
      } else if (c.kind === 'untracked') {
        // Git does not know the file yet: all of it is new.
        const ch = await this.channel();
        const r = await ch.request<FileReadResult>('file.read', { path: this.absolute(c.path), length: PREVIEW_BYTES });
        next = { ...shown, diff: addedFile(splitLines(r.content)), truncated: r.read < r.size };
      } else {
        const r = await this.git(await this.diffArgs(c), DIFF_BYTES);
        if (r.exit_code !== 0) throw new Error(gitError(r));
        // The same lines as before keep their version, so a hunk named by it still stands.
        const same = this.raw?.key === key && this.raw.text === r.stdout ? this.raw : undefined;
        if (same && old?.version === same.version && !old.error) next = { ...old, loading: false };
        else {
          raw = same ?? { key, text: r.stdout, parts: splitPatch(r.stdout), version: seq };
          const diff = parseDiff(r.stdout);
          const parts = this.stages && c.kind === 'modified' && !r.stdout_truncated && stageableParts(raw.parts);
          const lines = this.wholeFiles && !r.stdout_truncated ? await this.linesOf(c, diff) : undefined;
          next = { ...shown, diff, binary: diff.binary, truncated: r.stdout_truncated, version: raw.version, parts, ...(lines ? { lines } : {}) };
        }
        raw ??= same;
      }
      next.scroll = old?.scroll ?? 0;
    } catch (err) {
      const e = err as CoreError;
      next = e.code === CoreErrorCode.notText ? { ...shown, binary: true } : { ...shown, error: e.code ? describe(err, this.machine) : (err as Error).message };
    }
    if (this.closed || seq !== this.diffSeq) return;
    this.raw = raw;
    this.diff = next;
    this.onChange();
  }

  /**
   * Every line of a change's file where its diff goes to: what is staged, or
   * the working folder. Only when each line the diff shows of it is the same
   * there, so the file did not change since; otherwise undefined.
   */
  private async linesOf(c: Change, diff: FileDiff): Promise<string[] | undefined> {
    if (c.kind === 'deleted' || diff.binary || !diff.hunks.length) return undefined;
    let text: string;
    try {
      if (c.side === 'staged') {
        // Stage 0 named outright: a path such as "1:x" is never read as another stage.
        const r = await this.git(['cat-file', 'blob', `:0:${c.path}`], PREVIEW_BYTES);
        if (r.exit_code !== 0 || r.stdout_truncated) return undefined;
        text = r.stdout;
      } else {
        const r = await (await this.channel()).request<FileReadResult>('file.read', { path: this.absolute(c.path), length: PREVIEW_BYTES });
        if (r.read < r.size) return undefined;
        text = r.content;
      }
    } catch {
      return undefined;
    }
    const lines = splitLines(text);
    for (const h of diff.hunks) {
      for (const l of h.lines) if (l.new !== undefined && lines[l.new - 1] !== l.text) return undefined;
    }
    return lines;
  }

  // ---------- Staging and committing ----------

  /** Runs changes to the repository one after another. */
  private write<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writes.then(() => {
      if (this.closed) throw new Error('The changes were closed.');
      if (!this.stages) throw new Error('Nothing can be staged here.');
      return fn();
    });
    this.writes = next.catch(() => undefined);
    return next;
  }

  /** Asks git again now, and answers with why it failed, if it did. */
  private async fresh(): Promise<void> {
    await this.readStatus();
    if (this.error) throw new Error(this.error);
  }

  /**
   * Stages changes that are not staged yet, or unstages staged ones: all of
   * `shown` are on one side. Each must still be as it was shown, so git is
   * asked first; when one moved on, nothing is done.
   */
  stage(shown: Change[]): Promise<void> {
    return this.write(async () => {
      const side = shown[0]?.side;
      if (!side || shown.some((c) => c.side !== side)) throw new Error('Bad request.');
      const verb = side === 'unstaged' ? 'staged' : 'unstaged';
      await this.fresh();
      const now = side === 'staged' ? this.staged : this.unstaged;
      const moved = shown.filter((c) => {
        const n = now.find((x) => x.path === c.path);
        return !n || !sameChange(n, c);
      });
      if (moved.length === 1) throw new Error(`${safeText(moved[0]!.path)} changed since it was shown, so nothing was ${verb}. Look at it again first.`);
      if (moved.length) throw new Error(`${moved.length} files changed since they were shown, so nothing was ${verb}. Look at them again first.`);
      const paths = [...new Set(shown.flatMap((c) => (c.from ? [c.from, c.path] : [c.path])))];
      // Paths go in one by one, as they are: none is read as a pattern, and none is too long for a command line.
      const from = ['--pathspec-from-file=-', '--pathspec-file-nul'];
      const args =
        side === 'unstaged'
          ? ['--literal-pathspecs', 'add', ...from]
          : this.head
            ? ['--literal-pathspecs', 'reset', '-q', 'HEAD', ...from]
            : // Before the first commit there is nothing to go back to: out of the index it goes.
              ['--literal-pathspecs', 'rm', '--cached', '-r', '-f', '-q', ...from];
      const r = await this.git(args, 1 << 16, { input: paths.join('\0') + '\0' });
      this.diffStale = true;
      await this.readStatus();
      if (r.exit_code !== 0) throw new Error(gitError(r));
    });
  }

  /**
   * Stages one hunk of the diff shown, or unstages it when the diff is of
   * staged changes. `version` is the diff's as shown, and `hunk` its place
   * there. The hunk must still be in the file's diff as git gives it now,
   * line for line; it is staged as it is now, wherever it moved to.
   */
  stageHunk(key: string, version: number, hunk: number): Promise<void> {
    return this.write(async () => {
      const raw = this.raw;
      const c = this.selectedChange();
      const verb = c?.side === 'staged' ? 'unstaged' : 'staged';
      if (!raw || !c || !this.diff?.parts || raw.key !== key || this.diff.key !== key || changeKey(c) !== key || raw.version !== version) {
        this.refresh();
        throw new Error(`The changes moved on since they were shown, so nothing was ${verb}. Look at them again first.`);
      }
      const was = raw.parts.hunks[hunk];
      if (!was) throw new Error('Bad request.');
      const r = await this.git(await this.diffArgs(c), DIFF_BYTES);
      if (r.exit_code !== 0) throw new Error(gitError(r));
      const now = splitPatch(r.stdout);
      const body = was.slice(1).join('\n');
      const at = [hunk, ...now.hunks.keys()].find((i) => now.hunks[i]?.slice(1).join('\n') === body);
      if (at === undefined || r.stdout_truncated || !stageableParts(now)) {
        this.refresh();
        throw new Error(`That part changed since it was shown, so nothing was ${verb}. Look at it again first.`);
      }
      const a = await this.git(['apply', '--cached', '--whitespace=nowarn', ...(c.side === 'staged' ? ['--reverse'] : [])], 1 << 16, { input: hunkPatch(now, at) });
      this.diffStale = true;
      await this.readStatus();
      if (a.exit_code !== 0) throw new Error(gitError(a));
    });
  }

  /**
   * Commits what is staged, with `message`. What is staged must still be
   * `shown`, as it was shown. Answers with the new commit's short name.
   */
  commit(message: string, shown: Change[]): Promise<string> {
    return this.write(async () => {
      const text = message.replace(/\r\n?/g, '\n');
      if (!text.trim()) throw new Error('Write what the commit does first.');
      if (text.length > COMMIT_MESSAGE_MAX) throw new Error('That message is too long for a commit.');
      await this.fresh();
      if (!this.staged.length) throw new Error('Nothing is staged, so there is nothing to commit.');
      const same =
        this.staged.length === shown.length &&
        this.staged.every((c) => {
          const was = shown.find((x) => x.path === c.path);
          return was !== undefined && sameChange(was, c);
        });
      if (!same) throw new Error('What is staged changed since it was shown, so nothing was committed. Look at it again first.');
      // The repository's own hooks run, as they would in a terminal.
      const r = await this.git(['commit', '-F', '-'], 1 << 16, { input: text, timeoutMs: COMMIT_TIMEOUT_MS, env: { GIT_TERMINAL_PROMPT: '0' } });
      this.diffStale = true;
      await this.readStatus();
      if (r.exit_code !== 0) throw new Error(`Nothing was committed. ${gitError(r)}`);
      return this.head?.slice(0, 7) ?? '';
    });
  }

  // ---------- Keeping up ----------

  private schedulePoll(): void {
    if (this.closed) return;
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(
      () => {
        void this.readStatus().finally(() => this.schedulePoll());
      },
      this.watching ? POLL_MS : POLL_UNWATCHED_MS,
    );
  }

  /** Asks git again soon, after something changed. */
  private scheduleStatus(): void {
    if (this.statusTimer || this.closed) return;
    const wait = Math.max(STATUS_DELAY_MS, this.lastRead + STATUS_GAP_MS - Date.now());
    this.statusTimer = setTimeout(() => {
      this.statusTimer = undefined;
      void this.readStatus();
    }, wait);
  }

  /**
   * The folders to watch: the top folder, git's own folder (its index and
   * branches change there), and the folder of every changed file.
   */
  private watchPaths(): string[] {
    const paths = new Set([this.root, this.gitDir]);
    if (!this.watchFew) {
      for (const c of this.changes) {
        if (paths.size >= MAX_WATCHED) break;
        if (c.kind === 'deleted') continue;
        const parent = parentPath(this.absolute(c.path), this.sep);
        if (parent && isInside(parent, this.root, this.sep)) paths.add(parent);
      }
    }
    return [...paths];
  }

  private scheduleWatch(ms = 0): void {
    if (this.noWatch || this.closed) return;
    clearTimeout(this.watchTimer);
    this.watchTimer = setTimeout(() => void this.rewatch(), ms);
  }

  private async rewatch(): Promise<void> {
    const paths = this.watchPaths();
    const key = paths.slice().sort().join('\0');
    if (this.closed || (key === this.watchKey && this.watch?.open)) return;
    const seq = ++this.watchSeq;
    let stream: WatchStream;
    try {
      ({ stream } = await WatchStream.open(this.link.target(), paths, (e) => this.onWatch(e)));
    } catch (err) {
      if (this.closed || seq !== this.watchSeq) return;
      const code = (err as CoreError).code;
      // An older diptych-core cannot watch: git is asked every few seconds instead.
      if (code === CoreErrorCode.unknownMethod) this.noWatch = true;
      else if (code === CoreErrorCode.notFound && !this.watchFew) {
        // A folder went away meanwhile; the top folders still tell of changes.
        this.watchFew = true;
        this.scheduleWatch();
      } else this.scheduleWatch(WATCH_RETRY_MS);
      if (this.watching) {
        this.watching = false;
        this.schedulePoll();
        this.onChange();
      }
      return;
    }
    if (this.closed || seq !== this.watchSeq) return stream.close();
    // The new watch is in place before the old one ends, so nothing is missed.
    const was = this.watching;
    this.watch?.close();
    this.watch = stream;
    this.watchKey = key;
    this.watchFew = false;
    this.watching = true;
    stream.onClose(() => {
      if (this.watch !== stream) return;
      this.watch = null;
      this.watchKey = '';
      this.watching = false;
      this.schedulePoll();
      this.onChange();
      this.scheduleWatch(WATCH_RETRY_MS);
    });
    // Anything may have changed while nothing watched.
    if (!was) {
      this.diffStale = true;
      this.scheduleStatus();
      this.schedulePoll();
      this.onChange();
    }
  }

  private onWatch(e: WatchEvent): void {
    if (this.closed) return;
    const c = this.selectedChange();
    const selected = c ? this.absolute(c.path) : undefined;
    if (e.event === 'resync' || (selected && e.paths.includes(selected))) this.diffStale = true;
    this.scheduleStatus();
  }
}

export interface RunMore {
  /** Text for git's standard input. */
  input?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}

/** Runs git in `cwd` on a machine, through its diptych-core. */
export function run(ch: CoreChannel, cwd: string, args: string[], maxOutput = 1 << 20, more: RunMore = {}): Promise<RunResult> {
  return ch.request<RunResult>('command.run', {
    argv: gitArgv(args),
    cwd,
    timeout_ms: more.timeoutMs ?? GIT_TIMEOUT_MS,
    max_output: maxOutput,
    // English messages, so git's answers can be understood.
    env: { ...more.env, LC_ALL: 'C' },
    ...(more.input === undefined ? {} : { input: more.input }),
  });
}

