// The changes view: what git says, parsed and drawn, and a repository's
// changes read through diptych-core (the stand-in in mock-core.mjs, and the
// real one when DIPTYCH_CORE is set). Git itself runs; nothing is mocked there.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import stringWidth from 'string-width';
import { CoreChannel, findCore } from '../packages/client/dist/terminal/core.js';
import {
  addedFile,
  changeKey,
  changedWords,
  hunkPatch,
  lineDigits,
  pairLines,
  parseDiff,
  parseNumstat,
  parseStatus,
  sameChange,
  splitPatch,
  splitRows,
  stageableParts,
  unchangedAfter,
  unchangedBefore,
  unifiedRows,
  withCounts,
} from '../packages/client/dist/files/git.js';
import { sideBySideLines, unifiedLines } from '../packages/tui/dist/files/diff.js';
import { ChangesView } from '../packages/client/dist/files/changes.js';
import { describeError } from '../packages/client/dist/files/browser.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MOCK = { file: process.execPath, args: [path.join(here, 'mock-core.mjs')] };
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const made = [];
const tempDir = (name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    } catch {
      // harmless leftover in the temp folder
    }
  }
});

// Git here reads none of this computer's settings, so the tests see the same git everywhere.
const gitHome = tempDir('diptych-git-home-');
fs.writeFileSync(path.join(gitHome, 'config'), '[user]\n\tname = Test\n\temail = test@example.com\n[core]\n\tautocrlf = false\n');
process.env.GIT_CONFIG_GLOBAL = path.join(gitHome, 'config');
process.env.GIT_CONFIG_NOSYSTEM = '1';
// Folders made for the tests are never taken for part of a repository above them.
process.env.GIT_CEILING_DIRECTORIES = fs.realpathSync(os.tmpdir());

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function until(check, what, ms = 10000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A link to one diptych-core, as the app's are: one channel, opened when needed. */
function linkTo(target, machine) {
  let ch = null;
  return {
    machine,
    async connect(start) {
      if (!ch?.open) ch = await CoreChannel.open(target, { start });
      return ch;
    },
    target: () => target,
    close: () => ch?.close(),
  };
}

/**
 * A repository with one commit, then one of each change: a file changed, one
 * added, one deleted, one renamed, one not known to git, and one of bytes.
 */
function repository() {
  const dir = tempDir('diptych-repo-');
  git(dir, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'main.rs'), 'fn main() {\n    println!("one");\n}\n');
  fs.writeFileSync(path.join(dir, 'old-name.txt'), 'a\nb\nc\nd\ne\n');
  fs.writeFileSync(path.join(dir, 'gone.txt'), 'bye\n');
  fs.writeFileSync(path.join(dir, 'logo.bin'), Buffer.from([0, 1, 2, 3]));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'First');
  fs.writeFileSync(path.join(dir, 'src', 'main.rs'), 'fn main() {\n    println!("two");\n    println!("\x1b[2J");\n}\n');
  fs.writeFileSync(path.join(dir, 'src', 'lib.rs'), 'pub fn lib() {}\n');
  git(dir, 'add', 'src/lib.rs');
  fs.rmSync(path.join(dir, 'gone.txt'));
  git(dir, 'mv', 'old-name.txt', 'new-name.txt');
  fs.writeFileSync(path.join(dir, 'notes.md'), '# Notes\n\nNot added yet.\n');
  fs.writeFileSync(path.join(dir, 'logo.bin'), Buffer.from([0, 9, 9, 3]));
  return dir;
}

test('What git says is read as plain data', () => {
  const status = parseStatus(
    [
      '# branch.oid 0123456789abcdef0123456789abcdef01234567',
      '# branch.head main',
      '1 .M N... 100644 100644 100644 aaa bbb src/main file.rs',
      '1 A. N... 000000 100644 100644 000 ccc src/new.rs',
      '1 .D N... 100644 100644 000000 ddd ddd gone.txt',
      '1 AD N... 000000 100644 000000 000 eee added then deleted.txt',
      '2 R. N... 100644 100644 100644 fff fff R100 new name.txt',
      'old name.txt',
      'u UU N... 100644 100644 100644 100644 a b c fight.txt',
      '? notes.md',
      '',
    ].join('\0'),
  );
  assert.equal(status.branch, 'main');
  assert.equal(status.head, '0123456789abcdef0123456789abcdef01234567');
  assert.deepEqual(status.changes, [
    { path: 'src/main file.rs', kind: 'modified' },
    { path: 'src/new.rs', kind: 'added' },
    { path: 'gone.txt', kind: 'deleted' },
    { path: 'new name.txt', from: 'old name.txt', kind: 'renamed' },
    { path: 'fight.txt', kind: 'conflict' },
    { path: 'notes.md', kind: 'untracked' },
  ]);
  // Before the first commit, and on no branch.
  const fresh = parseStatus('# branch.oid (initial)\0# branch.head (detached)\0? a.txt\0');
  assert.equal(fresh.head, undefined);
  assert.equal(fresh.branch, undefined);
  // An answer cut off loses its unfinished last record, never misreads it.
  assert.deepEqual(parseStatus('? a.txt\0? b.t').changes, [{ path: 'a.txt', kind: 'untracked' }]);

  const counts = parseNumstat('3\t1\tsrc/main file.rs\0-\t-\tlogo.bin\x000\t0\t\0old name.txt\0new name.txt\0');
  assert.deepEqual(counts.get('src/main file.rs'), { added: 3, removed: 1 });
  assert.deepEqual(counts.get('logo.bin'), { binary: true });
  assert.deepEqual(counts.get('new name.txt'), { added: 0, removed: 0 });
  assert.deepEqual(
    withCounts([{ path: 'b', kind: 'modified' }, { path: 'a', kind: 'untracked' }], new Map([['b', { added: 1, removed: 2 }]])).map((c) => c.path),
    ['a', 'b'],
  );

  const diff = parseDiff(
    [
      'diff --git a/x b/x',
      '--- a/x',
      '+++ b/x',
      '@@ -1,3 +1,3 @@ fn main() {',
      ' one',
      '-two',
      '+TWO',
      ' three\r',
      '@@ -10 +10,2 @@',
      '-ten',
      '+@@ -1 +1 @@ not a header',
      '+eleven',
      '\\ No newline at end of file',
      '',
    ].join('\n'),
  );
  assert.equal(diff.binary, false);
  assert.equal(diff.hunks.length, 2);
  assert.equal(diff.hunks[0].header, 'fn main() {');
  assert.deepEqual(diff.hunks[0].lines, [
    { kind: 'context', text: 'one', old: 1, new: 1 },
    { kind: 'del', text: 'two', old: 2 },
    { kind: 'add', text: 'TWO', new: 2 },
    { kind: 'context', text: 'three', old: 3, new: 3 },
  ]);
  // A line that looks like a header is still a line: the counts say so.
  assert.deepEqual(diff.hunks[1].lines.map((l) => l.text), ['ten', '@@ -1 +1 @@ not a header', 'eleven']);
  assert.equal(lineDigits(diff), 2);
  assert.equal(parseDiff('diff --git a/x b/x\nBinary files a/x and b/x differ\n').binary, true);
  assert.deepEqual(addedFile([]).hunks, []);
});

test('Changes are drawn in one column or side by side, never wider than asked', () => {
  const diff = parseDiff(
    ['@@ -4,4 +4,4 @@ fn main() {', ' keep', '-old line', '-also old', '+new line \x1b[31mred\x1b[0m', ' keep too', '-' + 'x'.repeat(200), ''].join('\n').replace(/@@ -4,4 \+4,4 @@/, '@@ -4,5 +4,3 @@'),
  );
  const one = unifiedRows(diff);
  // A gap first: lines above were left out.
  assert.equal(one[0].kind, 'gap');
  assert.equal(one.length, 7);
  const side = splitRows(diff);
  // Removed lines face the line that replaced them.
  assert.deepEqual(
    side.filter((r) => r.kind === 'pair').map((r) => [r.left?.text ?? null, r.right?.text ?? null]),
    [
      ['keep', 'keep'],
      ['old line', 'new line \x1b[31mred\x1b[0m'],
      ['also old', null],
      ['keep too', 'keep too'],
      ['x'.repeat(200), null],
    ],
  );
  for (const width of [30, 61, 120]) {
    const a = unifiedLines(one, 0, 20, width, lineDigits(diff));
    const b = sideBySideLines(side, 0, 20, width, lineDigits(diff));
    for (const line of [...a, ...b]) assert.ok(stringWidth(line) <= width, `${stringWidth(line)} > ${width}: ${strip(line)}`);
    // What the file holds is shown, never sent to the terminal as a command.
    assert.ok(a.some((l) => strip(l).includes('␛[31mred')));
    assert.ok(!a.some((l) => l.includes('\x1b[31mred')));
  }
  const shown = unifiedLines(one, 0, 20, 80, 1).map(strip);
  assert.equal(shown[0], '⋯ line 4  fn main() {');
  assert.equal(shown[1], '4 4  keep');
  assert.equal(shown[2], '5   -old line');
  assert.equal(shown[4], '  5 +new line ␛[31mred␛[0m');
  assert.ok(shown[6].endsWith('›'));
  const sides = sideBySideLines(side, 0, 20, 61, 1).map(strip);
  assert.equal(sides[2].trimEnd(), `5 -old line${' '.repeat(19)}│5 +new line ␛[31mred␛[0m`);
});

test('Staged changes are told apart from the rest, and a hunk is cut out as git wrote it', () => {
  const out = [
    '# branch.oid 1111111111111111111111111111111111111111',
    '# branch.head main',
    '1 M. N... 100644 100644 100644 a b staged.txt',
    '1 .M N... 100644 100644 100644 a a worked.txt',
    '1 MM N... 100644 100644 100644 a b both.txt',
    '1 AD N... 000000 100644 000000 0 b gone-again.txt',
    '2 R. N... 100644 100644 100644 a a R100 moved.txt',
    'was.txt',
    'u UU N... 100644 100644 100644 100644 a b c fight.txt',
    '? new.txt',
    '',
  ].join('\0');
  const s = parseStatus(out);
  assert.deepEqual(
    s.staged.map((c) => [c.kind, c.path, c.from ?? null]),
    [
      ['modified', 'staged.txt', null],
      ['modified', 'both.txt', null],
      ['added', 'gone-again.txt', null],
      ['renamed', 'moved.txt', 'was.txt'],
    ],
  );
  assert.deepEqual(
    s.unstaged.map((c) => [c.kind, c.path]),
    [
      ['modified', 'worked.txt'],
      ['modified', 'both.txt'],
      ['deleted', 'gone-again.txt'],
      ['conflict', 'fight.txt'],
      ['untracked', 'new.txt'],
    ],
  );
  assert.ok(s.staged.every((c) => c.side === 'staged') && s.unstaged.every((c) => c.side === 'unstaged'));
  // Against the last commit, a file added and deleted again is no change at all.
  assert.equal(s.changes.some((c) => c.path === 'gone-again.txt'), false);
  assert.equal(s.changes.some((c) => c.side), false);
  assert.equal(changeKey(s.staged[0]), 'staged:staged.txt');
  assert.equal(changeKey({ path: 'x.txt', kind: 'modified' }), 'x.txt');
  assert.ok(sameChange({ ...s.staged[0], added: 1 }, { ...s.staged[0], added: 1 }));
  assert.ok(!sameChange({ ...s.staged[0], added: 1 }, { ...s.staged[0], added: 2 }));
  assert.ok(!sameChange(s.staged[1], s.unstaged[1]));

  const text =
    'diff --git a/f.txt b/f.txt\nindex 1..2 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1,2 +1,2 @@\n-a\r\n+b\r\n c\r\n@@ -9 +9 @@ tail\n-x\n+y\n\\ No newline at end of file\n';
  const parts = splitPatch(text);
  assert.equal(parts.hunks.length, 2);
  assert.equal(stageableParts(parts), true);
  // Carriage returns and the note on the last line go back to git as they came.
  assert.equal(hunkPatch(parts, 0), 'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,2 +1,2 @@\n-a\r\n+b\r\n c\r\n');
  assert.equal(hunkPatch(parts, 1), 'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -9 +9 @@ tail\n-x\n+y\n\\ No newline at end of file\n');
  // A new mode, a rename, a submodule or text that was not UTF-8 keeps the file whole.
  for (const head of ['old mode 100644\nnew mode 100755\n', 'similarity index 90%\nrename from e.txt\nrename to f.txt\n', 'index 1..2 160000\n']) {
    assert.equal(stageableParts(splitPatch(text.replace('index 1..2 100644\n', head))), false, head);
  }
  assert.equal(stageableParts(splitPatch(text.replace('+b', '+\uFFFD'))), false);
  assert.equal(stageableParts(splitPatch('diff --git a/f.txt b/f.txt\nBinary files a/f.txt and b/f.txt differ\n')), false);
  // With every hunk on its own row, each has a place to be staged from.
  const diff = parseDiff(text);
  assert.deepEqual(
    unifiedRows(diff, { everyHunk: true }).filter((r) => r.kind === 'gap').map((r) => [r.hunk, r.skipped]),
    [
      [0, false],
      [1, true],
    ],
  );
  assert.deepEqual(splitRows(diff, { everyHunk: true }).filter((r) => r.kind === 'gap').map((r) => r.hunk), [0, 1]);
  assert.deepEqual(unifiedRows(diff).filter((r) => r.kind === 'gap').map((r) => r.hunk), [1]);
});

test('The lines a diff left out are counted, and the words that changed in a line are found', () => {
  // Line 5 of 40 changed, and a line added after line 30.
  const diff = parseDiff(
    '@@ -2,7 +2,7 @@\n a2\n a3\n a4\n-a5\n+A5\n a6\n a7\n a8\n@@ -28,6 +28,7 @@ fn\n a28\n a29\n a30\n+new\n a31\n a32\n a33\n',
  );
  assert.deepEqual(unchangedBefore(diff, 0), { from: 1, count: 1, shift: 0 });
  assert.deepEqual(unchangedBefore(diff, 1), { from: 9, count: 19, shift: 0 });
  // Below the added line, a number in the file now is one more than in the last commit.
  assert.deepEqual(unchangedAfter(diff, 41), { from: 35, count: 7, shift: -1 });
  assert.deepEqual(unchangedAfter(diff, 34), { from: 35, count: 0, shift: -1 });
  // Lines removed, and none added in their place: the next lines moved up.
  const gone = parseDiff('@@ -3,4 +3,2 @@\n c3\n-c4\n-c5\n c6\n@@ -20,2 +18,2 @@\n-c20\n+C20\n c21\n');
  assert.deepEqual(unchangedBefore(gone, 1), { from: 5, count: 13, shift: 2 });
  // A hunk that only adds, at the top of the file: nothing is left out above it.
  const top = parseDiff('@@ -0,0 +1,2 @@\n+x\n+y\n');
  assert.deepEqual(unchangedBefore(top, 0), { from: 1, count: 0, shift: 0 });
  assert.deepEqual(unchangedAfter({ hunks: [], binary: false }, 3), { from: 1, count: 3, shift: 0 });

  // Only the words that differ are marked, in each line.
  const a = '  if (s < 86400) return `${Math.floor(s / 3600)}h`;';
  const b = '  if (s < DAY) return `${Math.floor(s / 3600)}h`;';
  const [ma, mb] = changedWords(a, b);
  assert.deepEqual(ma.map(([x, y]) => a.slice(x, y)), ['86400']);
  assert.deepEqual(mb.map(([x, y]) => b.slice(x, y)), ['DAY']);
  // Words next to each other, with only spaces between them, are one mark.
  const [, joined] = changedWords('let name = "world";', 'let name = "big wide world";');
  assert.deepEqual(joined.map(([x, y]) => 'let name = "big wide world";'.slice(x, y)), ['big wide']);
  assert.deepEqual(changedWords('same', 'same'), [[], []]);
  // Lines with too little in common changed as a whole.
  assert.equal(changedWords('return first + last;', 'const words = String(name ?? "");'), undefined);
  assert.equal(changedWords('x '.repeat(400), 'y '.repeat(400)), undefined);

  // A removed line faces the added line most like it, even when a new line came first.
  const rows = pairLines(
    ['if (n < 1024) return "B";', 'if (n < 1024 * 1024) return "KB";'],
    ['const KB = 1024;', 'if (n < KB) return "B";', 'if (n < KB * KB) return "KB";'],
  );
  assert.deepEqual(rows, [
    { removed: undefined, added: 0, alike: false },
    { removed: 0, added: 1, alike: true },
    { removed: 1, added: 2, alike: true },
  ]);
  // Lines alike to none face each other as they come.
  assert.deepEqual(pairLines(['one', 'two'], ['three']), [
    { removed: 0, added: 0, alike: false },
    { removed: 1, added: undefined, alike: false },
  ]);
  assert.deepEqual(pairLines([], ['x']), [{ removed: undefined, added: 0, alike: false }]);
  // Long runs are paired in order, without weighing every pair.
  const many = Array.from({ length: 30 }, (_, k) => `line ${k}`);
  assert.deepEqual(pairLines(many, many.slice(0, 20)).slice(0, 2), [
    { removed: 0, added: 0, alike: false },
    { removed: 1, added: 1, alike: false },
  ]);
});

test('A repository\'s changes are listed, shown and kept up to date', async () => {
  process.env.MOCK_CORE_STATE = tempDir('diptych-mock-core-');
  const dir = repository();
  const link = linkTo(MOCK);
  const v = await ChangesView.open(link, path.join(dir, 'src'), () => undefined, path.join(dir, 'notes.md'));
  try {
    assert.equal(v.root.toLowerCase(), dir.toLowerCase());
    assert.equal(v.branch, 'main');
    assert.ok(v.head);
    assert.deepEqual(
      v.changes.map((c) => [c.kind, c.path, c.from ?? null]),
      [
        ['deleted', 'gone.txt', null],
        ['modified', 'logo.bin', null],
        ['renamed', 'new-name.txt', 'old-name.txt'],
        ['untracked', 'notes.md', null],
        ['added', 'src/lib.rs', null],
        ['modified', 'src/main.rs', null],
      ],
    );
    const byPath = (p) => v.changes.find((c) => c.path === p);
    assert.deepEqual([byPath('src/main.rs').added, byPath('src/main.rs').removed], [2, 1]);
    assert.equal(byPath('logo.bin').binary, true);
    // It starts on the file asked for.
    assert.equal(v.selected, 'notes.md');
    await until(() => v.diff?.path === 'notes.md' && !v.diff.loading, 'the new file');
    assert.deepEqual(v.diff.diff.hunks[0].lines.map((l) => [l.kind, l.text]), [['add', '# Notes'], ['add', ''], ['add', 'Not added yet.']]);

    v.select('src/main.rs');
    await until(() => v.diff?.path === 'src/main.rs' && !v.diff.loading, 'the changed file');
    const lines = v.diff.diff.hunks.flatMap((h) => h.lines.filter((l) => l.kind !== 'context').map((l) => `${l.kind} ${l.text}`));
    assert.deepEqual(lines, ['del     println!("one");', 'add     println!("two");', 'add     println!("\x1b[2J");']);
    v.select('logo.bin');
    await until(() => v.diff?.path === 'logo.bin' && !v.diff.loading, 'the binary file');
    assert.equal(v.diff.binary, true);
    v.select('new-name.txt');
    await until(() => v.diff?.path === 'new-name.txt' && !v.diff.loading, 'the renamed file');
    assert.deepEqual(v.diff.diff.hunks, []);
    v.select('gone.txt');
    await until(() => v.diff?.path === 'gone.txt' && !v.diff.loading, 'the deleted file');
    assert.deepEqual(v.diff.diff.hunks[0].lines.map((l) => [l.kind, l.text]), [['del', 'bye']]);

    // Changes show up by themselves: the file shown changes, a new file appears.
    v.select('src/main.rs');
    await until(() => v.diff?.path === 'src/main.rs' && !v.diff.loading, 'the changed file again');
    await until(() => v.watching, 'watching');
    fs.writeFileSync(path.join(dir, 'src', 'main.rs'), 'fn main() {\n    println!("three");\n}\n');
    await until(() => v.diff?.diff?.hunks.some((h) => h.lines.some((l) => l.text.includes('three'))), 'the new change');
    fs.mkdirSync(path.join(dir, 'docs', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs', 'deep', 'guide.md'), 'Guide\n');
    await until(() => byPath('docs/deep/guide.md'), 'the file in a new folder', 15000);

    // After a commit, nothing differs.
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'Second');
    await until(() => v.changes.length === 0, 'the commit');
    assert.equal(v.selected, undefined);
    await until(() => v.diff === undefined, 'no diff');
  } finally {
    v.close();
    link.close();
  }
});

test('Folders outside git, no commits yet and an older diptych-core are explained', async () => {
  const state = tempDir('diptych-mock-core-');
  process.env.MOCK_CORE_STATE = state;
  fs.writeFileSync(path.join(state, 'machines.json'), JSON.stringify([{ name: 'old', destination: 'old.example', noFiles: true }]));
  const link = linkTo(MOCK);
  const plain = tempDir('diptych-plain-');
  await assert.rejects(ChangesView.open(link, plain, () => undefined), (err) => describeError(err, undefined).endsWith('is not in a git repository.'));
  await assert.rejects(ChangesView.open(link, path.join(plain, 'missing'), () => undefined), (err) => describeError(err, undefined).endsWith('is not a folder'));

  // Before the first commit, every file is new.
  const fresh = tempDir('diptych-fresh-');
  git(fresh, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(fresh, 'staged.txt'), 'one\ntwo\n');
  git(fresh, 'add', 'staged.txt');
  fs.writeFileSync(path.join(fresh, 'staged.txt'), 'one\ntwo\nthree\n');
  const v = await ChangesView.open(link, fresh, () => undefined);
  try {
    assert.equal(v.head, undefined);
    assert.deepEqual(v.changes.map((c) => [c.kind, c.path, c.added]), [['added', 'staged.txt', 3]]);
    await until(() => v.diff && !v.diff.loading, 'the diff');
    assert.deepEqual(v.diff.diff.hunks[0].lines.map((l) => l.kind), ['add', 'add', 'add']);
    // A folder holding a repository of its own is listed as one, and said to be one.
    fs.mkdirSync(path.join(fresh, 'inner'));
    git(path.join(fresh, 'inner'), 'init', '-q');
    await until(() => v.changes.some((c) => c.path === 'inner/'), 'the folder with its own repository', 15000);
    v.select('inner/');
    await until(() => v.diff?.path === 'inner/' && !v.diff.loading, 'its note');
    assert.equal(v.diff.note, 'A folder with a git repository of its own.');
  } finally {
    v.close();
    link.close();
  }

  const old = linkTo({ ...MOCK, args: [...MOCK.args, '--on', 'old'] }, 'old');
  await assert.rejects(ChangesView.open(old, '.', () => undefined), (err) =>
    describeError(err, 'old') === 'The diptych-core on old is too old to show changes. Update it with: diptych-core machine update old',
  );
  old.close();
});

/** A repository with one commit, then a file changed in two places, one changed and one new. */
function stagingRepository() {
  const dir = tempDir('diptych-stage-');
  git(dir, 'init', '-q', '-b', 'main');
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  fs.writeFileSync(path.join(dir, 'two parts [1].txt'), lines.join('\r\n') + '\r\n');
  fs.writeFileSync(path.join(dir, 'other.txt'), 'a\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'First');
  lines[1] = 'line two';
  lines[17] = 'line eighteen';
  fs.writeFileSync(path.join(dir, 'two parts [1].txt'), lines.join('\r\n') + '\r\n');
  fs.writeFileSync(path.join(dir, 'other.txt'), 'b\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n');
  return dir;
}

test('Changes are staged, unstaged and committed as they were shown, and not once they moved on', async () => {
  process.env.MOCK_CORE_STATE = tempDir('diptych-mock-core-');
  const dir = stagingRepository();
  const link = linkTo(MOCK);
  const name = 'two parts [1].txt';
  const v = await ChangesView.open(link, dir, () => undefined, undefined, { stages: true });
  const entry = (side, p) => (side === 'staged' ? v.staged : v.unstaged).find((c) => c.path === p);
  const shownDiff = async (key) => {
    v.select(key);
    await until(() => v.diff?.key === key && !v.diff.loading && v.diff.diff, key);
    return v.diff;
  };
  try {
    assert.equal(v.stages, true);
    assert.deepEqual(v.staged, []);
    assert.deepEqual(
      v.unstaged.map((c) => [c.kind, c.path, c.side]),
      [
        ['untracked', 'new.txt', 'unstaged'],
        ['modified', 'other.txt', 'unstaged'],
        ['modified', name, 'unstaged'],
      ],
    );
    assert.equal(v.selected, 'unstaged:new.txt');

    // One part of a file is staged; the other stays in the working folder.
    let d = await shownDiff(`unstaged:${name}`);
    assert.equal(d.parts, true);
    assert.equal(d.diff.hunks.length, 2);
    await v.stageHunk(d.key, d.version, 1);
    assert.deepEqual([entry('staged', name).added, entry('staged', name).removed], [1, 1]);
    let cached = git(dir, 'diff', '--cached');
    assert.ok(cached.includes('+line eighteen\r') && !cached.includes('+line two'), cached);
    await until(() => v.diff?.key === `unstaged:${name}` && v.diff.diff?.hunks.length === 1, 'the part left');
    d = v.diff;

    // Named by a diff that moved on, a part is not staged.
    await assert.rejects(v.stageHunk(d.key, d.version + 1000, 0), /moved on since they were shown, so nothing was staged/);
    // A part that changed meanwhile is not staged either.
    const now = fs.readFileSync(path.join(dir, name), 'utf8');
    fs.writeFileSync(path.join(dir, name), now.replace('line two', 'line 2 again'));
    await assert.rejects(v.stageHunk(d.key, d.version, 0), /That part changed since it was shown, so nothing was staged/);
    assert.ok(!git(dir, 'diff', '--cached').includes('line 2 again'));
    const showing = (text) => v.diff?.key === `unstaged:${name}` && !v.diff.loading && v.diff.diff?.hunks[0]?.lines.some((l) => l.text === text);
    await until(() => showing('line 2 again'), 'the part as it is now');
    fs.writeFileSync(path.join(dir, name), now);
    await until(() => showing('line two'), 'the part as it was');

    // The staged part goes back.
    d = await shownDiff(`staged:${name}`);
    assert.equal(d.parts, true);
    await v.stageHunk(d.key, d.version, 0);
    assert.equal(entry('staged', name), undefined);
    assert.equal(git(dir, 'diff', '--cached'), '');
    // The view stays on the same side.
    assert.equal(v.selected?.startsWith('unstaged:'), true);

    // A file that changed since it was shown is left as it is.
    const shown = entry('unstaged', 'other.txt');
    fs.writeFileSync(path.join(dir, 'other.txt'), 'b\nc\n');
    await assert.rejects(v.stage([shown]), /other\.txt changed since it was shown, so nothing was staged/);
    assert.equal(git(dir, 'diff', '--cached'), '');

    // Files as they are shown now are staged, and unstaged.
    await v.stage([entry('unstaged', 'other.txt'), entry('unstaged', 'new.txt')]);
    assert.deepEqual(
      v.staged.map((c) => [c.kind, c.path]),
      [
        ['added', 'new.txt'],
        ['modified', 'other.txt'],
      ],
    );
    await v.stage([entry('staged', 'other.txt')]);
    assert.deepEqual(v.staged.map((c) => c.path), ['new.txt']);
    // A name git could read as a pattern is only ever itself.
    await v.stage([entry('unstaged', name)]);
    assert.deepEqual(v.staged.map((c) => c.path), ['new.txt', name]);
    await assert.rejects(v.stage([entry('staged', 'new.txt'), entry('unstaged', 'other.txt')]), /Bad request/);

    // What is staged is committed, once it is still what was shown.
    const staged = v.staged.slice();
    await assert.rejects(v.commit('   \n', staged), /Write what the commit does first/);
    await assert.rejects(v.commit('Second', staged.slice(1)), /What is staged changed since it was shown, so nothing was committed/);
    const short = await v.commit('Second\r\n\r\nWith two files.', staged);
    assert.equal(short, git(dir, 'rev-parse', '--short=7', 'HEAD').trim());
    assert.equal(git(dir, 'log', '-1', '--format=%B').trim(), 'Second\n\nWith two files.');
    assert.deepEqual(v.staged, []);
    assert.deepEqual(v.unstaged.map((c) => c.path), ['other.txt']);
    await assert.rejects(v.commit('Third', []), /Nothing is staged, so there is nothing to commit/);
  } finally {
    v.close();
    link.close();
  }
});

test('Each file shown is read as a whole too, when asked, so the lines its diff left out can be shown', async () => {
  process.env.MOCK_CORE_STATE = tempDir('diptych-mock-core-');
  const dir = stagingRepository();
  const link = linkTo(MOCK);
  const name = 'two parts [1].txt';
  const v = await ChangesView.open(link, dir, () => undefined, undefined, { stages: true, lines: true });
  const plain = await ChangesView.open(link, dir, () => undefined, undefined, { stages: true });
  const shownDiff = async (view, key) => {
    view.select(key);
    await until(() => view.diff?.key === key && !view.diff.loading && (view.diff.diff || view.diff.error), key);
    return view.diff;
  };
  try {
    assert.equal(v.wholeFiles, true);
    let d = await shownDiff(v, `unstaged:${name}`);
    assert.equal(d.lines?.length, 20);
    // Line ends of either kind are gone, as in the diff.
    assert.equal(d.lines[9], 'line 10');
    assert.equal(d.lines[1], 'line two');
    assert.deepEqual(unchangedBefore(d.diff, 1), { from: 6, count: 9, shift: 0 });
    assert.equal((await shownDiff(plain, `unstaged:${name}`)).lines, undefined);

    // What is staged is read from git, not from the working folder.
    await v.stageHunk(d.key, d.version, 0);
    fs.writeFileSync(path.join(dir, name), fs.readFileSync(path.join(dir, name), 'utf8').replace('line 10\r\n', 'line ten\r\n'));
    d = await shownDiff(v, `staged:${name}`);
    assert.equal(d.lines?.[9], 'line 10');
    assert.equal(d.lines[1], 'line two');
    assert.equal(d.lines[17], 'line 18');
    await until(() => v.unstaged.some((c) => c.path === name && c.added === 2), 'the new change');
    d = await shownDiff(v, `unstaged:${name}`);
    await until(() => v.diff?.lines?.[9] === 'line ten', 'the working folder');

    // A new file is all in its diff already.
    d = await shownDiff(v, 'unstaged:new.txt');
    assert.equal(d.lines, undefined);
  } finally {
    v.close();
    plain.close();
    link.close();
  }
});

test('Before the first commit a staged file goes back out, and a view that only reads stages nothing', async () => {
  process.env.MOCK_CORE_STATE = tempDir('diptych-mock-core-');
  const link = linkTo(MOCK);
  const dir = tempDir('diptych-unborn-');
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  const v = await ChangesView.open(link, dir, () => undefined, undefined, { stages: true });
  const reads = await ChangesView.open(link, dir, () => undefined);
  try {
    await v.stage([v.unstaged[0]]);
    assert.deepEqual(v.staged.map((c) => [c.kind, c.path, c.added]), [['added', 'a.txt', 1]]);
    await v.stage([v.staged[0]]);
    assert.deepEqual(v.staged, []);
    assert.deepEqual(v.unstaged.map((c) => [c.kind, c.path]), [['untracked', 'a.txt']]);
    await v.stage([v.unstaged[0]]);
    assert.ok(await v.commit('First', v.staged.slice()));
    assert.ok(v.head);
    assert.deepEqual([v.staged, v.unstaged], [[], []]);

    assert.equal(reads.stages, false);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'b\n');
    await assert.rejects(reads.stage([{ path: 'a.txt', kind: 'modified', side: 'unstaged' }]), /Nothing can be staged here/);
    await assert.rejects(reads.commit('No', []), /Nothing can be staged here/);
  } finally {
    v.close();
    reads.close();
    link.close();
  }
});

const real = process.env.DIPTYCH_CORE ? findCore() : undefined;

test('The real diptych-core stages a part of a file and commits it', { skip: real ? false : 'set DIPTYCH_CORE to run it' }, async () => {
  const home = tempDir('diptych-core-home-');
  const saved = process.env.DIPTYCH_CORE_HOME;
  process.env.DIPTYCH_CORE_HOME = home;
  const dir = stagingRepository();
  const link = linkTo(real);
  const name = 'two parts [1].txt';
  let v;
  try {
    v = await ChangesView.open(link, dir, () => undefined, undefined, { stages: true });
    v.select(`unstaged:${name}`);
    await until(() => v.diff?.key === `unstaged:${name}` && v.diff.diff, 'the diff', 20000);
    await v.stageHunk(v.diff.key, v.diff.version, 0);
    const cached = git(dir, 'diff', '--cached');
    assert.ok(cached.includes('+line two\r') && !cached.includes('eighteen'), cached);
    const short = await v.commit('Part of it', v.staged.slice());
    assert.equal(short, git(dir, 'rev-parse', '--short=7', 'HEAD').trim());
    assert.deepEqual(v.unstaged.map((c) => c.path), ['new.txt', 'other.txt', name]);
  } finally {
    v?.close();
    link.close();
    try {
      execFileSync(real.file, ['server', 'stop', '--all'], { stdio: 'ignore', timeout: 30000 });
    } catch {
      // not running
    }
    if (saved === undefined) delete process.env.DIPTYCH_CORE_HOME;
    else process.env.DIPTYCH_CORE_HOME = saved;
  }
});

test('The real diptych-core shows a repository\'s changes', { skip: real ? false : 'set DIPTYCH_CORE to run it' }, async () => {
  const home = tempDir('diptych-core-home-');
  const saved = process.env.DIPTYCH_CORE_HOME;
  process.env.DIPTYCH_CORE_HOME = home;
  const dir = repository();
  const link = linkTo(real);
  let v;
  try {
    v = await ChangesView.open(link, dir, () => undefined);
    assert.deepEqual(v.changes.map((c) => c.path), ['gone.txt', 'logo.bin', 'new-name.txt', 'notes.md', 'src/lib.rs', 'src/main.rs']);
    v.select('src/main.rs');
    await until(() => v.diff?.path === 'src/main.rs' && v.diff.diff, 'the diff', 20000);
    await until(() => v.watching, 'watching', 20000);
    // A file replaced as editors do is shown again.
    fs.writeFileSync(path.join(dir, 'src', '.main.rs.tmp'), 'fn main() {}\n');
    fs.renameSync(path.join(dir, 'src', '.main.rs.tmp'), path.join(dir, 'src', 'main.rs'));
    await until(() => v.diff?.diff?.hunks.some((h) => h.lines.some((l) => l.text === 'fn main() {}')), 'the replaced file', 20000);
  } finally {
    v?.close();
    link.close();
    try {
      execFileSync(real.file, ['server', 'stop', '--all'], { stdio: 'ignore', timeout: 30000 });
    } catch {
      // not running
    }
    if (saved === undefined) delete process.env.DIPTYCH_CORE_HOME;
    else process.env.DIPTYCH_CORE_HOME = saved;
  }
});
