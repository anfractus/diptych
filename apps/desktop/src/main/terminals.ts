// Terminals for the window: one link per diptych-core (this computer and each
// machine), the list of terminals, and the terminals on screen, one for each
// pane. Terminals live in diptych-core; closing the window leaves them running.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activityOf, needsAttention } from '@diptych/client/terminal/activity.js';
import { Attachment, CoreChannel, CoreErrorCode, coreMissingMessage, findCore, type CoreCommand, type CoreError, type ProgramStatus } from '@diptych/client/terminal/core.js';
import { gitArgv } from '@diptych/client/files/git.js';
import { addToUserPath, coreAsset, coreInstallDir, coreVersion, installCommand, installCore, INSTALL_GUIDE, putCoreOnPath, type InstallProgress } from '@diptych/client/terminal/install.js';
import { CoreLink, listMachines, type Term, type TermRef } from '@diptych/client/terminal/link.js';
import { folderOn } from '@diptych/client/files/browser.js';
import { HISTORY_LINES, type AttachResult, type CoreAbsent, type SpaceBranch, type TermEvent, type TermGroup, type Tone } from '../shared/api.js';
import { folderPath } from './files.js';

export interface HubHandlers {
  list: (groups: TermGroup[]) => void;
  term: (event: TermEvent) => void;
  notice: (text: string, tone: Tone) => void;
  /** A program in a terminal just finished, failed or started waiting for the user. */
  activity: (terminal: Term, status: ProgramStatus, shown: boolean) => void;
}

const POLL_MS = 2000;
/** The list of machines is read again this often, and at most this often when asked. */
const MACHINES_MS = 60000;
const MACHINES_AGAIN_MS = 5000;
/** Output is passed on in batches; a busy program writes many small pieces. */
const BATCH_MS = 4;
const BATCH_BYTES = 256 * 1024;
/** Git, asked for a space's branch, is given this long. */
const BRANCH_TIMEOUT_MS = 5000;
/** The most terminals on screen at once, one in each pane. */
export const MAX_SHOWN = 16;

const here = (machine: string | undefined) => (machine ? ` on ${machine}` : '');

function isFolder(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** A terminal on screen, under the number the window gave it, with what it wrote not passed on yet. */
interface Shown {
  ref: TermRef;
  seq: number;
  ended: boolean;
  att: Attachment | null;
  pending: Buffer[];
  pendingBytes: number;
  flushTimer: NodeJS.Timeout | undefined;
}

export interface InstallHow {
  /** The folder with the release's files: the latest release when left out. */
  from?: string;
  onProgress?: (p: InstallProgress) => void;
  /** Reads the installed program's version; fails when it does not start. */
  version?: (file: string) => Promise<string>;
  /** Puts the install folder on the user's PATH (Windows). */
  addToPath?: (dir: string) => Promise<boolean>;
}

export class TerminalHub {
  private coreCmd: CoreCommand | undefined;
  /** diptych-core is looked for again until it is there, unless the hub was given one (or none). */
  private readonly looks: boolean;
  private installing: Promise<string> | null = null;
  private readonly links = new Map<string, CoreLink>();
  /** Per machine, the connection git is asked about branches on, so it never holds up the list. */
  private readonly gitChans = new Map<string, CoreChannel>();
  /** Per link and terminal, the newest status already seen, so each one is told once. */
  private readonly noted = new Map<string, Map<string, number>>();
  /** Per link, terminals already told about as waiting to run again. */
  private readonly waitingNoted = new Map<string, Set<string>>();
  private machinesRead = 0;
  private machinesBusy: Promise<void> | null = null;
  /** The terminals on screen, by the number the window gave each. */
  private readonly shown = new Map<number, Shown>();
  private readonly timer: NodeJS.Timeout;
  private resuming = false;

  private readonly env: NodeJS.ProcessEnv;

  /** `core`: how to run diptych-core; found on this computer when left out, none when null. */
  constructor(
    private readonly on: HubHandlers,
    opts: { core?: CoreCommand | null; env?: NodeJS.ProcessEnv } = {},
  ) {
    this.env = opts.env ?? process.env;
    this.looks = opts.core === undefined;
    const core = this.looks ? findCore(this.env) : (opts.core ?? undefined);
    if (core) this.useCore(core);
    this.timer = setInterval(() => this.tick(), POLL_MS);
  }

  /** How diptych-core is run, when it is there. */
  get core(): CoreCommand | undefined {
    return this.coreCmd;
  }

  /** Runs terminals through `core` from now on. */
  private useCore(core: CoreCommand): void {
    this.coreCmd = core;
    // Terminals started from now on find the same diptych-core. (On Windows a
    // terminal's PATH comes from the user's saved settings, which installing
    // diptych-core updates.)
    if (this.looks) putCoreOnPath(core.file, this.env);
    this.links.set('', new CoreLink(core, undefined, (l) => this.changed(l)));
  }

  /** diptych-core turned up: show its terminals. */
  private found(core: CoreCommand): void {
    this.useCore(core);
    this.links.get('')?.refresh();
    this.on.list(this.groups());
  }

  /** Why there are no terminals, or null when diptych-core is there. Looks for it again first. */
  missing(): CoreAbsent | null {
    if (!this.coreCmd && this.looks) {
      const core = findCore(this.env);
      if (core) this.found(core);
    }
    if (this.coreCmd) return null;
    return {
      message: coreMissingMessage(this.env),
      canInstall: this.canInstall(),
      folder: coreInstallDir(this.env),
      command: installCommand(),
      guide: INSTALL_GUIDE,
    };
  }

  private canInstall(): boolean {
    return this.looks && !this.env.DIPTYCH_CORE && coreAsset() !== undefined;
  }

  /**
   * Installs diptych-core from its latest release and runs terminals through
   * it. Resolves to what to tell the user. One install at a time.
   */
  install(how: InstallHow = {}): Promise<string> {
    if (this.coreCmd) return Promise.resolve('diptych-core is already installed.');
    if (!this.canInstall()) return Promise.reject(new Error(coreMissingMessage(this.env)));
    this.installing ??= this.installNow(how).finally(() => {
      this.installing = null;
    });
    return this.installing;
  }

  private async installNow(how: InstallHow): Promise<string> {
    const { file } = await installCore({ from: how.from, env: this.env, onProgress: how.onProgress });
    const dir = path.dirname(file);
    let version: string;
    try {
      version = await (how.version ?? coreVersion)(file);
    } catch {
      throw new Error(
        process.platform === 'win32'
          ? `diptych-core is in ${dir}, but Windows did not let it start. If Smart App Control is on, it blocks diptych-core, which is not code-signed yet.`
          : `diptych-core is in ${dir}, but it did not start on this computer.`,
      );
    }
    // So diptych-core runs from any terminal too. Not having it there is no failure.
    if (!this.env.DIPTYCH_CORE_NO_PATH) await (how.addToPath ?? addToUserPath)(dir).catch(() => false);
    if (!this.coreCmd) this.found({ file });
    return `${version} is installed.`;
  }

  groups(): TermGroup[] {
    // This computer's home folder, so the window can tell its terminals apart from the ones in a project.
    return [...this.links.values()].map((l) => ({ machine: l.machine, state: l.state, error: l.error, terminals: l.terminals, ...(l.machine ? {} : { home: os.homedir() }) }));
  }

  /** Looks for terminals again, on this computer and every machine, without starting a server. */
  refresh(): void {
    for (const link of this.links.values()) link.refresh();
    if (Date.now() - this.machinesRead >= MACHINES_AGAIN_MS) void this.loadMachines();
  }

  /** The link to a machine's diptych-core (undefined for this computer), reading the list of machines if it is new. */
  async link(machine: string | undefined): Promise<CoreLink> {
    if (!this.core) throw new Error(coreMissingMessage(this.env));
    if (machine && !this.links.has(machine)) await this.loadMachines();
    const link = this.links.get(machine ?? '');
    if (!link) throw new Error(`There is no machine named ${machine}. Add one with: diptych-core machine add user@host`);
    return link;
  }

  /**
   * Starts a terminal: in `folder` when given (absolute, from the home folder, or `~/…`), else in
   * the home folder. Here the folder must be there; on a machine diptych-core is asked where it is.
   */
  async create(machine: string | undefined, size: { cols: number; rows: number }, folder?: string): Promise<TermRef> {
    let cwd = machine ? undefined : folderPath(undefined, folder);
    if (cwd !== undefined && !isFolder(cwd)) throw new Error(`There is no folder at ${cwd}.`);
    const link = await this.link(machine);
    try {
      if (machine && !link.open) this.on.notice(`Connecting to ${machine}…`, 'info');
      const ch = await link.connect(true);
      if (machine && folder) cwd = await folderOn(ch, machine, folderPath(machine, folder));
      const info = await ch.start(cwd === undefined ? size : { ...size, cwd });
      await link.readList();
      return machine ? { machine, id: info.id } : { id: info.id };
    } catch (err) {
      throw new Error(machine && link.state === 'unreachable' ? `Could not reach ${machine}: ${link.error}` : (err as Error).message);
    }
  }

  /**
   * Puts a terminal on screen under `seq`: its screen comes first, then what
   * it writes. Terminals shown under other numbers stay, one for each pane;
   * one shown under `seq` before is taken off first.
   */
  async attach(seq: number, ref: TermRef, size: { cols: number; rows: number }): Promise<AttachResult> {
    this.detach(seq);
    const link = this.links.get(ref.machine ?? '');
    if (!link) throw new Error(this.core ? `There is no machine named ${ref.machine}.` : coreMissingMessage(this.env));
    if (this.shown.size >= MAX_SHOWN) throw new Error(`At most ${MAX_SHOWN} terminals can be on screen at once.`);
    const shown: Shown = { ref, seq, ended: false, att: null, pending: [], pendingBytes: 0, flushTimer: undefined };
    this.shown.set(seq, shown);
    const listed = link.terminals.find((t) => t.id === ref.id);
    if (listed?.waiting) return { state: 'waiting', info: listed };
    const current = () => this.shown.get(seq) === shown;
    let att: Attachment;
    try {
      att = await Attachment.open(
        link.target(),
        ref.id,
        size,
        {
          onData: (data) => {
            if (current()) this.queue(shown, data);
          },
          onExit: (exitCode) => {
            if (!current()) return;
            shown.ended = true;
            this.flush(shown);
            this.on.term({ kind: 'exit', seq, exitCode });
          },
        },
        // What the program wrote before comes too, so the window can scroll back through it.
        { history: HISTORY_LINES },
      );
    } catch (err) {
      if (current()) this.shown.delete(seq);
      throw err;
    }
    if (!current()) {
      att.detach();
      throw new Error('Another terminal was opened.');
    }
    shown.att = att;
    att.onClose(() => {
      if (shown.att !== att) return;
      shown.att = null;
      if (current() && !shown.ended) {
        this.flush(shown);
        this.on.term({ kind: 'lost', seq });
        this.on.notice(`Lost the connection to the terminal${here(ref.machine)}.`, 'error');
      }
    });
    const info: Term = { ...att.info, machine: ref.machine };
    return info.status === 'exited' ? { state: 'ended', info, exitCode: info.exit_code ?? null } : { state: 'running', info };
  }

  input(seq: number, data: string, binary: boolean): void {
    this.shown.get(seq)?.att?.write(binary ? Buffer.from(data, 'latin1') : data);
  }

  resize(seq: number, size: { cols: number; rows: number }): void {
    this.shown.get(seq)?.att?.resize(size.cols, size.rows);
  }

  /** Stops showing the terminal under `seq`, or every one; they keep running. */
  detach(seq?: number): void {
    for (const s of seq === undefined ? [...this.shown.values()] : [this.shown.get(seq)]) {
      if (!s) continue;
      this.shown.delete(s.seq);
      clearTimeout(s.flushTimer);
      s.flushTimer = undefined;
      s.pending = [];
      s.pendingBytes = 0;
      const att = s.att;
      s.att = null;
      att?.detach();
    }
  }

  /** Ends a terminal's program and removes it. */
  async kill(ref: TermRef): Promise<void> {
    const link = this.links.get(ref.machine ?? '');
    if (!link) return;
    const ch = await link.connect(false);
    for (const s of this.showing(ref)) this.detach(s.seq);
    await ch.kill(ref.id);
    await link.readList();
    this.on.notice('Terminal closed.', 'ok');
  }

  /** Runs a terminal that came back after a restart: its program again, or a shell in its folder. */
  async resume(ref: TermRef, shell: boolean): Promise<void> {
    if (this.resuming) return;
    const link = this.links.get(ref.machine ?? '');
    if (!link) return;
    this.resuming = true;
    try {
      const ch = await link.connect(false);
      try {
        await ch.resume(ref.id, shell);
      } catch (err) {
        if ((err as CoreError).code !== CoreErrorCode.notWaiting) throw err;
      }
      await link.readList();
    } finally {
      this.resuming = false;
    }
  }

  /**
   * The branch checked out in each folder on a machine and how far it is from its upstream. Only
   * reads: git names the branch and counts commits, and looks at no file in the folder.
   */
  async branches(machine: string | undefined, folders: string[]): Promise<SpaceBranch[]> {
    const link = await this.link(machine);
    let ch = this.gitChans.get(machine ?? '');
    if (!ch?.open) {
      ch = await CoreChannel.open(link.target(), { start: false });
      this.gitChans.set(machine ?? '', ch);
    }
    const chan = ch;
    const git = (cwd: string, args: string[]) =>
      chan.request<{ exit_code?: number; stdout: string }>('command.run', { argv: gitArgv(args), cwd, timeout_ms: BRANCH_TIMEOUT_MS, max_output: 4096, env: { LC_ALL: 'C' } });
    const out: SpaceBranch[] = [];
    for (const folder of folders) {
      try {
        const head = await git(folder, ['symbolic-ref', '--short', '-q', 'HEAD']);
        const branch = head.exit_code === 0 ? head.stdout.trim().slice(0, 200) : '';
        if (!branch) {
          out.push({ folder });
          continue;
        }
        const counts = await git(folder, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
        const m = counts.exit_code === 0 ? /^(\d+)\s+(\d+)/.exec(counts.stdout.trim()) : null;
        out.push(m ? { folder, branch, ahead: Number(m[1]), behind: Number(m[2]) } : { folder, branch });
      } catch {
        out.push({ folder });
      }
    }
    return out;
  }

  close(): void {
    clearInterval(this.timer);
    for (const ch of this.gitChans.values()) ch.close();
    this.gitChans.clear();
    this.detach();
    for (const link of this.links.values()) link.close();
    this.links.clear();
  }

  /** Where a terminal is on screen: in no pane, one, or more. */
  private showing(ref: TermRef): Shown[] {
    return [...this.shown.values()].filter((s) => s.ref.id === ref.id && s.ref.machine === ref.machine);
  }

  private isShown(ref: TermRef): boolean {
    return this.showing(ref).length > 0;
  }

  private queue(s: Shown, data: Buffer): void {
    s.pending.push(data);
    s.pendingBytes += data.length;
    if (s.pendingBytes >= BATCH_BYTES) this.flush(s);
    else s.flushTimer ??= setTimeout(() => this.flush(s), BATCH_MS);
  }

  private flush(s: Shown): void {
    clearTimeout(s.flushTimer);
    s.flushTimer = undefined;
    if (this.shown.get(s.seq) !== s || !s.pending.length) return;
    const data = s.pending.length === 1 ? s.pending[0]! : Buffer.concat(s.pending);
    s.pending = [];
    s.pendingBytes = 0;
    this.on.term({ kind: 'data', seq: s.seq, data });
  }

  /** A link's list or state changed: tell about what needs the user, then pass the list on. */
  private changed(link: CoreLink): void {
    const key = link.machine ?? '';
    if (this.links.get(key) !== link) return;
    // Tell about states that started since the last look. A terminal seen for
    // the first time is only noted: what it did before is old news.
    const seen = this.noted.get(key) ?? new Map<string, number>();
    const now = new Map<string, number>();
    for (const t of link.terminals) {
      const a = activityOf(t);
      const before = seen.get(t.id);
      now.set(t.id, Math.max(before ?? 0, a?.since ?? 0));
      if (a && before !== undefined && a.since > before && needsAttention(a.state)) this.on.activity(t, a, this.isShown(t));
    }
    this.noted.set(key, now);
    const told = this.waitingNoted.get(key) ?? new Set<string>();
    const waiting = link.terminals.filter((t) => t.waiting).map((t) => t.id);
    const fresh = waiting.filter((id) => !told.has(id)).length;
    this.waitingNoted.set(key, new Set(waiting));
    if (fresh > 0) {
      const after = link.machine ? `after ${link.machine} restarted` : 'after the restart';
      this.on.notice(fresh === 1 ? `A terminal came back ${after}; open it to run it again.` : `${fresh} terminals came back ${after}; open one to run it again.`, 'info');
    }
    // A terminal on screen is no longer listed: it was closed elsewhere.
    const gone = link.open ? [...this.shown.values()].filter((s) => (s.ref.machine ?? '') === key && !link.terminals.some((t) => t.id === s.ref.id)) : [];
    for (const s of gone) {
      this.detach(s.seq);
      this.on.term({ kind: 'closed', seq: s.seq });
    }
    if (new Set(gone.map((s) => s.ref.id)).size) this.on.notice(`The terminal${here(link.machine)} was closed.`, 'info');
    this.on.list(this.groups());
  }

  private tick(): void {
    for (const link of this.links.values()) link.tick();
    if (Date.now() - this.machinesRead >= MACHINES_MS) void this.loadMachines();
  }

  /** Reads the list of machines again and keeps a link to each. */
  private loadMachines(): Promise<void> {
    const core = this.core;
    if (!core) return Promise.resolve();
    if (this.machinesBusy) return this.machinesBusy;
    this.machinesRead = Date.now();
    const busy = listMachines(core)
      .then((names) => {
        if (!names) return;
        let changed = false;
        for (const [key, link] of [...this.links]) {
          if (!key || names.includes(key)) continue;
          link.close();
          this.links.delete(key);
          this.noted.delete(key);
          this.waitingNoted.delete(key);
          changed = true;
          const gone = [...this.shown.values()].filter((s) => s.ref.machine === key);
          for (const s of gone) {
            this.detach(s.seq);
            this.on.term({ kind: 'closed', seq: s.seq });
          }
          if (gone.length) this.on.notice(`The machine ${key} was removed.`, 'info');
        }
        for (const name of names) {
          if (this.links.has(name)) continue;
          const link = new CoreLink(core, name, (l) => this.changed(l));
          this.links.set(name, link);
          changed = true;
          link.refresh();
        }
        if (changed) this.on.list(this.groups());
      })
      .finally(() => {
        this.machinesBusy = null;
      });
    this.machinesBusy = busy;
    return busy;
  }
}
