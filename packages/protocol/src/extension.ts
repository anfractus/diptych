/**
 * Extensions bring the models Diptych chats with. Each one is a folder with an
 * `extension.json` manifest and one JavaScript file, run by the chat service in
 * a process of its own that may read nothing but its own folder.
 *
 * The service and an extension talk over the extension's stdin and stdout:
 * JSON-RPC 2.0, one message per line. Keys and tokens stay with the service,
 * which hands an extension its own with each request; an extension keeps nothing.
 *
 * This file imports nothing, so extensions can use it as it is.
 */
import type { AccountStatus, Billing, CatalogEntry, Effort, ExtensionAuth, ExtensionInfo, LibraryModel, Role, Usage } from './types.js';

/** Bumped when a change would break extensions written for an older service. */
export const EXTENSION_PROTOCOL = 1;

/** `publisher.name`, such as "anfractus.claude": lower-case letters, digits and dashes. */
export const EXTENSION_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export interface ExtensionManifest {
  id: string;
  name: string;
  /** major.minor.patch */
  version: string;
  publisher: string;
  description: string;
  /** An SPDX license id, such as "Apache-2.0". */
  license: string;
  /** The JavaScript file to run, beside the manifest. */
  main: string;
  /** The EXTENSION_PROTOCOL it was written for. */
  protocol: number;
  provider: {
    mark: string;
    billing: Billing;
    auth: ExtensionAuth;
    thinking: boolean;
    downloads?: boolean;
  };
  /** Settings from the environment it may read; each name starts with DIPTYCH_. */
  env?: string[];
}

const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const MAIN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\.(?:mjs|js|cjs)$/;
const ENV_NAME = /^DIPTYCH_[A-Z0-9_]{1,60}$/;
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

function text(v: unknown, name: string, max: number, min = 1): string {
  if (typeof v !== 'string' || v.trim().length < min || v.length > max || HIDDEN.test(v)) {
    throw new Error(`${name} must be text of ${min ? `1 to ${max}` : `at most ${max}`} characters.`);
  }
  return v.trim();
}

function httpsUrl(v: unknown, name: string): string {
  const s = text(v, name, 300);
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    throw new Error(`${name} must be an https address.`);
  }
  if (url.protocol !== 'https:') throw new Error(`${name} must be an https address.`);
  return url.href;
}

function record(v: unknown, name: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${name} must be an object.`);
  return v as Record<string, unknown>;
}

/** Reads a manifest; the message says what is wrong with one that cannot be used. */
export function checkManifest(v: unknown): ExtensionManifest {
  const m = record(v, 'The manifest');
  if (typeof m.id !== 'string' || !EXTENSION_ID.test(m.id)) throw new Error('id must look like publisher.name, in lower-case letters, digits and dashes.');
  if (typeof m.version !== 'string' || !VERSION.test(m.version)) throw new Error('version must look like 1.2.3.');
  if (typeof m.main !== 'string' || !MAIN.test(m.main)) throw new Error('main must name a .mjs, .js or .cjs file beside the manifest.');
  if (m.protocol !== EXTENSION_PROTOCOL) throw new Error(`protocol must be ${EXTENSION_PROTOCOL}.`);
  const p = record(m.provider, 'provider');
  if (typeof p.mark !== 'string' || !/^[A-Z0-9]$/.test(p.mark)) throw new Error('provider.mark must be one capital letter or digit.');
  if (p.billing !== 'api' && p.billing !== 'plan' && p.billing !== 'local') throw new Error('provider.billing must be api, plan or local.');
  const a = record(p.auth, 'provider.auth');
  let auth: ExtensionAuth;
  if (a.type === 'apiKey') auth = a.keyUrl === undefined ? { type: 'apiKey' } : { type: 'apiKey', keyUrl: httpsUrl(a.keyUrl, 'provider.auth.keyUrl') };
  else if (a.type === 'signin') {
    if (a.multipleAccounts !== undefined && typeof a.multipleAccounts !== 'boolean') throw new Error('provider.auth.multipleAccounts must be true or false.');
    auth = { type: 'signin', label: text(a.label, 'provider.auth.label', 40), ...(a.multipleAccounts === true ? { multipleAccounts: true } : {}) };
  }
  else if (a.type === 'none') auth = { type: 'none' };
  else throw new Error('provider.auth.type must be apiKey, signin or none.');
  if (typeof p.thinking !== 'boolean') throw new Error('provider.thinking must be true or false.');
  if (p.downloads !== undefined && typeof p.downloads !== 'boolean') throw new Error('provider.downloads must be true or false.');
  if (m.env !== undefined && (!Array.isArray(m.env) || m.env.length > 10 || !m.env.every((e) => typeof e === 'string' && ENV_NAME.test(e)))) {
    throw new Error('env must list up to 10 names that start with DIPTYCH_.');
  }
  return {
    id: m.id,
    name: text(m.name, 'name', 40),
    version: m.version,
    publisher: text(m.publisher, 'publisher', 60),
    description: text(m.description, 'description', 300, 0),
    license: text(m.license, 'license', 60),
    main: m.main,
    protocol: EXTENSION_PROTOCOL,
    provider: { mark: p.mark, billing: p.billing, auth, thinking: p.thinking, downloads: p.downloads === true },
    env: m.env as string[] | undefined,
  };
}

/** -1, 0 or 1, as version `a` is older than, the same as or newer than `b` (both 1.2.3). */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1;
  return 0;
}

// ---------- The catalog ----------
//
// The catalog is one JSON file, `index.json`, listing the extensions that have
// been reviewed. Each lists its files by address and SHA-256, so what is
// installed is exactly what was reviewed, wherever the files are kept.

export const CATALOG_SCHEMA = 1;

export interface CatalogFile {
  /** Where it goes in the extension's folder: folders separated by /. */
  path: string;
  url: string;
  sha256: string;
  size: number;
}

/** A catalog entry with what installing it takes. */
export interface CatalogSource extends Omit<CatalogEntry, 'unsupported'> {
  /** The EXTENSION_PROTOCOL it was written for. */
  protocol: number;
  files: CatalogFile[];
}

export interface CatalogIndex {
  schema: number;
  extensions: CatalogSource[];
}

export const CATALOG_LIMITS = { entries: 1000, files: 100, fileBytes: 50 * 1024 * 1024, totalBytes: 200 * 1024 * 1024 };

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
// Names Windows keeps for devices, with or without an extension.
const DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

/** A file's place in an extension's folder: no way out of it, and a name every system can hold. */
function filePath(v: unknown): string {
  if (typeof v !== 'string' || v.length > 300) throw new Error('a file path is not valid.');
  const parts = v.split('/');
  if (parts.length > 5 || !parts.every((p) => SEGMENT.test(p) && !DEVICE.test(p) && !p.endsWith('.'))) throw new Error(`the file path ${JSON.stringify(v.slice(0, 80))} is not allowed.`);
  return v;
}

/** An address to download from: https, or a test server on this computer when `loopback` allows it. */
export function downloadUrl(v: unknown, loopback = false): string {
  let url: URL | undefined;
  try {
    url = new URL(String(v));
  } catch {
    // not an address
  }
  const local = url?.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]');
  if (!url || (url.protocol !== 'https:' && !(loopback && local))) throw new Error('a file address must be https.');
  return url.href;
}

function catalogSource(v: unknown, loopback: boolean): CatalogSource {
  const e = record(v, 'An entry');
  if (typeof e.id !== 'string' || !EXTENSION_ID.test(e.id)) throw new Error('its id is not valid.');
  if (typeof e.version !== 'string' || !VERSION.test(e.version)) throw new Error('its version must look like 1.2.3.');
  if (typeof e.mark !== 'string' || !/^[A-Z0-9]$/.test(e.mark)) throw new Error('its mark must be one capital letter or digit.');
  if (e.billing !== 'api' && e.billing !== 'plan' && e.billing !== 'local') throw new Error('its billing must be api, plan or local.');
  if (e.auth !== 'apiKey' && e.auth !== 'signin' && e.auth !== 'none') throw new Error('its auth must be apiKey, signin or none.');
  if (!Number.isInteger(e.protocol) || (e.protocol as number) < 1) throw new Error('its protocol must be a whole number.');
  if (!Array.isArray(e.files) || e.files.length < 1 || e.files.length > CATALOG_LIMITS.files) throw new Error(`it must list 1 to ${CATALOG_LIMITS.files} files.`);
  const seen = new Set<string>();
  let total = 0;
  const files = e.files.map((f): CatalogFile => {
    const r = record(f, 'A file');
    const p = filePath(r.path);
    // Folders that differ only in case are one folder on Windows and macOS.
    if (seen.has(p.toLowerCase())) throw new Error(`it lists ${p} twice.`);
    seen.add(p.toLowerCase());
    if (typeof r.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(r.sha256)) throw new Error(`the SHA-256 of ${p} is not valid.`);
    if (!Number.isInteger(r.size) || (r.size as number) < 0 || (r.size as number) > CATALOG_LIMITS.fileBytes) throw new Error(`the size of ${p} is not valid.`);
    total += r.size as number;
    return { path: p, url: downloadUrl(r.url, loopback), sha256: r.sha256, size: r.size as number };
  });
  if (!seen.has('extension.json')) throw new Error('it has no extension.json.');
  if (total > CATALOG_LIMITS.totalBytes) throw new Error('its files are too large.');
  const out: CatalogSource = {
    id: e.id,
    name: text(e.name, 'its name', 40),
    publisher: text(e.publisher, 'its publisher', 60),
    verified: e.verified === true,
    description: text(e.description, 'its description', 300, 0),
    version: e.version,
    license: text(e.license, 'its license', 60),
    mark: e.mark,
    billing: e.billing,
    auth: e.auth,
    protocol: e.protocol as number,
    files,
  };
  if (e.homepage !== undefined) out.homepage = httpsUrl(e.homepage, 'its homepage');
  return out;
}

/**
 * Reads a catalog. An entry that cannot be used is left out, with a line saying
 * why, so one mistake does not hide the rest; a catalog that is not one at all
 * is an error.
 */
export function checkCatalog(v: unknown, opts: { loopback?: boolean } = {}): { index: CatalogIndex; skipped: string[] } {
  const c = record(v, 'The catalog');
  if (c.schema !== CATALOG_SCHEMA) throw new Error(`The catalog's schema must be ${CATALOG_SCHEMA}.`);
  if (!Array.isArray(c.extensions) || c.extensions.length > CATALOG_LIMITS.entries) throw new Error(`The catalog must list up to ${CATALOG_LIMITS.entries} extensions.`);
  const extensions: CatalogSource[] = [];
  const skipped: string[] = [];
  const ids = new Set<string>();
  c.extensions.forEach((raw, i) => {
    const label = raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string' ? String((raw as { id: string }).id).slice(0, 80) : `entry ${i + 1}`;
    try {
      const e = catalogSource(raw, opts.loopback === true);
      if (ids.has(e.id)) throw new Error('it is listed twice.');
      ids.add(e.id);
      extensions.push(e);
    } catch (err) {
      skipped.push(`${label}: ${(err as Error).message}`);
    }
  });
  return { index: { schema: CATALOG_SCHEMA, extensions }, skipped };
}

/** What apps see of a catalog entry. */
export function catalogEntry(s: CatalogSource): CatalogEntry {
  const { protocol, files: _files, ...entry } = s;
  if (protocol > EXTENSION_PROTOCOL) return { ...entry, unsupported: 'newer' };
  if (protocol < EXTENSION_PROTOCOL) return { ...entry, unsupported: 'older' };
  return entry;
}

/** What an extension keeps with the service: its key or sign-in, as it chooses. */
export type Secrets = Record<string, unknown>;

/** A file of a message: text files and pictures, in base64. */
export interface WireFile {
  name: string;
  type: string;
  kind: 'image' | 'text';
  data: string;
}

/** A message of the chat so far. Replies that failed are left out. */
export interface WireMessage {
  role: Role;
  content: string;
  files?: WireFile[];
}

/** A model an extension offers. */
export interface ExtensionModel {
  id: string;
  label: string;
  /** Can it think before it answers? */
  thinking?: boolean;
  /** Can it read pictures? Unknown when not set. */
  images?: boolean;
  /** A few words about it, such as "fastest". */
  note?: string;
}

/** A model an extension can download, for one whose manifest sets `provider.downloads`. */
export type ExtensionLibraryModel = LibraryModel;

/**
 * For an extension that takes several accounts, the requests that carry secrets
 * also name the account they belong to. Its `secrets.update` notices name it
 * back, so what it saves goes to that account, even after another one is put
 * in use.
 */
export interface AccountParams {
  secrets: Secrets;
  account?: string;
}

export interface StreamParams extends AccountParams {
  /** Names this reply in the notices about it. */
  id: string;
  model: string;
  messages: WireMessage[];
  system?: string;
  thinking: boolean;
  effort: Effort;
}

/** Requests from the service to an extension. */
export interface ExtensionMethods {
  initialize: { params: { protocol: number; host: { name: string; version: string } }; result: { protocol: number } };
  /** Whether the extension can chat right now, for those with nothing to set up. */
  'account.status': { params: AccountParams; result: AccountStatus };
  'models.list': { params: AccountParams; result: { models: ExtensionModel[] } };
  /** Writes a reply with `chat.*` notices; answers once it is done. */
  'chat.stream': { params: StreamParams; result: Record<string, never> };
  /**
   * Starts signing in. The service opens the address in the browser; `signin.finished` follows.
   * With `add`, to another account, not the one the secrets are for: they are passed for
   * what the extension keeps for this computer whatever the account.
   */
  'signin.start': { params: AccountParams & { add?: boolean }; result: { url: string } };
  'signin.cancel': { params: Record<string, never>; result: Record<string, never> };
  signout: { params: AccountParams; result: { secrets: Secrets; status: AccountStatus; revoked: boolean } };
  /** The models it can download, and whether each is here. For an extension whose manifest sets `provider.downloads`. */
  'models.library': { params: AccountParams; result: { models: ExtensionLibraryModel[]; moreUrl?: string } };
  /** Downloads a model, telling how it goes with `models.progress`; answers once it is here. */
  'models.download': { params: AccountParams & { id: string; model: string }; result: { chatModel?: string | null } };
  /** Deletes a downloaded model. */
  'models.remove': { params: AccountParams & { model: string }; result: Record<string, never> };
}

/** Notices from the service to an extension. */
export interface ServiceNotices {
  /** Stop writing this reply. */
  'chat.cancel': { id: string };
  /** Stop this download. */
  'models.cancel': { id: string };
}

/** Notices from an extension to the service. */
export interface ExtensionNotices {
  'chat.text': { id: string; text: string };
  'chat.reasoning': { id: string; text: string };
  /** `model` names the model that wrote the reply, when another one took over. */
  'chat.usage': { id: string; usage: Usage; costUsd?: number; model?: string };
  /**
   * Keep these instead of the secrets kept so far, such as a refreshed sign-in.
   * `account` is the one the request named. After signing in, `key` tells one
   * account from another: signing in to an account kept already replaces it.
   */
  'secrets.update': { secrets: Secrets; status: AccountStatus; account?: string; key?: string };
  'signin.finished': { ok: boolean; message?: string };
  /** How a download is going: what it is doing, and bytes so far and in all once they are known. */
  'models.progress': { id: string; status: string; completed?: number; total?: number };
}

/** The error code of a failure the person can read as it is. */
export const EXTENSION_FAILED = -32002;

/** The providers built into Diptych before extensions, and the extensions that took their place. */
export const LEGACY_PROVIDERS: Record<string, { id: string; name: string; usageUrl?: string }> = {
  deepseek: { id: 'anfractus.deepseek', name: 'DeepSeek' },
  chatgpt: { id: 'anfractus.chatgpt', name: 'ChatGPT', usageUrl: 'https://chatgpt.com/settings/usage' },
  openai: { id: 'anfractus.openai', name: 'OpenAI' },
  claude: { id: 'anfractus.claude', name: 'Claude' },
};

/** The extension id for a provider saved before extensions; other ids stay as they are. */
export const currentProvider = (id: string): string => (Object.hasOwn(LEGACY_PROVIDERS, id) ? LEGACY_PROVIDERS[id].id : id);

/** The name an extension goes by in commands: the part after the dot. */
export const shortName = (id: string): string => id.slice(id.indexOf('.') + 1);

/** A provider's name and letter, also for one that is no longer installed. */
export function providerLook(id: string, extensions: readonly ExtensionInfo[]): { name: string; mark: string } {
  const ext = extensions.find((e) => e.id === id);
  if (ext) return { name: ext.name, mark: ext.mark };
  const legacy = Object.values(LEGACY_PROVIDERS).find((p) => p.id === id);
  const name = legacy?.name ?? (shortName(id) || id);
  return { name, mark: (name[0] ?? '?').toUpperCase() };
}

/** The extension an app's command means, installed or in the catalog: its full id, the name after the dot, or the name it shows. */
export function findExtension<T extends { id: string; name: string }>(extensions: readonly T[], name: string): T | undefined {
  const n = name.trim().toLowerCase();
  return extensions.find((e) => e.id === n) ?? extensions.find((e) => shortName(e.id) === n) ?? extensions.find((e) => e.name.toLowerCase() === n);
}
