import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock-server.mjs';
import { startCatalog } from './mock-catalog.mjs';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const built = (name) => path.join(repo, 'extensions', name, 'dist');

let mock, siwc, deepseekPricing, claudePricing, store, protocol, Extensions;
/** The registry the provider tests chat through, with what it keeps and tells. */
let reg;
let creds = {};
const signIns = [];
/** What the registry told of downloads. */
const progress = [];

before(async () => {
  mock = await startMock({ delayMs: 1 });
  process.env.DIPTYCH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'diptych-test-'));
  process.env.DIPTYCH_CREDENTIAL_STORE = 'file';
  process.env.DIPTYCH_DEEPSEEK_BASE_URL = `${mock.base}/deepseek`;
  process.env.DIPTYCH_OPENAI_BASE_URL = `${mock.base}/v1`;
  process.env.DIPTYCH_OPENAI_AUTH_BASE = `${mock.base}/auth`;
  process.env.DIPTYCH_CLAUDE_BASE_URL = `${mock.base}/claude`;
  process.env.DIPTYCH_OLLAMA_BASE_URL = `${mock.base}/ollama`;
  process.env.DIPTYCH_GEMINI_BASE_URL = `${mock.base}/gemini`;
  process.env.DIPTYCH_LLAMACPP_BASE_URL = `${mock.base}/llamacpp`;
  process.env.DIPTYCH_LMSTUDIO_BASE_URL = `${mock.base}/lmstudio`;
  // A key in the person's own environment: no extension may see it.
  process.env.ANTHROPIC_API_KEY = 'sk-ant-from-the-environment';
  siwc = await import('../extensions/chatgpt/lib/siwc.js');
  deepseekPricing = await import('../extensions/deepseek/lib/pricing.js');
  claudePricing = await import('../extensions/claude/lib/pricing.js');
  store = await import('../packages/host/dist/core/store.js');
  protocol = await import('../packages/protocol/dist/index.js');
  ({ Extensions } = await import('../packages/host/dist/extensions/registry.js'));
  reg = newRegistry();
  for (const name of ['deepseek', 'chatgpt', 'openai', 'claude', 'example', 'ollama', 'gemini', 'llamacpp', 'lmstudio']) await reg.addLocal(built(name));
});
after(async () => {
  await reg?.stopAll();
  await mock.close();
  delete process.env.ANTHROPIC_API_KEY;
  fs.rmSync(process.env.DIPTYCH_HOME, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

function newRegistry(changed = () => undefined) {
  return new Extensions({
    version: '0.0.0-test',
    creds: () => creds,
    saveCreds: (c) => (creds = c),
    changed,
    signinFinished: (...args) => signIns.push(args),
    progress: (state) => progress.push(state),
  });
}

const DEEPSEEK = 'anfractus.deepseek';
const CHATGPT = 'anfractus.chatgpt';
const OPENAI = 'anfractus.openai';
const CLAUDE = 'anfractus.claude';
const ECHO = 'anfractus.example';
const OLLAMA = 'anfractus.ollama';
const GEMINI = 'anfractus.gemini';
const LLAMACPP = 'anfractus.llamacpp';
const LMSTUDIO = 'anfractus.lmstudio';

/** Sets an extension's secrets as the service keeps them. */
function secrets(id, value, status) {
  creds = { ...creds, extensions: { ...creds.extensions, [id]: { secrets: value, ...(status ? { status } : {}) } } };
}

const req = (over = {}) => ({
  model: 'deepseek-flash',
  messages: [{ role: 'user', content: 'Hello, how are you?', createdAt: '' }],
  system: 'Keep it short.',
  thinking: true,
  effort: 'high',
  ...over,
});

const chat = (id, r, signal = new AbortController().signal, images = true) => reg.stream(id, r, images, signal);

async function collect(gen) {
  const out = { text: '', reasoning: '', usage: undefined, cost: undefined, model: undefined };
  for await (const ev of gen) {
    if (ev.type === 'text') out.text += ev.text;
    if (ev.type === 'reasoning') out.reasoning += ev.text;
    if (ev.type === 'usage') {
      out.usage = ev.usage;
      out.cost = ev.costUsd;
      out.model = ev.model;
    }
  }
  return out;
}

/** Every event up to the end or the error, and the error. */
async function events(gen) {
  const out = [];
  try {
    for await (const ev of gen) out.push(ev);
  } catch (err) {
    return { out, err };
  }
  return { out };
}

// ---------- Extensions: manifests, the registry, the sandbox ----------

const manifest = (over = {}) => ({
  id: 'someone.thing',
  name: 'Thing',
  version: '1.0.0',
  publisher: 'Someone',
  description: 'A thing.',
  license: 'MIT',
  main: 'main.mjs',
  protocol: 1,
  provider: { mark: 'T', billing: 'api', auth: { type: 'apiKey', keyUrl: 'https://example.com/keys' }, thinking: false },
  ...over,
});

test('Extensions: manifests are checked before anything runs', () => {
  const { checkManifest } = protocol;
  assert.doesNotThrow(() => checkManifest(manifest()));
  const bad = [
    [{ id: 'nodot' }, /id/],
    [{ id: 'Upper.case' }, /id/],
    [{ id: '-a.b' }, /id/],
    [{ version: '1.0' }, /version/],
    [{ main: '../main.mjs' }, /main/],
    [{ main: 'sub/main.mjs' }, /main/],
    [{ main: 'main.sh' }, /main/],
    [{ protocol: 2 }, /protocol/],
    [{ name: 'Thing\u202e' }, /name/],
    [{ description: 'line\u001b[31m' }, /description/],
    [{ env: ['ANTHROPIC_API_KEY'] }, /env/],
    [{ env: ['DIPTYCH_x'] }, /env/],
    [{ provider: { mark: 'tt', billing: 'api', auth: { type: 'none' }, thinking: false } }, /mark/],
    [{ provider: { mark: 'T', billing: 'free', auth: { type: 'none' }, thinking: false } }, /billing/],
    [{ provider: { mark: 'T', billing: 'api', auth: { type: 'apiKey', keyUrl: 'http://example.com' } , thinking: false } }, /keyUrl/],
    [{ provider: { mark: 'T', billing: 'api', auth: { type: 'password' }, thinking: false } }, /auth/],
    [{ provider: { mark: 'T', billing: 'plan', auth: { type: 'signin', label: 'Sign in', multipleAccounts: 'yes' }, thinking: false } }, /multipleAccounts/],
  ];
  for (const [over, why] of bad) assert.throws(() => checkManifest(manifest(over)), why, JSON.stringify(over));
  const signin = (auth) => checkManifest(manifest({ provider: { mark: 'T', billing: 'plan', auth, thinking: false } })).provider.auth;
  assert.deepEqual(signin({ type: 'signin', label: 'Sign in', multipleAccounts: true }), { type: 'signin', label: 'Sign in', multipleAccounts: true });
  assert.deepEqual(signin({ type: 'signin', label: 'Sign in', multipleAccounts: false }), { type: 'signin', label: 'Sign in' });
});

test('Extensions: added from folders, listed without secrets, and removed', async () => {
  const infos = reg.infos();
  assert.deepEqual(infos.map((e) => e.id).sort(), [CHATGPT, CLAUDE, DEEPSEEK, ECHO, OLLAMA, OPENAI, GEMINI, LLAMACPP, LMSTUDIO].sort());
  const claude = infos.find((e) => e.id === CLAUDE);
  assert.equal(claude.mark, 'C');
  assert.equal(claude.local, true);
  assert.deepEqual(claude.auth, { type: 'apiKey', keyUrl: 'https://platform.claude.com/keys/api-keys' });
  assert.deepEqual(claude.status, { configured: false, link: 'https://platform.claude.com/keys/api-keys' });
  assert.equal(infos.find((e) => e.id === ECHO).status.configured, true);
  // The list is kept, and a new registry reads it back.
  const listed = JSON.parse(fs.readFileSync(path.join(process.env.DIPTYCH_HOME, 'extensions', 'installed.json'), 'utf8'));
  assert.equal(listed.length, 9);
  const again = newRegistry();
  assert.equal(again.infos().length, 9);
  assert.deepEqual(again.problems, []);
  await again.stopAll();
  // A folder whose manifest is wrong is refused, and nothing is copied.
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'diptych-bad-ext-'));
  fs.writeFileSync(path.join(bad, 'extension.json'), JSON.stringify(manifest({ id: 'bad' })));
  await assert.rejects(reg.addLocal(bad), /id/);
  await assert.rejects(reg.addLocal('relative/folder'), /full path/);
  fs.rmSync(bad, { recursive: true, force: true });
  assert.equal(reg.infos().length, 9);
});

test('Extensions: the example answers, thinks, stops, and its words come clean', async () => {
  const models = await reg.listModels(ECHO);
  assert.deepEqual(models, [{ id: 'echo', label: 'Echo', provider: ECHO, note: 'says back what you write' }]);
  const r = await collect(chat(ECHO, req({ model: 'echo', messages: [{ role: 'user', content: 'red \u001b[31mtext\u0007 here', createdAt: '' }] })));
  assert.equal(r.text, 'red [31mtext here');
  assert.match(r.reasoning, /Nothing to think about/);
  assert.ok(r.usage.inputTokens > 0);
  // Stopped after the first word: the rest never comes.
  const ctrl = new AbortController();
  let seen = '';
  const stopped = await events(
    (async function* () {
      for await (const ev of chat(ECHO, req({ model: 'echo', thinking: false, messages: [{ role: 'user', content: 'one two three four five six seven eight', createdAt: '' }] }), ctrl.signal)) {
        if (ev.type === 'text') seen += ev.text;
        if (seen.includes('one')) ctrl.abort();
        yield ev;
      }
    })(),
  );
  assert.equal(stopped.err?.code, 'aborted');
  assert.ok(!seen.includes('eight'), seen);
});

/** Writes an extension to a new folder; `code` is its main.mjs, speaking JSON-RPC by hand. */
function handMade(id, code, provider = { mark: 'X', billing: 'local', auth: { type: 'none' }, thinking: false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diptych-ext-'));
  fs.writeFileSync(path.join(dir, 'extension.json'), JSON.stringify(manifest({ id, name: id, provider })));
  fs.writeFileSync(
    path.join(dir, 'main.mjs'),
    `import readline from 'node:readline';
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const handlers = {};
${code}
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { protocol: 1 } });
  const h = handlers[msg.method];
  if (!h) return msg.id !== undefined && send({ id: msg.id, error: { code: -32601, message: 'no' } });
  try { send({ id: msg.id, result: await h(msg.params) }); } catch (e) { send({ id: msg.id, error: { code: -32002, message: String(e.message) } }); }
});
`,
  );
  return dir;
}

test('Extensions: the sandbox keeps an extension to its own folder, without keys or programs', async () => {
  const credentialsFile = path.join(process.env.DIPTYCH_HOME, 'credentials.json');
  fs.writeFileSync(credentialsFile, '{"secret": true}');
  const dir = handMade(
    'tests.sandbox',
    `import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const attempt = (f) => { try { f(); return 'allowed'; } catch (e) { return e.code ?? e.message; } };
handlers['models.list'] = async () => {
  const here = new URL('.', import.meta.url);
  const report = {
    readCredentials: attempt(() => fs.readFileSync(${JSON.stringify(credentialsFile)}, 'utf8')),
    readOwn: attempt(() => fs.readFileSync(new URL('extension.json', here), 'utf8')),
    writeOwn: attempt(() => fs.writeFileSync(new URL('note.txt', here), 'x')),
    spawn: attempt(() => execFileSync(process.execPath, ['--version'])),
    env: Object.keys(process.env).sort().join(','),
  };
  return { models: [], report };
};`,
  );
  const local = newRegistry();
  try {
    await local.addLocal(dir);
    // The whole report, past what a model's label may hold.
    const raw = await local['proc'](local.find('tests.sandbox')).request('models.list', { secrets: {} });
    assert.equal(raw.report.readCredentials, 'ERR_ACCESS_DENIED');
    assert.equal(raw.report.readOwn, 'allowed');
    assert.equal(raw.report.writeOwn, 'ERR_ACCESS_DENIED');
    assert.equal(raw.report.spawn, 'ERR_ACCESS_DENIED');
    // Only names programs need; on Windows the system adds a few (PATH, TEMP, USERPROFILE…).
    assert.ok(!/ANTHROPIC|OPENAI|DIPTYCH/i.test(raw.report.env), raw.report.env);
  } finally {
    await local.stopAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Extensions: one that takes several accounts keeps each apart, one of them in use', async () => {
  const ID = 'tests.accounts';
  const dir = handMade(
    ID,
    `const people = ['ann', 'bob', 'ann'];
const seen = [];
handlers['models.list'] = async (p) => ({ models: [{ id: (p.secrets.user ?? 'nobody') + '-' + (p.account ?? 'none'), label: 'M' }] });
handlers['signin.start'] = async (p) => {
  const user = people[seen.length];
  seen.push({ add: p.add === true, had: p.secrets.user ?? null });
  setTimeout(() => {
    const secrets = { user, host: p.secrets.host ?? 'host-1', token: user + '-1' };
    send({ method: 'secrets.update', params: { secrets, status: { configured: true, account: user + '@example.com' }, account: p.account, key: 'key-' + user } });
    send({ method: 'signin.finished', params: { ok: true } });
  }, 20);
  return { url: 'https://example.com/signin' };
};
handlers['chat.stream'] = async (p) => {
  // A refreshed sign-in, saved a moment later, for the account the request named.
  await new Promise((r) => setTimeout(r, 300));
  send({ method: 'secrets.update', params: { secrets: { ...p.secrets, token: p.secrets.token + '+' }, status: { configured: true, account: p.secrets.user + '@example.com' }, account: p.account } });
  send({ method: 'chat.text', params: { id: p.id, text: 'hi ' + p.secrets.user } });
  return {};
};
handlers['signout'] = async (p) => ({ secrets: { host: p.secrets.host }, status: { configured: false }, revoked: true });
handlers['tests.seen'] = async () => ({ seen });`,
    { mark: 'X', billing: 'plan', auth: { type: 'signin', label: 'Sign in', multipleAccounts: true }, thinking: false },
  );
  const local = newRegistry();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const signIn = async (opts) => {
    const before = signIns.length;
    await local.signIn(ID, opts);
    for (let i = 0; i < 100 && signIns.length === before; i++) await sleep(20);
    return signIns.at(-1);
  };
  const accounts = () => local.infos().find((e) => e.id === ID).accounts;
  const models = async () => (await local.listModels(ID)).map((m) => m.id);
  const saved = (account) => {
    const e = creds.extensions[ID];
    return e.account === account ? e.secrets : e.others?.find((o) => o.account === account)?.secrets;
  };
  const reply = (model) => collect(local.stream(ID, req({ model }), true, new AbortController().signal));
  try {
    await local.addLocal(dir);
    assert.deepEqual(accounts(), []);
    assert.deepEqual(await signIn(), [ID, true, undefined, 'ann@example.com']);
    const [ann] = accounts();
    assert.deepEqual(ann, { id: ann.id, account: 'ann@example.com', configured: true, active: true });
    assert.match(ann.id, /^[a-f0-9]{12}$/);
    assert.deepEqual(await models(), [`ann-${ann.id}`]);

    // Another account is added and put in use; the first one stays.
    assert.deepEqual(await signIn({ add: true }), [ID, true, undefined, 'bob@example.com']);
    let list = accounts();
    assert.deepEqual(list.map((a) => [a.account, a.active]), [['ann@example.com', false], ['bob@example.com', true]]);
    const bob = list[1];
    assert.deepEqual(await models(), [`bob-${bob.id}`]);
    // It starts from the secrets of the account in use, for what is kept for this computer.
    const { seen } = await local['proc'](local.find(ID)).request('tests.seen', {});
    assert.deepEqual(seen, [{ add: false, had: null }, { add: true, had: 'ann' }]);
    assert.equal(saved(bob.id).host, 'host-1');

    // Adding an account kept already (the same key) replaces it and puts it in use.
    assert.deepEqual(await signIn({ add: true }), [ID, true, undefined, 'ann@example.com']);
    assert.deepEqual(accounts().map((a) => [a.id, a.active]), [[ann.id, true], [bob.id, false]]);

    // What a reply saves goes to its own account, even once another is put in use.
    local.useAccount(ID, bob.id);
    assert.deepEqual(await models(), [`bob-${bob.id}`]);
    const bobs = reply(`bob-${bob.id}`);
    await sleep(50);
    local.useAccount(ID, ann.id);
    assert.equal((await bobs).text, 'hi bob');
    assert.equal(saved(bob.id).token, 'bob-1+');
    assert.equal(saved(ann.id).token, 'ann-1');
    assert.equal(accounts().find((a) => a.active).id, ann.id);

    // An account signed out during a reply is not brought back by what the reply saves;
    // the other one takes its place.
    const anns = reply(`ann-${ann.id}`);
    await sleep(50);
    assert.deepEqual(await local.signOut(ID, ann.id), { revoked: true });
    assert.equal((await anns).text, 'hi ann');
    assert.deepEqual(accounts(), [{ id: bob.id, account: 'bob@example.com', configured: true, active: true }]);
    assert.equal(saved(ann.id), undefined);

    assert.throws(() => local.useAccount(ID, 'nope'), /not signed in here/);
    await assert.rejects(local.signOut(ID, 'nope'), /not signed in here/);
    await assert.rejects(local.signIn(ID, { account: 'nope' }), /not signed in here/);

    // Signing out of the last one: nothing is listed, what is kept for this computer stays.
    await local.signOut(ID);
    assert.deepEqual(accounts(), []);
    assert.deepEqual(creds.extensions[ID].secrets, { host: 'host-1' });
    assert.equal(local.infos().find((e) => e.id === ID).status.configured, false);
  } finally {
    await local.stopAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Extensions: one that crashes or writes nonsense fails its request and starts again next time', async () => {
  const dir = handMade(
    'tests.crash',
    `let calls = 0;
handlers['models.list'] = async () => ({ models: [{ id: 'm' + (++calls), label: 'M' }] });
handlers['chat.stream'] = async (p) => {
  const last = p.messages.at(-1).content;
  if (last === 'crash') process.exit(3);
  if (last === 'nonsense') process.stdout.write('this is not json\\n');
  if (last === 'hidden') send({ method: 'chat.text', params: { id: p.id, text: 'a\\u001b]0;title\\u0007b' } });
  if (last === 'other') send({ method: 'chat.text', params: { id: 'not-this-reply', text: 'stray' } });
  return {};
};`,
  );
  const local = newRegistry();
  try {
    await local.addLocal(dir);
    const ask = (content) => collect(local.stream('tests.crash', req({ model: 'm1', messages: [{ role: 'user', content, createdAt: '' }] }), true, new AbortController().signal));
    assert.deepEqual((await local.listModels('tests.crash')).map((m) => m.id), ['m1']);
    await assert.rejects(ask('crash'), /tests\.crash stopped unexpectedly/);
    // Started again: its count starts over.
    assert.deepEqual((await local.listModels('tests.crash')).map((m) => m.id), ['m1']);
    await assert.rejects(ask('nonsense'), /stopped unexpectedly/);
    assert.equal((await ask('hidden')).text, 'a]0;titleb');
    assert.equal((await ask('other')).text, '');
  } finally {
    await local.stopAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- DeepSeek ----------

test('DeepSeek: streaming, usage and cost with thinking on', async () => {
  reg.setKey(DEEPSEEK, 'sk-test-deepseek');
  assert.equal(reg.infos().find((e) => e.id === DEEPSEEK).status.configured, true);
  const r = await collect(chat(DEEPSEEK, req()));
  assert.match(r.reasoning, /said hello/);
  assert.match(r.text, /deepseek-flash/);
  assert.equal(r.usage.inputTokens, 1200);
  assert.equal(r.usage.cachedInputTokens, 1000);
  assert.ok(r.cost > 0 && r.cost < 0.01, `cost: ${r.cost}`);
  const b = mock.state.lastDeepSeekBody;
  assert.deepEqual(b.thinking, { type: 'enabled' });
  assert.equal(b.reasoning_effort, 'high');
  assert.deepEqual(b.stream_options, { include_usage: true });
  assert.equal(b.messages[0].role, 'system');
});

test('DeepSeek: effort is not sent with thinking off', async () => {
  const r = await collect(chat(DEEPSEEK, req({ thinking: false, model: 'deepseek-v4-pro' })));
  assert.equal(r.reasoning, '');
  assert.deepEqual(mock.state.lastDeepSeekBody.thinking, { type: 'disabled' });
  assert.equal(mock.state.lastDeepSeekBody.reasoning_effort, undefined);
});

test('DeepSeek: a wrong key gives a clear error', async () => {
  secrets(DEEPSEEK, { apiKey: 'wrong' });
  await assert.rejects(collect(chat(DEEPSEEK, req())), /API key is invalid/);
  reg.setKey(DEEPSEEK, 'sk-test-deepseek');
});

test('DeepSeek: the model list hides retired names and says which models read pictures', async () => {
  const models = await reg.listModels(DEEPSEEK);
  const ids = models.map((m) => m.id);
  assert.ok(ids.includes('deepseek-flash') && ids.includes('deepseek-v4-pro'));
  assert.ok(!ids.includes('deepseek-chat'));
  assert.equal((await reg.modelInfo(DEEPSEEK, 'deepseek-v4-pro')).images, false);
  assert.equal((await reg.modelInfo(DEEPSEEK, 'deepseek-flash')).images, true);
});

test('DeepSeek pricing: full price at peak hours, half price otherwise', () => {
  const u = { inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 0 };
  const peak = deepseekPricing.deepseekCost('deepseek-flash', u, new Date('2026-12-14T07:00:00Z')); // Monday 07:00 UTC
  const off = deepseekPricing.deepseekCost('deepseek-flash', u, new Date('2026-12-13T07:00:00Z')); // Sunday
  assert.equal(Number(peak.toFixed(4)), 1.5);
  assert.equal(Number(off.toFixed(4)), 0.75);
  assert.equal(deepseekPricing.deepseekCost('unknown-model', u), undefined);
});

// ---------- ChatGPT ----------

const browser = async (u) => {
  const r = await fetch(u, { redirect: 'manual' });
  await fetch(r.headers.get('location'));
};

let record;
test('Sign in with ChatGPT: registration, PKCE, ID token verification', async () => {
  let authUrl;
  record = await siwc.login({ hostId: 'urn:uuid:test-host', onUrl: (u) => (authUrl = u), openBrowser: browser });
  const q = new URL(authUrl).searchParams;
  assert.equal(q.get('client_id'), 'dynamic_agent_client');
  assert.equal(q.get('agent_name_hint'), 'Diptych');
  assert.equal(q.get('ext_agent_host_id'), 'urn:uuid:test-host');
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.match(q.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.match(q.get('scope'), /chatgpt\.tokens\.use\.direct/);
  assert.match(record.client_id, /^oaiapp_/);
  assert.equal(record.planUsage, true);
  assert.equal(record.email, 'user@example.com');
  assert.equal(record.sub, 'user-123');
  const tr = mock.state.tokenRequests.at(-1);
  assert.equal(tr.grant_type, 'authorization_code');
  assert.equal(tr.client_id, record.client_id);
});

test('ChatGPT: signing in again reuses client_id and sends id_token_hint', async () => {
  let authUrl;
  const again = await siwc.login({ hostId: 'urn:uuid:test-host', existing: record, onUrl: (u) => (authUrl = u), openBrowser: browser });
  const q = new URL(authUrl).searchParams;
  assert.equal(q.get('client_id'), record.client_id);
  assert.equal(q.get('agent_name_hint'), null);
  assert.ok(q.get('id_token_hint'));
  assert.equal(again.client_id, record.client_id);
  record = again;
});

test('ChatGPT: an expired token is refreshed and the refresh token rotates', async () => {
  let saved;
  const expired = { ...record, expires_at: Date.now() - 1000 };
  const fresh = await siwc.ensureFresh(expired, (r) => (saved = r));
  assert.notEqual(fresh.access_token, record.access_token);
  assert.notEqual(fresh.refresh_token, record.refresh_token);
  assert.equal(saved.refresh_token, fresh.refresh_token);
  const tr = mock.state.tokenRequests.at(-1);
  assert.equal(tr.grant_type, 'refresh_token');
  assert.equal(tr.client_id, record.client_id);
  record = fresh;
});

test('ChatGPT through its extension: signing in from the sandbox keeps the tokens with the service', async () => {
  const before = signIns.length;
  const { url } = await reg.signIn(CHATGPT);
  assert.equal(reg.signingIn, CHATGPT);
  assert.match(url, /\/auth\/api\/accounts\/authorize\?/);
  await browser(url);
  for (let i = 0; i < 100 && signIns.length === before; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(signIns.at(-1), [CHATGPT, true, undefined, 'user@example.com']);
  assert.equal(reg.signingIn, undefined);
  const kept = creds.extensions[CHATGPT];
  assert.match(kept.secrets.access_token, /^at_/);
  assert.match(kept.secrets.refresh_token, /^rt_/);
  assert.match(kept.secrets.ext_agent_host_id, /^urn:uuid:/);
  assert.deepEqual(kept.status, { configured: true, account: 'user@example.com', detail: 'Plan usage is on.' });
  assert.deepEqual(reg.infos().find((e) => e.id === CHATGPT).status, kept.status);
});

test('ChatGPT plan streaming: store=false, stream=true, instructions', async () => {
  const r = await collect(chat(CHATGPT, req({ model: 'gpt-6.2-sol' })));
  assert.match(r.text, /Answering with your ChatGPT plan/);
  assert.equal(r.usage.inputTokens, 40);
  assert.equal(r.cost, undefined);
  const b = mock.state.lastResponsesBody;
  assert.equal(b.store, false);
  assert.equal(b.stream, true);
  assert.equal(b.instructions, 'Keep it short.');
  assert.ok(b.input.every((m) => m.role !== 'system'));
});

test('ChatGPT: an expired token is refreshed in the extension and the new tokens come back together', async () => {
  const before = creds.extensions[CHATGPT].secrets;
  secrets(CHATGPT, { ...before, expires_at: Date.now() - 1000 }, creds.extensions[CHATGPT].status);
  await collect(chat(CHATGPT, req({ model: 'gpt-6.2-sol' })));
  const after = creds.extensions[CHATGPT].secrets;
  assert.notEqual(after.access_token, before.access_token);
  assert.notEqual(after.refresh_token, before.refresh_token);
  assert.ok(after.expires_at > Date.now());
});

test('ChatGPT: the usage limit error links to the usage page', async () => {
  const r = req({ model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'limit test', createdAt: '' }] });
  await assert.rejects(collect(chat(CHATGPT, r)), /chatgpt\.com\/settings\/usage/);
});

test('ChatGPT: a stream that drops before completion is an error', async () => {
  const r = req({ model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'please disconnect', createdAt: '' }] });
  await assert.rejects(collect(chat(CHATGPT, r)), /before the response completed/);
});

test('ChatGPT: the model list hides hidden models', async () => {
  const models = await reg.listModels(CHATGPT);
  assert.deepEqual(models.map((m) => m.id), ['gpt-6.2-sol', 'gpt-6.1-sol']);
});

test('ChatGPT sign-out: the refresh token is revoked and the tokens are gone', async () => {
  const clientId = creds.extensions[CHATGPT].secrets.client_id;
  const r = await reg.signOut(CHATGPT);
  assert.equal(r.revoked, true);
  const rv = mock.state.revoked.at(-1);
  assert.equal(rv.token_type_hint, 'refresh_token');
  assert.equal(rv.client_id, clientId);
  const kept = creds.extensions[CHATGPT];
  assert.equal(kept.secrets.access_token, undefined);
  assert.equal(kept.secrets.refresh_token, undefined);
  assert.equal(kept.status.configured, false);
});

test('ChatGPT sign-out without the extension: the refresh token is revoked', async () => {
  const r = await siwc.logout(record);
  assert.equal(r.revoked, true);
});

test('ChatGPT: several accounts, each with a registration of its own, one of them in use', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Signed out, only the id of this computer stays.
  const hostId = creds.extensions[CHATGPT].secrets.ext_agent_host_id;
  assert.match(hostId, /^urn:uuid:/);
  assert.deepEqual(creds.extensions[CHATGPT].secrets, { ext_agent_host_id: hostId });
  const signInAs = async (person, opts) => {
    mock.state.signInAs = person;
    const before = signIns.length;
    const { url } = await reg.signIn(CHATGPT, opts);
    await browser(url);
    for (let i = 0; i < 100 && signIns.length === before; i++) await sleep(20);
    return { q: new URL(url).searchParams, fin: signIns.at(-1) };
  };
  const info = () => reg.infos().find((e) => e.id === CHATGPT);
  const PERSONAL = { sub: 'user-123', email: 'user@example.com' };
  const WORK = { sub: 'user-456', email: 'work@example.com' };
  try {
    // After signing out, the next sign-in starts over, with the same computer id.
    const first = await signInAs(PERSONAL);
    assert.deepEqual([first.q.get('client_id'), first.q.get('ext_agent_host_id'), first.q.get('id_token_hint')], ['dynamic_agent_client', hostId, null]);
    assert.deepEqual(first.fin, [CHATGPT, true, undefined, 'user@example.com']);

    // Another account: a registration of its own, and no hints, so the browser asks which account.
    const work = await signInAs(WORK, { add: true });
    assert.deepEqual(
      [work.q.get('client_id'), work.q.get('ext_agent_host_id'), work.q.get('id_token_hint'), work.q.get('login_hint'), work.q.get('agent_name_hint')],
      ['dynamic_agent_client', hostId, null, null, 'Diptych'],
    );
    assert.deepEqual(work.fin, [CHATGPT, true, undefined, 'work@example.com']);
    const accounts = info().accounts;
    assert.deepEqual(accounts.map((a) => [a.account, a.active, a.configured, a.detail]), [
      ['user@example.com', false, true, 'Plan usage is on.'],
      ['work@example.com', true, true, 'Plan usage is on.'],
    ]);
    const personalId = accounts[0].id;
    const workId = accounts[1].id;
    const kept = creds.extensions[CHATGPT];
    const mine = kept.others[0].secrets;
    const theirs = kept.secrets;
    assert.notEqual(mine.client_id, theirs.client_id);
    assert.equal(mine.ext_agent_host_id, hostId);
    assert.equal(theirs.ext_agent_host_id, hostId);
    // Apps see neither tokens nor registrations.
    const shown = JSON.stringify(reg.infos());
    for (const s of [mine.access_token, theirs.access_token, mine.client_id, theirs.client_id]) assert.ok(!shown.includes(s));

    // Replies go with the account in use.
    await collect(chat(CHATGPT, req({ model: 'gpt-6.2-sol' })));
    assert.equal(mock.state.lastResponsesAuth, `Bearer ${theirs.access_token}`);
    reg.useAccount(CHATGPT, personalId);
    await collect(chat(CHATGPT, req({ model: 'gpt-6.2-sol' })));
    assert.equal(mock.state.lastResponsesAuth, `Bearer ${mine.access_token}`);

    // Signing in again to an account not in use: its own registration, with hints; the one in use stays.
    const again = await signInAs(WORK, { account: workId });
    assert.equal(again.q.get('client_id'), theirs.client_id);
    assert.ok(again.q.get('id_token_hint'));
    assert.deepEqual(again.fin, [CHATGPT, true, undefined, 'work@example.com']);
    assert.deepEqual(info().accounts.map((a) => [a.id, a.active]), [[personalId, true], [workId, false]]);
    // Someone else in the browser there is turned away, and nothing changes.
    const wrong = await signInAs({ sub: 'user-789', email: 'other@example.com' }, { account: workId });
    assert.equal(wrong.fin[1], false);
    assert.match(wrong.fin[2], /different ChatGPT account\. To use it as well, add it as another account\./);
    assert.equal(info().accounts.length, 2);

    // Adding an account kept already: the new registration takes its place, in use, and the old one is signed out.
    const oldWork = creds.extensions[CHATGPT].others[0].secrets;
    const revokedBefore = mock.state.revoked.length;
    const twice = await signInAs(WORK, { add: true });
    assert.deepEqual(twice.fin, [CHATGPT, true, undefined, 'work@example.com']);
    assert.deepEqual(info().accounts.map((x) => [x.id, x.account, x.active]), [[personalId, 'user@example.com', false], [workId, 'work@example.com', true]]);
    assert.notEqual(creds.extensions[CHATGPT].secrets.client_id, oldWork.client_id);
    const gone = () => mock.state.revoked.slice(revokedBefore).map((r) => r.client_id);
    for (let i = 0; i < 100 && !gone().length; i++) await sleep(20);
    assert.deepEqual(gone(), [oldWork.client_id]);
    reg.useAccount(CHATGPT, personalId);

    // Two accounts refreshing at once each get their own tokens.
    const [a, b] = [creds.extensions[CHATGPT].secrets, creds.extensions[CHATGPT].others[0].secrets];
    const [fa, fb] = await Promise.all([siwc.ensureFresh({ ...a, expires_at: 1 }, () => {}), siwc.ensureFresh({ ...b, expires_at: 1 }, () => {})]);
    assert.deepEqual([fa.client_id, fb.client_id], [a.client_id, b.client_id]);
    assert.notEqual(fa.access_token, fb.access_token);

    // Signing out of the one in use: the other one takes its place.
    const personalClient = creds.extensions[CHATGPT].secrets.client_id;
    assert.deepEqual(await reg.signOut(CHATGPT), { revoked: true });
    assert.equal(mock.state.revoked.at(-1).client_id, personalClient);
    assert.deepEqual(info().accounts.map((x) => [x.account, x.active]), [['work@example.com', true]]);

    // A session that ended stays in the list, to sign in to again; signing out forgets it.
    const e = creds.extensions[CHATGPT];
    creds = { ...creds, extensions: { ...creds.extensions, [CHATGPT]: { ...e, secrets: { ...e.secrets, expires_at: 1, refresh_token: 'rt_gone' } } } };
    await assert.rejects(collect(chat(CHATGPT, req({ model: 'gpt-6.2-sol' }))), /session ended/);
    assert.deepEqual(info().accounts, [{ id: workId, account: 'work@example.com', configured: false, detail: 'Your ChatGPT session ended. Sign in again.', active: true }]);
    assert.deepEqual(await reg.signOut(CHATGPT, workId), { revoked: true });
    assert.deepEqual(info().accounts, []);
    assert.deepEqual(creds.extensions[CHATGPT].secrets, { ext_agent_host_id: hostId });
  } finally {
    mock.state.signInAs = null;
  }
});

// ---------- OpenAI ----------

test('OpenAI API key: only chat models are listed', async () => {
  assert.deepEqual(await reg.listModels(OPENAI), []);
  reg.setKey(OPENAI, 'sk-openai');
  const models = await reg.listModels(OPENAI);
  assert.deepEqual(models.map((m) => m.id), ['gpt-6.2-sol']);
});

// ---------- Claude ----------

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/3GZ3KQAAAABJRU5ErkJggg==', 'base64');
const ask = (content, files) => ({ role: 'user', content, createdAt: '', ...(files ? { files } : {}) });
const close = (a, b) => Math.abs(a - b) < 1e-9;

test('Claude: the model list has the current models first, then newer ones, and leaves the rest out', async () => {
  assert.deepEqual(await reg.listModels(CLAUDE), []);
  secrets(CLAUDE, { apiKey: 'sk-ant-wrong' });
  await assert.rejects(reg.listModels(CLAUDE), /Claude: the API key is invalid or not authorized \(401\)\./);
  reg.setKey(CLAUDE, 'sk-ant-test');
  const list = await reg.listModels(CLAUDE);
  assert.deepEqual(list.map((m) => m.id), ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-6']);
  assert.ok(list.every((m) => m.provider === CLAUDE && m.images === true && m.thinking === true));
  assert.equal(list.at(-1).note, 'new');
  assert.equal(list[0].label, 'Claude Opus 5.5');
  assert.equal((await reg.modelInfo(CLAUDE, 'claude-haiku-5-5')).images, true);
});

test('Claude: thinking, effort, the cache, pictures and text files go in the request; the cost counts cache writes and reads', async () => {
  const files = [
    { name: 'dot.png', type: 'image/png', kind: 'image', data: PNG },
    { name: 'notes.md', type: 'text/markdown', kind: 'text', data: Buffer.from('# Notes\nline one') },
  ];
  const r = await collect(chat(CLAUDE, req({ model: 'claude-opus-5-5', effort: 'max', messages: [ask('What is in these?', files)] })));
  assert.match(r.reasoning, /wants a short answer/);
  assert.match(r.text, /claude-opus-5-5/);
  assert.match(r.text, /You sent 1 picture\./);
  assert.deepEqual(r.usage, { inputTokens: 3500, outputTokens: 300, cachedInputTokens: 2000 });
  // 500 input, 1000 cache writes, 2000 cache reads and 300 output tokens at Opus 5.5's prices.
  assert.ok(close(r.cost, (500 * 4 + 1000 * 5 + 2000 * 0.2 + 300 * 20) / 1e6), `cost: ${r.cost}`);
  const b = mock.state.lastClaudeBody;
  assert.equal(b.stream, true);
  assert.equal(b.max_tokens, 64000);
  assert.equal(b.system, 'Keep it short.');
  assert.deepEqual(b.cache_control, { type: 'ephemeral' });
  assert.deepEqual(b.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(b.output_config, { effort: 'max' });
  assert.equal(b.fallbacks, 'default');
  assert.match(mock.state.lastClaudeBeta, /server-side-fallback-2026-07-01/);
  const [picture, words] = b.messages[0].content;
  assert.deepEqual(picture, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } });
  assert.equal(words.type, 'text');
  assert.match(words.text, /^<file name="notes.md">\n# Notes\nline one\n<\/file>\n\nWhat is in these\?$/);
});

test('Claude: a model that cannot read pictures gets their names instead', async () => {
  await collect(chat(CLAUDE, req({ model: 'claude-haiku-5-5', messages: [ask('Look', [{ name: 'dot.png', type: 'image/png', kind: 'image', data: PNG }])] }), undefined, false));
  const sent = mock.state.lastClaudeBody.messages[0].content;
  assert.equal(typeof sent === 'string' ? sent : sent.map((p) => p.text).join(''), '(A picture was attached here: dot.png)\n\nLook');
});

test('Claude: thinking is turned off the way each model allows', async () => {
  const off = async (model) => {
    await collect(chat(CLAUDE, req({ model, thinking: false })));
    const b = mock.state.lastClaudeBody;
    return { thinking: b.thinking, output_config: b.output_config, fallbacks: b.fallbacks, beta: mock.state.lastClaudeBeta };
  };
  assert.deepEqual(await off('claude-haiku-5-5'), { thinking: { type: 'disabled' }, output_config: undefined, fallbacks: undefined, beta: null });
  // Only Sonnet 5.5 takes between_tools, so no other model may take over.
  assert.deepEqual(await off('claude-sonnet-5-5'), { thinking: { type: 'between_tools' }, output_config: undefined, fallbacks: undefined, beta: null });
  // Opus 5.5 always thinks: as little as it can, out of sight.
  const opus = await off('claude-opus-5-5');
  assert.deepEqual([opus.thinking, opus.output_config, opus.fallbacks], [undefined, { effort: 'low' }, 'default']);
  // A model this app does not know yet gets the request every current model takes.
  await collect(chat(CLAUDE, req({ model: 'claude-opus-6', effort: 'low' })));
  assert.deepEqual([mock.state.lastClaudeBody.thinking, mock.state.lastClaudeBody.output_config, mock.state.lastClaudeBody.fallbacks], [{ type: 'adaptive', display: 'summarized' }, { effort: 'low' }, undefined]);
});

test('Claude: errored replies and empty words are left out of the history; earlier pictures stay', async () => {
  const messages = [
    ask('Look', [{ name: 'dot.png', type: 'image/png', kind: 'image', data: PNG }]),
    { role: 'assistant', content: 'Half an answer', error: 'Stopped.', createdAt: '' },
    ask('   '),
    { role: 'assistant', content: 'A dot.', createdAt: '' },
    ask('And now?'),
  ];
  await collect(chat(CLAUDE, req({ model: 'claude-sonnet-5-5', messages })));
  const sent = mock.state.lastClaudeBody.messages;
  assert.deepEqual(sent.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.equal(sent[0].content[0].type, 'image');
  assert.equal(sent[0].content[1].text, 'Look');
  assert.equal(sent[1].content, 'A dot.');
});

test('Claude: a declined answer, another model taking over, and errors', async () => {
  const declined = await events(chat(CLAUDE, req({ model: 'claude-opus-5-5', messages: [ask('please decline this')] })));
  assert.equal(declined.err?.code, 'refusal');
  assert.match(declined.err.message, /^Claude declined to answer this\./);
  assert.ok(declined.out.some((e) => e.type === 'usage'), 'a declined answer still counts its tokens');

  // Opus 5.5 declines and Opus 4.8 answers: each attempt at its own model's prices.
  const r = await events(chat(CLAUDE, req({ model: 'claude-opus-5-5', messages: [ask('fallback please')] })));
  assert.equal(r.err, undefined);
  const usage = r.out.find((e) => e.type === 'usage');
  assert.equal(usage.model, 'claude-opus-4-8');
  assert.deepEqual(usage.usage, { inputTokens: 5000, outputTokens: 300, cachedInputTokens: 2000 });
  const expected = (500 * 4 + 1000 * 5) / 1e6 + (500 * 5 + 1000 * 6.25 + 2000 * 0.5 + 300 * 25) / 1e6;
  assert.ok(close(usage.costUsd, expected), `cost: ${usage.costUsd}`);
  // No one took over: the reply does not name another model.
  const plain = await events(chat(CLAUDE, req({ model: 'claude-haiku-5-5' })));
  assert.equal(plain.out.find((e) => e.type === 'usage').model, undefined);

  await assert.rejects(collect(chat(CLAUDE, req({ model: 'claude-opus-5-5', messages: [ask('overloaded?')] }))), /Claude is overloaded right now \(529\)/);
  secrets(CLAUDE, { apiKey: 'sk-ant-wrong' });
  await assert.rejects(collect(chat(CLAUDE, req({ model: 'claude-opus-5-5' }))), (e) => /\(401\)/.test(e.message) && !e.message.includes('sk-ant'));
  secrets(CLAUDE, {});
  // The key in the environment is not used.
  await assert.rejects(collect(chat(CLAUDE, req({ model: 'claude-opus-5-5' }))), /No Claude API key\. Add one with \/key claude\./);
  reg.setKey(CLAUDE, 'sk-ant-test');

  // Stopping mid-answer.
  const ctrl = new AbortController();
  const stopped = await events(
    (async function* () {
      for await (const ev of chat(CLAUDE, req({ model: 'claude-haiku-5-5', thinking: false }), ctrl.signal)) {
        yield ev;
        if (ev.type === 'text') ctrl.abort();
      }
    })(),
  );
  assert.equal(stopped.err?.code, 'aborted');
});

test('Claude pricing: dated ids, the long-prompt rate of Haiku 5.5, unknown models', () => {
  const t = { input: 1_000_000, cacheWrite: 0, cacheRead: 0, output: 1_000_000 };
  assert.ok(close(claudePricing.claudeCost('claude-opus-5-5', t), 24));
  assert.ok(close(claudePricing.claudeCost('claude-haiku-4-5-20251001', t), 6));
  assert.ok(close(claudePricing.claudeCost('claude-haiku-5-5', { input: 60_000, cacheWrite: 20_000, cacheRead: 20_000, output: 1000 }), (60_000 * 0.1 + 20_000 * 0.125 + 20_000 * 0.01 + 1000 * 0.5) / 1e6));
  // Over 100K prompt tokens, counting cache writes and reads, every rate goes up.
  assert.ok(close(claudePricing.claudeCost('claude-haiku-5-5', { input: 60_000, cacheWrite: 20_000, cacheRead: 20_001, output: 1000 }), (60_000 * 0.5 + 20_000 * 0.625 + 20_001 * 0.05 + 1000 * 2.5) / 1e6));
  assert.equal(claudePricing.claudeCost('claude-unknown', t), undefined);
});

// ---------- Ollama ----------

/** Waits until `ok` is true, for a few seconds at most. */
async function until(ok, what) {
  for (let i = 0; i < 200; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('Ollama: whether it is running, and the setup hint when it is not', async () => {
  const ollama = () => reg.find(OLLAMA);
  assert.equal(reg.infos().find((e) => e.id === OLLAMA).downloads, true);
  assert.deepEqual(await reg.check(OLLAMA), { configured: true });
  mock.state.ollama.down = true;
  try {
    const st = await reg.check(OLLAMA);
    assert.deepEqual(st, { configured: false, detail: 'Ollama is not running. Install it from ollama.com and open it.', link: 'https://ollama.com/download' });
    assert.deepEqual(reg.status(ollama()), st);
    assert.match(reg.setupHint(ollama()), /not running/);
    // Its models cannot be listed, and the reason says so.
    await assert.rejects(reg.listModels(OLLAMA), /not running/);
  } finally {
    mock.state.ollama.down = false;
  }
  // Opened again: asked before a chat, it is ready.
  assert.equal((await reg.ready(ollama())).configured, true);
  mock.state.ollama.version = '0.5.1';
  try {
    const st = await reg.check(OLLAMA);
    assert.equal(st.configured, false);
    assert.match(st.detail, /0\.5\.1 is too old/);
  } finally {
    mock.state.ollama.version = '0.13.2';
    await reg.check(OLLAMA);
  }
});

test('Ollama: the models on this computer, without the ones that cannot chat', async () => {
  const models = await reg.listModels(OLLAMA);
  assert.deepEqual(
    models.map((m) => [m.id, m.label, m.thinking, m.images, m.note]),
    [
      ['qwen3.5:4b', 'Qwen 3.5 4B', true, true, '4.7B · Q4_K_M'],
      ['gpt-oss:20b', 'gpt-oss 20B', true, false, '20.9B · Q4_K_M'],
      ['my-own:latest', 'my-own:latest', false, false, '1B · Q4_K_M'],
    ],
  );
});

test('Ollama: replies stream with thinking, pictures and token counts, and nothing to pay', async () => {
  const picture = { name: 'dot.png', type: 'image/png', kind: 'image', data: 'iVBORw0KGgo=' };
  const r = await collect(
    chat(OLLAMA, req({ model: 'qwen3.5:4b', messages: [{ role: 'user', content: 'Hi there', createdAt: '', files: [picture] }] })),
  );
  assert.equal(r.reasoning, 'Thinking it over.');
  assert.match(r.text, /Hello from \*\*qwen3\.5:4b\*\*/);
  assert.match(r.text, /You sent 1 picture/);
  assert.deepEqual(r.usage, { inputTokens: 42, outputTokens: 17 });
  assert.equal(r.cost, undefined);
  const body = mock.state.ollama.lastChat;
  assert.equal(body.stream, true);
  assert.equal(body.think, true);
  assert.deepEqual(body.messages[0], { role: 'system', content: 'Keep it short.' });
  // Pictures go as base64 alone, not as data: addresses.
  assert.deepEqual(body.messages[1].images, ['iVBORw0KGgo=']);
  // Thinking off is sent as off.
  await collect(chat(OLLAMA, req({ model: 'qwen3.5:4b', thinking: false })));
  assert.equal(mock.state.ollama.lastChat.think, false);
  // A model that thinks in levels gets a level; turned off, the lowest.
  await collect(chat(OLLAMA, req({ model: 'gpt-oss:20b', effort: 'max' })));
  assert.equal(mock.state.ollama.lastChat.think, 'high');
  await collect(chat(OLLAMA, req({ model: 'gpt-oss:20b', effort: 'low' })));
  assert.equal(mock.state.ollama.lastChat.think, 'low');
  await collect(chat(OLLAMA, req({ model: 'gpt-oss:20b', thinking: false })));
  assert.equal(mock.state.ollama.lastChat.think, 'low');
  // A model that cannot think is not asked to.
  await collect(chat(OLLAMA, req({ model: 'my-own:latest' })));
  assert.equal('think' in mock.state.ollama.lastChat, false);
});

test('Ollama: a missing model, a failure and a reply cut off are errors that say so', async () => {
  let r = await events(chat(OLLAMA, req({ model: 'gone:1b' })));
  assert.match(r.err.message, /gone:1b is not on this computer/);
  r = await events(chat(OLLAMA, req({ model: 'my-own:latest', messages: [{ role: 'user', content: 'please fail', createdAt: '' }] })));
  assert.match(r.err.message, /Ollama: model runner has unexpectedly stopped/);
  r = await events(chat(OLLAMA, req({ model: 'my-own:latest', messages: [{ role: 'user', content: 'drop it', createdAt: '' }] })));
  assert.match(r.err.message, /stopped before it was finished/);
});

test('Ollama: the models to download, which are here, and the ones added another way', async () => {
  const lib = await reg.library(OLLAMA);
  assert.equal(lib.moreUrl, 'https://ollama.com/library');
  assert.deepEqual(lib.downloads, []);
  const qwen = lib.models.find((m) => m.id === 'qwen3.5:4b');
  assert.deepEqual(qwen, {
    id: 'qwen3.5:4b',
    label: 'Qwen 3.5 4B',
    bytes: 3_400_000_000,
    memoryGb: 8,
    license: 'Apache-2.0',
    licenseUrl: 'https://www.apache.org/licenses/LICENSE-2.0',
    page: 'https://ollama.com/library/qwen3.5',
    thinking: true,
    images: true,
    note: 'a good first model',
    installed: true,
  });
  const llama = lib.models.find((m) => m.id === 'llama3.2:1b');
  assert.equal(llama.installed, false);
  assert.equal(llama.license, 'Llama 3.2 Community License');
  // Models on the computer that the list does not offer are there too, to delete.
  assert.ok(lib.models.some((m) => m.id === 'my-own:latest' && m.installed));
  assert.ok(lib.models.some((m) => m.id === 'nomic-embed-text:latest' && m.installed && m.chat === false));
  // Without Ollama the list still shows, with nothing here.
  mock.state.ollama.down = true;
  try {
    const off = await reg.library(OLLAMA);
    assert.ok(off.models.length >= 14);
    assert.ok(off.models.every((m) => !m.installed));
  } finally {
    mock.state.ollama.down = false;
  }
  await assert.rejects(reg.library(ECHO), /does not download models/);
});

test('Ollama: a download tells how it goes, and its model can be chatted with and deleted', async () => {
  progress.length = 0;
  assert.throws(() => reg.download(OLLAMA, 'bad name'), /not a model name/);
  assert.throws(() => reg.download(OLLAMA, '-rf'), /not a model name/);
  const started = reg.download(OLLAMA, 'llama3.2:1b');
  assert.deepEqual(started, { extension: OLLAMA, model: 'llama3.2:1b', status: 'Starting', state: 'downloading' });
  assert.equal(reg.downloading, 1);
  // Asked again, it is the same download.
  assert.equal(reg.download(OLLAMA, 'llama3.2:1b').state, 'downloading');
  assert.equal((await reg.library(OLLAMA)).downloads.length, 1);
  await until(() => progress.some((p) => p.state === 'done'), 'the download to end');
  assert.equal(reg.downloading, 0);
  // Throttled: not every line Ollama sent.
  assert.ok(progress.length < 12, `${progress.length} progress notices`);
  assert.deepEqual(progress.at(-1), { extension: OLLAMA, model: 'llama3.2:1b', status: 'Done', state: 'done', completed: 5000, total: 5000 });
  assert.deepEqual(mock.state.ollama.pulls, ['llama3.2:1b']);
  // The new model is listed and can chat.
  assert.ok((await reg.listModels(OLLAMA)).some((m) => m.id === 'llama3.2:1b' && m.label === 'Llama 3.2 1B'));
  assert.equal((await reg.library(OLLAMA)).models.find((m) => m.id === 'llama3.2:1b').installed, true);
  assert.match((await collect(chat(OLLAMA, req({ model: 'llama3.2:1b' })))).text, /Hello from/);
  // Deleted, it is gone; deleting it again is fine.
  const after = await reg.removeModel(OLLAMA, 'llama3.2:1b');
  assert.equal(after.models.find((m) => m.id === 'llama3.2:1b').installed, false);
  await reg.removeModel(OLLAMA, 'llama3.2:1b');
});

test('Ollama: a download that is stopped or cannot be found ends, and holds off removing the extension meanwhile', async () => {
  progress.length = 0;
  reg.download(OLLAMA, 'nosuch:1b');
  await until(() => progress.some((p) => p.model === 'nosuch:1b' && p.state !== 'downloading'), 'the failed download');
  const failed = progress.findLast((p) => p.model === 'nosuch:1b');
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /There is no model called nosuch:1b/);

  reg.download(OLLAMA, 'slow:1b');
  await until(() => progress.some((p) => p.model === 'slow:1b' && p.total), 'the slow download to move');
  await assert.rejects(reg.remove(OLLAMA), /downloading a model/);
  await assert.rejects(reg.removeModel(OLLAMA, 'slow:1b'), /Stop the download first/);
  reg.cancelDownload(OLLAMA, 'slow:1b');
  await until(() => progress.some((p) => p.model === 'slow:1b' && p.state === 'stopped'), 'the download to stop');
  assert.equal(progress.findLast((p) => p.model === 'slow:1b').message, undefined);
  await until(() => mock.state.ollama.cancelled.includes('slow:1b'), 'Ollama to see the download stop');
  assert.equal(reg.downloading, 0);
  assert.ok(!mock.state.ollama.models.has('slow:1b'));
});

test('Extensions: downloads share three slots and release them on cancellation', async () => {
  const names = ['slow:a', 'slow:b', 'slow:c'];
  for (const name of names) reg.download(OLLAMA, name);
  assert.throws(() => reg.download(OLLAMA, 'slow:d'), /Up to 3/);
  assert.equal(reg.download(OLLAMA, names[0]).state, 'downloading');
  for (const name of names) reg.cancelDownload(OLLAMA, name);
  await until(() => reg.downloading === 0, 'all download slots to be free');
  for (const name of names) assert.equal(progress.findLast((p) => p.model === name).state, 'stopped');
});

test('Gemini: live models are paginated and specialized models are hidden', async () => {
  secrets(GEMINI, { apiKey: 'test-gemini' });
  const models = await reg.listModels(GEMINI);
  assert.deepEqual(models.map((m) => m.id), ['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite']);
});

test('Gemini: pictures, system instructions, thinking, usage and interrupted streams', async () => {
  secrets(GEMINI, { apiKey: 'test-gemini' });
  const picture = { name: 'picture.png', type: 'image/png', kind: 'image', data: 'aGVsbG8=' };
  const result = await collect(chat(GEMINI, req({ model: 'gemini-4-hydrogen', effort: 'max', messages: [{ role: 'user', content: 'Hello', createdAt: '', files: [picture] }] })));
  assert.equal(result.text, 'Hello from Gemini.');
  assert.equal(result.reasoning, 'Thinking.');
  assert.deepEqual(result.usage, { inputTokens: 40, outputTokens: 20, cachedInputTokens: 10, reasoningTokens: 8 });
  assert.equal(result.cost, undefined);
  assert.equal(mock.state.lastGeminiBody.generationConfig.thinkingConfig.thinkingLevel, 'XHIGH');
  assert.equal(mock.state.lastGeminiBody.systemInstruction.parts[0].text, 'Keep it short.');
  assert.deepEqual(mock.state.lastGeminiBody.contents[0].parts[1].inlineData, { mimeType: 'image/png', data: picture.data });
  await collect(chat(GEMINI, req({ model: 'gemini-3.5-flash-lite', thinking: false })));
  assert.equal(mock.state.lastGeminiBody.generationConfig.thinkingConfig.thinkingLevel, 'MINIMAL');
  await assert.rejects(collect(chat(GEMINI, req({ model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'drop', createdAt: '' }] }))), /stopped before/);
  secrets(GEMINI, { apiKey: 'bad' });
  await assert.rejects(reg.listModels(GEMINI), /did not accept/);
  secrets(GEMINI, {});
});

test('Local servers: readiness, available chat models and private model paths', async () => {
  for (const [id, name] of [[LLAMACPP, 'llamacpp'], [LMSTUDIO, 'lmstudio']]) {
    const state = mock.state.local[name];
    try {
      assert.equal((await reg.check(id)).configured, true);
      const [model, ...others] = await reg.listModels(id);
      assert.equal(others.length, 0);
      assert.match(model.id, /^model-[a-f0-9]{64}$/);
      assert.equal(model.images, true);
      assert.equal(model.thinking, true);
      assert.ok(!JSON.stringify(model).includes('private'));
      state.empty = true;
      assert.match((await reg.check(id)).detail, /No chat model/);
      state.empty = false;
      state.auth = true;
      assert.match((await reg.check(id)).detail, /requires authentication/);
      state.auth = false;
      state.down = true;
      assert.match((await reg.check(id)).detail, /Could not connect/);
    } finally {
      state.down = state.auth = state.empty = false;
      await reg.check(id);
    }
  }
});

test('Local servers: stream text, split thoughts, pictures, usage and truncated replies', async () => {
  for (const [id, name] of [[LLAMACPP, 'llamacpp'], [LMSTUDIO, 'lmstudio']]) {
    const [model] = await reg.listModels(id);
    const picture = { name: 'dot.png', type: 'image/png', kind: 'image', data: 'iVBORw0KGgo=' };
    const result = await collect(chat(id, req({ model: model.id, messages: [{ role: 'user', content: 'Hello', createdAt: '', files: [picture] }] })));
    assert.equal(result.text, 'Local reply.');
    assert.equal(result.reasoning, 'Considering.');
    assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 8, reasoningTokens: 3 });
    assert.equal(result.cost, undefined);
    const sent = mock.state.local[name].last;
    assert.notEqual(sent.model, model.id);
    assert.equal(sent.messages[0].content, 'Keep it short.');
    assert.equal(sent.messages[1].content[1].image_url.url, 'data:image/png;base64,' + picture.data);
    await assert.rejects(collect(chat(id, req({ model: model.id, messages: [{ role: 'user', content: 'drop', createdAt: '' }] }))), /before it finished/);
  }
});

test('Extensions: removing one stops it and forgets its models', async () => {
  await reg.listModels(OPENAI);
  await reg.remove(OPENAI);
  assert.ok(!reg.infos().some((e) => e.id === OPENAI));
  assert.ok(!fs.existsSync(path.join(process.env.DIPTYCH_HOME, 'extensions', OPENAI)));
  await assert.rejects(reg.listModels(OPENAI), /not installed/);
});

// ---------- The catalog ----------

test('Catalog: entries are checked, and one that cannot be used is left out', () => {
  const file = (over = {}) => ({ path: 'extension.json', url: 'https://example.com/extension.json', sha256: 'a'.repeat(64), size: 10, ...over });
  const entry = (over = {}) => ({ id: 'someone.thing', name: 'Thing', publisher: 'Someone', description: '', version: '1.0.0', license: 'MIT', mark: 'T', billing: 'api', auth: 'apiKey', protocol: 1, files: [file(), file({ path: 'lib/main.mjs' })], ...over });
  const skippedFor = (files, opts) => protocol.checkCatalog({ schema: 1, extensions: [entry({ files: [file(), ...files] })] }, opts).skipped;
  const { index, skipped } = protocol.checkCatalog({ schema: 1, extensions: [entry({ verified: true, homepage: 'https://example.com/thing' })] });
  assert.deepEqual(skipped, []);
  assert.equal(index.extensions[0].verified, true);
  assert.equal(index.extensions[0].files[1].path, 'lib/main.mjs');
  // No way out of the extension's folder, and no name a system cannot hold.
  for (const bad of ['../main.mjs', 'lib/../../x.js', '/main.mjs', 'lib\\main.mjs', 'C:/main.mjs', '.hidden', 'CON.js', 'lib/nul', 'main.', 'a//b.js', '']) {
    assert.equal(skippedFor([file({ path: bad })]).length, 1, `${bad} is refused`);
  }
  assert.equal(skippedFor([file({ path: 'EXTENSION.JSON' })]).length, 1, 'two names that differ only in case');
  // Files come over https; plain http only from a test server on this computer, and only when allowed.
  assert.equal(skippedFor([file({ path: 'a.js', url: 'http://example.com/a.js' })]).length, 1);
  assert.equal(skippedFor([file({ path: 'a.js', url: 'http://127.0.0.1:9/a.js' })]).length, 1);
  assert.equal(skippedFor([file({ path: 'a.js', url: 'http://127.0.0.1:9/a.js' })], { loopback: true }).length, 0);
  assert.equal(skippedFor([file({ path: 'a.js', url: 'http://example.com/a.js' })], { loopback: true }).length, 1);
  assert.equal(skippedFor([file({ path: 'a.js', sha256: 'xyz' })]).length, 1);
  assert.equal(skippedFor([file({ path: 'a.js', size: -1 })]).length, 1);
  // One bad entry leaves the rest.
  const mixed = protocol.checkCatalog({
    schema: 1,
    extensions: [entry(), entry({ id: 'someone.thing' }), entry({ id: 'other.one', files: [file({ path: 'main.mjs' })] }), entry({ id: 'Bad Id' }), entry({ id: 'other.two', mark: 'tt' }), 'nonsense'],
  });
  assert.deepEqual(mixed.index.extensions.map((e) => e.id), ['someone.thing']);
  assert.equal(mixed.skipped.length, 5);
  assert.match(mixed.skipped[0], /^someone\.thing: it is listed twice/);
  assert.match(mixed.skipped[1], /^other\.one: it has no extension\.json/);
  assert.throws(() => protocol.checkCatalog({ schema: 2, extensions: [] }), /schema/);
  assert.throws(() => protocol.checkCatalog([]), /must be an object/);
  // What apps see: no files or addresses, and whether this Diptych can run it.
  const seen = protocol.catalogEntry(index.extensions[0]);
  assert.equal(seen.files, undefined);
  assert.equal(seen.protocol, undefined);
  assert.equal(seen.unsupported, undefined);
  assert.equal(protocol.catalogEntry({ ...index.extensions[0], protocol: 99 }).unsupported, 'newer');
  assert.equal(protocol.compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(protocol.compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(protocol.compareVersions('0.9.0', '1.0.0'), -1);
});

test('Catalog: an extension installs from it, every file checked, and updates when a newer version is listed', async (t) => {
  const s = await startCatalog();
  process.env.DIPTYCH_EXTENSIONS_INDEX = `${s.base}/index.json`;
  let changes = 0;
  const r = newRegistry(() => changes++);
  t.after(async () => {
    await r.stopAll();
    await s.close();
    delete process.env.DIPTYCH_EXTENSIONS_INDEX;
  });
  // Files may be anywhere, behind redirects.
  const first = s.entry('test.echo', '1.0.0');
  first.files[0].url = first.files[0].url.replace(s.base, `${s.base}/hop`);
  s.index.extensions = [first];
  const cat = await r.readCatalog();
  assert.deepEqual(cat.entries.map((e) => [e.id, e.version, e.name, e.verified]), [['test.echo', '1.0.0', 'Test Echo', false]]);
  assert.ok(!JSON.stringify(cat).includes(s.base), 'apps never see where the files are');
  assert.ok(Date.parse(cat.fetchedAt) > 0);

  await r.install('test.echo');
  const info = r.infos().find((e) => e.id === 'test.echo');
  assert.equal(info.version, '1.0.0');
  assert.equal(info.local, false);
  assert.equal(info.update, undefined);
  assert.ok(changes > 0);
  const out = await collect(r.stream('test.echo', req({ model: 'echo', thinking: false }), true, new AbortController().signal));
  assert.match(out.text, /Hello, how are you\?/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(protocol.paths.extensions, 'installed.json'), 'utf8')).find((e) => e.id === 'test.echo').source, 'catalog');

  // A newer version: apps hear of it, and installing again updates it.
  s.index.extensions = [s.entry('test.echo', '1.0.1')];
  const before = changes;
  await r.readCatalog(true);
  assert.equal(r.infos().find((e) => e.id === 'test.echo').update, '1.0.1');
  assert.ok(changes > before);
  await r.install('test.echo');
  const now = r.infos().find((e) => e.id === 'test.echo');
  assert.equal(now.version, '1.0.1');
  assert.equal(now.update, undefined);
  assert.deepEqual(fs.readdirSync(path.join(protocol.paths.extensions, 'test.echo')), ['1.0.1']);
  // Installing what is there already downloads nothing.
  const asked = s.asked.length;
  await r.install('test.echo');
  assert.equal(s.asked.length, asked);
  await r.remove('test.echo');
});

test('Catalog: a file that does not match, a redirect away from https, or a catalog that cannot be read change nothing', async (t) => {
  const s = await startCatalog();
  process.env.DIPTYCH_EXTENSIONS_INDEX = `${s.base}/index.json`;
  const r = newRegistry();
  t.after(async () => {
    await r.stopAll();
    await s.close();
    delete process.env.DIPTYCH_EXTENSIONS_INDEX;
  });
  const leftovers = () => fs.readdirSync(protocol.paths.extensions).filter((n) => n.startsWith('.'));
  const tampered = s.entry('test.echo', '1.0.0');
  tampered.files.find((f) => f.path === 'main.mjs').sha256 = 'b'.repeat(64);
  const away = s.entry('test.away', '1.0.0');
  away.files.find((f) => f.path === 'main.mjs').url = `${s.base}/away`;
  const wrongId = { ...s.entry('test.echo', '1.0.0'), id: 'test.other' };
  const later = s.entry('test.later', '1.0.0', { protocol: 2 });
  s.index.extensions = [tampered, away, wrongId, later];
  await assert.rejects(r.install('test.echo'), /its main\.mjs is not the file the catalog lists\. Nothing was changed/);
  await assert.rejects(r.install('test.away'), /could not be downloaded/);
  assert.ok(!s.asked.some((u) => u.includes('example.com')));
  await assert.rejects(r.install('test.other'), /not the version the catalog lists/);
  await assert.rejects(r.install('test.later'), /needs a newer version of Diptych/);
  await assert.rejects(r.install('test.missing'), /not in the catalog/);
  assert.deepEqual(leftovers(), []);
  assert.ok(!r.infos().some((e) => e.id.startsWith('test.')));
  assert.ok(!fs.existsSync(path.join(protocol.paths.extensions, 'test.echo')));

  s.index = 'not json';
  await assert.rejects(r.readCatalog(true), /could not be read/);
  process.env.DIPTYCH_EXTENSIONS_INDEX = `${s.base}/nothing-here.json`;
  await assert.rejects(r.readCatalog(true), /could not be reached/);
  process.env.DIPTYCH_EXTENSIONS_INDEX = 'http://example.com/index.json';
  await assert.rejects(r.readCatalog(true), /must be an https address/);
});

// ---------- Data files ----------

const home = () => process.env.DIPTYCH_HOME;
const backups = (name) => fs.readdirSync(home()).filter((f) => f.startsWith(`${name}.corrupt-`));
function resetHome() {
  for (const f of fs.readdirSync(home())) if (f !== 'extensions') fs.rmSync(path.join(home(), f), { recursive: true, force: true });
  store.takeStoreWarnings();
}

test('Store: a missing file starts fresh, with no model, without a warning', () => {
  resetHome();
  const s = store.loadSettings();
  assert.equal(s.provider, '');
  assert.equal(s.model, '');
  assert.deepEqual(store.loadCredentials(), {});
  assert.deepEqual(store.takeStoreWarnings(), []);
});

test('Store: a damaged settings file is set aside, not overwritten', () => {
  resetHome();
  const damaged = '{"provider": "chatgpt", "model":';
  fs.writeFileSync(path.join(home(), 'settings.json'), damaged);
  const s = store.loadSettings();
  assert.equal(s.provider, '');
  const [backup] = backups('settings.json');
  assert.ok(backup, 'backup file exists');
  assert.equal(fs.readFileSync(path.join(home(), backup), 'utf8'), damaged);
  assert.ok(!fs.existsSync(path.join(home(), 'settings.json')) || !fs.readFileSync(path.join(home(), 'settings.json'), 'utf8').includes('"model":'), 'the damaged file is not left in place');
  const w = store.takeStoreWarnings();
  assert.equal(w.length, 1);
  assert.match(w[0], /settings\.json was damaged/);
  assert.ok(w[0].includes(backup));
});

test('Store: damaged credentials survive saving new keys, and the warning shows no secrets', () => {
  resetHome();
  const damaged = '{"deepseek": {"apiKey": "sk-real-secret';
  fs.writeFileSync(path.join(home(), 'credentials.json'), damaged);
  assert.deepEqual(store.loadCredentials(), {});
  store.saveCredentials({ extensions: { [OPENAI]: { secrets: { apiKey: 'sk-new' } } } });
  const [backup] = backups('credentials.json');
  assert.equal(fs.readFileSync(path.join(home(), backup), 'utf8'), damaged);
  assert.equal(store.loadCredentials().extensions[OPENAI].secrets.apiKey, 'sk-new');
  const w = store.takeStoreWarnings().join(' ');
  assert.match(w, /credentials\.json was damaged/);
  assert.ok(!w.includes('sk-real'));
});

test('Store: JSON that is not an object counts as damaged', () => {
  resetHome();
  fs.writeFileSync(path.join(home(), 'credentials.json'), 'null');
  assert.deepEqual(store.loadCredentials(), {});
  assert.equal(backups('credentials.json').length, 1);
});

test('Store: a damaged chat is set aside and the other chats still load', () => {
  resetHome();
  const c = store.newChat();
  c.title = 'Kept';
  c.messages.push({ role: 'user', content: 'hi', createdAt: c.createdAt });
  store.saveChat(c);
  fs.writeFileSync(path.join(home(), 'chats', 'broken.json'), '{"id": "broken", "messa');
  const chats = store.listChats();
  assert.deepEqual(chats.map((x) => x.title), ['Kept']);
  assert.equal(fs.readdirSync(path.join(home(), 'chats')).filter((f) => f.startsWith('broken.json.corrupt-')).length, 1);
  assert.match(store.takeStoreWarnings().join(' '), /broken\.json was damaged/);
});

test('Store: settings, keys, a ChatGPT sign-in and chats saved before extensions move over to them', () => {
  resetHome();
  fs.writeFileSync(path.join(home(), 'settings.json'), JSON.stringify({ provider: 'chatgpt', model: 'gpt-6.2-sol', hostId: 'urn:uuid:old' }));
  const signIn = { access_token: 'at_old', refresh_token: 'rt_old', expires_at: 1, client_id: 'oaiapp_x', email: 'user@example.com', planUsage: true };
  fs.writeFileSync(path.join(home(), 'credentials.json'), JSON.stringify({ deepseek: { apiKey: 'sk-ds' }, claude: { apiKey: 'sk-ant' }, chatgpt: signIn }));
  fs.mkdirSync(path.join(home(), 'chats'));
  fs.writeFileSync(
    path.join(home(), 'chats', 'old.json'),
    JSON.stringify({ id: 'old', title: 'Old', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', messages: [{ role: 'assistant', content: 'hi', provider: 'deepseek', model: 'deepseek-flash', createdAt: '' }] }),
  );
  assert.equal(store.loadSettings().provider, CHATGPT);
  const c = store.loadCredentials();
  assert.deepEqual(c.extensions[DEEPSEEK], { secrets: { apiKey: 'sk-ds' } });
  assert.deepEqual(c.extensions[CLAUDE], { secrets: { apiKey: 'sk-ant' } });
  assert.equal(c.extensions[CHATGPT].secrets.refresh_token, 'rt_old');
  assert.deepEqual(c.extensions[CHATGPT].status, { configured: true, account: 'user@example.com', detail: 'Plan usage is on.' });
  // Moved once: the file no longer has the old entries.
  const onDisk = JSON.parse(fs.readFileSync(path.join(home(), 'credentials.json'), 'utf8'));
  assert.deepEqual(Object.keys(onDisk), ['extensions']);
  assert.equal(store.listChats()[0].messages[0].provider, DEEPSEEK);
});

test('Store: credentials migrate to authenticated encryption with a key held in the vault', () => {
  resetHome();
  const file = path.join(home(), 'credentials.json');
  const protectedFile = path.join(home(), 'credentials.vault.json');
  const keys = new Map();
  const vault = {
    read: (id) => keys.get(id),
    write: (id, key) => keys.set(id, key),
    remove: (id) => keys.delete(id),
  };
  const original = { extensions: { [OPENAI]: { secrets: { apiKey: 'sk-fake-vault-key' } }, [CHATGPT]: { secrets: { refresh_token: 'rt-test' } } } };
  fs.writeFileSync(file, JSON.stringify(original));
  const first = new store.CredentialStore(vault, file, false);
  assert.deepEqual(first.load(), original);
  assert.ok(!fs.existsSync(file));
  const raw = fs.readFileSync(protectedFile, 'utf8');
  const encrypted = JSON.parse(raw);
  assert.equal(encrypted.vault, 1);
  assert.equal(keys.size, 1);
  assert.ok(!raw.includes('sk-fake-vault-key') && !raw.includes('rt-test') && !raw.includes(keys.get(encrypted.id)));
  assert.deepEqual(new store.CredentialStore(vault, file, false).load(), original);
  first.save(original);
  const next = JSON.parse(fs.readFileSync(protectedFile, 'utf8'));
  assert.equal(next.id, encrypted.id);
  assert.notEqual(next.nonce, encrypted.nonce);
  assert.deepEqual(new store.CredentialStore(vault, file, true).load(), original);
  // An older app may write its old file again. It cannot replace the protected credentials.
  fs.writeFileSync(file, JSON.stringify({ extensions: {} }));
  assert.deepEqual(new store.CredentialStore(vault, file, false).load(), original);
  assert.ok(fs.existsSync(file));

  // Tampering or losing access to the vault never replaces the protected file.
  const changed = Buffer.from(next.data, 'base64');
  changed[0] ^= 1;
  const corrupt = JSON.stringify({ ...next, data: changed.toString('base64') });
  fs.writeFileSync(protectedFile, corrupt);
  const locked = new store.CredentialStore(vault, file, false);
  assert.deepEqual(locked.load(), {});
  assert.throws(() => locked.save(original), /credential store/);
  assert.equal(fs.readFileSync(protectedFile, 'utf8'), corrupt);
  assert.ok(!store.takeStoreWarnings().join(' ').includes('sk-fake-vault-key'));
  fs.writeFileSync(protectedFile, JSON.stringify(next));
  keys.clear();
  const missing = new store.CredentialStore(vault, file, true);
  assert.deepEqual(missing.load(), {});
  assert.throws(() => missing.save(original), /credential store/);
  assert.deepEqual(JSON.parse(fs.readFileSync(protectedFile, 'utf8')), next);
});

test('Store: an unavailable vault leaves legacy credentials intact and rejects new saves', () => {
  resetHome();
  const file = path.join(home(), 'credentials.json');
  const unavailable = () => { throw new Error('vault unavailable'); };
  const vault = { read: unavailable, write: unavailable, remove: unavailable };
  const original = { extensions: { [OPENAI]: { secrets: { apiKey: 'sk-fake-legacy' } } } };
  fs.writeFileSync(file, JSON.stringify(original));
  const protectedStore = new store.CredentialStore(vault, file, false);
  assert.deepEqual(protectedStore.load(), original);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), original);
  assert.throws(() => protectedStore.save({}), /credential store/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), original);
  assert.match(store.takeStoreWarnings().join(' '), /original credentials.json has been kept/);
});
