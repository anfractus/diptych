import { createHash } from 'node:crypto';
import { ExtensionError, dataUrl, imagesOf, textWithFiles, type Chat, type Extension, type ExtensionModel, type Usage } from '@diptych/extension';

interface Options {
  name: string;
  base: string;
  link: string;
  startHint: string;
  kind: 'llamacpp' | 'lmstudio';
}

interface ListedModel {
  id?: string;
  name?: string;
  type?: string;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
}
interface NativeModel {
  key?: string;
  type?: string;
  display_name?: string;
  loaded_instances?: { id?: string }[];
  variants?: string[];
  capabilities?: { vision?: boolean; reasoning?: { allowed_options?: string[] } };
}
interface LocalModel {
  raw: string;
  model: ExtensionModel;
}

/** A server can use its model's full disk path as the identifier. That path
 * must never enter settings, chat history or the window. */
function publicId(raw: string): string {
  if (/^[a-zA-Z0-9][a-zA-Z0-9._@+-]{0,180}$/.test(raw) && !raw.startsWith('model-')) return raw;
  return 'model-' + createHash('sha256').update(raw).digest('hex');
}

const labelOf = (raw: string) => (raw.split(/[\\/]/).pop() || 'Local model').slice(0, 100);
const reasoningName = (name: string) => /(?:deepseek[-_.]?r1|qwen[-_.]?3|gpt[-_.]?oss|gemma[-_.]?4|thinking|reasoning)/i.test(name);
const nonChat = (name: string) => /(?:embedding|embed[-_.]?text|rerank)/i.test(name);
const count = (n: unknown): number => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;

function baseUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash) throw new Error();
    // Use the numeric loopback address rather than resolving localhost.
    if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
    return url.href.replace(/\/+$/, '').replace(/\/v1$/, '');
  } catch {
    throw new ExtensionError('The local server address must use a loopback HTTP or HTTPS URL.', 'bad_address');
  }
}

interface Chunk {
  choices?: { delta?: { content?: string; reasoning?: string; reasoning_content?: string }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number } };
  error?: unknown;
}

async function* events(res: Response): AsyncGenerator<Chunk | 'done'> {
  if (!res.body) throw new ExtensionError('The server sent no reply.', 'incomplete');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const parse = (event: string): Chunk | 'done' | undefined => {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (data === '[DONE]') return 'done';
    if (!data) return;
    try { return JSON.parse(data) as Chunk; }
    catch { throw new ExtensionError('The server sent an invalid reply.', 'bad_answer'); }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let match: RegExpExecArray | null;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const event = parse(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
        if (event) yield event;
      }
      if (buffer.length > 16 * 1024 * 1024) throw new ExtensionError('The server sent an oversized reply event.', 'bad_answer');
      if (done) {
        const event = parse(buffer);
        if (event) yield event;
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Older local servers can put reasoning between literal think tags. Split
 * even tags cut across streaming chunks, leaving ordinary text untouched. */
class ThoughtText {
  private pending = '';
  private inside = false;
  constructor(private readonly c: Chat, private readonly enabled: boolean) {}

  push(text: string): void {
    if (!this.enabled) { this.c.text(text); return; }
    this.pending += text;
    for (;;) {
      const tag = this.inside ? '</think>' : '<think>';
      const at = this.pending.indexOf(tag);
      if (at >= 0) {
        this.emit(this.pending.slice(0, at));
        this.pending = this.pending.slice(at + tag.length);
        this.inside = !this.inside;
        continue;
      }
      let keep = Math.min(tag.length - 1, this.pending.length);
      while (keep && !tag.startsWith(this.pending.slice(-keep))) keep--;
      this.emit(this.pending.slice(0, this.pending.length - keep));
      this.pending = keep ? this.pending.slice(-keep) : '';
      return;
    }
  }
  end(): void { this.emit(this.pending); this.pending = ''; }
  private emit(text: string): void {
    if (text) {
      if (this.inside) this.c.reasoning(text);
      else this.c.text(text);
    }
  }
}

export function localProvider(opts: Options): Extension {
  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const base = baseUrl(opts.base);
    let res: Response;
    try {
      res = await fetch(base + path, { ...init, redirect: 'error', headers: { 'Content-Type': 'application/json' } });
    } catch {
      if (init.signal?.aborted && init.signal.reason?.name === 'AbortError') throw new ExtensionError('Stopped.', 'aborted');
      throw new ExtensionError(`Could not connect to ${opts.name}. ${opts.startHint}`, 'not_running');
    }
    if (res.ok) return res;
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 401 || res.status === 403) throw new ExtensionError(`${opts.name} requires authentication. This extension currently supports local servers without API authentication.`, 'auth');
    if (res.status === 503) throw new ExtensionError(`${opts.name} is loading a model or is busy. Try again in a moment.`, 'loading');
    if (res.status === 404) throw new ExtensionError(`The model or endpoint is unavailable in ${opts.name}. Check the server and pick a model again.`, 'not_found');
    if (res.status === 400) throw new ExtensionError(`${opts.name} rejected the message or model settings. Check the model’s input capabilities.`, 'bad_request');
    throw new ExtensionError(`${opts.name} could not answer (${res.status}).`, 'local_server');
  }

  async function json<T>(path: string): Promise<T> {
    const res = await request(path, { signal: AbortSignal.timeout(3500) });
    try { return await res.json() as T; }
    catch { throw new ExtensionError(`${opts.name} sent an invalid model list.`, 'bad_answer'); }
  }

  async function list(): Promise<LocalModel[]> {
    // The compatibility list is authoritative for models the chat endpoint can select.
    const [listed, native] = await Promise.all([
      json<{ data?: ListedModel[] }>('/v1/models'),
      opts.kind === 'lmstudio' ? json<{ models?: NativeModel[] }>('/api/v1/models').catch(() => undefined) : undefined,
    ]);
    if (!Array.isArray(listed?.data)) throw new ExtensionError(`${opts.name} sent an invalid model list.`, 'bad_answer');
    const metadata = Array.isArray(native?.models) ? native.models : [];
    const out = new Map<string, LocalModel>();
    for (const row of listed.data.slice(0, 500)) {
      const raw = row?.id;
      if (typeof raw !== 'string' || !raw || raw.length > 4096) continue;
      const extra = metadata.find((m) => m?.key === raw || m?.loaded_instances?.some((item) => item.id === raw) || m?.variants?.includes(raw));
      if (extra?.type && extra.type !== 'llm') continue;
      if (row.type && row.type !== 'llm' && row.type !== 'model') continue;
      if (row.architecture?.output_modalities && !row.architecture.output_modalities.includes('text')) continue;
      if (!extra && nonChat(raw)) continue;
      const id = publicId(raw);
      const label = labelOf(extra?.display_name || row.name || raw);
      const vision = extra?.capabilities?.vision ?? (row.architecture?.input_modalities ? row.architecture.input_modalities.includes('image') : undefined);
      const efforts = extra?.capabilities?.reasoning?.allowed_options;
      const thinking = Array.isArray(efforts) ? efforts.some((value) => value !== 'off') : reasoningName(raw);
      out.set(id, { raw, model: { id, label, thinking, ...(typeof vision === 'boolean' ? { images: vision } : {}) } });
    }
    return [...out.values()];
  }

  function messages(c: Chat): { role: string; content: unknown }[] {
    const result: { role: string; content: unknown }[] = [];
    if (c.system) result.push({ role: 'system', content: c.system });
    for (const m of c.messages) {
      const content = textWithFiles(m);
      const pictures = imagesOf(m);
      result.push({ role: m.role, content: pictures.length ? [
        ...(content ? [{ type: 'text', text: content }] : []),
        ...pictures.map((f) => ({ type: 'image_url', image_url: { url: dataUrl(f) } })),
      ] : content });
    }
    return result;
  }

  function effort(c: Chat, model: LocalModel): Record<string, unknown> {
    if (!model.model.thinking) return {};
    if (opts.kind === 'llamacpp') {
      const gptOss = /gpt[-_.]?oss/i.test(model.raw);
      return {
        chat_template_kwargs: { enable_thinking: c.thinking },
        // Some templates cannot turn reasoning off. For these models the
        // lowest supported effort is low.
        ...(gptOss ? { reasoning_effort: !c.thinking || c.effort === 'low' ? 'low' : 'high' } : {}),
      };
    }
    // The compatibility endpoint uses the server's loaded reasoning settings.
    return {};
  }

  return {
    async status() {
      try {
        const models = await list();
        return models.length ? { configured: true } : { configured: false, detail: `No chat model is available in ${opts.name}. ${opts.startHint}`, link: opts.link };
      } catch (err) {
        return { configured: false, detail: err instanceof ExtensionError ? err.message : `${opts.name} is not ready.`, link: opts.link };
      }
    },
    async models() { return (await list()).map((entry) => entry.model); },
    async chat(c) {
      const model = (await list()).find((entry) => entry.model.id === c.model);
      if (!model) throw new ExtensionError(`The selected model is no longer available in ${opts.name}. Pick another model.`, 'not_found');
      if (model.model.images === false && c.messages.some((m) => imagesOf(m).length)) throw new ExtensionError('This model cannot read pictures.', 'no_images');
      const res = await request('/v1/chat/completions', {
        method: 'POST', signal: c.signal,
        body: JSON.stringify({ model: model.raw, messages: messages(c), stream: true, stream_options: { include_usage: true }, ...effort(c, model) }),
      });
      const text = new ThoughtText(c, model.model.thinking === true);
      let finish: string | null | undefined;
      let usage: Usage | undefined;
      try {
        for await (const chunk of events(res)) {
          if (chunk === 'done') break;
          if (chunk.error) throw new ExtensionError(`${opts.name} could not complete the reply.`, 'local_server');
          const first = chunk.choices?.[0];
          const delta = first?.delta;
          const reasoning = delta?.reasoning_content ?? delta?.reasoning;
          if (typeof reasoning === 'string') c.reasoning(reasoning);
          if (typeof delta?.content === 'string') text.push(delta.content);
          if (first?.finish_reason) finish = first.finish_reason;
          const u = chunk.usage;
          if (u) usage = {
            inputTokens: count(u.prompt_tokens), outputTokens: count(u.completion_tokens),
            ...(u.prompt_tokens_details?.cached_tokens === undefined ? {} : { cachedInputTokens: count(u.prompt_tokens_details.cached_tokens) }),
            ...(u.completion_tokens_details?.reasoning_tokens === undefined ? {} : { reasoningTokens: count(u.completion_tokens_details.reasoning_tokens) }),
          };
        }
      } catch (err) {
        if (c.signal.aborted) throw new ExtensionError('Stopped.', 'aborted');
        if (err instanceof ExtensionError) throw err;
        throw new ExtensionError(`The connection to ${opts.name} stopped before the reply finished.`, 'incomplete');
      } finally {
        text.end();
        if (usage) c.usage(usage);
      }
      if (!finish) throw new ExtensionError(`The reply from ${opts.name} stopped before it finished.`, 'incomplete');
      if (finish === 'length') throw new ExtensionError(`${opts.name} reached its output limit.`, 'max_tokens');
      if (finish !== 'stop') throw new ExtensionError(`${opts.name} could not complete the reply.`, 'incomplete');
    },
  };
}
