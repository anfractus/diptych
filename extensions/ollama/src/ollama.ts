// Ollama runs open models on this computer and answers on 127.0.0.1:11434.
// This talks to it: whether it is running, the models it has, replies, and
// downloading and deleting models.
import { ExtensionError, imagesOf, textWithFiles } from '@diptych/extension';
import type { AccountStatus, Chat, Download, ExtensionLibraryModel, ExtensionModel } from '@diptych/extension';
import { LIBRARY, MORE_URL, fullName, labelOf } from './library.js';

const BASE = (process.env.DIPTYCH_OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const GET_OLLAMA = 'https://ollama.com/download';
const NOT_RUNNING = 'Ollama is not running. Install it from ollama.com and open it.';
/** Thinking turned on and off, and what each model can do, came in this version. */
const MIN_VERSION = [0, 9, 0];
/** A name Ollama downloads by: "qwen3.5:4b", "library/qwen3.5", "hf.co/org/model:q4". */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+){0,3}(?::[A-Za-z0-9._-]+)?$/;
const MAX_LINE = 16 * 1024 * 1024;
const JSON_HEADERS = { 'Content-Type': 'application/json' };

class NotRunning extends ExtensionError {
  constructor() {
    super(NOT_RUNNING, 'not_running');
  }
}

/** Asks Ollama; a connection that fails means it is not running. */
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(`${BASE}${path}`, init);
  } catch (err) {
    const signal = init.signal;
    if (signal?.aborted && (signal.reason as Error | undefined)?.name === 'TimeoutError') throw new ExtensionError('Ollama did not answer in time. Try again.', 'timeout');
    if (signal?.aborted) throw err;
    throw new NotRunning();
  }
}

const timeout = (ms: number) => AbortSignal.timeout(ms);

/** Ollama's own words for a failed request. */
async function failure(res: Response, model?: string): Promise<ExtensionError> {
  let said = '';
  try {
    const body = JSON.parse(await res.text());
    if (typeof body?.error === 'string') said = body.error;
  } catch {
    // no words
  }
  if (res.status === 404 && model) return new ExtensionError(`${model} is not on this computer. Download it in Extensions, under Ollama.`, 'not_found');
  return new ExtensionError(said ? `Ollama: ${said.slice(0, 300)}` : `Ollama could not do that (${res.status}).`, 'ollama');
}

/** What Ollama sends a line at a time. */
async function* lines(res: Response): AsyncGenerator<any> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const parse = (line: string) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new ExtensionError('Ollama sent something that is not an answer.', 'bad_answer');
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) yield parse(line);
    }
    if (buf.length > MAX_LINE) throw new ExtensionError('Ollama sent something that is not an answer.', 'bad_answer');
  }
  buf += decoder.decode();
  if (buf.trim()) yield parse(buf.trim());
}

const count = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0);

function tooOld(version: string): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!m) return false;
  const v = m.slice(1).map(Number);
  // A build of its own says 0.0.0.
  if (v.every((x) => x === 0)) return false;
  for (let i = 0; i < 3; i++) if (v[i] !== MIN_VERSION[i]) return v[i] < MIN_VERSION[i];
  return false;
}

/** Whether Ollama is running, and new enough. */
export async function status(): Promise<AccountStatus> {
  let version: unknown;
  try {
    const res = await fetch(`${BASE}/api/version`, { signal: timeout(3000) });
    if (res.ok) version = (await res.json())?.version;
  } catch {
    // not running
  }
  if (typeof version !== 'string') return { configured: false, detail: NOT_RUNNING, link: GET_OLLAMA };
  if (tooOld(version)) return { configured: false, detail: `Ollama ${version.slice(0, 20)} is too old. Update it from ollama.com.`, link: GET_OLLAMA };
  return { configured: true };
}

interface Tag {
  name?: string;
  model?: string;
  size?: number;
  digest?: string;
  details?: { parameter_size?: string; quantization_level?: string };
}

/** The models on this computer. */
async function tags(): Promise<Tag[]> {
  const res = await call('/api/tags', { signal: timeout(10_000) });
  if (!res.ok) throw await failure(res);
  const body = await res.json().catch(() => undefined);
  return Array.isArray(body?.models) ? body.models.slice(0, 200) : [];
}

const tagName = (t: Tag): string => (typeof t.model === 'string' && t.model) || (typeof t.name === 'string' && t.name) || '';
const tagNote = (t: Tag): string => [t.details?.parameter_size, t.details?.quantization_level].filter((x) => typeof x === 'string' && x).join(' · ');

interface Shown {
  capabilities?: string[];
  /** The ways it can think: true and false, or levels such as "low". */
  thinking?: unknown[];
  digest?: string;
}

/** What each model can do, kept until it changes. */
const shown = new Map<string, Shown>();

async function show(name: string, digest?: string): Promise<Shown> {
  const known = shown.get(name);
  if (known && (digest === undefined || known.digest === digest)) return known;
  const res = await call('/api/show', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ model: name }), signal: timeout(10_000) });
  if (!res.ok) throw await failure(res, name);
  const body = await res.json().catch(() => undefined);
  const out: Shown = { digest };
  if (Array.isArray(body?.capabilities)) out.capabilities = body.capabilities.filter((c: unknown) => typeof c === 'string');
  if (Array.isArray(body?.thinking?.values)) out.thinking = body.thinking.values;
  shown.set(name, out);
  return out;
}

const canChat = (caps?: string[]) => !caps?.length || caps.includes('completion');

export async function listModels(): Promise<ExtensionModel[]> {
  const found = await Promise.all(
    (await tags()).map(async (t): Promise<ExtensionModel | undefined> => {
      const name = tagName(t);
      if (!name) return undefined;
      const caps = (await show(name, t.digest).catch(() => undefined))?.capabilities;
      // Models that only turn text into numbers cannot chat.
      if (!canChat(caps)) return undefined;
      const m: ExtensionModel = { id: name, label: labelOf(name) ?? name };
      if (caps) {
        m.thinking = caps.includes('thinking');
        m.images = caps.includes('vision');
      }
      const note = tagNote(t);
      if (note) m.note = note;
      return m;
    }),
  );
  return found.filter((m): m is ExtensionModel => m !== undefined);
}

/** How to ask a model to think, or not: true or false, or a level for models that think in levels. */
function thinkFor(s: Shown | undefined, name: string, on: boolean, effort: Chat['effort']): boolean | string | undefined {
  if (!s?.capabilities?.includes('thinking')) return undefined;
  let levels = (s.thinking ?? []).filter((v): v is string => typeof v === 'string');
  if (!levels.length && /^gpt-oss(?::|$)/.test(name.split('/').pop() ?? '')) levels = ['low', 'medium', 'high'];
  if (!levels.length) return on;
  // A model that cannot stop thinking thinks as little as it can.
  if (!on) return s.thinking?.includes(false) ? false : levels[0];
  if (effort === 'low') return levels.includes('low') ? 'low' : levels[0];
  if (effort === 'max' && levels.includes('max')) return 'max';
  return levels.includes('high') ? 'high' : levels[levels.length - 1];
}

export async function chat(c: Chat): Promise<void> {
  const s = await show(c.model).catch((err) => {
    if (err instanceof ExtensionError && (err.code === 'not_running' || err.code === 'not_found')) throw err;
    return undefined;
  });
  const think = thinkFor(s, c.model, c.thinking, c.effort);
  const messages: { role: string; content: string; images?: string[] }[] = [];
  if (c.system?.trim()) messages.push({ role: 'system', content: c.system });
  for (const m of c.messages) {
    const pictures = imagesOf(m).map((f) => f.data);
    messages.push({ role: m.role, content: textWithFiles(m), ...(pictures.length ? { images: pictures } : {}) });
  }
  const res = await call('/api/chat', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ model: c.model, messages, stream: true, ...(think === undefined ? {} : { think }) }),
    signal: c.signal,
  });
  if (!res.ok) throw await failure(res, c.model);
  let finished = false;
  for await (const ev of lines(res)) {
    if (typeof ev?.error === 'string') throw new ExtensionError(`Ollama: ${ev.error.slice(0, 300)}`, 'ollama');
    const said = ev?.message;
    if (typeof said?.thinking === 'string' && said.thinking) c.reasoning(said.thinking);
    if (typeof said?.content === 'string' && said.content) c.text(said.content);
    if (ev?.done === true) {
      finished = true;
      c.usage({ inputTokens: count(ev.prompt_eval_count), outputTokens: count(ev.eval_count) });
    }
  }
  if (!finished) throw new ExtensionError('The reply from Ollama stopped before it was finished.', 'incomplete');
}

/** The models to download, and the ones on this computer. Without Ollama, none are here. */
export async function library(): Promise<{ models: ExtensionLibraryModel[]; moreUrl: string }> {
  let here: Tag[] = [];
  try {
    here = await tags();
  } catch (err) {
    if (!(err instanceof NotRunning)) throw err;
  }
  const installed = new Map(here.filter((t) => tagName(t)).map((t) => [fullName(tagName(t)), t]));
  const models: ExtensionLibraryModel[] = LIBRARY.map((m) => {
    const t = installed.get(m.id);
    return { ...m, installed: Boolean(t), ...(t && count(t.size) ? { bytes: count(t.size) } : {}) };
  });
  for (const [full, t] of installed) {
    if (LIBRARY.some((m) => m.id === full)) continue;
    const note = tagNote(t);
    models.push({ id: tagName(t), label: tagName(t), installed: true, ...(count(t.size) ? { bytes: count(t.size) } : {}), ...(note ? { note } : {}) });
  }
  await Promise.all(models.filter((m) => m.installed).map(async (m) => {
    const t = installed.get(fullName(m.id));
    const caps = (await show(m.id, t?.digest).catch(() => undefined))?.capabilities;
    if (!canChat(caps)) m.chat = false;
  }));
  return { models, moreUrl: MORE_URL };
}

function checkName(model: string): string {
  const name = model.trim();
  if (name.length > 200 || !NAME.test(name)) throw new ExtensionError('That is not a model name. Names look like qwen3.5:4b.', 'bad_model');
  return name;
}

/** Ollama's words while downloading, in ours. */
function stepOf(status: string): string {
  if (status === 'pulling manifest') return 'Starting';
  if (status.startsWith('verifying')) return 'Checking the download';
  if (status.startsWith('writing') || status.startsWith('removing')) return 'Finishing';
  return 'Downloading';
}

function pullFailure(said: string, name: string): ExtensionError {
  if (/file does not exist|manifest unknown|not found/i.test(said)) return new ExtensionError(`There is no model called ${name}. Look its name up at ollama.com/library.`, 'not_found');
  return new ExtensionError(`Ollama: ${said.slice(0, 300)}`, 'ollama');
}

export async function download(d: Download): Promise<{ chatModel: string | null }> {
  const name = checkName(d.model);
  d.progress('Starting');
  const res = await call('/api/pull', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ model: name, stream: true }), signal: d.signal });
  if (!res.ok) {
    const err = await failure(res);
    throw pullFailure(err.message.replace(/^Ollama: /, ''), name);
  }
  // A model comes in parts; how far it got is the sum of them.
  const parts = new Map<string, { total: number; completed: number }>();
  let done = false;
  for await (const ev of lines(res)) {
    if (typeof ev?.error === 'string') throw pullFailure(ev.error, name);
    const step = typeof ev?.status === 'string' ? ev.status : '';
    if (step === 'success') {
      done = true;
      continue;
    }
    if (typeof ev?.digest === 'string' && count(ev.total) > 0) {
      parts.set(ev.digest, { total: count(ev.total), completed: Math.min(count(ev.completed), count(ev.total)) });
      let total = 0;
      let completed = 0;
      for (const p of parts.values()) {
        total += p.total;
        completed += p.completed;
      }
      d.progress('Downloading', completed, total);
    } else d.progress(stepOf(step));
  }
  if (!done) throw new ExtensionError('The download stopped before it was finished. Try again: it picks up where it stopped.', 'incomplete');
  // The name in /api/tags includes the tag even if the person omitted it.
  const full = fullName(name);
  shown.delete(name);
  shown.delete(full);
  const caps = (await show(full).catch(() => undefined))?.capabilities;
  return { chatModel: canChat(caps) ? full : null };
}

export async function removeModel(model: string): Promise<void> {
  const name = checkName(model);
  const res = await call('/api/delete', { method: 'DELETE', headers: JSON_HEADERS, body: JSON.stringify({ model: name }), signal: timeout(30_000) });
  shown.delete(name);
  // Already gone is as good as deleted.
  if (res.status === 404) return;
  if (!res.ok) throw await failure(res);
}
