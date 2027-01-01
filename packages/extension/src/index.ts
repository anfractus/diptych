/**
 * Write a Diptych extension: describe how to list your models and write a
 * reply, and `serve` does the talking with Diptych.
 *
 *   import { serve } from '@diptych/extension';
 *   serve({
 *     async models() { return [{ id: 'echo', label: 'Echo' }]; },
 *     async chat(c) { c.text(c.messages.at(-1)?.content ?? ''); },
 *   });
 *
 * An extension runs in a process of its own that may read only its own folder:
 * it cannot write files or start programs, and keeps nothing between requests.
 * Its key or sign-in comes with each request as `secrets`; to change them (a
 * refreshed sign-in, say), call `save`.
 *
 * An extension that signs in can take several accounts, one of them in use at a
 * time: set `provider.auth.multipleAccounts` in its manifest, give `signIn` a
 * `key` for each account and handle `add`. Diptych keeps each account's secrets
 * apart and gives each request those of one account; `save` keeps them with it.
 *
 * An extension whose models run on this computer can offer models to download:
 * set `provider.downloads` in its manifest and give `library`, `download` and
 * `removeModel`.
 */
import { EXTENSION_FAILED, EXTENSION_PROTOCOL } from '@diptych/protocol/extension.js';
import type { ExtensionLibraryModel, ExtensionMethods, ExtensionModel, ExtensionNotices, Secrets, StreamParams, WireFile, WireMessage } from '@diptych/protocol/extension.js';
import type { AccountStatus, Usage } from '@diptych/protocol/types.js';

export type { AccountStatus, Usage } from '@diptych/protocol/types.js';
export type { ExtensionLibraryModel, ExtensionModel, Secrets, WireFile, WireMessage } from '@diptych/protocol/extension.js';

/** A failure to show the person as it is. Never put a key or token in the message. */
export class ExtensionError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ExtensionError';
  }
}

/** Keeps new secrets with Diptych in place of the ones it has, with what they mean for the account. */
export type Save = (secrets: Secrets, status: AccountStatus) => void;

/** A reply to write. */
export interface Chat extends Omit<StreamParams, 'id' | 'account'> {
  /** Aborted when the person stops the reply. */
  signal: AbortSignal;
  text(text: string): void;
  reasoning(text: string): void;
  /** Tokens used, and the cost in USD for pay-as-you-go models. `model` when another model wrote the reply. */
  usage(usage: Usage, costUsd?: number, model?: string): void;
  save: Save;
}

export interface SignIn {
  secrets: Secrets;
  /**
   * Signing in to another account, for an extension that takes several: the
   * secrets are another account's. Keep from them only what is kept for this
   * computer whatever the account, and start a sign-in of its own.
   */
  add: boolean;
  /** Aborted when the person cancels. */
  signal: AbortSignal;
  /** Call once the sign-in page is ready: Diptych opens it in the browser. */
  open(url: string): void;
}

/** A model to download. */
export interface Download {
  secrets: Secrets;
  /** The name it is downloaded by, as the person gave it or as `library` listed it. */
  model: string;
  /** Aborted when the person stops the download. */
  signal: AbortSignal;
  /** Tells how it goes: what it is doing, in a few words, and bytes so far and in all once they are known. */
  progress(status: string, completed?: number, total?: number): void;
}

export interface Extension {
  models(ctx: { secrets: Secrets; save: Save }): Promise<ExtensionModel[]>;
  chat(chat: Chat): Promise<void>;
  /** For an extension with nothing to set up: can it chat right now? */
  status?(ctx: { secrets: Secrets }): Promise<AccountStatus>;
  /**
   * Signs in; resolves with what to keep once it is done. `key` tells one account
   * from another, for an extension that takes several: signing in to an account
   * kept already replaces it. Never a key or token; it stays with Diptych.
   */
  signIn?(s: SignIn): Promise<{ secrets: Secrets; status: AccountStatus; key?: string }>;
  signOut?(ctx: { secrets: Secrets }): Promise<{ secrets: Secrets; status: AccountStatus; revoked: boolean }>;
  /** The models it can download, and whether each is here; `moreUrl` is where to find others by name. */
  library?(ctx: { secrets: Secrets }): Promise<{ models: ExtensionLibraryModel[]; moreUrl?: string }>;
  /** Downloads a model; resolves once it is here. */
  download?(d: Download): Promise<void | { chatModel?: string | null }>;
  /** Deletes a downloaded model. */
  removeModel?(ctx: { secrets: Secrets; model: string }): Promise<void>;
}

const MAX_LINE = 16 * 1024 * 1024;

type Method = keyof ExtensionMethods;

/** Answers Diptych's requests on stdin and stdout until Diptych goes away. */
export function serve(ext: Extension): void {
  const write = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  const notify = <N extends keyof ExtensionNotices>(method: N, params: ExtensionNotices[N]) => write({ jsonrpc: '2.0', method, params });
  // What a request saves goes to the account it named, if it named one.
  const saver =
    (account: unknown, key?: string): Save =>
    (secrets, status) =>
      notify('secrets.update', { secrets, status, ...(typeof account === 'string' ? { account } : {}), ...(key ? { key } : {}) });
  const streams = new Map<string, AbortController>();
  const downloads = new Map<string, AbortController>();
  let signingIn: AbortController | undefined;

  const handlers: { [M in Method]: (params: any) => Promise<ExtensionMethods[M]['result']> } = {
    initialize: async () => ({ protocol: EXTENSION_PROTOCOL }),
    'account.status': async (p) => (ext.status ? ext.status({ secrets: p.secrets ?? {} }) : { configured: true }),
    'models.list': async (p) => ({ models: await ext.models({ secrets: p.secrets ?? {}, save: saver(p.account) }) }),
    'chat.stream': async (p: StreamParams) => {
      const ctrl = new AbortController();
      streams.set(p.id, ctrl);
      try {
        await ext.chat({
          secrets: p.secrets ?? {},
          model: p.model,
          messages: p.messages,
          system: p.system,
          thinking: p.thinking,
          effort: p.effort,
          signal: ctrl.signal,
          text: (text) => {
            if (text) notify('chat.text', { id: p.id, text });
          },
          reasoning: (text) => {
            if (text) notify('chat.reasoning', { id: p.id, text });
          },
          usage: (usage, costUsd, model) => notify('chat.usage', { id: p.id, usage, costUsd, model }),
          save: saver(p.account),
        });
        if (ctrl.signal.aborted) throw new ExtensionError('Stopped.', 'aborted');
        return {};
      } catch (err) {
        if (ctrl.signal.aborted) throw new ExtensionError('Stopped.', 'aborted');
        throw err;
      } finally {
        streams.delete(p.id);
      }
    },
    'signin.start': async (p) => {
      if (!ext.signIn) throw new ExtensionError('This extension has no sign-in.');
      signingIn?.abort();
      const ctrl = new AbortController();
      signingIn = ctrl;
      return new Promise((resolve, reject) => {
        let opened = false;
        ext
          .signIn!({
            secrets: p.secrets ?? {},
            add: p.add === true,
            signal: ctrl.signal,
            open: (url) => {
              opened = true;
              resolve({ url });
            },
          })
          .then(
            ({ secrets, status, key }) => {
              saver(p.account, typeof key === 'string' ? key : undefined)(secrets, status);
              if (opened) notify('signin.finished', { ok: true });
              else reject(new ExtensionError('The sign-in finished without a page to open.'));
            },
            (err: Error) => {
              if (opened) notify('signin.finished', { ok: false, message: err.message });
              else reject(err);
            },
          )
          .finally(() => {
            if (signingIn === ctrl) signingIn = undefined;
          });
      });
    },
    'signin.cancel': async () => {
      signingIn?.abort();
      return {};
    },
    signout: async (p) => {
      if (!ext.signOut) throw new ExtensionError('This extension has no sign-in.');
      return ext.signOut({ secrets: p.secrets ?? {} });
    },
    'models.library': async (p) => {
      if (!ext.library) throw new ExtensionError('This extension does not download models.');
      return ext.library({ secrets: p.secrets ?? {} });
    },
    'models.download': async (p) => {
      if (!ext.download) throw new ExtensionError('This extension does not download models.');
      const ctrl = new AbortController();
      downloads.set(p.id, ctrl);
      try {
        const result = await ext.download({
          secrets: p.secrets ?? {},
          model: String(p.model),
          signal: ctrl.signal,
          progress: (status, completed, total) => notify('models.progress', { id: p.id, status, completed, total }),
        });
        if (ctrl.signal.aborted) throw new ExtensionError('Stopped.', 'aborted');
        return result ?? {};
      } catch (err) {
        if (ctrl.signal.aborted) throw new ExtensionError('Stopped.', 'aborted');
        throw err;
      } finally {
        downloads.delete(p.id);
      }
    },
    'models.remove': async (p) => {
      if (!ext.removeModel) throw new ExtensionError('This extension does not download models.');
      await ext.removeModel({ secrets: p.secrets ?? {}, model: String(p.model) });
      return {};
    },
  };

  const receive = async (line: string) => {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg?.method === 'chat.cancel' && msg.id === undefined) {
      streams.get(String(msg.params?.id))?.abort();
      return;
    }
    if (msg?.method === 'models.cancel' && msg.id === undefined) {
      downloads.get(String(msg.params?.id))?.abort();
      return;
    }
    if (msg?.id === undefined || typeof msg.method !== 'string') return;
    const handler = Object.hasOwn(handlers, msg.method) ? handlers[msg.method as Method] : undefined;
    if (!handler) {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unknown method: ${String(msg.method).slice(0, 100)}` } });
      return;
    }
    try {
      write({ jsonrpc: '2.0', id: msg.id, result: await handler(msg.params ?? {}) });
    } catch (err) {
      const e = err as Error & { code?: unknown };
      const code = typeof e?.code === 'string' ? e.code : undefined;
      write({ jsonrpc: '2.0', id: msg.id, error: { code: EXTENSION_FAILED, message: e?.message || 'Something went wrong.', data: code ? { code } : undefined } });
    }
  };

  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buf += chunk;
    let start = 0;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n', start)) {
      const line = buf.slice(start, i);
      start = i + 1;
      if (line.trim()) void receive(line);
    }
    buf = buf.slice(start);
    if (buf.length > MAX_LINE) process.exit(1);
  });
  // Diptych went away: so does the extension.
  process.stdin.on('end', () => process.exit(0));
}

/** Each text file of a message between file tags, then the message's own words. */
export function textWithFiles(m: WireMessage): string {
  const docs = (m.files ?? [])
    .filter((f) => f.kind === 'text')
    .map((f) => `<file name="${f.name.replace(/"/g, "'")}">\n${Buffer.from(f.data, 'base64').toString('utf8')}\n</file>`);
  return docs.length ? `${docs.join('\n\n')}\n\n${m.content}`.trimEnd() : m.content;
}

/** The pictures of a message. */
export const imagesOf = (m: WireMessage): WireFile[] => (m.files ?? []).filter((f) => f.kind === 'image');

/** A picture as a data: address. */
export const dataUrl = (f: WireFile): string => `data:${f.type};base64,${f.data}`;

/** What a model writes, as it comes: words, thinking, then what it used. */
export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'usage'; usage: Usage; costUsd?: number; model?: string };

/** What a reply is written from. */
export type StreamInput = Pick<Chat, 'model' | 'messages' | 'system' | 'thinking' | 'effort'>;

/** Passes what a model writes on to Diptych. */
export async function pipe(events: AsyncIterable<StreamEvent>, chat: Chat): Promise<void> {
  for await (const ev of events) {
    if (ev.type === 'text') chat.text(ev.text);
    else if (ev.type === 'reasoning') chat.reasoning(ev.text);
    else chat.usage(ev.usage, ev.costUsd, ev.model);
  }
}
