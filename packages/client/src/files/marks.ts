// Which files under a folder git sees changed, for the marks of the file tree.
import type { CoreChannel } from '../terminal/core.js';
import { CHANGE_MARK, FOLDER_MARK } from './actions.js';
import { nativeOf, run } from './changes.js';
import { parseStatus } from './git.js';
import { isInside, joinPath, parentPath, type Sep } from './tree.js';

const STATUS_BYTES = 4 << 20;
const GIT_TIMEOUT_MS = 15000;
/** The most changed files marked: a folder with more marks the first ones git lists. */
export const MARKS_MAX = 5000;
/** The most repositories opened in the tree that are read, besides the one the tree is in. */
export const INNER_REPOS_MAX = 8;

/** Git's marks for the file tree. */
export interface GitMarks {
  /** The folders whose changes are marked: the tree's own, when it is in a repository, and repositories opened in it. */
  repos: string[];
  /** A changed file's letter (`M`, `U`, `D`…) and `•` for a folder holding changes, by absolute path as the tree's rows have it. */
  paths: Record<string, string>;
}

/**
 * Marks for the changed files under `root` and for the folders that hold
 * them. `inner` names open folders of the tree that hold a `.git`: those that
 * are the top of a repository are read too, so a tree opened above a project
 * still marks what changed in it. Undefined when none is in a repository.
 */
export async function readMarks(ch: CoreChannel, root: string, sep: Sep, inner: readonly string[] = []): Promise<GitMarks | undefined> {
  const out: GitMarks = { repos: [], paths: {} };
  const fold = (p: string) => (sep === '\\' ? p.toLowerCase() : p);
  let n = 0;
  // Git names files from the top of the repository, and says where the folder
  // is below it: the folder keeps the tree's spelling, whatever git calls it.
  const read = async (folder: string, atTop: boolean) => {
    const where = await run(ch, folder, ['rev-parse', '--show-prefix'], 64 * 1024, { timeoutMs: GIT_TIMEOUT_MS });
    if (where.exit_code !== 0) return;
    const prefix = where.stdout.replace(/\r?\n$/, '');
    if (atTop && prefix) return;
    const s = await run(ch, folder, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--', '.'], STATUS_BYTES, { timeoutMs: GIT_TIMEOUT_MS });
    if (s.exit_code !== 0) return;
    out.repos.push(folder);
    for (const c of parseStatus(s.stdout).changes) {
      if (n >= MARKS_MAX) return;
      if (!fold(c.path).startsWith(fold(prefix))) continue;
      const at = joinPath(folder, nativeOf(c.path.slice(prefix.length), sep), sep);
      out.paths[at] = CHANGE_MARK[c.kind];
      for (let p = parentPath(at, sep); p && isInside(p, root, sep) && out.paths[p] !== FOLDER_MARK; p = parentPath(p, sep)) out.paths[p] = FOLDER_MARK;
      n++;
    }
  };
  await read(root, false);
  for (const folder of inner.filter((f) => isInside(f, root, sep)).slice(0, INNER_REPOS_MAX)) await read(folder, true);
  return out.repos.length ? out : undefined;
}
