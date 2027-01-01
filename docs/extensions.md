# Writing an extension

Every AI model in Diptych comes from an extension. An extension tells Diptych which models it offers and writes their replies; Diptych does everything else: the chat window, the history, keys and sign-ins, costs, and the terminal and desktop apps. This page has what you need to write one, test it, and get it into the catalog.

## What an extension is

A folder:

| File | What it is |
|---|---|
| `extension.json` | The manifest: what the extension is called, how it is set up, how it bills |
| `main.mjs` | The extension, with everything it uses bundled into one file |
| `LICENSE` | Its license |
| `THIRD_PARTY_NOTICES.txt` | The licenses of what it bundles, if anything |

Diptych's chat service runs it as a process of its own and talks to it over its stdin and stdout: [JSON-RPC 2.0](https://www.jsonrpc.org/specification), one message per line. The extension starts the first time it is needed, stops after 10 minutes without work, and starts again on the next request if it crashed.

## The sandbox

An extension runs on the Node.js that runs Diptych (22.13 or newer; inside the desktop app, the Node.js built into it), with Node's permission model:

```
node --permission --allow-fs-read=<its own folder> --allow-net main.mjs
```

- It can read its own folder and nothing else. It cannot write files, start programs, use worker threads, native add-ons or WASI.
- It can use the network, to reach its models.
- Its environment holds the system's own few names, the proxy settings (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `NODE_USE_ENV_PROXY`) and the names its manifest lists in `env`, and nothing else. Keys in the person's environment never reach it.
- Its stderr goes nowhere, and Diptych keeps no log of what it says.
- It keeps nothing between requests. Its key or sign-in comes with each request as `secrets`, and changes to them go back to Diptych, which keeps them in a file only the person can read.

## Start from the example

The easiest way to write an extension is inside a clone of Diptych, which builds it for you:

```bash
git clone https://github.com/Anfractus/diptych.git
cd diptych
cp -r extensions/example extensions/my-model
```

Then:

1. In `extensions/my-model/package.json`, rename the package (`@diptych/ext-my-model`).
2. In `extensions/my-model/extension.json`, give it its own `id`, `name` and the rest (see below). Keep `version` and `license` the same in both files.
3. Add `{ "path": "extensions/my-model" }` to the `references` in the root `tsconfig.json`.
4. Run `npm install`, then `npm run build`. Your extension is built into `extensions/my-model/dist`.
5. In Diptych, type `/extensions add extensions/my-model/dist` from the folder you cloned into (or the full path).

After each change, run `npm run build` (or `npx tsc -b && node scripts/build-extensions.mjs my-model`) and add the folder again: the new files replace the old, and the extension restarts.

The example is a model that says back what you write, in 20 lines:

```ts
import { serve, textWithFiles } from '@diptych/extension';

serve({
  async models() {
    return [{ id: 'echo', label: 'Echo', note: 'says back what you write' }];
  },
  async chat(c) {
    const last = c.messages.at(-1);
    const words = last ? textWithFiles(last) : '';
    for (const word of words.split(/(\s+)/)) {
      if (c.signal.aborted) return;
      c.text(word);
    }
    c.usage({ inputTokens: words.length, outputTokens: words.length });
  },
});
```

## The manifest

```json
{
  "id": "yourname.my-model",
  "name": "My Model",
  "version": "1.0.0",
  "publisher": "Your Name",
  "description": "What it connects to, how it is paid for, what it is good at.",
  "license": "Apache-2.0",
  "main": "main.mjs",
  "protocol": 1,
  "provider": {
    "mark": "M",
    "billing": "api",
    "auth": { "type": "apiKey", "keyUrl": "https://example.com/keys" },
    "thinking": true
  },
  "env": ["DIPTYCH_MY_MODEL_BASE_URL"]
}
```

| Field | Rules |
|---|---|
| `id` | `publisher.name`, lower-case letters, digits and dashes, such as `yourname.my-model`. People type the part after the dot: `/key my-model`. |
| `name` | Up to 40 characters, shown everywhere the model's provider is named |
| `version` | `major.minor.patch`. Raise it for every release: Diptych offers a newer version as an update. |
| `publisher` | Up to 60 characters |
| `description` | Up to 300 characters, shown in the catalog |
| `license` | An [SPDX](https://spdx.org/licenses/) id, such as `Apache-2.0` or `MIT` |
| `main` | The `.mjs`, `.js` or `.cjs` file to run, beside the manifest |
| `protocol` | `1`, the protocol on this page |
| `provider.mark` | One capital letter or digit, drawn on the provider's tile |
| `provider.billing` | `api` (pay as you go), `plan` (a subscription) or `local` (on the person's computer) |
| `provider.auth` | `{ "type": "apiKey", "keyUrl": "…" }` for an API key (Diptych links to `keyUrl`, which must be https), `{ "type": "signin", "label": "Sign in with …" }` for a sign-in in the browser (add `"multipleAccounts": true` to let the person sign in to several accounts, one of them in use at a time), or `{ "type": "none" }` |
| `provider.thinking` | Whether any of its models can think before answering, so Diptych offers the thinking switch |
| `provider.downloads` | Optional. Set to `true` to show a model library and support downloads by name. |
| `env` | Up to 10 names that start with `DIPTYCH_`, passed on from the environment. Use them for settings a test needs, such as the address of a stand-in server. |

## Writing it with `@diptych/extension`

`serve` takes your functions and does the talking with Diptych:

```ts
serve({
  models,    // required: the models it offers
  chat,      // required: writes a reply
  status,    // optional: for extensions with nothing to set up, whether it can chat now
  signIn,    // for "signin" extensions
  signOut,   // for "signin" extensions
  library, download, removeModel, // for providers with downloads enabled
});
```

### Models

```ts
async models({ secrets, save }) {
  return [{ id: 'my-model-large', label: 'My Model Large', thinking: true, images: true, note: 'most capable' }];
}
```

`id` (up to 200 characters) is what `chat` gets back as `model`; `label` (up to 100) is what people see. `images` says whether the model can read pictures; leave it out when you don't know. `note` is a few words shown beside it. Diptych shows up to 500 models.

### Downloading models

An extension with `provider.downloads` supplies three handlers. The [Ollama extension](../extensions/ollama/src/ollama.ts) delegates storage to a local program. The extension itself has no permission to write files.

- `library({ secrets })` returns `{ models, moreUrl? }`. Give each entry an `id`, a `label` and an `installed` boolean. Include models installed outside Diptych so people can manage them here too. You can supply `bytes`, `memoryGb`, `license`, `licenseUrl`, `page`, `thinking`, `images` and `note`. Set `chat: false` on an installed model that cannot chat. The optional `moreUrl` points to a list of other models.
- `download({ model, secrets, signal, progress })` receives a model name from the library or one the person typed. Validate it against your provider's naming rules. Call `progress(status, completed, total)` with byte counts when known, or `progress(status)` to keep the last counts. Pass `signal` to the operation so it stops when cancelled. Resolve only after the download finishes. If the installed id differs from the requested name, return `{ chatModel: id }`. Return `{ chatModel: null }` for models that cannot chat.
- `removeModel({ model, secrets })` deletes that model. Diptych asks for the library again after removal. Keep `models()` limited to models that are ready to chat.

Diptych accepts up to 500 library entries. Model names start with an ASCII letter or digit, contain at most 200 characters, and may also use `._:/@+-`. The service runs at most three downloads at a time across extensions. Asking twice for the same extension and model follows the existing download.

For `auth.type` set to `none`, use `status({ secrets })` to check whether the program you need is running. Return `{ configured: false, detail, link }` with an explanation and an optional web link when the person needs to start or install something. A running program with an empty library is ready to download models and should return `{ configured: true }`.

### Replies

```ts
async chat(c) {
  // c.model, c.messages, c.system, c.thinking, c.effort, c.secrets, c.signal
  c.reasoning('…');       // thinking, shown folded
  c.text('…');            // the reply, as it is written
  c.usage({ inputTokens, outputTokens, cachedInputTokens, reasoningTokens }, costUsd);
}
```

- `messages` is the chat so far: `{ role: 'user' | 'assistant', content, files? }`. Replies that failed are left out.
- Files come in base64: `{ name, type, kind: 'image' | 'text', data }`. `textWithFiles(message)` puts the text files before the message's words, each between `<file name="…">` tags; `imagesOf(message)` gives the pictures, and `dataUrl(file)` makes one a `data:` address. On a model whose `images` is `false`, Diptych refuses a new message with pictures before it reaches you, and pictures from earlier messages arrive as a line naming them.
- `system` is the person's system prompt, if they set one. `thinking` is the thinking switch; `effort` is `low`, `high` or `max`.
- Send text as it comes: Diptych shows it as it arrives. Words and thinking are cleaned of control characters on the way.
- `usage` gives the tokens used and, for pay-as-you-go models, the cost in USD. Work it out in your extension: Diptych knows no prices. If another model wrote the reply, pass its id as the third argument.
- When the person stops the reply, `c.signal` is aborted: stop and return.
- `pipe(events, c)` passes an async iterable of `{ type: 'text' | 'reasoning' | 'usage', … }` events on to Diptych, if that suits your code better.

### Keys and sign-ins

For an `apiKey` extension, the key the person saved arrives as `secrets.apiKey`. Diptych asks for it before chatting, so you need not check it is there.

For a `signin` extension:

```ts
async signIn({ secrets, signal, open }) {
  const url = await startSignIn();   // your provider's sign-in page
  open(url);                          // Diptych opens it in the browser
  const tokens = await waitForIt(signal);
  return { secrets: tokens, status: { configured: true, account: 'name@example.com' } };
}
```

The sign-in has 6 minutes to finish; `signal` is aborted if the person cancels. `signOut({ secrets })` returns `{ secrets, status, revoked }`.

With `"multipleAccounts": true`, Diptych keeps each account's secrets apart and gives every request those of the account in use; whatever `save` keeps goes to the account the request was for, even if the person has put another one in use since. Two more things are yours to do:

- `signIn` gets `add: true` when the person adds another account. `secrets` are then the account in use's: keep from them only what belongs to this computer whatever the account (an id for the computer, say), and start a sign-in of its own, not a sign-in again to that account.
- `signIn` returns a `key` as well: something that tells one person's account from another's, such as the user id your provider gives. Adding an account Diptych keeps already, under the same key, replaces it instead of listing it twice, and Diptych calls `signOut` with the replaced account's secrets, in the background, if they differ from the new ones. The key stays with Diptych and no app sees it.

`signOut` ends only the sign-in whose secrets it gets, never the person's other sign-ins. Signing out of one of several accounts forgets it; Diptych keeps the secrets `signOut` returns only for the last one.

When tokens are refreshed during `models` or `chat`, call `save(secrets, status)` with everything to keep, in one call: the access token, when it expires, what it may do and the refresh token, together. `status` is `{ configured, account?, detail?, link? }`: `account` names who is signed in, `detail` is one line about the account, `link` a page that helps. Never put a key or token in it. Secrets can be up to 256 KB.

### Failures

Throw an `ExtensionError` with a message to show the person as it is (up to 1000 characters), and optionally a short code:

```ts
throw new ExtensionError('Your key was not accepted. Make a new one at example.com/keys.', 'bad_key');
```

Never put a key or token in a message.

## The protocol

`@diptych/extension` is one way to speak the protocol; any JavaScript file that does is an extension. The types are in [`packages/protocol/src/extension.ts`](../packages/protocol/src/extension.ts).

Every message is one line of JSON, up to 16 MiB. Write nothing else to stdout: a line that is not JSON-RPC stops the extension.

**Requests from Diptych** (answer each with its `id`):

| Method | Params | Result | Time allowed |
|---|---|---|---|
| `initialize` | `{ protocol, host: { name, version } }` | `{ protocol }` | 15 s |
| `models.list` | `{ secrets, account? }` | `{ models: [{ id, label, thinking?, images?, note? }] }` | 60 s |
| `models.library` | `{ secrets, account? }` | `{ models, moreUrl? }` | 60 s |
| `models.download` | `{ id, model, secrets, account? }` | `{ chatModel?: string \| null }` when complete | no limit |
| `models.remove` | `{ model, secrets, account? }` | `{}` | 60 s |
| `chat.stream` | `{ id, secrets, account?, model, messages, system?, thinking, effort }` | `{}`, once the reply is written | no limit |
| `account.status` | `{ secrets, account? }` | `{ configured, account?, detail?, link? }` | 10 s |
| `signin.start` | `{ secrets, account?, add? }` | `{ url }`, as soon as the page is ready | 30 s |
| `signin.cancel` | `{}` | `{}` | 5 s |
| `signout` | `{ secrets, account? }` | `{ secrets, status, revoked }` | 60 s |

**Notices from Diptych:** `chat.cancel { id }` stops the reply with that `id`. `models.cancel { id }` stops a download. Diptych allows five seconds for cancellation before it stops waiting.

**Notices to Diptych:**

| Method | Params |
|---|---|
| `models.progress` | `{ id, status, completed?, total? }` using the download's `params.id` |
| `chat.text` | `{ id, text }` |
| `chat.reasoning` | `{ id, text }` |
| `chat.usage` | `{ id, usage: { inputTokens, outputTokens, cachedInputTokens?, reasoningTokens? }, costUsd?, model? }` |
| `secrets.update` | `{ secrets, status, account?, key? }` |
| `signin.finished` | `{ ok, message? }` |

For an extension that takes several accounts, the requests that carry `secrets` also name the `account` they belong to; send it back in `secrets.update`, with a `key` after a sign-in. `chat.*` notices count only with the `id` of a reply that is being written. **Errors** use code `-32002` for a failure to show as it is, with an optional `data: { code }`; an unknown method answers `-32601`.

You can try an extension by hand from its folder:

```bash
node --permission --allow-fs-read=. main.mjs
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocol":1,"host":{"name":"diptych","version":"0"}}}
{"jsonrpc":"2.0","id":2,"method":"models.list","params":{"secrets":{}}}
```

## Testing

Point your extension at a stand-in server through a `DIPTYCH_…_BASE_URL` name listed in `env`, and it never needs a real account to test. Diptych's own extensions are tested this way: see [`test/mock-server.mjs`](../test/mock-server.mjs) and [`test/host.test.mjs`](../test/host.test.mjs). Then try it in both apps: `npm start` for the terminal, `npm run desktop` for the desktop.

## Getting into the catalog

The catalog lives in [Anfractus/diptych-extensions](https://github.com/Anfractus/diptych-extensions), which says what it accepts and how to send yours. In short: publish your source and a release of the built folder, and open an issue there. Until it is listed, people can add your extension from a folder, with a note that nobody has reviewed it.

## License

`@diptych/extension`, `@diptych/protocol` and the example extension are under the [Apache License 2.0](../packages/extension/LICENSE): build your extension on them under the license you choose.
