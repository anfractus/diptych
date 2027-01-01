// Tests for the terminal app's own logic (no service needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import React from 'react';
import { render } from 'ink';
import { parseCommand } from '../packages/tui/dist/commands.js';
import { readAttachment } from '../packages/tui/dist/attachments.js';
import { TextInput } from '../packages/tui/dist/ui/TextInput.js';
import { findExtension, formatCost, providerLook } from '../packages/protocol/dist/index.js';

test('Commands are parsed', () => {
  assert.deepEqual(parseCommand('/attach "C:\\My Files\\photo.png"'), { kind: 'attach', path: 'C:\\My Files\\photo.png' });
  assert.deepEqual(parseCommand('/attach notes file.md'), { kind: 'attach', path: 'notes file.md' });
  assert.deepEqual(parseCommand('/attachments'), { kind: 'attachments' });
  assert.deepEqual(parseCommand('/detach 2'), { kind: 'detach', index: 1 });
  assert.deepEqual(parseCommand('/detach all'), { kind: 'detach', index: 'all' });
  assert.equal(parseCommand('/attach').kind, 'error');
  assert.equal(parseCommand('/detach 0').kind, 'error');
  assert.equal(parseCommand('/detach 9').kind, 'error');
  assert.deepEqual(parseCommand('/download qwen3.5:4b'), { kind: 'download', model: 'qwen3.5:4b' });
  assert.deepEqual(parseCommand('/download Ollama org/Name:4b'), { kind: 'download', name: 'ollama', model: 'org/Name:4b' });
  assert.equal(parseCommand('/download').kind, 'error');
  assert.equal(parseCommand('/download name model extra').kind, 'error');
  assert.deepEqual(parseCommand('/think off'), { kind: 'thinking', value: false });
  assert.deepEqual(parseCommand('/Login ChatGPT'), { kind: 'login', name: 'chatgpt' });
  assert.deepEqual(parseCommand('/login'), { kind: 'login', name: undefined });
  assert.deepEqual(parseCommand('/logout chatgpt'), { kind: 'logout', name: 'chatgpt' });
  assert.equal(parseCommand('/login chatgpt now').kind, 'error');
  assert.deepEqual(parseCommand('/accounts'), { kind: 'accounts', name: undefined });
  assert.deepEqual(parseCommand('/Account ChatGPT'), { kind: 'accounts', name: 'chatgpt' });
  assert.equal(parseCommand('/accounts chatgpt work').kind, 'error');
  assert.deepEqual(parseCommand('/effort high'), { kind: 'effort', value: 'high' });
  assert.deepEqual(parseCommand('/key openai'), { kind: 'key', name: 'openai' });
  assert.deepEqual(parseCommand('/key Anfractus.Claude'), { kind: 'key', name: 'anfractus.claude' });
  assert.equal(parseCommand('/key').kind, 'error');
  assert.deepEqual(parseCommand('/extensions'), { kind: 'extensions', action: 'list' });
  assert.deepEqual(parseCommand('/ext list'), { kind: 'extensions', action: 'list' });
  assert.deepEqual(parseCommand('/extensions add "C:\\My Extensions\\echo"'), { kind: 'extensions', action: 'add', path: 'C:\\My Extensions\\echo' });
  assert.deepEqual(parseCommand('/extensions add ~/ext/Echo'), { kind: 'extensions', action: 'add', path: '~/ext/Echo' });
  assert.deepEqual(parseCommand('/extensions add claude'), { kind: 'extensions', action: 'add', path: 'claude' });
  assert.deepEqual(parseCommand('/extensions remove Echo'), { kind: 'extensions', action: 'remove', name: 'echo' });
  assert.equal(parseCommand('/extensions remove').kind, 'error');
  assert.equal(parseCommand('/extensions add').kind, 'error');
  assert.equal(parseCommand('/extensions update').kind, 'error');
  assert.deepEqual(parseCommand('/system Be brief.  Use lists.'), { kind: 'system', text: 'Be brief.  Use lists.' });
  assert.deepEqual(parseCommand('/currency eur 0,92'), { kind: 'currency', value: { code: 'EUR', rate: 0.92 } });
  assert.deepEqual(parseCommand('/currency off'), { kind: 'currency', value: null });
  assert.equal(parseCommand('/currency XYZ1 2').kind, 'error');
  assert.equal(parseCommand('/effort extreme').kind, 'error');
  assert.deepEqual(parseCommand('/terminal'), { kind: 'terminal' });
  assert.deepEqual(parseCommand('/term'), { kind: 'terminal' });
  assert.deepEqual(parseCommand('/terminal VPS'), { kind: 'terminal', machine: 'vps' });
  assert.deepEqual(parseCommand('/terminal local'), { kind: 'terminal' });
  assert.equal(parseCommand('/terminal -oProxyCommand=x').kind, 'error');
  assert.deepEqual(parseCommand('/terminal vps ~/code/web'), { kind: 'terminal', machine: 'vps', folder: '~/code/web' });
  assert.deepEqual(parseCommand('/terminal local C:\\code\\my app'), { kind: 'terminal', folder: 'C:\\code\\my app' });
  assert.deepEqual(parseCommand('/terminal ~/code/web'), { kind: 'terminal', folder: '~/code/web' });
  assert.deepEqual(parseCommand('/terminal ./web'), { kind: 'terminal', folder: './web' });
  assert.equal(parseCommand('hello'), undefined);
  assert.equal(parseCommand('/unknown').kind, 'error');
});

test('TUI attachments read local snapshots, enforce limits and reject binary files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diptych-tui-attachments-'));
  try {
    const file = (name, bytes) => {
      const target = path.join(dir, name);
      fs.writeFileSync(target, bytes);
      return target;
    };
    const text = readAttachment(file('my notes.md', 'Hello, world!'), []);
    assert.deepEqual(text, { name: 'my notes.md', type: 'text/plain', size: 13, data: Buffer.from('Hello, world!').toString('base64') });
    const png = Buffer.from([137,80,78,71,13,10,26,10,0]);
    assert.deepEqual(readAttachment(file('picture', png), [text]), { name: 'picture', type: 'image/png', size: png.length, data: png.toString('base64') });
    assert.throws(() => readAttachment(file('binary.dat', Buffer.from([0, 255])), []), /not a supported picture/);
    assert.throws(() => readAttachment(file('large.txt', Buffer.alloc(512 * 1024 + 1, 65)), []), /larger than/);
    assert.throws(() => readAttachment(file('huge.png', Buffer.alloc(5 * 1024 * 1024 + 1)), []), /attachment limit/);
    assert.throws(() => readAttachment(path.join(dir, 'my notes.md'), Array(8).fill(text)), /up to 8/);
    assert.throws(() => readAttachment(path.join(dir, 'my notes.md'), [{ ...text, size: 10 * 1024 * 1024 }]), /attachment limit/);
    assert.throws(() => readAttachment(dir, []), /Could not read/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Costs can also be shown in a local currency', () => {
  assert.equal(formatCost(0.5), '$0.500');
  assert.equal(formatCost(0.5, { code: 'EUR', rate: 0.9 }), '$0.500 (€0.45)');
  assert.equal(formatCost(0.0002, { code: 'EUR', rate: 0.92 }), '$0.0002 (€0.0002)');
});

test('Commands find an extension by its id, its short name or the name it shows', () => {
  const look = (id, name, mark) => ({ id, name, mark, status: { configured: false } });
  const list = [look('anfractus.openai', 'OpenAI', 'O'), look('someone.openai-proxy', 'My Proxy', 'P')];
  assert.equal(findExtension(list, 'anfractus.openai')?.id, 'anfractus.openai');
  assert.equal(findExtension(list, 'OpenAI')?.id, 'anfractus.openai');
  assert.equal(findExtension(list, ' openai-proxy ')?.id, 'someone.openai-proxy');
  assert.equal(findExtension(list, 'my proxy')?.id, 'someone.openai-proxy');
  assert.equal(findExtension(list, 'claude'), undefined);
  // Chats from before extensions still show their provider's name.
  assert.deepEqual(providerLook('anfractus.deepseek', []), { name: 'DeepSeek', mark: 'D' });
  assert.equal(providerLook('someone.gone', []).name, 'gone');
});

test('The message box keeps typing after what it holds, whether a message was sent or refused', async () => {
  // A terminal for Ink to draw in and read keys from.
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 60, rows: 10 });
  stdout.resume();
  const values = [];
  let refuse = true;
  function Box() {
    const [value, setValue] = React.useState('');
    const change = (v) => {
      values.push(v);
      setValue(v);
    };
    // Refused, the message stays in the box to send later; sent, the box is cleared.
    const submit = () => {
      if (!refuse) change('');
    };
    return React.createElement(TextInput, { value, onChange: change, onSubmit: submit, focus: true, width: 50 });
  }
  const app = render(React.createElement(Box), { stdin, stdout, exitOnCtrlC: false, patchConsole: false });
  // Each press is read on its own before the next one, as keys typed apart are: read together,
  // Ink would take them for pasted text, even on a busy machine.
  const press = async (s) => {
    stdin.write(s);
    for (let i = 0; i < 200 && stdin.readableLength > 0; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 40));
  };
  try {
    await press('Hello?');
    await press('\r');
    await press(' more');
    assert.equal(values.at(-1), 'Hello? more', 'after a refused message, typing goes after it');
    // Its own edits still follow the cursor: ctrl+a, then a character at the start.
    await press('\x01');
    await press('>');
    assert.equal(values.at(-1), '>Hello? more');
    await press('\x05');
    await press('!');
    assert.equal(values.at(-1), '>Hello? more!');

    refuse = false;
    await press('\r');
    assert.equal(values.at(-1), '', 'a sent message leaves the box empty');
    await press('next');
    assert.equal(values.at(-1), 'next');
  } finally {
    app.unmount();
  }
});
