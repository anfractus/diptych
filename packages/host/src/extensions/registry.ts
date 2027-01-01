// The extensions the service runs: what apps see of them, their keys and
// sign-ins, their models, and the replies they write.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  catalogEntry,
  compareVersions,
  shortName,
  type AccountEntry,
  type AccountStatus,
  type Catalog,
  type CatalogIndex,
  type DownloadState,
  type ExtensionInfo,
  type Library,
  type LibraryModel,
  type ModelInfo,
  type Secrets,
  type Usage,
} from '@diptych/protocol';
import { wireMessages } from '../core/parts.js';
import { ProviderError, type Credentials, type ExtensionSecrets, type SavedAccount, type StreamEvent, type StreamRequest } from '../core/types.js';
import { catalogAddress, downloadEntry, fetchCatalog } from './catalog.js';
import { cleanLine, cleanStream } from './clean.js';
import { copyIn, folderOf, moveIn, readInstalled, readManifest, removeFolders, writeInstalled, type Loaded } from './installed.js';
import { ExtensionProcess } from './process.js';

/** An extension with nothing to do for this long is stopped; it starts again when needed. */
const IDLE_MS = 10 * 60 * 1000;
/** A stopped reply that the extension does not end is given up on after this long. */
const STOP_GRACE_MS = 5000;
const MAX_SECRETS = 256 * 1024;
const MAX_MODELS = 500;
/** The catalog is read again when it is older than this. */
const CATALOG_FRESH_MS = 60 * 60 * 1000;
/** Updates are looked for soon after the service starts, then once a day. */
const UPDATE_FIRST_MS = 10_000;
const UPDATE_EVERY_MS = 24 * 60 * 60 * 1000;
/** How long an extension has to say whether it can chat. */
const STATUS_MS = 10_000;
/** Apps hear how a download goes this often at most. */
const PROGRESS_MS = 250;
const MAX_DOWNLOADS = 3;
const MAX_LIBRARY = 500;
/** A model name to download: letters, digits and a few marks, such as "qwen3.5:4b" or "hf.co/org/model:q4". */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

export interface RegistryDeps {
  version: string;
  creds(): Credentials;
  saveCreds(c: Credentials): void;
  /** An extension was added or removed, or an account changed. */
  changed(): void;
  warning?(message: string): void;
  signinFinished(extension: string, ok: boolean, message?: string, account?: string): void;
  /** How a model download is going. */
  progress?(state: DownloadState, chatModel?: string | null): void;
  /** A download started or ended. */
  busyChanged?(): void;
}

interface Download {
  sid: string;
  state: DownloadState;
  stopping?: boolean;
  ended?: boolean;
  sentAt: number;
  timer?: NodeJS.Timeout;
}

interface Stream {
  extension: string;
  push(ev: StreamEvent): void;
}

/** The account kept before an extension took several has this id. */
const FIRST_ACCOUNT = 'first';
/** How apps name one of an extension's accounts. */
export const ACCOUNT_ID = /^[a-z0-9]{1,32}$/;
const newAccountId = () => randomBytes(6).toString('hex');

/** Whether apps list an account: one that can chat, or one to sign in to again. */
const listed = (a: SavedAccount): boolean => a.status?.configured === true || Boolean(a.status?.account);

const count = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0);

function cleanStatus(v: unknown): AccountStatus {
  const s = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const out: AccountStatus = { configured: s.configured === true };
  const account = cleanLine(s.account, 200);
  const detail = cleanLine(s.detail, 300);
  const link = cleanLine(s.link, 300);
  if (account) out.account = account;
  if (detail) out.detail = detail;
  if (/^https?:\/\//.test(link)) out.link = link;
  return out;
}

/** Secrets an extension sent, if they can be kept. */
function checkSecrets(v: unknown): Secrets {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ProviderError('The extension sent secrets that cannot be kept.', 'bad_secrets');
  if (JSON.stringify(v).length > MAX_SECRETS) throw new ProviderError('The extension sent secrets that are too large to keep.', 'bad_secrets');
  return v as Secrets;
}

function cleanUsage(v: unknown): Usage {
  const u = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const out: Usage = { inputTokens: count(u.inputTokens), outputTokens: count(u.outputTokens) };
  if (u.cachedInputTokens !== undefined) out.cachedInputTokens = count(u.cachedInputTokens);
  if (u.reasoningTokens !== undefined) out.reasoningTokens = count(u.reasoningTokens);
  return out;
}

const httpUrl = (v: unknown): string | undefined => {
  const s = cleanLine(v, 300);
  return /^https?:\/\//.test(s) ? s : undefined;
};

/** A model an extension offers to download, with nothing in it but what apps show. */
function cleanLibraryModel(v: unknown): LibraryModel | undefined {
  const m = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const id = cleanLine(m.id, 200);
  if (!MODEL_NAME.test(id)) return undefined;
  const out: LibraryModel = { id, label: cleanLine(m.label, 100) || id, installed: m.installed === true };
  if (m.chat === false) out.chat = false;
  if (typeof m.bytes === 'number' && Number.isFinite(m.bytes) && m.bytes > 0) out.bytes = Math.round(m.bytes);
  if (typeof m.memoryGb === 'number' && Number.isFinite(m.memoryGb) && m.memoryGb > 0 && m.memoryGb < 10_000) out.memoryGb = m.memoryGb;
  const license = cleanLine(m.license, 100);
  if (license) out.license = license;
  const licenseUrl = httpUrl(m.licenseUrl);
  if (licenseUrl) out.licenseUrl = licenseUrl;
  const page = httpUrl(m.page);
  if (page) out.page = page;
  if (typeof m.thinking === 'boolean') out.thinking = m.thinking;
  if (typeof m.images === 'boolean') out.images = m.images;
  const note = cleanLine(m.note, 100);
  if (note) out.note = note;
  return out;
}

/** A model name to download, or an error saying it is not one. */
export function modelName(v: unknown): string {
  const name = typeof v === 'string' ? v.trim() : '';
  if (!MODEL_NAME.test(name)) throw new ProviderError('That is not a model name. Names look like qwen3.5:4b.', 'bad_model');
  return name;
}

/** The address to open for signing in: a web page, never anything else. */
function signInUrl(v: unknown, name: string): string {
  let url: URL | undefined;
  try {
    url = new URL(String(v));
  } catch {
    // not an address
  }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) throw new ProviderError(`${name} gave a sign-in address that cannot be opened.`, 'bad_url');
  return url.href;
}

export class Extensions {
  private loaded: Loaded[];
  private procs = new Map<string, ExtensionProcess>();
  private models = new Map<string, ModelInfo[]>();
  private streams = new Map<string, Stream>();
  private idleTimer: NodeJS.Timeout;
  /** A sign-in in progress; for an extension that takes several accounts, the account it is for, and the one it ended up with. */
  private signin?: { id: string; timer: NodeJS.Timeout; saveError?: string; account?: string; landed?: string };
  private catalog?: { index: CatalogIndex; at: number };
  private catalogReading?: Promise<CatalogIndex>;
  private installing = new Set<string>();
  /** Newer versions in the catalog, by extension. */
  private updates = new Map<string, string>();
  private updateTimers: NodeJS.Timeout[] = [];
  /** Whether extensions with nothing to set up said they can chat, when last asked. */
  private live = new Map<string, AccountStatus>();
  private checking = new Map<string, Promise<AccountStatus>>();
  /** Models being downloaded, by extension and model. */
  private downloads = new Map<string, Download>();
  /** Problems found loading the extensions, for apps to show. */
  readonly problems: string[];

  constructor(private deps: RegistryDeps) {
    const { loaded, problems } = readInstalled();
    this.loaded = loaded;
    this.problems = problems;
    this.idleTimer = setInterval(() => this.stopIdle(), 60_000);
    this.idleTimer.unref();
    // Only extensions from the catalog are updated from it; with none, the catalog is not asked.
    const first = setTimeout(() => void this.lookForUpdates(), UPDATE_FIRST_MS);
    const daily = setInterval(() => void this.lookForUpdates(), UPDATE_EVERY_MS);
    first.unref();
    daily.unref();
    this.updateTimers = [first, daily];
  }

  /** How many models are being downloaded. */
  get downloading(): number {
    return this.downloads.size;
  }

  /** The extension being signed in to, if any. */
  get signingIn(): string | undefined {
    return this.signin?.id;
  }

  find(id: string): Loaded | undefined {
    return this.loaded.find((l) => l.id === id);
  }

  infos(): ExtensionInfo[] {
    return this.loaded.map((l) => {
      const p = l.manifest.provider;
      return {
        id: l.id,
        name: l.manifest.name,
        publisher: l.manifest.publisher,
        version: l.version,
        description: l.manifest.description,
        license: l.manifest.license,
        mark: p.mark,
        billing: p.billing,
        auth: p.auth,
        thinking: p.thinking,
        downloads: p.downloads === true,
        local: l.source === 'local',
        ...(this.updates.has(l.id) ? { update: this.updates.get(l.id) } : {}),
        status: this.status(l),
        ...(this.many(l) ? { accounts: this.accountsOf(l.id) } : {}),
      };
    });
  }

  /** The catalog, read again if asked to or if it is over an hour old. */
  async readCatalog(refresh = false): Promise<Catalog> {
    const index = await this.catalogIndex(refresh);
    return { entries: index.extensions.map(catalogEntry), fetchedAt: new Date(this.catalog?.at ?? Date.now()).toISOString() };
  }

  private async catalogIndex(refresh: boolean): Promise<CatalogIndex> {
    if (!refresh && this.catalog && Date.now() - this.catalog.at < CATALOG_FRESH_MS) return this.catalog.index;
    // Asked for twice at once, it is read once.
    this.catalogReading ??= fetchCatalog(this.deps.version)
      .then(({ index }) => {
        this.catalog = { index, at: Date.now() };
        this.noteUpdates(index);
        return index;
      })
      .finally(() => (this.catalogReading = undefined));
    return this.catalogReading;
  }

  /** Which extensions from the catalog have a newer version there; apps hear of a change. */
  private noteUpdates(index: CatalogIndex): void {
    const next = new Map<string, string>();
    for (const l of this.loaded) {
      if (l.source !== 'catalog') continue;
      const e = index.extensions.find((x) => x.id === l.id);
      if (e && catalogEntry(e).unsupported === undefined && compareVersions(e.version, l.version) > 0) next.set(l.id, e.version);
    }
    const same = next.size === this.updates.size && [...next].every(([id, v]) => this.updates.get(id) === v);
    this.updates = next;
    if (!same) this.deps.changed();
  }

  private async lookForUpdates(): Promise<void> {
    if (!this.loaded.some((l) => l.source === 'catalog')) return;
    await this.catalogIndex(true).catch(() => undefined);
  }

  /** Installs an extension from the catalog, or updates it to the catalog's version. Its key or sign-in stays. */
  async install(id: string): Promise<void> {
    if (this.installing.has(id)) throw new ProviderError('That extension is being installed already.', 'installing');
    let index = await this.catalogIndex(false);
    // Something new in the catalog may not be in the copy read earlier.
    if (!index.extensions.some((e) => e.id === id)) index = await this.catalogIndex(true);
    const entry = index.extensions.find((e) => e.id === id);
    if (!entry) throw new ProviderError('That extension is not in the catalog.', 'not_in_catalog');
    const unsupported = catalogEntry(entry).unsupported;
    if (unsupported === 'newer') throw new ProviderError(`${entry.name} needs a newer version of Diptych. Update Diptych, then install it.`, 'needs_newer');
    if (unsupported === 'older') throw new ProviderError(`${entry.name} was made for an older version of Diptych and cannot be installed.`, 'needs_older');
    const had = this.find(id);
    if (had?.source === 'catalog' && had.version === entry.version) return;
    this.installing.add(id);
    let dir: string | undefined;
    try {
      this.refuseIfReplying(id, entry.name);
      dir = await downloadEntry(entry, catalogAddress().loopback, this.deps.version);
      const manifest = readManifest(dir);
      if (manifest.id !== entry.id || manifest.version !== entry.version) {
        throw new ProviderError(`${entry.name} was not installed: its files are not the version the catalog lists.`, 'download_mismatch');
      }
      // A reply may have started while it was downloading.
      this.refuseIfReplying(id, entry.name);
      await this.procs.get(id)?.stop();
      moveIn(dir, manifest);
      dir = undefined;
      this.updates.delete(id);
      this.added({ id, version: entry.version, source: 'catalog', installedAt: new Date().toISOString() });
    } finally {
      this.installing.delete(id);
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** An extension writing a reply or downloading a model is not replaced or removed under it. */
  private refuseIfReplying(id: string, name: string): void {
    if ([...this.streams.values()].some((s) => s.extension === id)) throw new ProviderError(`${name} is writing a reply. Try again when it is done.`, 'busy');
    if ([...this.downloads.values()].some((d) => d.state.extension === id)) throw new ProviderError(`${name} is downloading a model. Try again when it is done, or stop it.`, 'busy');
  }

  /** Whether the extension can chat: its key is there, its sign-in is good, or it needs nothing. */
  status(l: Loaded): AccountStatus {
    const saved = this.deps.creds().extensions?.[l.id];
    const auth = l.manifest.provider.auth;
    if (auth.type === 'apiKey') {
      const key = saved?.secrets?.apiKey;
      return { configured: typeof key === 'string' && key.length > 0, link: auth.keyUrl };
    }
    if (auth.type === 'signin') return saved?.status ? cleanStatus(saved.status) : { configured: false };
    return this.live.get(l.id) ?? (saved?.status ? cleanStatus(saved.status) : { configured: true });
  }

  /**
   * Asks an extension with nothing to set up whether it can chat now, such as
   * whether the program it needs is running; apps hear if that changed.
   */
  async check(id: string): Promise<AccountStatus> {
    const l = this.need(id);
    if (l.manifest.provider.auth.type !== 'none') return this.status(l);
    let asking = this.checking.get(id);
    if (!asking) {
      asking = this.proc(l)
        .request('account.status', this.asking(id), { timeoutMs: STATUS_MS })
        .then(cleanStatus, (err: Error) => ({ configured: false, detail: cleanLine(err?.message, 300) || `${l.manifest.name} is not ready.` }))
        .then((next) => {
          const before = JSON.stringify(this.status(l));
          if (this.find(id) === l) this.live.set(id, next);
          if (JSON.stringify(next) !== before) this.deps.changed();
          return next;
        })
        .finally(() => this.checking.delete(id));
      this.checking.set(id, asking);
    }
    return asking;
  }

  /** Whether an extension can chat; one with nothing to set up that was not ready is asked again. */
  async ready(l: Loaded): Promise<AccountStatus> {
    const st = this.status(l);
    if (st.configured || l.manifest.provider.auth.type !== 'none') return st;
    return this.check(l.id);
  }

  /** After a failure, an extension with nothing to set up is asked whether it is still ready. */
  private recheck(l: Loaded): void {
    if (l.manifest.provider.auth.type === 'none') void this.check(l.id).catch(() => undefined);
  }

  /** How to set an extension up, in a few words for an error message. */
  setupHint(l: Loaded): string {
    const name = l.manifest.name;
    const auth = l.manifest.provider.auth;
    if (auth.type === 'apiKey') return `${name} needs your API key. Add it in Settings, or type /key ${shortName(l.id)}.`;
    if (auth.type === 'signin') return this.status(l).detail ?? `Sign in to ${name} in Settings, or type /login ${shortName(l.id)}.`;
    return this.status(l).detail ?? `${name} is not ready.`;
  }

  async listModels(id: string): Promise<ModelInfo[]> {
    const l = this.need(id);
    const res = await this.proc(l)
      .request('models.list', this.asking(id))
      .catch((err) => {
        this.recheck(l);
        throw err;
      });
    const seen = new Set<string>();
    const models: ModelInfo[] = [];
    for (const m of Array.isArray(res?.models) ? res.models.slice(0, MAX_MODELS) : []) {
      const mid = cleanLine(m?.id, 200);
      if (!mid || seen.has(mid)) continue;
      seen.add(mid);
      const info: ModelInfo = { id: mid, label: cleanLine(m.label, 100) || mid, provider: id };
      if (typeof m.thinking === 'boolean') info.thinking = m.thinking;
      if (typeof m.images === 'boolean') info.images = m.images;
      const note = cleanLine(m.note, 100);
      if (note) info.note = note;
      models.push(info);
    }
    this.models.set(id, models);
    return models;
  }

  /** What is known of a model: from the last list, or a new one. Undefined if it cannot be found out. */
  async modelInfo(id: string, model: string): Promise<ModelInfo | undefined> {
    const known = this.models.get(id)?.find((m) => m.id === model);
    if (known) return known;
    const listed = await this.listModels(id).catch(() => []);
    return listed.find((m) => m.id === model);
  }

  /** Writes a reply: what the model writes, as it comes. */
  async *stream(id: string, req: StreamRequest, images: boolean, signal: AbortSignal): AsyncGenerator<StreamEvent> {
    const l = this.need(id);
    const proc = this.proc(l);
    const sid = randomBytes(8).toString('hex');
    const queue: StreamEvent[] = [];
    let wake: (() => void) | undefined;
    let finished = false;
    let failure: unknown;
    const finish = (err?: unknown) => {
      if (finished) return;
      finished = true;
      failure = err;
      wake?.();
    };
    this.streams.set(sid, {
      extension: id,
      push: (ev) => {
        queue.push(ev);
        wake?.();
      },
    });
    let grace: NodeJS.Timeout | undefined;
    const onAbort = () => {
      proc.notify('chat.cancel', { id: sid });
      grace = setTimeout(() => finish(new ProviderError('Stopped.', 'aborted')), STOP_GRACE_MS);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    proc
      .request(
        'chat.stream',
        {
          id: sid,
          ...this.asking(id),
          model: req.model,
          messages: wireMessages(req.messages, images),
          system: req.system,
          thinking: req.thinking,
          effort: req.effort,
        },
        { timeoutMs: 0 },
      )
      .then(
        () => finish(),
        (err) => {
          if (!signal.aborted) this.recheck(l);
          finish(err);
        },
      );
    try {
      for (;;) {
        while (queue.length) yield queue.shift()!;
        if (finished) break;
        await new Promise<void>((r) => (wake = r));
        wake = undefined;
      }
      while (queue.length) yield queue.shift()!;
      if (failure) throw failure;
    } finally {
      clearTimeout(grace);
      signal.removeEventListener('abort', onAbort);
      this.streams.delete(sid);
    }
  }

  /** The models an extension can download, with the downloads in progress. */
  async library(id: string): Promise<Library> {
    const l = this.needDownloads(id);
    const res = await this.proc(l).request('models.library', this.asking(id));
    const seen = new Set<string>();
    const models: LibraryModel[] = [];
    for (const v of Array.isArray(res?.models) ? res.models.slice(0, MAX_LIBRARY) : []) {
      const m = cleanLibraryModel(v);
      if (!m || seen.has(m.id)) continue;
      seen.add(m.id);
      models.push(m);
    }
    const out: Library = { models, downloads: this.downloadsOf(id) };
    const more = httpUrl(res?.moreUrl);
    if (more) out.moreUrl = more;
    return out;
  }

  private downloadsOf(id: string): DownloadState[] {
    return [...this.downloads.values()].filter((d) => d.state.extension === id).map((d) => ({ ...d.state }));
  }

  /** Starts downloading a model; apps hear how it goes, and once more when it ends. */
  download(id: string, model: string): DownloadState {
    const l = this.needDownloads(id);
    const name = modelName(model);
    const key = `${id}\n${name}`;
    const had = this.downloads.get(key);
    if (had) return { ...had.state };
    if (this.downloads.size >= MAX_DOWNLOADS) throw new ProviderError(`Up to ${MAX_DOWNLOADS} models download at once. Wait for one to finish.`, 'too_many');
    const d: Download = { sid: randomBytes(8).toString('hex'), state: { extension: id, model: name, status: 'Starting', state: 'downloading' }, sentAt: 0 };
    this.downloads.set(key, d);
    this.deps.busyChanged?.();
    this.sendProgress(d);
    this.proc(l)
      .request('models.download', { id: d.sid, model: name, ...this.asking(id) }, { timeoutMs: 0 })
      .then(
        (result) => {
          const chatModel = result?.chatModel ?? name;
          const canChat = result?.chatModel !== null && typeof chatModel === 'string' && MODEL_NAME.test(chatModel);
          this.endDownload(key, d, d.stopping ? 'stopped' : 'done', undefined, canChat ? chatModel : null);
        },
        (err: Error) => this.endDownload(key, d, d.stopping ? 'stopped' : 'failed', d.stopping ? undefined : err?.message),
      );
    return { ...d.state };
  }

  /** Stops a download; what came so far may be kept by the extension for next time. */
  cancelDownload(id: string, model: string): void {
    const key = `${id}\n${modelName(model)}`;
    const d = this.downloads.get(key);
    if (!d || d.stopping) return;
    d.stopping = true;
    this.procs.get(id)?.notify('models.cancel', { id: d.sid });
    setTimeout(() => this.endDownload(key, d, 'stopped'), STOP_GRACE_MS).unref();
  }

  /** Deletes a downloaded model. */
  async removeModel(id: string, model: string): Promise<Library> {
    const l = this.needDownloads(id);
    const name = modelName(model);
    if (this.downloads.has(`${id}\n${name}`)) throw new ProviderError('That model is downloading. Stop the download first.', 'busy');
    await this.proc(l).request('models.remove', { model: name, ...this.asking(id) });
    this.models.delete(id);
    return this.library(id);
  }

  private needDownloads(id: string): Loaded {
    const l = this.need(id);
    if (!l.manifest.provider.downloads) throw new ProviderError(`${l.manifest.name} does not download models.`, 'no_downloads');
    return l;
  }

  private endDownload(key: string, d: Download, state: DownloadState['state'], message?: string, chatModel?: string | null): void {
    if (d.ended) return;
    d.ended = true;
    clearTimeout(d.timer);
    if (this.downloads.get(key) === d) this.downloads.delete(key);
    d.state = { ...d.state, state, status: state === 'done' ? 'Done' : state === 'stopped' ? 'Stopped' : 'Failed' };
    const why = cleanLine(message, 1000);
    if (why) d.state.message = why;
    if (state === 'done') this.models.delete(d.state.extension);
    this.deps.progress?.({ ...d.state }, chatModel);
    this.deps.busyChanged?.();
  }

  /** Tells apps how a download goes, a few times a second at most. */
  private sendProgress(d: Download): void {
    if (d.ended || d.timer) return;
    const wait = d.sentAt + PROGRESS_MS - Date.now();
    if (wait > 0) {
      d.timer = setTimeout(() => {
        d.timer = undefined;
        this.sendProgress(d);
      }, wait);
      return;
    }
    d.sentAt = Date.now();
    this.deps.progress?.({ ...d.state });
  }

  setKey(id: string, apiKey: string): void {
    const l = this.need(id);
    if (l.manifest.provider.auth.type !== 'apiKey') throw new ProviderError(`${l.manifest.name} is not set up with a key.`, 'no_key_auth');
    this.keep(id, { apiKey }, undefined);
  }

  /**
   * Starts signing in. For an extension that takes several accounts: to the one
   * in use, to `account` again, or with `add` to another one, which is put in use.
   */
  async signIn(id: string, opts: { account?: string; add?: boolean } = {}): Promise<{ url: string }> {
    const l = this.need(id);
    if (l.manifest.provider.auth.type !== 'signin') throw new ProviderError(`${l.manifest.name} has no sign-in.`, 'no_signin');
    let params: { secrets: Secrets; account?: string; add?: boolean };
    if (!this.many(l)) {
      if (opts.account !== undefined || opts.add) throw new ProviderError(`${l.manifest.name} takes one account.`, 'one_account');
      params = { secrets: this.secrets(id) };
    } else {
      const list = this.kept(id);
      if (opts.account !== undefined) {
        const a = list.find((x) => x.account === opts.account && listed(x));
        if (!a) throw new ProviderError('That account is not signed in here.', 'no_account');
        params = { secrets: a.secrets, account: a.account };
      } else if (opts.add && list.some(listed)) {
        // The secrets of the account in use go along for what is kept for this computer.
        params = { secrets: list[0].secrets, account: newAccountId(), add: true };
      } else params = { secrets: list[0]?.secrets ?? {}, account: list[0]?.account ?? newAccountId() };
    }
    if (this.signin && this.signin.id !== id) await this.cancelSignIn();
    this.endSignIn();
    // The extension gives up after a few minutes; so does the service, a little later.
    this.signin = { id, timer: setTimeout(() => this.endSignIn(), 6 * 60 * 1000), account: params.account };
    try {
      const res = await this.proc(l).request('signin.start', params, { timeoutMs: 30_000 });
      return { url: signInUrl(res?.url, l.manifest.name) };
    } catch (err) {
      this.endSignIn();
      throw err;
    }
  }

  async cancelSignIn(): Promise<void> {
    const s = this.signin;
    if (!s) return;
    const proc = this.procs.get(s.id);
    await proc?.request('signin.cancel', {}, { timeoutMs: 5000 }).catch(() => undefined);
  }

  /**
   * Signs out of the account in use, or of `account`. An extension that takes
   * several accounts forgets it, unless it is the last one; another one that can
   * chat takes the place of the one in use.
   */
  async signOut(id: string, account?: string): Promise<{ revoked: boolean }> {
    const l = this.need(id);
    if (l.manifest.provider.auth.type !== 'signin') throw new ProviderError(`${l.manifest.name} has no sign-in.`, 'no_signin');
    if (!this.many(l)) {
      if (account !== undefined) throw new ProviderError(`${l.manifest.name} takes one account.`, 'one_account');
      const res = await this.proc(l).request('signout', { secrets: this.secrets(id) });
      this.keep(id, res?.secrets, res?.status);
      return { revoked: res?.revoked === true };
    }
    const a = account === undefined ? this.kept(id)[0] : this.kept(id).find((x) => x.account === account && listed(x));
    if (account !== undefined && !a) throw new ProviderError('That account is not signed in here.', 'no_account');
    const res = await this.proc(l).request('signout', a ? { secrets: a.secrets, account: a.account } : { secrets: {} });
    const secrets = checkSecrets(res?.secrets);
    const status = res?.status === undefined ? undefined : cleanStatus(res.status);
    // Read again: accounts may have changed while it was signing out.
    const list = this.kept(id);
    const at = a ? list.findIndex((x) => x.account === a.account) : -1;
    if (at >= 0) {
      if (list.length > 1) {
        list.splice(at, 1);
        const ready = list.findIndex((x) => x.status?.configured === true);
        if (at === 0 && ready > 0) list.unshift(...list.splice(ready, 1));
      } else list[0] = { account: list[0].account, secrets, ...(status ? { status } : {}) };
      this.keepAll(id, list);
    }
    return { revoked: res?.revoked === true };
  }

  /** Puts another of the accounts of an extension that takes several in use. */
  useAccount(id: string, account: string): void {
    const l = this.need(id);
    if (!this.many(l)) throw new ProviderError(`${l.manifest.name} takes one account.`, 'one_account');
    const list = this.kept(id);
    const at = list.findIndex((a) => a.account === account && listed(a));
    if (at < 0) throw new ProviderError('That account is not signed in here.', 'no_account');
    if (at === 0) return;
    list.unshift(...list.splice(at, 1));
    this.keepAll(id, list);
  }

  /** Adds an extension from a folder, as it is. */
  async addLocal(folder: string): Promise<void> {
    if (!path.isAbsolute(folder)) throw new ProviderError('Give the full path of the extension folder.', 'bad_path');
    const manifest = readManifest(folder);
    this.refuseIfReplying(manifest.id, manifest.name);
    await this.procs.get(manifest.id)?.stop();
    copyIn(folder, manifest);
    this.added({ id: manifest.id, version: manifest.version, source: 'local', installedAt: new Date().toISOString() });
  }

  async remove(id: string): Promise<void> {
    const l = this.need(id);
    this.refuseIfReplying(id, l.manifest.name);
    if (this.signin?.id === id) this.endSignIn();
    await this.procs.get(id)?.stop();
    this.procs.delete(id);
    this.loaded = this.loaded.filter((x) => x !== l);
    writeInstalled(this.loaded);
    removeFolders(id);
    this.models.delete(id);
    this.updates.delete(id);
    this.live.delete(id);
    this.deps.changed();
  }

  /** Stops every extension, for the service to exit. */
  async stopAll(): Promise<void> {
    clearInterval(this.idleTimer);
    for (const d of this.downloads.values()) clearTimeout(d.timer);
    for (const timer of this.updateTimers) clearTimeout(timer);
    clearTimeout(this.signin?.timer);
    await Promise.all([...this.procs.values()].map((p) => p.stop()));
  }

  /** Puts a newly copied extension in the list, in place of an older version. */
  private added(entry: { id: string; version: string; source: 'catalog' | 'local'; installedAt: string }): void {
    const dir = folderOf(entry.id, entry.version);
    const next: Loaded = { ...entry, manifest: readManifest(dir), dir };
    const at = this.loaded.findIndex((x) => x.id === entry.id);
    if (at >= 0) this.loaded[at] = next;
    else this.loaded.push(next);
    writeInstalled(this.loaded);
    removeFolders(entry.id, entry.version);
    this.procs.delete(entry.id);
    this.models.delete(entry.id);
    this.live.delete(entry.id);
    this.deps.changed();
  }

  private need(id: string): Loaded {
    const l = this.find(id);
    if (!l) throw new ProviderError('That extension is not installed. Add it in Extensions.', 'not_installed');
    return l;
  }

  private secrets(id: string): Secrets {
    return this.deps.creds().extensions?.[id]?.secrets ?? {};
  }

  /** Whether an extension takes several accounts. */
  private many(l: Loaded): boolean {
    const a = l.manifest.provider.auth;
    return a.type === 'signin' && a.multipleAccounts === true;
  }

  /** What a request carries: the secrets in use, and for an extension that takes several accounts, whose they are. */
  private asking(id: string): { secrets: Secrets; account?: string } {
    const e = this.deps.creds().extensions?.[id];
    const l = this.find(id);
    if (!e?.secrets || !l || !this.many(l)) return { secrets: e?.secrets ?? {} };
    return { secrets: e.secrets, account: e.account ?? FIRST_ACCOUNT };
  }

  /** The accounts kept for an extension that takes several, the one in use first. */
  private kept(id: string): SavedAccount[] {
    const e = this.deps.creds().extensions?.[id];
    const list: SavedAccount[] = [];
    if (e?.secrets) list.push({ account: e.account ?? FIRST_ACCOUNT, ...(e.key ? { key: e.key } : {}), secrets: e.secrets, ...(e.status ? { status: cleanStatus(e.status) } : {}) });
    for (const o of Array.isArray(e?.others) ? e.others : []) {
      if (!o || typeof o.account !== 'string' || !o.secrets || typeof o.secrets !== 'object' || list.some((x) => x.account === o.account)) continue;
      list.push({ account: o.account, ...(typeof o.key === 'string' ? { key: o.key } : {}), secrets: o.secrets, ...(o.status ? { status: cleanStatus(o.status) } : {}) });
    }
    return list;
  }

  /** The accounts apps list for an extension that takes several, in a steady order. */
  private accountsOf(id: string): AccountEntry[] {
    return this.kept(id)
      .map((a, i) => ({ a, active: i === 0 }))
      .filter(({ a }) => listed(a))
      .map(({ a, active }): AccountEntry => ({
        id: a.account,
        ...(a.status?.account ? { account: a.status.account } : {}),
        configured: a.status?.configured === true,
        ...(a.status?.detail ? { detail: a.status.detail } : {}),
        active,
      }))
      .sort((x, y) => (x.account ?? '').localeCompare(y.account ?? '') || x.id.localeCompare(y.id));
  }

  /** Keeps the accounts of an extension that takes several, the one in use first. */
  private keepAll(id: string, list: SavedAccount[]): void {
    const [use, ...others] = list;
    const entry: ExtensionSecrets = use
      ? { secrets: use.secrets, ...(use.status ? { status: use.status } : {}), account: use.account, ...(use.key ? { key: use.key } : {}), ...(others.length ? { others } : {}) }
      : {};
    const c = this.deps.creds();
    this.deps.saveCreds({ ...c, extensions: { ...c.extensions, [id]: entry } });
    this.models.delete(id);
    this.deps.changed();
  }

  /**
   * New secrets from an extension that takes several accounts, kept with the
   * account they are for. Those of a sign-in to another account add it, in use,
   * or replace the account with the same key; those for an account signed out
   * since are dropped.
   */
  private keepFor(id: string, p: Record<string, unknown>): void {
    const secrets = checkSecrets(p.secrets);
    const status = p.status === undefined ? undefined : cleanStatus(p.status);
    const key = typeof p.key === 'string' && p.key.length > 0 && p.key.length <= 200 ? p.key : undefined;
    const account = typeof p.account === 'string' ? p.account : undefined;
    const s = this.signin?.id === id ? this.signin : undefined;
    const list = this.kept(id);
    const at = account === undefined ? (list.length ? 0 : -1) : list.findIndex((a) => a.account === account);
    const fresh = (name: string): SavedAccount => ({ account: name, ...(key ? { key } : {}), secrets, ...(status ? { status } : {}) });
    if (at >= 0) {
      list[at] = { ...list[at], secrets, ...(status ? { status } : {}), ...(key ? { key } : {}) };
      if (s?.account === list[at].account) s.landed = list[at].account;
    } else if (account !== undefined && s?.account === account) {
      const same = key ? list.findIndex((a) => a.key === key) : -1;
      const next = fresh(same >= 0 ? list[same].account : account);
      if (same >= 0) this.signOutReplaced(id, list.splice(same, 1)[0], secrets);
      list.unshift(next);
      s.landed = next.account;
    } else if (account === undefined) list.push(fresh(FIRST_ACCOUNT));
    else return;
    this.keepAll(id, list);
  }

  /**
   * An account that a new sign-in to the same person replaced: its own sign-in ends, in the
   * background, unless it is the new one. Whatever that saves is dropped: it names no account kept.
   */
  private signOutReplaced(id: string, old: SavedAccount, secrets: Secrets): void {
    const l = this.find(id);
    if (!l || JSON.stringify(old.secrets) === JSON.stringify(secrets)) return;
    this.proc(l).request('signout', { secrets: old.secrets, account: newAccountId() }).catch(() => undefined);
  }

  /** Keeps an extension's new secrets and status. */
  private keep(id: string, secrets: unknown, status: unknown): void {
    const c = this.deps.creds();
    const entry = { secrets: checkSecrets(secrets), ...(status === undefined ? {} : { status: cleanStatus(status) }) };
    this.deps.saveCreds({ ...c, extensions: { ...c.extensions, [id]: entry } });
    this.models.delete(id);
    this.deps.changed();
  }

  private proc(l: Loaded): ExtensionProcess {
    let p = this.procs.get(l.id);
    if (p && p.dir === l.dir) return p;
    p = new ExtensionProcess(l.manifest, l.dir, {
      version: this.deps.version,
      notice: (method, params) => this.notice(l.id, method, params),
      exited: () => {
        if (this.signin?.id === l.id) {
          this.endSignIn();
          this.deps.signinFinished(l.id, false, `${l.manifest.name} stopped while signing in.`);
        }
      },
    });
    this.procs.set(l.id, p);
    return p;
  }

  /** A notice from an extension; it may speak only of its own replies and secrets. */
  private notice(id: string, method: string, params: unknown): void {
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    if (method === 'chat.text' || method === 'chat.reasoning' || method === 'chat.usage') {
      const s = this.streams.get(String(p.id));
      if (!s || s.extension !== id) return;
      if (method === 'chat.usage') {
        const ev: StreamEvent = { type: 'usage', usage: cleanUsage(p.usage) };
        if (typeof p.costUsd === 'number' && Number.isFinite(p.costUsd) && p.costUsd >= 0) ev.costUsd = p.costUsd;
        const model = cleanLine(p.model, 200);
        if (model) ev.model = model;
        s.push(ev);
        return;
      }
      const text = cleanStream(p.text);
      if (text) s.push({ type: method === 'chat.text' ? 'text' : 'reasoning', text });
      return;
    }
    if (method === 'models.progress') {
      const d = [...this.downloads.values()].find((x) => x.sid === String(p.id) && x.state.extension === id);
      if (!d || d.ended) return;
      d.state.status = cleanLine(p.status, 100) || d.state.status;
      const done = typeof p.completed === 'number' && Number.isFinite(p.completed) && p.completed >= 0 ? p.completed : undefined;
      const all = typeof p.total === 'number' && Number.isFinite(p.total) && p.total > 0 ? p.total : undefined;
      // Words alone, such as "Checking the download", keep the bytes counted so far.
      if (all !== undefined && done !== undefined) {
        d.state.total = all;
        d.state.completed = Math.min(done, all);
      }
      this.sendProgress(d);
      return;
    }
    if (method === 'secrets.update') {
      try {
        const l = this.find(id);
        if (l && this.many(l)) this.keepFor(id, p);
        else this.keep(id, p.secrets, p.status);
      } catch {
        const message = 'Could not save the updated sign-in securely. Check your credential store and sign in again.';
        if (this.signin?.id === id) this.signin.saveError = message;
        else this.deps.warning?.(message);
      }
      return;
    }
    if (method === 'signin.finished' && this.signin?.id === id) {
      const { saveError, landed } = this.signin;
      this.endSignIn();
      const l = this.find(id);
      const account = !l ? undefined : this.many(l) ? this.kept(id).find((a) => a.account === landed)?.status?.account : this.status(l).account;
      const message = cleanLine(p.message, 500) || undefined;
      this.deps.signinFinished(id, p.ok === true && !saveError, saveError ?? message, account);
    }
  }

  private endSignIn(): void {
    clearTimeout(this.signin?.timer);
    this.signin = undefined;
  }

  private stopIdle(): void {
    for (const [id, p] of this.procs) {
      if (!p.running || p.busy || this.signin?.id === id) continue;
      if (Date.now() - p.lastUsed > IDLE_MS) void p.stop();
    }
  }
}

