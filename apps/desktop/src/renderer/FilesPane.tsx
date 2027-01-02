// A folder tree beside a preview of the selected file. Names and contents come
// from disk and are shown as safe text. Files and folders are made, renamed,
// moved, copied and moved to the Trash from here, always as the tree lists
// them; Ctrl+Z takes each change back.
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import type { Preview } from '@diptych/client/files/browser.js';
import { FOLDER_MARK, nameProblem, stemLength } from '@diptych/client/files/actions.js';
import { formatSize } from '@diptych/client/files/text.js';
import { isInside, parentPath, relativePath, type Row, type Sep } from '@diptych/client/files/tree.js';
import type { FilesAction, FilesMarks, FilesState, MakeKind, Tone } from '../shared/api.js';
import { api } from './api.js';
import {
  BlankFileIcon,
  BracesIcon,
  ChangesIcon,
  ChevronRightIcon,
  CloseIcon,
  CodeFileIcon,
  CopyIcon,
  DropIcon,
  DuplicateIcon,
  ExternalIcon,
  FileIcon,
  FlaskIcon,
  FolderIcon,
  FolderOpenIcon,
  ImageIcon,
  LinkIcon,
  LockIcon,
  NewFileIcon,
  NewFolderIcon,
  PasteIcon,
  PencilIcon,
  RefreshIcon,
  RevealIcon,
  TrashIcon,
  UndoIcon,
  UpIcon,
} from './icons.js';
import { FILE_DRAG, safeText, shownLine } from './show.js';
import { Bar } from './titlebar.js';

type TreeState = Extract<FilesState, { kind: 'tree' }>;
type EntryRow = Extract<Row, { kind: 'entry' }>;

interface Props {
  state: TreeState;
  preview: Preview | null;
  /** Git's marks; null outside a repository. */
  marks: FilesMarks | null;
  onAct: (action: FilesAction) => void;
  onSelect: (path: string) => void;
  onToggle: (path: string) => void;
  onClose: () => void;
  onNotice: (text: string, tone?: Tone) => void;
}

const KEYS: Record<string, FilesAction> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Enter: 'enter',
  PageUp: 'pageUp',
  PageDown: 'pageDown',
  Home: 'first',
  End: 'last',
  Backspace: 'parent',
  r: 'refresh',
  d: 'switch',
};

const MAC = api.platform === 'darwin';
const keys = (mac: string, other: string) => (MAC ? mac : other);
/** The keys, as the menu shows them. */
const SHORTCUT = {
  newFile: keys('⌥⌘N', 'Ctrl+Alt+N'),
  newFolder: keys('⌥⇧⌘N', 'Ctrl+Alt+Shift+N'),
  rename: 'F2',
  copy: keys('⌘C', 'Ctrl+C'),
  paste: keys('⌘V', 'Ctrl+V'),
  copyPath: keys('⌥⌘C', 'Ctrl+Alt+C'),
  copyRelative: keys('⌥⇧⌘C', 'Ctrl+Alt+Shift+C'),
  trash: keys('⌘⌫', 'Delete'),
  undo: keys('⌘Z', 'Ctrl+Z'),
};
const REVEAL = MAC ? 'Reveal in Finder' : api.platform === 'win32' ? 'Show in Explorer' : 'Show in file manager';

// ---------- What a file is, by its name ----------

type FileKind = 'code' | 'test' | 'config' | 'image' | 'text' | 'lock' | 'other';

const CODE = new Set('ts tsx js jsx mjs cjs mts cts rs py go c h cc cpp hpp cs java kt kts swift rb php lua sh bash zsh fish ps1 sql vue svelte html htm css scss less dart scala ex exs zig r m mm pl'.split(' '));
const CONFIG = new Set('json jsonc json5 yml yaml toml ini cfg conf env xml plist properties editorconfig gitignore gitattributes gitmodules npmrc nvmrc prettierrc eslintrc babelrc dockerignore'.split(' '));
const IMAGE = new Set('png jpg jpeg gif webp svg ico bmp avif tif tiff icns'.split(' '));
const TEXT = new Set('md mdx txt rst adoc log csv tsv pdf rtf tex'.split(' '));

function fileKind(name: string): FileKind {
  const lower = name.toLowerCase();
  if (/(\.lock|\.lockb|-lock\.json|-lock\.yaml)$/.test(lower)) return 'lock';
  if (/[._-](test|spec)\.[a-z0-9]+$/.test(lower)) return 'test';
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot + 1) : '';
  if (IMAGE.has(ext)) return 'image';
  if (CONFIG.has(ext) || lower === 'dockerfile' || lower === 'makefile') return 'config';
  if (CODE.has(ext)) return 'code';
  if (TEXT.has(ext) || /^(license|licence|readme|changelog|notice|authors)$/.test(lower)) return 'text';
  return 'other';
}

const FILE_ICON = { code: CodeFileIcon, test: FlaskIcon, config: BracesIcon, image: ImageIcon, text: FileIcon, lock: LockIcon, other: BlankFileIcon };

function EntryIcon({ row }: { row: EntryRow }) {
  if (row.folder) return row.expanded ? <FolderOpenIcon className="ft-icon folder" /> : <FolderIcon className="ft-icon folder" />;
  const kind = fileKind(row.name);
  const Drawn = FILE_ICON[kind];
  return <Drawn className={`ft-icon ${kind}`} />;
}

/** How a git mark is colored. */
const MARK_TONE: Record<string, string> = { M: 'mod', T: 'mod', A: 'add', U: 'add', D: 'del', '!': 'del', R: 'ren', C: 'ren' };
const MARK_SAYS: Record<string, string> = { M: 'Modified', T: 'Type changed', A: 'Added', U: 'Untracked', D: 'Deleted', '!': 'Conflict', R: 'Renamed', C: 'Copied' };

/** How many entries an open folder shows. */
function itemCount(rows: Row[], at: number): number {
  const row = rows[at];
  if (!row || row.kind !== 'entry' || !row.expanded) return -1;
  let n = 0;
  for (let i = at + 1; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.depth <= row.depth) break;
    if (r.depth === row.depth + 1 && r.kind === 'entry') n++;
  }
  return n;
}

function PreviewBody({ row, preview }: { row: EntryRow; preview: Preview | null }) {
  const p = preview?.path === row.path ? preview : null;
  const lines = p?.lines;
  // One block of numbers and one of text: quick to draw, even for long files.
  const numbers = useMemo(() => (lines ? lines.map((_, i) => i + 1).join('\n') : ''), [lines]);
  const text = useMemo(() => (lines ? lines.map(shownLine).join('\n') : ''), [lines]);
  if (row.folder) return <div className="pane-note">{row.expanded ? 'Enter or ← closes the folder.' : 'Enter or → opens the folder.'}</div>;
  if (!p || (p.loading && !p.lines)) return <div className="pane-note">Loading…</div>;
  if (p.error) return <div className="pane-note error">{p.error}</div>;
  if (p.binary) return <div className="pane-note">Not a text file.</div>;
  if (!lines) return null;
  return (
    <div className="code-view">
      <pre className="gutter" aria-hidden="true">
        {numbers}
      </pre>
      <pre className="code-text">{text}</pre>
    </div>
  );
}

// ---------- A name being typed ----------

interface NameInputProps {
  initial: string;
  folder: boolean;
  sep: Sep;
  label: string;
  /** Answers true once it is done; false leaves the field open. */
  onCommit: (name: string) => Promise<boolean>;
  onCancel: () => void;
}

function NameInput({ initial, folder, sep, label, onCommit, onCancel }: NameInputProps) {
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initial);
  const settled = useRef(false);
  const busy = useRef(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    // All but the extension, ready to be typed over.
    el.setSelectionRange(0, stemLength(initial, folder));
  }, [initial, folder]);
  const problem = value !== initial && value.trim() ? nameProblem(value, sep) : undefined;
  const submit = async (leaving: boolean) => {
    if (settled.current || busy.current) return;
    if (!value.trim() || value === initial || problem) {
      // Leaving a name that cannot be used, or nothing new, changes nothing.
      if (leaving || !problem) {
        settled.current = true;
        onCancel();
      }
      return;
    }
    busy.current = true;
    const ok = await onCommit(value);
    busy.current = false;
    if (ok || leaving) {
      settled.current = true;
      if (!ok) onCancel();
    } else ref.current?.focus();
  };
  return (
    <span className="ft-edit">
      <input
        ref={ref}
        className={`ft-input${problem ? ' bad' : ''}`}
        value={value}
        spellCheck={false}
        autoComplete="off"
        aria-label={label}
        aria-invalid={problem ? true : undefined}
        onChange={(e) => setValue(e.target.value)}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            void submit(false);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            settled.current = true;
            onCancel();
          }
        }}
        onBlur={() => void submit(true)}
      />
      {problem ? (
        <span className="ft-problem" role="alert">
          {problem}
        </span>
      ) : null}
    </span>
  );
}

// ---------- The menu ----------

/** `edits`: it opens a name field, which takes the keys. */
type MenuItem = { label: ReactNode; icon: ReactNode; keys?: string; disabled?: boolean; danger?: boolean; edits?: boolean; run: () => void } | 'line';

/** `onClose(refocus)`: the tree takes the keys back, unless what was picked took them. */
function FileMenu({ x, y, title, items, onClose }: { x: number; y: number; title: string; items: MenuItem[]; onClose: (refocus: boolean) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState({ left: x, top: y });
  // Kept inside the window.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setAt({ left: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)), top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) });
    el.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, [x, y]);
  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose(true);
      }
    };
    const gone = () => onClose(false);
    window.addEventListener('mousedown', away, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('blur', gone);
    window.addEventListener('resize', gone);
    return () => {
      window.removeEventListener('mousedown', away, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', gone);
      window.removeEventListener('resize', gone);
    };
  }, [onClose]);
  // Lines only between groups that are there.
  const shown = items.filter((it, i) => it !== 'line' || (i > 0 && items[i - 1] !== 'line' && i < items.length - 1));
  return (
    <div
      ref={ref}
      className="pane-menu file-menu"
      role="menu"
      aria-label={title}
      style={at}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        const buttons = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
        const now = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[(now + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
      }}
    >
      <div className="menu-label menu-title">{title}</div>
      {shown.map((it, i) =>
        it === 'line' ? (
          <hr key={i} />
        ) : (
          <button
            key={i}
            type="button"
            role="menuitem"
            className={it.danger ? 'danger' : undefined}
            disabled={it.disabled}
            onClick={() => {
              onClose(!it.edits);
              it.run();
            }}
          >
            {it.icon}
            <span className="menu-text">{it.label}</span>
            {it.keys ? <span className="menu-keys">{it.keys}</span> : null}
          </button>
        ),
      )}
    </div>
  );
}

type Edit = { kind: 'rename'; path: string } | { kind: 'new'; make: MakeKind; folder: string };

export function FilesPane({ state, preview, marks, onAct, onSelect, onToggle, onClose, onNotice }: Props) {
  const treeRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const rows = state.rows;
  const at = rows.findIndex((r) => r.kind === 'entry' && r.path === state.selected);
  const row = at >= 0 ? (rows[at] as EntryRow) : undefined;
  const [edit, setEdit] = useState<Edit | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; path: string | null } | null>(null);
  const [drag, setDrag] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<string | null>(null);
  const local = !state.machine;
  const sep = state.sep;

  useEffect(() => {
    treeRef.current?.focus();
    setEdit(null);
    setMenu(null);
  }, [state.id]);

  // Keep the selection in view.
  useEffect(() => {
    treeRef.current?.querySelector('.row.selected')?.scrollIntoView({ block: 'nearest' });
  }, [state.selected, state.id]);

  // A new file starts at its top.
  const shownPath = preview?.path;
  useEffect(() => {
    if (previewRef.current) previewRef.current.scrollTop = 0;
  }, [shownPath]);

  const entryAt = useCallback((path: string) => rows.find((r): r is EntryRow => r.kind === 'entry' && r.path === path), [rows]);
  const nameOf = (path: string) => entryAt(path)?.name ?? path;
  /** Where something made or pasted for `path` goes: into a folder, or beside a file. */
  const folderFor = (path: string | null): string => {
    if (!path) return state.root;
    if (entryAt(path)?.folder) return path;
    return parentPath(path, sep) ?? state.root;
  };
  const folderName = (folder: string) => (folder === state.root ? safeText(state.label) : safeText(nameOf(folder)));

  const focusTree = () => requestAnimationFrame(() => treeRef.current?.focus());
  const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
    try {
      await fn();
      return true;
    } catch (err) {
      onNotice((err as Error).message, 'error');
      return false;
    }
  };

  const startNew = (make: MakeKind, folder: string) => {
    const r = entryAt(folder);
    if (r && !r.expanded) onToggle(folder);
    setEdit({ kind: 'new', make, folder });
  };
  const trash = (path: string) =>
    void run(async () => {
      const name = nameOf(path);
      await api.files.trash(path);
      onNotice(`Moved “${safeText(name)}” to the Trash. ${SHORTCUT.undo} puts it back.`, 'ok');
    }).then(focusTree);
  const undo = () =>
    void run(async () => {
      const said = await api.files.undo();
      onNotice(said ? safeText(said) : 'Nothing to take back.', said ? 'ok' : 'info');
    }).then(focusTree);
  const paste = (folder: string) => {
    if (!state.kept) return onNotice('Copy a file or a folder first.', 'info');
    void run(() => api.files.paste(folder)).then(focusTree);
  };
  const copyPath = (path: string, relative: boolean) => {
    api.copy(relative ? relativePath(state.root, path, sep) || '.' : path);
    onNotice(relative ? 'Copied the relative path.' : 'Copied the path.', 'ok');
  };
  const addFiles = (folder: string) =>
    void run(async () => {
      const n = await api.files.addFiles(folder);
      if (n) onNotice(`Added ${n} ${n === 1 ? 'file' : 'files'}.`, 'ok');
    }).then(focusTree);
  const marked = marks?.paths;
  /** Whether git keeps `path`: its changes can be opened. */
  const inRepo = (path: string) => !!marks?.repos.some((r) => path === r || isInside(path, r, sep));
  const openChanges = (path: string) => {
    onSelect(path);
    onAct('switch');
  };

  const canDrop = (from: string, to: string) => to !== from && parentPath(from, sep) !== to && !isInside(to, from, sep);

  const menuItems = (path: string | null): MenuItem[] => {
    const r = path ? entryAt(path) : undefined;
    const target = path ?? state.root;
    const folder = folderFor(path);
    const file = r && !r.folder;
    return [
      ...(inRepo(target) ? [{ label: 'Open changes', icon: <ChangesIcon size={15} />, run: () => openChanges(target) }] : []),
      ...(local && file ? [{ label: 'Open with default app', icon: <ExternalIcon size={15} />, run: () => void run(() => api.files.openDefault(target)) }] : []),
      ...(local && r ? [{ label: REVEAL, icon: <RevealIcon size={15} />, run: () => void run(() => api.files.reveal(target)) }] : []),
      'line',
      { label: 'New file…', icon: <NewFileIcon size={15} />, keys: SHORTCUT.newFile, edits: true, run: () => startNew('file', folder) },
      { label: 'New folder…', icon: <NewFolderIcon size={15} />, keys: SHORTCUT.newFolder, edits: true, run: () => startNew('folder', folder) },
      'line',
      ...(r
        ? ([
            { label: 'Rename…', icon: <PencilIcon size={15} />, keys: SHORTCUT.rename, edits: true, run: () => setEdit({ kind: 'rename', path: r.path }) },
            { label: 'Duplicate', icon: <DuplicateIcon size={15} />, run: () => void run(() => api.files.duplicate(r.path)).then(focusTree) },
            'line',
            { label: 'Copy', icon: <CopyIcon size={15} />, keys: SHORTCUT.copy, run: () => void run(() => api.files.keep(r.path)) },
          ] satisfies MenuItem[])
        : []),
      {
        label: state.kept ? `Paste in “${folderName(folder)}”` : 'Paste',
        icon: <PasteIcon size={15} />,
        keys: SHORTCUT.paste,
        disabled: !state.kept,
        run: () => paste(folder),
      },
      { label: 'Add files…', icon: <DropIcon size={15} />, run: () => addFiles(folder) },
      'line',
      { label: 'Copy path', icon: <LinkIcon size={15} />, keys: SHORTCUT.copyPath, run: () => copyPath(target, false) },
      { label: 'Copy relative path', icon: <LinkIcon size={15} />, keys: SHORTCUT.copyRelative, run: () => copyPath(target, true) },
      ...(r ? (['line', { label: 'Move to Trash', icon: <TrashIcon size={15} />, keys: SHORTCUT.trash, danger: true, run: () => trash(r.path) }] satisfies MenuItem[]) : []),
    ];
  };

  const openMenuAtRow = (path: string | null) => {
    const el = path ? treeRef.current?.querySelector<HTMLElement>(`.row[data-path="${CSS.escape(path)}"]`) : treeRef.current;
    const r = el?.getBoundingClientRect();
    if (r) setMenu({ x: r.left + 24, y: path ? r.bottom : r.top + 8, path });
  };

  const facts: string[] = [];
  const p = row && preview?.path === row.path ? preview : null;
  if (p?.size !== undefined) facts.push(formatSize(p.size));
  if (p?.partial !== undefined) facts.push(`first ${formatSize(p.partial)} shown`);
  if (p?.lines) facts.push(`${p.lines.length} ${p.lines.length === 1 ? 'line' : 'lines'}`);
  const items = itemCount(rows, at);
  if (items >= 0) facts.push(`${items} ${items === 1 ? 'item' : 'items'}`);
  if (row && marked?.[row.path] && marked[row.path] !== FOLDER_MARK) facts.push(MARK_SAYS[marked[row.path]!] ?? 'Changed');

  const newRow = (folder: string, depth: number) =>
    edit?.kind === 'new' && edit.folder === folder ? (
      <div key="new-entry" className="row ft-row editing" style={{ paddingLeft: 10 + depth * 14 }}>
        <span className="twisty" />
        {edit.make === 'folder' ? <FolderIcon className="ft-icon folder" /> : <BlankFileIcon className="ft-icon other" />}
        <NameInput
          initial=""
          folder={edit.make === 'folder'}
          sep={sep}
          label={edit.make === 'folder' ? 'Name of the new folder' : 'Name of the new file'}
          onCommit={async (name) => {
            const ok = await run(() => api.files.make(edit.make, edit.folder, name));
            if (ok) {
              setEdit(null);
              focusTree();
            }
            return ok;
          }}
          onCancel={() => {
            setEdit(null);
            focusTree();
          }}
        />
      </div>
    ) : null;

  const dragProps = (target: string) => ({
    onDragOver: (e: DragEvent) => {
      if (!drag) return;
      // A row answers for itself: what is dropped on it goes to its folder, or nowhere.
      e.stopPropagation();
      if (!canDrop(drag, target)) return setDropAt(null);
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      setDropAt(target);
    },
    onDrop: (e: DragEvent) => {
      if (!drag) return;
      e.preventDefault();
      e.stopPropagation();
      const from = drag;
      setDrag(null);
      setDropAt(null);
      if (from && canDrop(from, target)) void run(() => api.files.move(from, target)).then(focusTree);
    },
  });

  return (
    <main className="view files">
      <Bar>
        <div className="crumbs ch-crumbs">
          <h1 className="ch-heading">Files</h1>
          <span className="sub" title={safeText(state.root)}>
            {safeText(state.label)}
            {state.machine ? ` · on ${state.machine}` : ''}
          </span>
        </div>
        <div className="bar-right keep">
          {!state.watching ? <span className="status warn">Not watching for changes</span> : null}
          <button type="button" className="icon-btn" onClick={() => startNew('file', folderFor(row?.path ?? null))} title={`New file (${SHORTCUT.newFile})`} aria-label="New file">
            <NewFileIcon size={15} />
          </button>
          <button type="button" className="icon-btn" onClick={() => startNew('folder', folderFor(row?.path ?? null))} title={`New folder (${SHORTCUT.newFolder})`} aria-label="New folder">
            <NewFolderIcon size={15} />
          </button>
          <button type="button" className="icon-btn" onClick={undo} title={`Take back the last change (${SHORTCUT.undo})`} aria-label="Undo">
            <UndoIcon size={15} />
          </button>
          <span className="bar-sep" />
          <button type="button" className="icon-btn" onClick={() => onAct('parent')} disabled={!state.parent} title="Up a folder (Backspace)" aria-label="Up a folder">
            <UpIcon size={15} />
          </button>
          <button type="button" className="icon-btn" onClick={() => onAct('refresh')} title="Read again (R)" aria-label="Refresh">
            <RefreshIcon size={15} />
          </button>
          <button type="button" className="icon-btn" onClick={() => onAct('switch')} title="What changed since the last commit (D)" aria-label="Changes">
            <ChangesIcon size={15} />
          </button>
          <button type="button" className="icon-btn" onClick={onClose} title="Close (Esc)" aria-label="Close">
            <CloseIcon size={15} />
          </button>
        </div>
      </Bar>
      <div className="ft-frame">
        <div className="ft-card">
          <div
            className={`ft-tree${dropAt === state.root ? ' drop-root' : ''}`}
            ref={treeRef}
            tabIndex={0}
            role="tree"
            aria-label="Files"
            {...dragProps(state.root)}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropAt(null);
            }}
            onContextMenu={(e) => {
              if ((e.target as HTMLElement).closest('.row, .ft-edit')) return;
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY, path: null });
            }}
            onKeyDown={(e) => {
              const mod = MAC ? e.metaKey : e.ctrlKey;
              const sel = row?.path ?? null;
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
                return;
              }
              if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
                e.preventDefault();
                openMenuAtRow(sel);
                return;
              }
              if (mod && e.altKey && (e.code === 'KeyN' || e.code === 'KeyC')) {
                e.preventDefault();
                if (e.code === 'KeyN') startNew(e.shiftKey ? 'folder' : 'file', folderFor(sel));
                else copyPath(sel ?? state.root, e.shiftKey);
                return;
              }
              if (mod && !e.altKey && !e.shiftKey && ['c', 'v', 'z'].includes(e.key.toLowerCase())) {
                e.preventDefault();
                const k = e.key.toLowerCase();
                if (k === 'c' && sel) void run(() => api.files.keep(sel));
                else if (k === 'v') paste(folderFor(sel));
                else if (k === 'z') undo();
                return;
              }
              if (sel && !e.altKey && !e.shiftKey && (e.key === 'F2' || (!MAC && !mod && e.key === 'Delete') || (MAC && e.metaKey && e.key === 'Backspace'))) {
                e.preventDefault();
                if (e.key === 'F2') setEdit({ kind: 'rename', path: sel });
                else trash(sel);
                return;
              }
              if (e.ctrlKey || e.metaKey || e.altKey) return;
              // Shift with the arrows and page keys scrolls the preview.
              if (e.shiftKey && previewRef.current && (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'PageUp' || e.key === 'PageDown')) {
                e.preventDefault();
                const page = previewRef.current.clientHeight - 40;
                previewRef.current.scrollBy({ top: e.key === 'ArrowUp' ? -60 : e.key === 'ArrowDown' ? 60 : e.key === 'PageUp' ? -page : page });
                return;
              }
              const action = KEYS[e.key];
              if (!action) return;
              e.preventDefault();
              onAct(action);
            }}
          >
            {newRow(state.root, 0)}
            {rows.map((r) => {
              if (r.kind === 'note') {
                return (
                  <div key={r.key} className={`row note${r.error ? ' error' : ''}`} style={{ paddingLeft: 10 + r.depth * 14 + 38 }}>
                    {safeText(r.text)}
                  </div>
                );
              }
              const mark = marked?.[r.path];
              const renaming = edit?.kind === 'rename' && edit.path === r.path;
              const target = r.folder ? r.path : (parentPath(r.path, sep) ?? state.root);
              return (
                <Fragment key={r.path}>
                <div
                  data-path={r.path}
                  role="treeitem"
                  aria-selected={r.path === state.selected}
                  aria-expanded={r.folder ? r.expanded : undefined}
                  className={`row ft-row${r.path === state.selected ? ' selected' : ''}${r.folder ? ' folder' : ''}${r.name.startsWith('.') || r.entry.kind === 'link' ? ' dim' : ''}${dropAt === r.path ? ' drop-target' : ''}${drag === r.path ? ' dragging' : ''}${renaming ? ' editing' : ''}`}
                  style={{ paddingLeft: 10 + r.depth * 14 }}
                  title={renaming ? undefined : safeText(r.name)}
                  draggable={!edit}
                  onClick={() => (r.folder || r.entry.kind === 'link' ? onToggle(r.path) : onSelect(r.path))}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onSelect(r.path);
                    setMenu({ x: e.clientX, y: e.clientY, path: r.path });
                  }}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(FILE_DRAG, r.path);
                    e.dataTransfer.setData('text/plain', r.path);
                    e.dataTransfer.effectAllowed = 'copyMove';
                    setDrag(r.path);
                  }}
                  onDragEnd={() => {
                    setDrag(null);
                    setDropAt(null);
                  }}
                  {...dragProps(target)}
                >
                  <span className="twisty">{r.folder ? <ChevronRightIcon size={12} className={r.expanded ? 'open' : undefined} /> : null}</span>
                  <EntryIcon row={r} />
                  {renaming ? (
                    <NameInput
                      initial={r.name}
                      folder={r.folder}
                      sep={sep}
                      label={`New name for ${safeText(r.name)}`}
                      onCommit={async (name) => {
                        const ok = await run(() => api.files.rename(r.path, name));
                        if (ok) {
                          setEdit(null);
                          focusTree();
                        }
                        return ok;
                      }}
                      onCancel={() => {
                        setEdit(null);
                        focusTree();
                      }}
                    />
                  ) : (
                    <span className="name">{safeText(r.name)}</span>
                  )}
                  {r.entry.kind === 'link' ? <span className="row-note">link</span> : null}
                  {r.loading ? <span className="row-note">…</span> : null}
                  {mark === FOLDER_MARK ? (
                    <span className="ft-dot" title="Holds changes" />
                  ) : mark ? (
                    <span className={`ft-mark ${MARK_TONE[mark] ?? 'mod'}`} title={MARK_SAYS[mark]}>
                      {mark}
                    </span>
                  ) : null}
                </div>
                {r.folder && r.expanded ? newRow(r.path, r.depth + 1) : null}
                </Fragment>
              );
            })}
          </div>
          <div className="ft-pane">
            {row ? (
              <>
                <div className="pane-head">
                  <span className="pane-path">{safeText(relativePath(state.root, row.path, sep) || row.name)}</span>
                  <span className="pane-facts">{facts.join(' · ')}</span>
                </div>
                <div className="pane-body" ref={previewRef}>
                  <PreviewBody row={row} preview={preview} />
                </div>
              </>
            ) : (
              <div className="pane-note">Nothing selected.</div>
            )}
          </div>
        </div>
      </div>
      {menu ? (
        <FileMenu
          x={menu.x}
          y={menu.y}
          title={menu.path ? safeText(nameOf(menu.path)) : safeText(state.label)}
          items={menuItems(menu.path)}
          onClose={(refocus) => {
            setMenu(null);
            // At once, so a key pressed right after the menu closes reaches the tree.
            if (refocus) treeRef.current?.focus();
          }}
        />
      ) : null}
    </main>
  );
}
