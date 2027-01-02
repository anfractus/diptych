// What git says about a repository, as plain data: the files that changed
// since the last commit, how many lines each, and the changes themselves.
// Git runs through diptych-core's `command.run` (see changes.ts), so this
// works the same on every machine.

export type ChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'conflict' | 'typechange';

/** The longest commit message taken. */
export const COMMIT_MESSAGE_MAX = 64 * 1024;

export const CHANGE_KINDS: readonly ChangeKind[] = ['modified', 'added', 'deleted', 'renamed', 'copied', 'untracked', 'conflict', 'typechange'];

/**
 * Where a change is: staged, in what the next commit holds, or not yet,
 * in the working folder only.
 */
export type ChangeSide = 'staged' | 'unstaged';

/** A file that differs from the last commit. */
export interface Change {
  /** From the repository's top folder, with `/` between folders. */
  path: string;
  /** Where a renamed or copied file came from. */
  from?: string;
  kind: ChangeKind;
  added?: number;
  removed?: number;
  /** Git sees it as bytes, not lines. */
  binary?: boolean;
  /** Set when staged changes and the rest are told apart. */
  side?: ChangeSide;
}

export interface GitStatus {
  /** The branch checked out; undefined when no branch is. */
  branch?: string;
  /** The commit checked out; undefined before the first commit. */
  head?: string;
  /** What differs from the last commit, staged or not. */
  changes: Change[];
  /** What the next commit holds that the last one does not. */
  staged: Change[];
  /** What the working folder holds that the next commit does not. */
  unstaged: Change[];
}

/** What tells a change apart in a list: its path, and its side when it has one. */
export function changeKey(c: Change): string {
  return c.side ? `${c.side}:${c.path}` : c.path;
}

/** The same change, with the same counts: nothing about it moved. */
export function sameChange(a: Change, b: Change): boolean {
  return (
    a.path === b.path &&
    a.from === b.from &&
    a.kind === b.kind &&
    a.side === b.side &&
    a.added === b.added &&
    a.removed === b.removed &&
    Boolean(a.binary) === Boolean(b.binary)
  );
}

/** The kind of change one of git's status letters stands for. */
function kindOfLetter(letter: string | undefined): ChangeKind {
  switch (letter) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'T':
      return 'typechange';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    default:
      return 'modified';
  }
}

/** One letter for each kind of change, as git shows them. */
export const CHANGE_MARK: Record<ChangeKind, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  untracked: '?',
  conflict: 'U',
  typechange: 'T',
};

/** The tree of an empty repository, to compare with before the first commit. */
/** What happened to a file, in words. */
export const CHANGE_WORD: Record<ChangeKind, string> = {
  modified: 'changed',
  added: 'new',
  deleted: 'deleted',
  renamed: 'renamed',
  copied: 'copied',
  untracked: 'new, not added to git',
  conflict: 'in conflict',
  typechange: 'changed type',
};

export const EMPTY_TREE = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
} as const;

/**
 * Git's command line for looking in the background. It takes no optional
 * locks, so it never holds up git commands the user or an agent runs at the
 * same time; it runs no file system monitor program and adds no colors.
 */
export function gitArgv(args: string[]): string[] {
  return ['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '-c', 'color.ui=never', ...args];
}

/** The first `n` space-separated fields of a record, and the rest of it. */
function fields(record: string, n: number): { parts: string[]; rest: string } {
  const parts: string[] = [];
  let at = 0;
  for (let i = 0; i < n; i++) {
    const end = record.indexOf(' ', at);
    if (end < 0) return { parts, rest: '' };
    parts.push(record.slice(at, end));
    at = end + 1;
  }
  return { parts, rest: record.slice(at) };
}

/** Reads `git status --porcelain=v2 -z --branch`, also when it was cut off. */
export function parseStatus(out: string): GitStatus {
  const records = out.split('\0');
  // Every record ends with a NUL: what follows the last one is nothing, or what was cut off.
  records.pop();
  const status: GitStatus = { changes: [], staged: [], unstaged: [] };
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    if (r.startsWith('# ')) {
      const m = /^# (\S+) (.*)$/.exec(r);
      if (m?.[1] === 'branch.oid' && m[2] !== '(initial)') status.head = m[2];
      if (m?.[1] === 'branch.head' && m[2] !== '(detached)') status.branch = m[2];
      continue;
    }
    if (r.startsWith('? ')) {
      status.changes.push({ path: r.slice(2), kind: 'untracked' });
      status.unstaged.push({ path: r.slice(2), kind: 'untracked', side: 'unstaged' });
      continue;
    }
    if (r.startsWith('1 ')) {
      const { parts, rest } = fields(r, 8);
      const [x, y] = [...(parts[1] ?? '..')];
      if (!rest) continue;
      if (x !== '.') status.staged.push({ path: rest, kind: kindOfLetter(x), side: 'staged' });
      if (y !== '.') status.unstaged.push({ path: rest, kind: kindOfLetter(y), side: 'unstaged' });
      // Added, then deleted again: nothing differs from the last commit.
      if ((x === 'A' && y === 'D') || (x === '.' && y === '.')) continue;
      const kind: ChangeKind =
        x === 'A' || y === 'A' ? 'added' : x === 'D' || y === 'D' ? 'deleted' : x === 'T' || y === 'T' ? 'typechange' : 'modified';
      status.changes.push({ path: rest, kind });
      continue;
    }
    if (r.startsWith('2 ')) {
      const { parts, rest } = fields(r, 9);
      const from = records[++i];
      const [x, y] = [...(parts[1] ?? '..')];
      if (!rest || from === undefined) continue;
      for (const [letter, side] of [
        [x, 'staged'],
        [y, 'unstaged'],
      ] as const) {
        if (letter === '.' || letter === undefined) continue;
        const moved = letter === 'R' || letter === 'C';
        (side === 'staged' ? status.staged : status.unstaged).push(moved ? { path: rest, from, kind: kindOfLetter(letter), side } : { path: rest, kind: kindOfLetter(letter), side });
      }
      // Renamed, then deleted: only the file it came from is gone.
      if (y === 'D') status.changes.push({ path: from, kind: 'deleted' });
      else status.changes.push({ path: rest, from, kind: x === 'C' || y === 'C' ? 'copied' : 'renamed' });
      continue;
    }
    if (r.startsWith('u ')) {
      const { rest } = fields(r, 10);
      if (!rest) continue;
      status.changes.push({ path: rest, kind: 'conflict' });
      // Staging it is how git hears the conflict was resolved.
      status.unstaged.push({ path: rest, kind: 'conflict', side: 'unstaged' });
    }
  }
  return status;
}

export interface LineCount {
  added?: number;
  removed?: number;
  binary?: boolean;
}

/** Reads `git diff --numstat -z`: lines added and removed, by path. */
export function parseNumstat(out: string): Map<string, LineCount> {
  const counts = new Map<string, LineCount>();
  const records = out.split('\0');
  for (let i = 0; i < records.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(records[i]!);
    if (!m) continue;
    let path = m[3]!;
    // A rename: the path it came from, then the path it has now, follow.
    if (path === '') {
      i++;
      path = records[++i] ?? '';
    }
    if (!path) continue;
    counts.set(path, m[1] === '-' ? { binary: true } : { added: Number(m[1]), removed: Number(m[2]) });
  }
  return counts;
}

/** The changes with their line counts, sorted by path. */
export function withCounts(changes: Change[], counts: Map<string, LineCount>): Change[] {
  return changes
    .map((c) => ({ ...c, ...counts.get(c.path) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export interface DiffLine {
  kind: 'context' | 'add' | 'del';
  text: string;
  /** Its number in the last commit. */
  old?: number;
  /** Its number in the file now. */
  new?: number;
}

export interface Hunk {
  oldStart: number;
  newStart: number;
  /** What git found the hunk is in, such as a function's first line. */
  header: string;
  lines: DiffLine[];
}

export interface FileDiff {
  hunks: Hunk[];
  /** Git compared bytes, not lines. */
  binary: boolean;
}

/**
 * Reads the output of `git diff` for one file. Lines are counted as each
 * hunk's header says, so no line of the file is ever taken for a header.
 */
export function parseDiff(text: string): FileDiff {
  const lines = text.split('\n');
  const diff: FileDiff = { hunks: [], binary: false };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i++]!;
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
    if (!h) {
      if (/^Binary files .* differ$/.test(line) || line === 'GIT binary patch') diff.binary = true;
      continue;
    }
    let oldNo = Number(h[1]);
    let newNo = Number(h[3]);
    let oldLeft = h[2] === undefined ? 1 : Number(h[2]);
    let newLeft = h[4] === undefined ? 1 : Number(h[4]);
    const hunk: Hunk = { oldStart: oldNo, newStart: newNo, header: (h[5] ?? '').replace(/\r$/, ''), lines: [] };
    while (i < lines.length && (oldLeft > 0 || newLeft > 0)) {
      const l = lines[i]!;
      const text = l.slice(1).replace(/\r$/, '');
      if (l.startsWith(' ') || l === '') {
        hunk.lines.push({ kind: 'context', text, old: oldNo++, new: newNo++ });
        oldLeft--;
        newLeft--;
      } else if (l.startsWith('-')) {
        hunk.lines.push({ kind: 'del', text, old: oldNo++ });
        oldLeft--;
      } else if (l.startsWith('+')) {
        hunk.lines.push({ kind: 'add', text, new: newNo++ });
        newLeft--;
      } else if (!l.startsWith('\\')) break;
      i++;
    }
    diff.hunks.push(hunk);
  }
  return diff;
}

/** A new file as a diff: every line added. */
export function addedFile(lines: string[]): FileDiff {
  if (!lines.length || (lines.length === 1 && lines[0] === '')) return { hunks: [], binary: false };
  return { hunks: [{ oldStart: 0, newStart: 1, header: '', lines: lines.map((text, i) => ({ kind: 'add', text, new: i + 1 })) }], binary: false };
}

/** A gap between hunks: lines that did not change are left out above. */
export interface Gap {
  kind: 'gap';
  /** The first line after the gap, in the file now. */
  line: number;
  header: string;
  /** The hunk that follows, counted from 0. */
  hunk: number;
  /** Lines were left out above; otherwise the row only starts a hunk. */
  skipped: boolean;
}

export type UnifiedRow = Gap | { kind: 'line'; line: DiffLine };
export type SplitRow = Gap | { kind: 'pair'; left?: DiffLine; right?: DiffLine };

export interface RowOptions {
  /** A gap row starts every hunk, also one nothing was left out above. */
  everyHunk?: boolean;
}

function needsGap(h: Hunk, i: number): boolean {
  return i > 0 || h.oldStart > 1 || h.newStart > 1;
}

function gapOf(h: Hunk, i: number, options: RowOptions): Gap | undefined {
  const skipped = needsGap(h, i);
  return skipped || options.everyHunk ? { kind: 'gap', line: Math.max(1, h.newStart), header: h.header, hunk: i, skipped } : undefined;
}

/** The diff as one column: removed lines, then the lines that replace them. */
export function unifiedRows(diff: FileDiff, options: RowOptions = {}): UnifiedRow[] {
  const rows: UnifiedRow[] = [];
  diff.hunks.forEach((h, i) => {
    const gap = gapOf(h, i, options);
    if (gap) rows.push(gap);
    for (const line of h.lines) rows.push({ kind: 'line', line });
  });
  return rows;
}

/** The diff side by side: the last commit on the left, the file now on the right. */
export function splitRows(diff: FileDiff, options: RowOptions = {}): SplitRow[] {
  const rows: SplitRow[] = [];
  diff.hunks.forEach((h, i) => {
    const gap = gapOf(h, i, options);
    if (gap) rows.push(gap);
    const lines = h.lines;
    let at = 0;
    while (at < lines.length) {
      const l = lines[at]!;
      if (l.kind === 'context') {
        rows.push({ kind: 'pair', left: l, right: l });
        at++;
        continue;
      }
      // Removed lines face the lines added in their place.
      const dels: DiffLine[] = [];
      const adds: DiffLine[] = [];
      while (lines[at]?.kind === 'del') dels.push(lines[at++]!);
      while (lines[at]?.kind === 'add') adds.push(lines[at++]!);
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) rows.push({ kind: 'pair', left: dels[k], right: adds[k] });
    }
  });
  return rows;
}

/** The widest line number in a diff, in digits. */
export function lineDigits(diff: FileDiff): number {
  let most = 1;
  for (const h of diff.hunks) for (const l of h.lines) most = Math.max(most, l.old ?? 0, l.new ?? 0);
  return String(most).length;
}

/**
 * Lines of the file the diff left out, all unchanged: their numbers in the
 * file now, and how far those are from their numbers in the last commit.
 */
export interface Unchanged {
  /** The first one's number in the file now. */
  from: number;
  count: number;
  /** Added to a number in the file now, it gives the number in the last commit. */
  shift: number;
}

/** The first and last line a hunk covers on one side; with none, the line it sits after, as last. */
function span(start: number, length: number): [number, number] {
  return length > 0 ? [start, start + length - 1] : [start + 1, start];
}

function spans(h: Hunk): { old: [number, number]; now: [number, number] } {
  let old = 0;
  let now = 0;
  for (const l of h.lines) {
    if (l.kind !== 'add') old++;
    if (l.kind !== 'del') now++;
  }
  return { old: span(h.oldStart, old), now: span(h.newStart, now) };
}

/** The lines left out above hunk `i`: after the hunk before it, or from the top of the file. */
export function unchangedBefore(diff: FileDiff, i: number): Unchanged {
  const h = diff.hunks[i];
  if (!h) return { from: 1, count: 0, shift: 0 };
  const here = spans(h);
  const from = i > 0 ? spans(diff.hunks[i - 1]!).now[1] + 1 : 1;
  return { from, count: Math.max(0, here.now[0] - from), shift: here.old[0] - here.now[0] };
}

/** The lines left out below the last hunk, in a file that has `total` lines now. */
export function unchangedAfter(diff: FileDiff, total: number): Unchanged {
  const h = diff.hunks[diff.hunks.length - 1];
  if (!h) return { from: 1, count: Math.max(0, total), shift: 0 };
  const last = spans(h);
  const from = last.now[1] + 1;
  return { from, count: Math.max(0, total - from + 1), shift: last.old[1] - last.now[1] };
}

/** A part of a line, from its first character up to, not with, its last. */
export type Span = [number, number];

const WORD = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;
/** Longer lines are marked as a whole: comparing their words would take too long. */
const MAX_WORDS = 250;

function wordsOf(line: string): { text: string; at: number }[] {
  return [...line.matchAll(WORD)].map((m) => ({ text: m[0], at: m.index }));
}

/** Two lines with less than this share of their text in common are not alike. */
const ALIKE = 0.5;

/**
 * The words that differ between a removed line and the line added in its
 * place, in each of them. Undefined when the two have too little in common
 * for that to help, or are too long to compare.
 */
export function changedWords(removed: string, added: string): [Span[], Span[]] | undefined {
  if (removed === added) return [[], []];
  const found = compareWords(removed, added);
  return found && found.shared >= ALIKE ? found.spans : undefined;
}

/** How two lines compare word by word: the parts of each that differ, and the share of their text in common, 0 to 1. */
function compareWords(removed: string, added: string): { spans: [Span[], Span[]]; shared: number } | undefined {
  const a = wordsOf(removed);
  const b = wordsOf(added);
  // What the two start and end with is the same: only the middle is compared word by word.
  let start = 0;
  while (start < a.length && start < b.length && a[start]!.text === b[start]!.text) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end]!.text === b[b.length - 1 - end]!.text) end++;
  const ma = a.slice(start, a.length - end);
  const mb = b.slice(start, b.length - end);
  if (ma.length > MAX_WORDS || mb.length > MAX_WORDS) return undefined;
  // The longest run of words the two middles share, in order.
  const w = mb.length + 1;
  const table = new Uint16Array((ma.length + 1) * w);
  for (let i = ma.length - 1; i >= 0; i--) {
    for (let j = mb.length - 1; j >= 0; j--) {
      table[i * w + j] = ma[i]!.text === mb[j]!.text ? table[(i + 1) * w + j + 1]! + 1 : Math.max(table[(i + 1) * w + j]!, table[i * w + j + 1]!);
    }
  }
  const sameA = new Array<boolean>(ma.length).fill(false);
  const sameB = new Array<boolean>(mb.length).fill(false);
  for (let i = 0, j = 0; i < ma.length && j < mb.length; ) {
    if (ma[i]!.text === mb[j]!.text) {
      sameA[i++] = true;
      sameB[j++] = true;
    } else if (table[(i + 1) * w + j]! >= table[i * w + j + 1]!) i++;
    else j++;
  }
  const visible = (x: { text: string }) => x.text.replace(/\s+/g, '').length;
  const total = (words: typeof a) => words.reduce((n, x) => n + visible(x), 0);
  const most = Math.max(total(a), total(b));
  const shared = most ? (total(a) - total(ma.filter((_, k) => !sameA[k]))) / most : 1;
  return { spans: [marks(ma, sameA), marks(mb, sameB)], shared };
}

/** A row of lines removed and added together: one of each, or one alone. */
export interface LinePair {
  removed?: number;
  added?: number;
  /** The two are alike: the added line is the removed one, changed. */
  alike: boolean;
}

/** Runs with more pairs than this to weigh are paired in order. */
const MAX_PAIRING = 400;

/**
 * Lines removed and the lines added after them, as rows: each removed line
 * with the added line most like it, in order, so a line that only changed a
 * little faces what it became. Lines alike to none face each other as they
 * come, or stand alone.
 */
export function pairLines(removed: string[], added: string[]): LinePair[] {
  const n = removed.length;
  const m = added.length;
  const out: LinePair[] = [];
  /** Lines alike to none, between two pairs that are: they face each other in order. */
  const loose = (dels: number[], adds: number[]) => {
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) out.push({ removed: dels[k], added: adds[k], alike: false });
  };
  if (n * m > MAX_PAIRING || !n || !m) {
    loose(
      Array.from({ length: n }, (_, k) => k),
      Array.from({ length: m }, (_, k) => k),
    );
    return out;
  }
  const w = m + 1;
  const like = new Float64Array(n * m);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const share = removed[i] === added[j] ? 1 : (compareWords(removed[i]!, added[j]!)?.shared ?? 0);
      like[i * m + j] = share >= ALIKE ? share : 0;
    }
  }
  // The most alike the pairs can be together, from each place on.
  const best = new Float64Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const pair = like[i * m + j]! > 0 ? like[i * m + j]! + best[(i + 1) * w + j + 1]! : 0;
      best[i * w + j] = Math.max(best[(i + 1) * w + j]!, best[i * w + j + 1]!, pair);
    }
  }
  let dels: number[] = [];
  let adds: number[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    const share = i < n && j < m ? like[i * m + j]! : 0;
    if (share > 0 && best[i * w + j] === share + best[(i + 1) * w + j + 1]!) {
      loose(dels, adds);
      dels = [];
      adds = [];
      out.push({ removed: i++, added: j++, alike: true });
    } else if (j >= m || (i < n && best[(i + 1) * w + j]! >= best[i * w + j + 1]!)) dels.push(i++);
    else adds.push(j++);
  }
  loose(dels, adds);
  return out;
}

/** The words not shared, as parts of the line: words with only spaces between them are one part. */
function marks(words: { text: string; at: number }[], same: boolean[]): Span[] {
  const out: Span[] = [];
  let last = -1;
  words.forEach((x, k) => {
    if (same[k] || !x.text.trim()) return;
    const joined = last >= 0 && words.slice(last + 1, k).every((y) => !y.text.trim());
    if (joined) out[out.length - 1]![1] = x.at + x.text.length;
    else out.push([x.at, x.at + x.text.length]);
    last = k;
  });
  return out;
}

const HUNK_LINE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

/**
 * The output of `git diff` for one file, cut up as it is: the lines before
 * the first hunk, and each hunk with its `@@` line. Lines keep their carriage
 * returns, so a hunk can be given back to git byte for byte.
 */
export interface PatchParts {
  head: string[];
  hunks: string[][];
}

export function splitPatch(text: string): PatchParts {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const parts: PatchParts = { head: [], hunks: [] };
  for (const line of lines) {
    if (HUNK_LINE.test(line)) parts.hunks.push([line]);
    else if (parts.hunks.length) parts.hunks[parts.hunks.length - 1]!.push(line);
    else parts.head.push(line);
  }
  return parts;
}

/** What a hunk of a file's diff cannot be staged alone with: a new mode, a rename, a submodule, bytes. */
const WHOLE_FILE_ONLY = /^(old mode|new mode|deleted file mode|new file mode|rename from|rename to|copy from|copy to|similarity index|dissimilarity index|Binary files|GIT binary patch)|^index .* 160000$/;

/**
 * The hunks of a file's diff can be staged one at a time: it changes lines
 * of one text file and nothing else. Text that was not UTF-8 reached us as
 * U+FFFD and could not be given back as it was, so it keeps the file whole.
 */
export function stageableParts(parts: PatchParts): boolean {
  const files = parts.head.filter((l) => l.startsWith('diff --git ')).length;
  if (files !== 1 || !parts.hunks.length) return false;
  if (!parts.head.some((l) => l.startsWith('--- ')) || !parts.head.some((l) => l.startsWith('+++ '))) return false;
  if (parts.head.some((l) => WHOLE_FILE_ONLY.test(l))) return false;
  return parts.hunks.every((h) => h.slice(1).every((l) => /^[ +\-\\]/.test(l) && !l.includes('\uFFFD')));
}

/** A patch of one hunk, for `git apply`: the file's header lines, then the hunk. */
export function hunkPatch(parts: PatchParts, hunk: number): string {
  const head = parts.head.filter((l) => l.startsWith('diff --git ') || l.startsWith('--- ') || l.startsWith('+++ '));
  return [...head, ...(parts.hunks[hunk] ?? [])].join('\n') + '\n';
}
