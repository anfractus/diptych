import { ExtensionError, imagesOf, textWithFiles, type Chat, type ExtensionModel, type Secrets, type Usage } from '@diptych/extension';

const BASE = (process.env.DIPTYCH_GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
const KNOWN = [
  ['gemini-4-carbon', 'Gemini Carbon'],
  ['gemini-4-neon', 'Gemini Neon'],
  ['gemini-helium', 'Gemini Helium'],
  ['gemini-4-hydrogen', 'Gemini Hydrogen'],
  ['gemini-3.8-flash', 'Gemini 3.8 Flash'],
  ['gemini-3.6-flash', 'Gemini 3.6 Flash'],
  ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite'],
] as const;
const MODEL_ID = /^gemini-[a-z0-9][a-z0-9.-]{0,190}$/;
const SPECIALIZED = /(?:^|-)(?:image|tts|audio|live|embedding|robotics|computer-use|nano-banana)(?:-|$)/;

async function request(path: string, secrets: Secrets, init: RequestInit = {}): Promise<Response> {
  const key = secrets.apiKey;
  if (typeof key !== 'string' || !key) throw new ExtensionError('Gemini needs an API key from Google AI Studio.', 'no_key');
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      ...init,
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    });
  } catch {
    if (init.signal?.aborted) throw new ExtensionError('Stopped.', 'aborted');
    throw new ExtensionError('Could not connect to Gemini. Try again.', 'connection');
  }
  if (res.ok) return res;
  // A provider error can echo request data. Only report the status and our own words.
  await res.body?.cancel().catch(() => undefined);
  if (res.status === 401 || res.status === 403) throw new ExtensionError('Gemini did not accept the API key or this key has no access to the model.', 'auth');
  if (res.status === 400) throw new ExtensionError('Gemini rejected the request. Check your API key and model settings.', 'bad_request');
  if (res.status === 404) throw new ExtensionError('This Gemini model is unavailable. Choose another model.', 'not_found');
  if (res.status === 429) throw new ExtensionError('Gemini quota or rate limit reached. Check your limits in Google AI Studio and try again.', 'quota');
  throw new ExtensionError(`Gemini could not answer (${res.status}). Try again.`, 'gemini');
}

interface ListedModel {
  name?: string;
  displayName?: string;
  supportedGenerationMethods?: string[];
  thinking?: boolean;
}

function isChatModel(model: ListedModel): boolean {
  const id = model.name?.replace(/^models\//, '') ?? '';
  return MODEL_ID.test(id) && !SPECIALIZED.test(id) && model.supportedGenerationMethods?.includes('generateContent') === true;
}

export async function listModels(secrets: Secrets): Promise<ExtensionModel[]> {
  if (!secrets.apiKey) return KNOWN.map(([id, label]) => ({ id, label, thinking: true, images: true }));
  const models: ExtensionModel[] = [];
  const seen = new Set<string>();
  const signal = AbortSignal.timeout(20000);
  let token: string | undefined;
  let pages = 0;
  do {
    pages++;
    const res = await request('/models?pageSize=100' + (token ? '&pageToken=' + encodeURIComponent(token) : ''), secrets, { signal });
    const page = await res.json() as { models?: ListedModel[]; nextPageToken?: string };
    for (const model of page.models ?? []) {
      if (!isChatModel(model)) continue;
      const id = model.name!.replace(/^models\//, '');
      if (seen.has(id)) continue;
      seen.add(id);
      models.push({ id, label: KNOWN.find(([name]) => name === id)?.[1] ?? model.displayName ?? id, thinking: model.thinking ?? /^gemini-(?:[34]|2\.5|helium)/.test(id), images: true });
    }
    if (!page.nextPageToken || page.nextPageToken === token) break;
    token = page.nextPageToken;
  } while (models.length < 500 && pages < 20 && !signal.aborted);
  const rank = (id: string) => {
    const i = KNOWN.findIndex(([name]) => name === id);
    return i < 0 ? KNOWN.length : i;
  };
  return models.sort((a, b) => rank(a.id) - rank(b.id)).slice(0, 500);
}

/** Map Diptych's effort to the levels accepted by each model family. */
function thinkingConfig(c: Chat) {
  const id = c.model;
  if (/^gemini-(?:[34]|helium)/.test(id)) {
    const minimal = /^(?:gemini-helium|gemini-3\.(?:6-flash|5-flash-lite|1-flash-lite)|gemini-3-flash-preview)/.test(id);
    const xhigh = /^(?:gemini-helium|gemini-4-(?:neon|hydrogen))/.test(id);
    const level = !c.thinking ? (minimal ? 'minimal' : 'low') : c.effort === 'low' ? 'low' : c.effort === 'max' && xhigh ? 'xhigh' : 'high';
    return { thinkingLevel: level.toUpperCase(), includeThoughts: c.thinking };
  }
  if (id.startsWith('gemini-2.5')) {
    return { thinkingBudget: !c.thinking ? (id.includes('pro') ? 128 : 0) : c.effort === 'low' ? 512 : c.effort === 'max' ? -1 : 8192, includeThoughts: c.thinking };
  }
  return undefined;
}

interface Part {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  thought?: boolean;
}
interface Content {
  role: 'user' | 'model';
  parts: Part[];
}
interface ResponseChunk {
  candidates?: { content?: Content; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number; thoughtsTokenCount?: number };
  error?: unknown;
}

/** SSE events can span network chunks and use either LF or CRLF. */
async function* chunks(res: Response): AsyncGenerator<ResponseChunk> {
  if (!res.body) throw new ExtensionError('Gemini sent no reply.', 'incomplete');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const parse = (event: string): ResponseChunk | undefined => {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (!data) return undefined;
    try { return JSON.parse(data) as ResponseChunk; }
    catch { throw new ExtensionError('Gemini sent an invalid reply.', 'bad_answer'); }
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
      if (buffer.length > 16 * 1024 * 1024) throw new ExtensionError('Gemini sent an oversized reply event.', 'bad_answer');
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

function usageOf(u: NonNullable<ResponseChunk['usageMetadata']>): Usage {
  const thinking = u.thoughtsTokenCount ?? 0;
  return {
    inputTokens: u.promptTokenCount ?? 0,
    outputTokens: (u.candidatesTokenCount ?? 0) + thinking,
    ...(u.cachedContentTokenCount === undefined ? {} : { cachedInputTokens: u.cachedContentTokenCount }),
    ...(u.thoughtsTokenCount === undefined ? {} : { reasoningTokens: thinking }),
  };
}

export async function chat(c: Chat): Promise<void> {
  if (!MODEL_ID.test(c.model)) throw new ExtensionError('Choose a Gemini chat model.', 'bad_model');
  const contents: Content[] = [];
  for (const m of c.messages) {
    const role = m.role === 'assistant' ? 'model' : 'user';
    const parts: Part[] = [];
    const text = textWithFiles(m);
    if (text) parts.push({ text });
    for (const f of imagesOf(m)) parts.push({ inlineData: { mimeType: f.type, data: f.data } });
    if (!parts.length) continue;
    const previous = contents.at(-1);
    if (previous?.role === role) previous.parts.push(...parts);
    else contents.push({ role, parts });
  }
  const thinking = thinkingConfig(c);
  const res = await request(`/models/${c.model}:streamGenerateContent?alt=sse`, c.secrets, {
    method: 'POST',
    signal: c.signal,
    body: JSON.stringify({
      contents,
      ...(c.system ? { systemInstruction: { parts: [{ text: c.system }] } } : {}),
      generationConfig: { responseModalities: ['TEXT'], ...(thinking ? { thinkingConfig: thinking } : {}) },
    }),
  });
  let finish: string | undefined;
  let usage: Usage | undefined;
  try {
    for await (const event of chunks(res)) {
      if (event.error) throw new ExtensionError('Gemini stopped the reply.', 'gemini');
      if (event.promptFeedback?.blockReason) throw new ExtensionError('Gemini blocked this prompt.', 'blocked');
      const candidate = event.candidates?.[0];
      for (const p of candidate?.content?.parts ?? []) {
        if (p.text) {
          if (p.thought) { if (c.thinking) c.reasoning(p.text); }
          else c.text(p.text);
        }
      }
      if (candidate?.finishReason && candidate.finishReason !== 'FINISH_REASON_UNSPECIFIED') finish = candidate.finishReason;
      if (event.usageMetadata) usage = usageOf(event.usageMetadata);
    }
  } catch (err) {
    if (c.signal.aborted) throw new ExtensionError('Stopped.', 'aborted');
    if (err instanceof ExtensionError) throw err;
    throw new ExtensionError('The connection to Gemini stopped before the reply finished.', 'incomplete');
  } finally {
    // The API reports tokens, but does not identify the account's free or paid billing tier.
    if (usage) c.usage(usage);
  }
  if (!finish) throw new ExtensionError('The Gemini reply stopped before it finished.', 'incomplete');
  if (finish === 'MAX_TOKENS') throw new ExtensionError('Gemini reached its output limit.', 'max_tokens');
  if (finish !== 'STOP') throw new ExtensionError('Gemini could not complete this reply.', 'blocked');
}
