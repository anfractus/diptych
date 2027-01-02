// Requests from the window are checked here before anything acts on them.
// The window shows text from chats, terminals and other machines; if a page
// ever ran something it should not, it still could only ask for these.
import { NAME_MAX } from '@diptych/client/files/actions.js';
import { CHANGE_KINDS, COMMIT_MESSAGE_MAX, type Change, type ChangeKind, type ChangeSide } from '@diptych/client/files/git.js';
import type { TermRef } from '@diptych/client/terminal/link.js';
import { ATTACH_LIMITS } from '@diptych/protocol/attachments.js';
import { EXTENSION_ID } from '@diptych/protocol/extension.js';
import { ACCOUNT_ID } from '@diptych/protocol/rpc.js';
import { CHAT_METHODS, FILES_ACTIONS, SETTINGS_PAGES, type ChatMethod, type FilesAction, type FilesKind, type MakeKind, type PreferencesPatch, type SettingsPageId, type SignInOptions, type WindowTheme } from '../shared/api.js';

/** The same rule diptych-core has for machine names. */
const MACHINE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const TERM_ID = /^[A-Za-z0-9._-]{1,64}$/;
/** The most text one key press or paste may carry. */
export const MAX_INPUT = 1024 * 1024;

export class BadRequest extends Error {}

export function chatMethod(v: unknown): ChatMethod {
  if (typeof v === 'string' && (CHAT_METHODS as readonly string[]).includes(v)) return v as ChatMethod;
  throw new BadRequest('The window may not ask for that.');
}

/** The most base64 text the files of one message may come to. */
const MAX_FILES_TEXT = Math.ceil(ATTACH_LIMITS.totalBytes / 3) * 4 + ATTACH_LIMITS.files * 4;

/**
 * A chat request's parameters. The service checks every field; here the files
 * of a message are only held to their number and size, so no window can send
 * more than a message may carry.
 */
export function chatParams(method: ChatMethod, v: unknown): Record<string, unknown> {
  const p = plainObject(v);
  if (method !== 'chat.send' || p.attachments === undefined) return p;
  const list = p.attachments;
  if (!Array.isArray(list) || list.length > ATTACH_LIMITS.files) throw new BadRequest('Bad files.');
  let total = 0;
  for (const f of list) {
    const o = plainObject(f);
    if (typeof o.name !== 'string' || o.name.length > 1000 || typeof o.type !== 'string' || o.type.length > 200 || typeof o.data !== 'string') throw new BadRequest('Bad files.');
    total += o.data.length;
  }
  if (total > MAX_FILES_TEXT) throw new BadRequest('The files are too large.');
  return p;
}

export function plainObject(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype) return v as Record<string, unknown>;
  throw new BadRequest('Bad request.');
}

/** A machine's name, or undefined for this computer. */
export function machine(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'string' && MACHINE.test(v)) return v;
  throw new BadRequest('Bad machine name.');
}

export function termRef(v: unknown): TermRef {
  const o = plainObject(v);
  if (typeof o.id !== 'string' || !TERM_ID.test(o.id)) throw new BadRequest('Bad terminal.');
  const m = machine(o.machine);
  return m ? { machine: m, id: o.id } : { id: o.id };
}

export function size(cols: unknown, rows: unknown): { cols: number; rows: number } {
  const ok = (n: unknown, max: number): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= max;
  if (!ok(cols, 1000) || !ok(rows, 500)) throw new BadRequest('Bad size.');
  return { cols, rows };
}

export function seq(v: unknown): number {
  if (Number.isSafeInteger(v) && (v as number) >= 0) return v as number;
  throw new BadRequest('Bad request.');
}

export function text(v: unknown, max = MAX_INPUT): string {
  if (typeof v === 'string' && v.length <= max) return v;
  throw new BadRequest('Bad text.');
}

export function filesKind(v: unknown): FilesKind {
  if (v === 'tree' || v === 'changes') return v;
  throw new BadRequest('Bad request.');
}

export function filesAction(v: unknown): FilesAction {
  if (typeof v === 'string' && (FILES_ACTIONS as readonly string[]).includes(v)) return v as FilesAction;
  throw new BadRequest('Bad request.');
}

/** A path of a file or folder, on this computer or a machine. */
export function filePath(v: unknown): string {
  if (typeof v === 'string' && v.length > 0 && v.length <= 4096 && !v.includes('\0')) return v;
  throw new BadRequest('Bad path.');
}

/** What the tree makes. */
export function makeKind(v: unknown): MakeKind {
  if (v === 'file' || v === 'folder') return v;
  throw new BadRequest('Bad request.');
}

/** A name for a file or a folder; the file view holds it to its machine's rules. */
export function fileName(v: unknown): string {
  if (typeof v === 'string' && v.length > 0 && v.length <= NAME_MAX && !v.includes('\0')) return v;
  throw new BadRequest('Bad name.');
}

/** A change in a repository, as the window was shown it; anything else in it is left out. */
export function change(v: unknown): Change {
  if (!v || typeof v !== 'object') throw new BadRequest('Bad change.');
  const o = v as Record<string, unknown>;
  const count = (n: unknown) => (n === undefined ? undefined : Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : bad());
  const bad = (): never => {
    throw new BadRequest('Bad change.');
  };
  if (!(CHANGE_KINDS as readonly unknown[]).includes(o.kind) || (o.side !== 'staged' && o.side !== 'unstaged')) bad();
  if (o.binary !== undefined && typeof o.binary !== 'boolean') bad();
  const c: Change = { path: filePath(o.path), kind: o.kind as ChangeKind, side: o.side as ChangeSide };
  if (o.from !== undefined) c.from = filePath(o.from);
  const added = count(o.added);
  const removed = count(o.removed);
  if (added !== undefined) c.added = added;
  if (removed !== undefined) c.removed = removed;
  if (o.binary !== undefined) c.binary = o.binary as boolean;
  return c;
}

/** Changes shown in the window, at most 100000. */
export function changes(v: unknown): Change[] {
  if (Array.isArray(v) && v.length <= 100000) return v.map(change);
  throw new BadRequest('Bad changes.');
}

/** What tells a change apart: its side and path. */
export function changeKey(v: unknown): string {
  if (typeof v === 'string' && v.length > 0 && v.length <= 4200 && !v.includes('\0')) return v;
  throw new BadRequest('Bad change.');
}

export function commitMessage(v: unknown): string {
  return text(v, COMMIT_MESSAGE_MAX);
}

/** The folders of the spaces in the list, at most 64. */
export function folders(v: unknown): string[] {
  if (Array.isArray(v) && v.length <= 64) return v.map(filePath);
  throw new BadRequest('Bad folders.');
}

export function optionalPath(v: unknown): string | undefined {
  return v === undefined || v === null || v === '' ? undefined : filePath(v);
}

export function settingsPage(v: unknown): SettingsPageId {
  if (typeof v === 'string' && (SETTINGS_PAGES as readonly string[]).includes(v)) return v as SettingsPageId;
  throw new BadRequest('Bad request.');
}

export function windowTheme(v: unknown): WindowTheme {
  if (v === 'light' || v === 'dark') return v;
  throw new BadRequest('Bad request.');
}

/** A yes or a no, and nothing else. */
export function flag(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  throw new BadRequest('Bad request.');
}

/** A web address to open in the browser; anything else is refused. */

export function webLink(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length > 8192) return undefined;
  try {
    const url = new URL(v);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

// ---------- The settings ----------

/** An extension's id, such as anfractus.claude. */
export function extensionId(v: unknown): string {
  if (typeof v === 'string' && EXTENSION_ID.test(v)) return v;
  throw new BadRequest('Bad extension.');
}

/** One of an extension's accounts, as the service names it. */
export function accountId(v: unknown): string {
  if (typeof v === 'string' && ACCOUNT_ID.test(v)) return v;
  throw new BadRequest('Bad account.');
}

/** How to sign in: to another account, to one again, or as usual. */
export function signInOptions(v: unknown): SignInOptions {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new BadRequest('Bad sign-in.');
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 'account' && k !== 'add')) throw new BadRequest('Bad sign-in.');
  if (o.add !== undefined && typeof o.add !== 'boolean') throw new BadRequest('Bad sign-in.');
  if (o.add && o.account !== undefined) throw new BadRequest('Bad sign-in.');
  return { ...(o.account === undefined ? {} : { account: accountId(o.account) }), ...(o.add ? { add: true } : {}) };
}

/** A key as typed or pasted: one line, no spaces. Nothing here shows it, logs it or puts it in a message. */
export function apiKey(v: unknown): string {
  if (typeof v !== 'string') throw new BadRequest('Bad key.');
  const key = v.trim();
  if (!key) throw new BadRequest('Enter a key first.');
  if (key.length > 1000 || /[\s\x00-\x1f\x7f]/.test(key)) throw new BadRequest('That does not look like a key: a key is one line, without spaces.');
  return key;
}

/** The preferences the settings may change. */
export function preferencesPatch(v: unknown): PreferencesPatch {
  const out: PreferencesPatch = {};
  for (const [k, val] of Object.entries(plainObject(v))) {
    if (k === 'systemPrompt') {
      if (typeof val !== 'string' || val.length > 100_000) throw new BadRequest('The system prompt is too long.');
      out.systemPrompt = val;
    } else if (k === 'effort') {
      if (val !== 'low' && val !== 'high' && val !== 'max') throw new BadRequest('Bad request.');
      out.effort = val;
    } else if (k === 'currency') {
      if (val === null) {
        out.currency = null;
        continue;
      }
      const c = plainObject(val);
      const code = typeof c.code === 'string' ? c.code.trim().toUpperCase() : '';
      if (!/^[A-Z]{3}$/.test(code) || typeof c.rate !== 'number' || !Number.isFinite(c.rate) || c.rate <= 0 || c.rate > 1e9) {
        throw new BadRequest('A currency needs a three-letter code and a rate above zero.');
      }
      out.currency = { code, rate: c.rate };
    } else if (k === 'budget') {
      if (val === null) out.budget = null;
      else if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0 || val > 1e9) throw new BadRequest('A budget needs an amount above zero.');
      else out.budget = val;
    } else throw new BadRequest('Bad request.');
  }
  return out;
}
