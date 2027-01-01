// Tests for terminals: the diptych-core client (against a stand-in, and against the
// real program when DIPTYCH_CORE points to it) and drawing the screen.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import stringWidth from 'string-width';
import {
  Attachment,
  CoreChannel,
  EventStream,
  Mux,
  encodeFrame,
  findCore,
  parseFrames,
  resizePayload,
} from '../packages/client/dist/terminal/core.js';
import { TermScreen, translateInput } from '../packages/tui/dist/terminal/screen.js';
import { MOUSE_OFF, encodeMouse, isMouseInput, mouseOn, splitMouse } from '../packages/tui/dist/terminal/mouse.js';
import { activityOf, cleanText, commandText, describeActivity, needsAttention } from '../packages/client/dist/terminal/activity.js';
import { agentName, agentsByState, agentsOf, folderKey, workspacesOf } from '../packages/client/dist/terminal/workspaces.js';
import * as folders from '../packages/client/dist/terminal/folders.js';
import { CoreLink, listMachines, termKey } from '../packages/client/dist/terminal/link.js';
import * as panes from '../packages/client/dist/terminal/panes.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MOCK = { file: process.execPath, args: [path.join(here, 'mock-core.mjs')] };
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const made = [];
const tempDir = (name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  made.push(dir);
  return dir;
};
// A stopped diptych-core may hold its files for a moment; what cannot go is left behind.
after(() => {
  for (const dir of made) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    } catch {
      // harmless leftover in the temp folder
    }
  }
});

async function until(check, what, ms = 10000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('diptych-core is found through DIPTYCH_CORE, absolute PATH entries, then where it is installed', () => {
  const name = process.platform === 'win32' ? 'diptych-core.exe' : 'diptych-core';
  const dir = tempDir('diptych-core-bin-');
  const exe = path.join(dir, name);
  fs.writeFileSync(exe, '');
  fs.chmodSync(exe, 0o755);
  const installDir = tempDir('diptych-core-installed-');
  const none = { DIPTYCH_CORE_INSTALL_DIR: installDir };
  assert.deepEqual(findCore({ ...none, PATH: ['relative', dir].join(path.delimiter) }), { file: exe });
  assert.equal(findCore({ ...none, PATH: 'relative' }), undefined);
  assert.deepEqual(findCore({ ...none, DIPTYCH_CORE: exe, PATH: '' }), { file: exe });
  assert.equal(findCore({ ...none, DIPTYCH_CORE: path.join(dir, 'missing'), PATH: dir }), undefined);
  // Installed, but not on PATH.
  const installed = path.join(installDir, name);
  fs.writeFileSync(installed, '');
  fs.chmodSync(installed, 0o755);
  assert.deepEqual(findCore({ ...none, PATH: 'relative' }), { file: installed });
  assert.deepEqual(findCore({ ...none, PATH: dir }), { file: exe }, 'PATH comes first');
  assert.equal(findCore({ ...none, DIPTYCH_CORE: path.join(dir, 'missing'), PATH: '' }), undefined, 'DIPTYCH_CORE is not second-guessed');
});

test('Panes split, take the keys, share their room and close', () => {
  const { closePane, focusedPane, geometry, leaves, neighbor, place, prune, readLayout, resizeSplit, single, split, MAX_PANES } = panes;
  const ids = (l) => leaves(l.root).map((p) => `${p.id}:${p.ref.id}`);
  // A terminal is put in the pane with the keys, or the pane already showing it gets them.
  let l = place(undefined, { id: '1' });
  assert.deepEqual([ids(l), l.focus], [['p1:1'], 'p1']);
  assert.equal(place(l, { id: '1' }), l, 'nothing changes');
  l = split(l, 'p1', 'right', { id: '2' });
  assert.deepEqual([ids(l), l.focus], [['p1:1', 'p2:2'], 'p2']);
  l = split(l, 'p2', 'down', { id: '3' });
  assert.deepEqual([ids(l), l.focus], [['p1:1', 'p2:2', 'p4:3'], 'p4']);
  assert.equal(place(l, { id: '1' }).focus, 'p1');
  const swapped = place(l, { id: '9' });
  assert.deepEqual([ids(swapped), swapped.focus], [['p1:1', 'p2:2', 'p4:9'], 'p4']);
  // The same number on another machine is another terminal.
  assert.deepEqual(ids(place(l, { machine: 'vps', id: '1' })), ['p1:1', 'p2:2', 'p4:1']);
  assert.equal(split(l, 'nope', 'right', { id: '5' }), l);

  // Where each pane is, and the line between the two sides of each split.
  const g = geometry(l.root);
  assert.deepEqual(g.panes.get('p1'), { x: 0, y: 0, w: 0.5, h: 1 });
  assert.deepEqual(g.panes.get('p2'), { x: 0.5, y: 0, w: 0.5, h: 0.5 });
  assert.deepEqual(g.panes.get('p4'), { x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
  assert.deepEqual(g.splits.map((x) => [x.id, x.dir]), [['s3', 'row'], ['s5', 'column']]);
  const wide = resizeSplit(l, 's3', 0.7);
  assert.equal(geometry(wide.root).panes.get('p2').x, 0.7);
  assert.equal(resizeSplit(l, 's3', 0.5), l);
  assert.equal(geometry(resizeSplit(l, 's3', 5).root).panes.get('p1').w, 0.95);
  assert.equal(resizeSplit(l, 's3', Number.NaN), l);

  // The keys move to the pane next to one, that way.
  assert.equal(neighbor(l, 'p1', 'right'), 'p2');
  assert.equal(neighbor(l, 'p4', 'left'), 'p1');
  assert.equal(neighbor(l, 'p4', 'up'), 'p2');
  assert.equal(neighbor(l, 'p2', 'down'), 'p4');
  assert.equal(neighbor(l, 'p1', 'left'), undefined);
  assert.equal(neighbor(l, 'p2', 'right'), undefined);

  // A pane closed gives its room to the one beside it, and the keys go there.
  const closed = closePane(l, 'p4');
  assert.deepEqual([ids(closed), closed.focus], [['p1:1', 'p2:2'], 'p2']);
  assert.deepEqual(geometry(closed.root).panes.get('p2'), { x: 0.5, y: 0, w: 0.5, h: 1 });
  const left = closePane({ ...l, focus: 'p1' }, 'p1');
  assert.deepEqual([ids(left), left.focus], [['p2:2', 'p4:3'], 'p2']);
  assert.equal(closePane({ ...l, focus: 'p1' }, 'p2').focus, 'p1', 'the keys stay where they were');
  assert.equal(closePane(single({ id: '1' }), 'p1'), undefined);
  // Panes whose terminal is gone go.
  assert.equal(prune(l, () => true), l);
  assert.deepEqual(ids(prune(l, (r) => r.id !== '2')), ['p1:1', 'p4:3']);
  assert.equal(prune(l, () => false), undefined);
  assert.equal(focusedPane({ ...l, focus: 'gone' }).id, 'p1');

  // No more than so many panes.
  let many = single({ id: '0' });
  for (let i = 1; i < MAX_PANES + 3; i++) many = split(many, many.focus, i % 2 ? 'right' : 'down', { id: String(i) });
  assert.equal(leaves(many.root).length, MAX_PANES);

  // What comes back from storage is checked; anything odd is dropped.
  assert.deepEqual(readLayout(JSON.parse(JSON.stringify(l))), l);
  assert.equal(readLayout({ ...l, focus: 'p9' }).focus, 'p1');
  const bad = (root) => readLayout({ root, focus: 'p1' });
  assert.equal(bad({ kind: 'pane', id: 'p1', ref: { id: 'a b' } }), undefined);
  assert.equal(bad({ kind: 'pane', id: 'p1', ref: { id: '1', machine: '-oProxy' } }), undefined);
  assert.equal(bad({ kind: 'pane', id: 'x1', ref: { id: '1' } }), undefined);
  assert.equal(bad({ kind: 'split', id: 's1', dir: 'row', ratio: 0.5, a: { kind: 'pane', id: 'p1', ref: { id: '1' } }, b: { kind: 'pane', id: 'p1', ref: { id: '2' } } }), undefined, 'an id twice');
  assert.equal(bad({ kind: 'split', id: 's1', dir: 'row', ratio: 0.5, a: { kind: 'pane', id: 'p1', ref: { id: '1' } }, b: { kind: 'pane', id: 'p2', ref: { id: '1' } } }), undefined, 'a terminal twice');
  assert.equal(bad({ kind: 'split', id: 's1', dir: 'sideways', ratio: 0.5, a: { kind: 'pane', id: 'p1', ref: { id: '1' } }, b: { kind: 'pane', id: 'p2', ref: { id: '2' } } }), undefined);
  assert.equal(bad({ kind: 'split', id: 's1', dir: 'row', ratio: 7, a: { kind: 'pane', id: 'p1', ref: { id: '1' } }, b: { kind: 'pane', id: 'p2', ref: { id: '2' } } }).root.ratio, 0.95);
  for (const v of [null, 'x', 3, [], {}, { root: null }]) assert.equal(readLayout(v), undefined);
});

test('Spaces go into folders, which fold, and agents are grouped by where they stand', () => {
  const { addFolder, renameFolder, removeFolder, setFolderOpen, moveSpace, folderOf, arrangeSpaces, readFolders, folderName } = folders;
  const term = (id, cwd, state, since = 1) => ({ id, cwd, argv: ['sh'], labels: {}, cols: 80, rows: 24, attached: 0, created_at: 0, status: 'running', program_status: state ? [{ id: 'a', state, since }] : [] });
  const ws = workspacesOf([term('1', '/p/web', 'working'), term('2', '/p/api', 'blocked'), term('3', '/p/docs'), term('4', '/p/cli', 'done')]);
  const key = (name) => ws.find((w) => w.name === name).key;

  // Nothing in folders: the spaces as they are.
  assert.deepEqual(arrangeSpaces(ws, [], '').map((r) => r.space.name), ws.map((w) => w.name));

  let { list, id: work } = addFolder([], '', '  Client\twork  ');
  assert.equal(list[0].name, 'Client work', 'one line, trimmed');
  assert.equal(addFolder(list, '', '   ').list, list, 'no name, no folder');
  ({ list } = addFolder(list, 'vps', 'Servers'));
  list = moveSpace(list, '', key('api'), work);
  list = moveSpace(list, '', key('web'), work);
  assert.equal(moveSpace(list, '', key('web'), work), list, 'already there');
  assert.equal(moveSpace(list, '', key('docs'), 'fnone'), list, 'no such folder');
  assert.equal(moveSpace(list, '', key('docs'), list[1].id), list, "another machine's folder");

  // The folder first, with its spaces in their own order, then the rest; it carries its most pressing state.
  let rows = arrangeSpaces(ws, list, '');
  assert.deepEqual(rows.map((r) => (r.kind === 'folder' ? `[${r.folder.name}]` : r.space.name)), ['[Client work]', 'web', 'api', 'docs', 'cli']);
  assert.equal(rows[0].state, 'blocked');
  assert.equal(rows[1].folder, work);
  assert.equal(folderOf(list, '', key('api')).id, work);
  assert.equal(folderOf(list, 'vps', key('api')), undefined);
  // The other machine's folder is its own, and empty.
  assert.deepEqual(arrangeSpaces([], list, 'vps').map((r) => r.kind), ['folder']);

  // Folded, the folder hides its spaces but still has them.
  list = setFolderOpen(list, work, false);
  rows = arrangeSpaces(ws, list, '');
  assert.deepEqual(rows.map((r) => (r.kind === 'folder' ? `[${r.folder.spaces.length}]` : r.space.name)), ['[2]', 'docs', 'cli']);
  assert.equal(setFolderOpen(list, work, false), list);

  // A space moves from one folder to another, or out of them all.
  let other;
  ({ list, id: other } = addFolder(list, '', 'Lab'));
  list = moveSpace(list, '', key('api'), other);
  assert.equal(folderOf(list, '', key('api')).id, other);
  assert.deepEqual(list.find((f) => f.id === work).spaces, [key('web')]);
  list = moveSpace(list, '', key('api'));
  assert.equal(folderOf(list, '', key('api')), undefined);

  // A space that closed keeps its place, and is back in its folder when it opens again.
  rows = arrangeSpaces(ws.filter((w) => w.name !== 'web'), setFolderOpen(list, work, true), '');
  assert.equal(rows[0].spaces.length, 0);
  assert.deepEqual(list.find((f) => f.id === work).spaces, [key('web')]);

  list = renameFolder(list, other, 'Experiments');
  assert.equal(list.find((f) => f.id === other).name, 'Experiments');
  assert.equal(renameFolder(list, other, ''), list);
  list = removeFolder(list, work);
  assert.equal(arrangeSpaces(ws, list, '').filter((r) => r.kind === 'space' && !r.folder).length, 4, "its spaces are on their own again");

  // What was kept is checked.
  assert.deepEqual(readFolders(JSON.parse(JSON.stringify(list))), list);
  const kept = readFolders([
    { id: 'f1', machine: '', name: 'A', open: false, spaces: ['x', 'x', 'y'] },
    { id: 'f2', machine: '', name: 'B', spaces: ['y', 'z'] },
    { id: 'f1', machine: '', name: 'again', spaces: [] },
    { id: 'bad id', machine: '', name: 'C', spaces: [] },
    { id: 'f3', machine: '-x', name: 'D', spaces: [] },
    { id: 'f4', machine: '', name: '\u0007', spaces: [] },
    null,
  ]);
  assert.deepEqual(kept, [
    { id: 'f1', machine: '', name: 'A', open: false, spaces: ['x', 'y'] },
    { id: 'f2', machine: '', name: 'B', open: true, spaces: ['z'] },
  ]);
  for (const v of [null, 'x', {}, 3]) assert.deepEqual(readFolders(v), []);
  assert.equal(folderName('a\u202eb'), 'a b');
  assert.equal([...folderName('x'.repeat(500))].length, folders.FOLDER_NAME_MAX);

  // Agents by state: the ones that need the user first, the newest first within a state.
  const agents = agentsOf(workspacesOf([term('1', '/a', 'working', 5), term('2', '/b', 'idle', 9), term('3', '/c', 'blocked', 1), term('4', '/d', 'working', 7), term('5', '/e', 'error', 2)]));
  const groups = agentsByState(agents);
  assert.deepEqual(groups.map((g) => g.state), ['blocked', 'error', 'working', 'idle']);
  assert.deepEqual(groups[2].agents.map((a) => a.terminal.id), ['4', '1']);
});

test('Frames are read across chunk boundaries', () => {
  const bytes = Buffer.concat([encodeFrame(1, Buffer.from('héllo')), encodeFrame(2, resizePayload(120, 40)), encodeFrame(4)]);
  const first = parseFrames(bytes.subarray(0, 7));
  assert.equal(first.frames.length, 0);
  const all = parseFrames(bytes);
  assert.deepEqual(
    all.frames.map((f) => f.kind),
    [1, 2, 4],
  );
  assert.equal(all.frames[0].payload.toString('utf8'), 'héllo');
  assert.equal(all.frames[1].payload.readUInt16LE(0), 120);
  assert.equal(all.frames[1].payload.readUInt16LE(2), 40);
  assert.equal(all.rest.length, 0);
  assert.throws(() => parseFrames(Buffer.from([1, 0, 0, 0, 0x7f])), /too large/);
});

test('The screen is drawn with styles, wide characters and the cursor', async () => {
  const screen = new TermScreen(20, 4);
  await new Promise((r) => screen.write('\x1b[1;31mRed\x1b[0m 漢字 😀 ok\r\nnext', r));
  const lines = screen.render(true);
  assert.equal(lines.length, 4);
  for (const l of lines) assert.equal(stringWidth(l), 20);
  assert.equal(strip(lines[0]).trimEnd(), 'Red 漢字 😀 ok');
  // One code per sequence: the layout code reads them one by one.
  assert.ok(lines[0].includes('\x1b[1m\x1b[31mRed'));
  assert.ok(!/\x1b\[\d+;\d+m/.test(lines[0].replace(/\x1b\[[34]8;[25];[\d;]+m/g, '')));
  // The cursor sits after "next".
  assert.ok(lines[1].includes('next\x1b[7m '));
  await new Promise((r) => screen.write('\x1b[?25l', r));
  assert.ok(!screen.render(true)[1].includes('\x1b[7m'));
  assert.ok(!screen.render(false).join('').includes('\x1b[7m'));
  screen.resize(10, 2);
  assert.deepEqual(
    screen.render(false).map((l) => stringWidth(l)),
    [10, 10],
  );
  screen.dispose();
});

test('Mouse reports are read apart from key presses', () => {
  const { keys, events } = splitMouse('a\x1b[<0;10;5M\x1b[<0;10;5mb\x1b[<65;3;4M\x1b[<36;12;6M\x1b[A');
  assert.equal(keys, 'ab\x1b[A');
  assert.equal(events.length, 4);
  assert.deepEqual(
    events.map((e) => [e.button, e.wheel, e.release, e.motion, e.shift, e.x, e.y]),
    [
      [0, null, false, false, false, 9, 4],
      [0, null, true, false, false, 9, 4],
      [3, 'down', false, false, false, 2, 3],
      [0, null, false, true, true, 11, 5],
    ],
  );
  assert.ok(isMouseInput('[<0;10;5M'));
  assert.ok(!isMouseInput('[A'));
});

test('The app turns mouse reports on and off in its own terminal', async () => {
  const outer = new TermScreen(20, 3);
  const write = (s) => new Promise((r) => outer.write(s, r));
  await write(mouseOn(false));
  assert.equal(outer.mouseMode, 'drag');
  assert.equal(outer.mouseEncoding, 'sgr');
  await write(mouseOn(true));
  assert.equal(outer.mouseMode, 'any');
  await write(mouseOn(false));
  assert.equal(outer.mouseMode, 'drag');
  await write(MOUSE_OFF);
  assert.equal(outer.mouseMode, 'none');
  outer.dispose();
});

test('Mouse reports reach a program only in the form it asked for', () => {
  const [press, release, wheel, drag] = splitMouse('\x1b[<0;10;5M\x1b[<0;10;5m\x1b[<64;3;4M\x1b[<32;12;6M').events;
  const [move] = splitMouse('\x1b[<35;12;6M').events;
  const show = (b) => (b ? b.toString('latin1') : null);
  assert.equal(show(encodeMouse(press, 2, 3, 'none', 'sgr')), null);
  assert.equal(show(encodeMouse(press, 2, 3, 'vt200', 'sgr')), '\x1b[<0;2;3M');
  assert.equal(show(encodeMouse(release, 2, 3, 'vt200', 'sgr')), '\x1b[<0;2;3m');
  assert.equal(show(encodeMouse(wheel, 2, 3, 'vt200', 'sgr')), '\x1b[<64;2;3M');
  // Moves: only with a button held in drag mode, and all of them in any mode.
  assert.equal(show(encodeMouse(drag, 2, 3, 'vt200', 'sgr')), null);
  assert.equal(show(encodeMouse(drag, 2, 3, 'drag', 'sgr')), '\x1b[<32;2;3M');
  assert.equal(show(encodeMouse(move, 2, 3, 'drag', 'sgr')), null);
  assert.equal(show(encodeMouse(move, 2, 3, 'any', 'sgr')), '\x1b[<35;2;3M');
  // X10: presses only. The original form: one byte each, release as button 3.
  assert.equal(show(encodeMouse(release, 2, 3, 'x10', 'default')), null);
  assert.deepEqual([...encodeMouse(press, 2, 3, 'vt200', 'default')], [0x1b, 0x5b, 0x4d, 32, 34, 35]);
  assert.deepEqual([...encodeMouse(release, 200, 3, 'vt200', 'default')], [0x1b, 0x5b, 0x4d, 35, 232, 35]);
  assert.equal(encodeMouse(press, 300, 3, 'vt200', 'default'), null);
  assert.equal(show(encodeMouse(press, 2, 3, 'vt200', 'urxvt')), '\x1b[32;2;3M');
});

test('The screen knows what the program asked for, and scrolls through history', async () => {
  const screen = new TermScreen(20, 3);
  const write = (s) => new Promise((r) => screen.write(s, r));
  assert.equal(screen.mouseMode, 'none');
  await write('\x1b[?1002h\x1b[?1006h');
  assert.equal(screen.mouseMode, 'drag');
  assert.equal(screen.mouseEncoding, 'sgr');
  await write('\x1b[?1006l\x1b[?1000l');
  assert.equal(screen.mouseEncoding, 'default');
  await write('\x1b[?1049h');
  assert.ok(screen.altScreen);
  await write('\x1b[?1049l');
  assert.ok(!screen.altScreen);

  await write(Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\r\n'));
  assert.deepEqual(screen.history, { lines: 7, up: 0 });
  screen.scroll(-2);
  assert.deepEqual(screen.history, { lines: 7, up: 2 });
  assert.deepEqual(
    screen.render(false).map((l) => strip(l).trim()),
    ['line 6', 'line 7', 'line 8'],
  );
  screen.scrollToTop();
  assert.equal(strip(screen.render(false)[0]).trim(), 'line 1');
  screen.dispose();
});

test('Key presses are passed on the way the program asked for', () => {
  const plain = { appCursorKeys: false, bracketedPaste: false };
  assert.equal(translateInput('\x1b[A\x1b[1;5C', plain), '\x1b[A\x1b[1;5C');
  assert.equal(translateInput('\x1b[A\x1b[D\x1b[H\x1b[1;5C', { appCursorKeys: true, bracketedPaste: false }), '\x1bOA\x1bOD\x1bOH\x1b[1;5C');
  assert.equal(translateInput('\x1b[200~ls\r\x1b[201~', plain), 'ls\r');
  assert.equal(translateInput('\x1b[200~ls\r\x1b[201~', { appCursorKeys: false, bracketedPaste: true }), '\x1b[200~ls\r\x1b[201~');
});

test('Terminals are listed, started, shown, typed into, resized and closed', async () => {
  process.env.MOCK_CORE_STATE = tempDir('diptych-mock-core-');
  await assert.rejects(CoreChannel.open(MOCK, { start: false }), (err) => err.code === 'not-running');

  const ch = await CoreChannel.open(MOCK, { start: true });
  assert.deepEqual(await ch.list(), []);
  const t = await ch.start({ cols: 40, rows: 10, cwd: os.homedir() });
  assert.equal(t.status, 'running');
  assert.deepEqual(
    (await ch.list()).map((x) => x.id),
    [t.id],
  );

  let out = '';
  let exit;
  const att = await Attachment.open(MOCK, t.id, { cols: 40, rows: 10 }, {
    onData: (d) => (out += d.toString('utf8')),
    onExit: (code) => (exit = code),
  });
  assert.equal(att.info.id, t.id);
  await until(() => out.includes('mock$'), 'the prompt');
  att.write('hello\r');
  await until(() => out.includes('you typed: hello'), 'the echo');
  att.resize(50, 12);
  await until(() => out.includes('[size 50x12]'), 'the new size');
  let closed = false;
  att.onClose(() => (closed = true));
  att.write('exit\r');
  await until(() => exit === 0 && closed, 'the end of the program');

  // An ended terminal still shows its last screen, then says it ended.
  let again = '';
  let exitAgain;
  const att2 = await Attachment.open(MOCK, t.id, { cols: 40, rows: 10 }, {
    onData: (d) => (again += d.toString('utf8')),
    onExit: (code) => (exitAgain = code),
  });
  await until(() => exitAgain === 0 && again.includes('bye'), 'the last screen');
  att2.close();

  await ch.kill(t.id);
  assert.deepEqual(await ch.list(), []);
  await assert.rejects(ch.kill(t.id), (err) => err.code === -32001);
  await assert.rejects(Attachment.open(MOCK, t.id, { cols: 40, rows: 10 }, { onData() {}, onExit() {} }), (err) => err.code === -32001);
  ch.close();
});

test('What programs report is summed up for the list and the header', () => {
  const t = (records) => ({ id: '1', argv: [], labels: {}, cols: 80, rows: 24, status: 'running', attached: 0, created_at: 0, program_status: records });
  assert.equal(activityOf(t(undefined)), undefined);
  // The record that needs the user most wins; of equals, the main record.
  const main = { state: 'working', progress: 40, since: 1 };
  const child = { id: 'deploy', state: 'blocked', kind: 'permission', msg: 'Ship it?', since: 2 };
  assert.equal(activityOf(t([main, child])), child);
  assert.equal(activityOf(t([main, { id: 'a', state: 'working', since: 3 }])), main);
  assert.equal(describeActivity(main), 'working 40%');
  assert.equal(describeActivity(child), 'waiting for approval: Ship it?');
  assert.equal(describeActivity(child, false), 'waiting for approval');
  assert.equal(describeActivity({ state: 'error', msg: 'rsync failed', since: 0 }), 'failed: rsync failed');
  assert.equal(describeActivity({ state: 'blocked', since: 0 }), 'waiting for you');
  // Text that hides itself or turns around is shown as it really is.
  assert.equal(cleanText('pay \u202eredro\u202c now\u200b'), 'pay redro now');
  assert.equal(cleanText(' two\n lines '), 'two lines');
  assert.ok(needsAttention('done') && needsAttention('blocked') && needsAttention('error'));
  assert.ok(!needsAttention('working') && !needsAttention('idle'));
});

test('Terminals are gathered by the folder they started in, and agents listed by what needs the user', () => {
  const t = (id, cwd, records) => ({ id, argv: [], labels: {}, cols: 80, rows: 24, status: 'running', attached: 0, created_at: 0, cwd, program_status: records });
  const list = [
    t('1', 'C:\\code\\diptych', [{ state: 'working', since: 5 }]),
    t('2', '/home/me'),
    t('3', 'c:/Code/diptych/', [{ state: 'done', since: 9 }]),
    t('4', '/srv/web'),
    t('5', undefined, [{ state: 'blocked', since: 1 }]),
    t('6', 'C:\\code\\web', [{ state: 'idle', since: 2 }]),
    t('7', '/home/me/notes', [{ state: 'error', since: 3 }]),
  ];
  // The same folder however it is written; Windows paths do not mind case.
  assert.equal(folderKey('C:\\Code\\Diptych\\'), 'c:/code/diptych');
  assert.equal(folderKey('/srv/Web/'), '/srv/Web');
  assert.equal(folderKey('/'), '/');
  const ws = workspacesOf(list, '/home/me');
  // In the order their first terminal came; the home folder and no folder are one workspace.
  assert.deepEqual(ws.map((w) => [w.key, w.name, w.terminals.map((x) => x.id)]), [
    ['c:/code/diptych', 'diptych', ['1', '3']],
    ['~', '~', ['2', '5']],
    ['/srv/web', 'srv/web', ['4']],
    ['c:/code/web', 'code/web', ['6']],
    ['/home/me/notes', 'notes', ['7']],
  ]);
  // A new terminal of the workspace starts where its first one did.
  assert.equal(ws[0].folder, 'C:\\code\\diptych');
  assert.equal(ws[1].folder, '/home/me');
  // The most pressing state of its terminals.
  assert.deepEqual(ws.map((w) => w.state), ['done', 'blocked', undefined, 'idle', 'error']);
  // Without the machine's home folder, a terminal that started there has its own workspace.
  assert.deepEqual(workspacesOf(list.slice(0, 2)).map((w) => w.name), ['diptych', 'me']);
  // Waiting for the user, failed, finished, working, idle; of equals, the latest first.
  const agents = agentsOf(ws);
  assert.deepEqual(agents.map((a) => [a.terminal.id, a.status.state, a.workspaceName]), [
    ['5', 'blocked', '~'],
    ['7', 'error', 'notes'],
    ['3', 'done', 'diptych'],
    ['1', 'working', 'diptych'],
    ['6', 'idle', 'code/web'],
  ]);
  assert.deepEqual(agentsOf([{ key: 'x', name: 'x', terminals: [t('8', '/x', [{ state: 'done', since: 1 }]), t('9', '/x', [{ state: 'done', since: 4 }])] }]).map((a) => a.terminal.id), ['9', '8']);
});

test('Agents are called by the program that reports, unless their terminal was given a name', () => {
  const shell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const t = (id, extra, records) => ({ id, argv: [shell], labels: {}, cols: 80, rows: 24, status: 'running', attached: 0, created_at: 0, cwd: '/x', program_status: records, ...extra });
  const agents = agentsOf(workspacesOf([
    t('1', {}, [{ state: 'working', app: 'agent', since: 5 }]),
    t('2', { name: 'api' }, [{ state: 'working', app: 'agent', since: 4 }]),
    t('3', { title: 'build.sh' }, [{ state: 'working', since: 3 }]),
    t('4', {}, [{ state: 'working', app: 'helper', since: 2 }, { id: 'step', state: 'blocked', since: 1 }]),
    t('5', {}, [{ state: 'working', app: 'a\u202eb\u0007', since: 0 }]),
    t('6', {}, [{ state: 'working', app: '\u200b', since: -1 }]),
  ]));
  assert.deepEqual(agents.map((a) => [a.terminal.id, a.name]), [
    // The record that needs the user has no app: the terminal's other record names it.
    ['4', 'helper'],
    // The program, not the shell it runs in.
    ['1', 'agent'],
    // A name given to the terminal wins.
    ['2', 'api'],
    // Nothing reported: as it is called anywhere else.
    ['3', 'build.sh'],
    // Hidden characters go; with nothing left, the terminal's own name.
    ['5', 'ab'],
    ['6', 'powershell'],
  ]);
  assert.equal(agentName(t('7', {}, [{ state: 'done', app: 'agent', since: 1 }])), 'agent');
});

test('Commands to run again are shown on one line, as they are', () => {
  assert.equal(commandText(['nvim', '-S', 'C:\\Users\\me\\web session.vim']), 'nvim -S "C:\\Users\\me\\web session.vim"');
  assert.equal(commandText(['echo', '', 'say "hi"']), 'echo "" "say \\"hi\\""');
  // Nothing can hide or turn around part of the command.
  assert.equal(commandText(['rm\u202e', 'a\nb', 'x\u200by']), 'rm "a b" xy');
});

test('Terminals that came back after a restart wait until they are resumed', async () => {
  const dir = tempDir('diptych-mock-core-');
  process.env.MOCK_CORE_STATE = dir;
  const base = { labels: {}, cols: 40, rows: 10, status: 'exited', attached: 0, created_at: 1, waiting: true };
  const asked = { ...base, id: '1', argv: ['editor'], resume: { argv: ['editor', '--restore'], cwd: os.homedir(), reported: true } };
  const plain = { ...base, id: '2', argv: ['server'], resume: { argv: ['server'], reported: false } };
  fs.writeFileSync(path.join(dir, 'terminals.json'), JSON.stringify([asked, plain]));
  const ch = await CoreChannel.open(MOCK, { start: true });
  const events = [];
  const stream = await EventStream.open(MOCK, (e) => events.push(e));
  assert.deepEqual(
    (await ch.list()).map((t) => [t.id, t.waiting]),
    [
      ['1', true],
      ['2', true],
    ],
  );

  const ran = await ch.resume('1', false);
  assert.equal(ran.status, 'running');
  assert.deepEqual(ran.argv, ['editor', '--restore']);
  assert.equal(ran.waiting, undefined);
  await until(() => events.some((e) => e.event === 'terminal.changed' && e.terminal.id === '1' && e.terminal.status === 'running'), 'the change');
  await assert.rejects(ch.resume('1', false), (err) => err.code === -32004);

  const shell = await ch.resume('2', true);
  assert.deepEqual(shell.argv, ['mock-shell']);
  assert.equal(shell.resume, undefined);
  await assert.rejects(ch.resume('9', false), (err) => err.code === -32001);
  stream.close();
  ch.close();
});

test('Events about terminals arrive as they happen', async () => {
  process.env.MOCK_CORE_STATE = tempDir('diptych-mock-core-');
  const ch = await CoreChannel.open(MOCK, { start: true });
  const events = [];
  const stream = await EventStream.open(MOCK, (e) => events.push(e));
  const t = await ch.start({ cols: 40, rows: 10 });
  await until(() => events.some((e) => e.event === 'terminal.started' && e.terminal.id === t.id), 'the started event');

  const att = await Attachment.open(MOCK, t.id, { cols: 40, rows: 10 }, { onData() {}, onExit() {} });
  att.write('status done All tests passed\r');
  await until(
    () => events.some((e) => e.event === 'terminal.changed' && e.terminal.program_status?.[0]?.state === 'done'),
    'the status',
  );
  const changed = events.find((e) => e.event === 'terminal.changed' && e.terminal.program_status);
  assert.equal(changed.terminal.program_status[0].msg, 'All tests passed');
  att.close();

  await ch.kill(t.id);
  await until(() => events.some((e) => e.event === 'terminal.removed' && e.id === t.id), 'the removed event');
  stream.close();
  ch.close();
});

test('Machines are listed, and each has its own terminals', async () => {
  const dir = tempDir('diptych-mock-core-');
  process.env.MOCK_CORE_STATE = dir;
  assert.deepEqual(await listMachines(MOCK), []);
  const machines = [
    { name: 'vps', destination: 'me@vps.example' },
    { name: 'down', destination: 'down.example', unreachable: true },
    // A diptych-core from before it could carry several connections at once.
    { name: 'old', destination: 'old.example', noMux: true },
    // Never passed on: it would read as an option.
    { name: '-oProxyCommand=x', destination: 'x' },
  ];
  fs.writeFileSync(path.join(dir, 'machines.json'), JSON.stringify(machines));
  assert.deepEqual(await listMachines(MOCK), ['vps', 'down', 'old']);

  let changes = 0;
  const local = new CoreLink(MOCK, undefined, () => changes++);
  const vps = new CoreLink(MOCK, 'vps', () => changes++);
  const down = new CoreLink(MOCK, 'down', () => changes++);
  const old = new CoreLink(MOCK, 'old', () => changes++);
  try {
    assert.deepEqual(vps.cmd.args.slice(-2), ['--on', 'vps']);
    // A machine's connections share one; this computer's each have their own.
    assert.ok(vps.target() instanceof Mux);
    assert.equal(vps.target(), vps.target());
    assert.equal(local.target(), local.cmd);
    // No server there yet is not an error; a machine that cannot be reached is.
    await assert.rejects(vps.connect(false), (err) => err.code === 'not-running');
    assert.equal(vps.state, 'stopped');
    assert.equal(vps.error, undefined);
    await assert.rejects(down.connect(false), (err) => err.code === 'closed');
    assert.equal(down.state, 'unreachable');
    assert.match(down.error, /Connection timed out/);
    assert.ok(changes >= 2);

    // A terminal started on the machine is listed there only, as the machine's.
    const ch = await vps.connect(true);
    assert.equal(vps.state, 'ready');
    const t = await ch.start({ cols: 40, rows: 10 });
    await vps.readList();
    assert.deepEqual(
      vps.terminals.map((x) => [x.id, x.machine]),
      [[t.id, 'vps']],
    );
    await assert.rejects(local.connect(false), (err) => err.code === 'not-running');
    const lt = await (await local.connect(true)).start({ cols: 40, rows: 10 });
    await local.readList();
    assert.deepEqual(
      local.terminals.map((x) => [x.id, x.machine]),
      [[lt.id, undefined]],
    );
    // The same id on two machines is two terminals.
    assert.equal(lt.id, t.id);
    assert.notEqual(termKey(local.terminals[0]), termKey(vps.terminals[0]));

    // Typing reaches the terminal on the machine.
    let out = '';
    const att = await Attachment.open(vps.target(), t.id, { cols: 40, rows: 10 }, { onData: (d) => (out += d.toString('utf8')), onExit() {} });
    att.write('hi\r');
    await until(() => out.includes('you typed: hi'), 'the echo on the machine');
    att.detach();

    // A terminal started there from elsewhere shows up as it happens.
    // (Its own SSH connection, as another app would have.)
    const other = await CoreChannel.open(vps.cmd, { start: false });
    const t2 = await other.start({ cols: 40, rows: 10 });
    await until(() => vps.terminals.some((x) => x.id === t2.id), 'the event from the machine');
    other.close();
    assert.deepEqual(
      local.terminals.map((x) => x.id),
      [lt.id],
    );

    // An older diptych-core on the machine: one connection each, as before.
    const oc = await old.connect(true);
    await oc.start({ cols: 40, rows: 10 });
    await old.readList();
    assert.equal(old.terminals.length, 1);
    assert.equal(old.target(), old.cmd);
  } finally {
    local.close();
    vps.close();
    down.close();
    old.close();
  }
  await assert.rejects(vps.connect(false), /removed/);
});

test('One process carries many connections', async () => {
  process.env.MOCK_CORE_STATE = tempDir('diptych-mock-core-');
  const mux = new Mux(MOCK);
  try {
    await assert.rejects(CoreChannel.open(mux, { start: false }), (err) => err.code === 'not-running');
    const ch = await CoreChannel.open(mux, { start: true });
    const events = [];
    const stream = await EventStream.open(mux, (e) => events.push(e));
    const t = await ch.start({ cols: 40, rows: 10 });
    await until(() => events.some((e) => e.event === 'terminal.started' && e.terminal.id === t.id), 'the started event');

    let out = '';
    const att = await Attachment.open(mux, t.id, { cols: 40, rows: 10 }, { onData: (d) => (out += d.toString('utf8')), onExit() {} });
    // Longer than one frame.
    const long = 'x'.repeat(70000);
    att.write(long + '\r');
    await until(() => out.includes('you typed: ' + long), 'a long line');

    // Ending one connection leaves the others.
    let detached = false;
    att.onClose(() => (detached = true));
    att.detach();
    await until(() => detached, 'the detach');
    assert.deepEqual(
      (await ch.list()).map((x) => x.id),
      [t.id],
    );

    // Ending the process ends them all.
    let ended = 0;
    ch.onClose(() => ended++);
    stream.onClose(() => ended++);
    mux.close();
    await until(() => ended === 2 && !mux.open, 'every connection to end');
    await assert.rejects(CoreChannel.open(mux, { start: true }), (err) => err.code === 'closed');
  } finally {
    mux.close();
  }
});

const real = process.env.DIPTYCH_CORE ? findCore() : undefined;

/** Ends every terminal of the diptych-core in DIPTYCH_CORE_HOME, and waits until it is gone. */
function stopAll(core) {
  try {
    execFileSync(core.file, ['server', 'stop', '--all'], { stdio: 'ignore', timeout: 30000 });
  } catch {
    // not running
  }
}
test('The real diptych-core runs a program in a terminal', { skip: real ? false : 'set DIPTYCH_CORE to run it' }, async () => {
  const home = tempDir('diptych-core-home-');
  const saved = process.env.DIPTYCH_CORE_HOME;
  process.env.DIPTYCH_CORE_HOME = home;
  const ch = await CoreChannel.open(real, { start: true });
  try {
    const echo = "process.stdin.on('data', (d) => process.stdout.write('got:' + d.toString().trim() + '\\n'))";
    const t = await ch.start({ argv: [process.execPath, '-e', echo], cols: 60, rows: 10, cwd: os.homedir() });
    const screen = new TermScreen(60, 10);
    const att = await Attachment.open(real, t.id, { cols: 60, rows: 10 }, { onData: (d) => screen.write(d), onExit() {} });
    const text = () => screen.render(false).map(strip).join('\n');
    // Give the program a moment to start listening.
    await new Promise((r) => setTimeout(r, 500));
    att.write('ping\r');
    await until(() => text().includes('got:ping'), 'the echo from the program', 20000);
    // History comes as text with its colors, for scrolling back.
    const read = await ch.request('terminal.read', { id: t.id, format: 'vt', lines: 100 });
    assert.ok(strip(read.text).includes('got:ping'));
    att.detach();
    await ch.kill(t.id);
    screen.dispose();

    // A program reports what it is doing; the app hears it as an event.
    const events = [];
    const stream = await EventStream.open(real, (e) => events.push(e));
    const msg = Buffer.from('Tests passed ✓').toString('base64');
    const report = `process.stdout.write('\\x1b]7501;state=done:app=test:msg=${msg}\\x1b\\\\'); setTimeout(() => {}, 60000)`;
    const s = await ch.start({ argv: [process.execPath, '-e', report], cols: 60, rows: 10, cwd: os.homedir() });
    await until(
      () => events.some((e) => e.event === 'terminal.changed' && e.terminal.id === s.id && e.terminal.program_status?.[0]?.state === 'done'),
      'the status event',
      20000,
    );
    const done = events.find((e) => e.event === 'terminal.changed' && e.terminal.program_status).terminal.program_status[0];
    assert.equal(done.msg, 'Tests passed ✓');
    assert.equal(done.app, 'test');
    await ch.kill(s.id);
    await until(() => events.some((e) => e.event === 'terminal.removed' && e.id === s.id), 'the removed event');
    stream.close();
  } finally {
    ch.close();
    stopAll(real);
    if (saved === undefined) delete process.env.DIPTYCH_CORE_HOME;
    else process.env.DIPTYCH_CORE_HOME = saved;
  }
});

test('The real diptych-core carries many connections over one', { skip: real ? false : 'set DIPTYCH_CORE to run it' }, async () => {
  const home = tempDir('diptych-core-home-');
  const saved = process.env.DIPTYCH_CORE_HOME;
  process.env.DIPTYCH_CORE_HOME = home;
  const mux = new Mux(real);
  try {
    await assert.rejects(CoreChannel.open(mux, { start: false }), (err) => err.code === 'not-running');
    const ch = await CoreChannel.open(mux, { start: true });
    const events = [];
    const stream = await EventStream.open(mux, (e) => events.push(e));
    const echo = "process.stdin.on('data', (d) => process.stdout.write('got:' + d.toString().trim() + '\\n'))";
    const t = await ch.start({ argv: [process.execPath, '-e', echo], cols: 60, rows: 10, cwd: os.homedir() });
    await until(() => events.some((e) => e.event === 'terminal.started' && e.terminal.id === t.id), 'the started event', 20000);
    const screen = new TermScreen(60, 10);
    const att = await Attachment.open(mux, t.id, { cols: 60, rows: 10 }, { onData: (d) => screen.write(d), onExit() {} });
    await new Promise((r) => setTimeout(r, 500));
    att.write('ping\r');
    await until(() => screen.render(false).map(strip).join('\n').includes('got:ping'), 'the echo from the program', 20000);
    att.detach();
    screen.dispose();
    await ch.kill(t.id);
    await until(() => events.some((e) => e.event === 'terminal.removed' && e.id === t.id), 'the removed event', 20000);
    let ended = 0;
    ch.onClose(() => ended++);
    stream.onClose(() => ended++);
    mux.close();
    await until(() => ended === 2, 'every connection to end');
  } finally {
    mux.close();
    stopAll(real);
    if (saved === undefined) delete process.env.DIPTYCH_CORE_HOME;
    else process.env.DIPTYCH_CORE_HOME = saved;
  }
});

test('The real diptych-core brings terminals back after a restart', { skip: real ? false : 'set DIPTYCH_CORE to run it' }, async () => {
  const home = tempDir('diptych-core-home-');
  const work = tempDir('diptych-core-work-');
  const saved = { home: process.env.DIPTYCH_CORE_HOME, elevated: process.env.DIPTYCH_CORE_RESUME_ELEVATED };
  process.env.DIPTYCH_CORE_HOME = home;
  // Reports count even when the tests run with administrator rights.
  process.env.DIPTYCH_CORE_RESUME_ELEVATED = '1';
  const keepAlive = 'setTimeout(() => {}, 600000);';
  // A program that asks, with OSC 7577, to be started again as `again.mjs`.
  const again = path.join(work, 'again.mjs');
  fs.writeFileSync(again, `process.stdout.write('again ' + process.argv[2] + '\\n'); ${keepAlive}`);
  const asker = path.join(work, 'asker.mjs');
  fs.writeFileSync(
    asker,
    `import crypto from 'node:crypto';
const b64 = (s) => Buffer.from(s).toString('base64');
const argv = [process.execPath, ${JSON.stringify(again)}, 'asked'].map(b64).join(',');
const body = 'pid=' + process.pid + ':time=' + Math.floor(Date.now() / 1000) + ':argv=' + argv + ':cwd=' + b64(${JSON.stringify(work)});
const mac = crypto.createHash('sha256').update(body + ':' + process.env.OSC7577_TOKEN).digest('hex');
process.stdout.write('\\x1b]7577;' + body + ':mac=' + mac + '\\x1b\\\\');
${keepAlive}`,
  );
  let ch = await CoreChannel.open(real, { start: true });
  try {
    const events = [];
    const stream = await EventStream.open(real, (e) => events.push(e));
    const asking = await ch.start({ argv: [process.execPath, asker], cols: 60, rows: 10, cwd: work, name: 'asking' });
    const plain = await ch.start({ argv: [process.execPath, again, 'plain'], cols: 60, rows: 10, cwd: work });
    await until(() => events.some((e) => e.terminal?.id === asking.id && e.terminal.resume?.reported), 'the request to run again', 20000);
    stream.close();
    // As if the computer restarted: every program ends, the terminals are kept.
    // The command waits until the server and every program are gone.
    ch.close();
    execFileSync(real.file, ['server', 'stop', '--all', '--keep'], { stdio: 'ignore' });

    // Saved terminals start the server even when the app only looks.
    ch = await CoreChannel.open(real, { start: false });
    const list = await ch.list();
    const back = list.find((t) => t.id === asking.id);
    const backPlain = list.find((t) => t.id === plain.id);
    assert.equal(back.waiting, true);
    assert.equal(back.name, 'asking');
    assert.deepEqual(back.resume, { argv: [process.execPath, again, 'asked'], cwd: work, reported: true });
    assert.equal(backPlain.waiting, true);
    assert.equal(backPlain.resume.reported, false);

    const ran = await ch.resume(asking.id, false);
    assert.equal(ran.status, 'running');
    assert.ok(!ran.waiting);
    await assert.rejects(ch.resume(asking.id, false), (err) => err.code === -32004);
    const screen = new TermScreen(60, 10);
    const att = await Attachment.open(real, asking.id, { cols: 60, rows: 10 }, { onData: (d) => screen.write(d), onExit() {} });
    await until(() => screen.render(false).map(strip).join('\n').includes('again asked'), 'the program running again', 20000);
    att.detach();
    screen.dispose();

    const shell = await ch.resume(plain.id, true);
    assert.equal(shell.status, 'running');
    assert.equal(shell.resume, undefined);
  } finally {
    ch.close();
    stopAll(real);
    for (const [key, value] of [['DIPTYCH_CORE_HOME', saved.home], ['DIPTYCH_CORE_RESUME_ELEVATED', saved.elevated]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
