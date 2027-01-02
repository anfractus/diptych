// The terminals of a space on screen, in panes: the room split side by side
// or one above the other, as often as wanted, with one terminal in each pane,
// drawn by xterm.js. Programs run in diptych-core; this shows their screens,
// sends key presses and follows each pane's size. Each pane says at its top what
// it shows, where, and how it is doing. The tabs above are the space's terminals:
// a click shows one in the pane with the keys, or gives the keys to the pane
// already showing it.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import { activityOf, cleanText, commandText, describeActivity } from '@diptych/client/terminal/activity.js';
import type { Term, TermRef } from '@diptych/client/terminal/link.js';
import { terminalName } from '@diptych/client/terminal/names.js';
import { geometry, leaves, neighbor, resizeSplit, type Direction, type PaneGeometry, type PaneLayout, type PaneRect, type SplitWay } from '@diptych/client/terminal/panes.js';
import { HISTORY_LINES, type FilesKind } from '../shared/api.js';
import { api } from './api.js';
import { useBranch } from './branches.js';
import { ChangesIcon, CheckIcon, ChevronDownIcon, CloseIcon, FolderIcon, PlusIcon, SplitDownIcon, SplitRightIcon, TerminalIcon } from './icons.js';
import { TermMark, TermState, folderText, termKey } from './TerminalList.js';
import type { Theme } from './theme.js';
import { Bar } from './titlebar.js';

type State = 'connecting' | 'running' | 'ended' | 'lost' | 'closed' | 'waiting';

interface PaneStatus {
  state: State;
  exitCode: number | null;
}

interface Props {
  layout: PaneLayout;
  /** A terminal as listed now; undefined until the list has it. */
  infoOf: (ref: TermRef) => Term | undefined;
  /** The terminals of the space, as tabs above the panes, and the space's name. */
  tabs: Term[];
  space: string | undefined;
  /** The home folder of the machine the space is on, when it is known: folders are said from it. */
  home: string | undefined;
  /** A tab was clicked. */
  onOpenTerm: (ref: TermRef) => void;
  onFocusPane: (paneId: string) => void;
  /** A new terminal in the space's folder. */
  onNewTab: () => void;
  /** A new terminal in the space's folder, in a new pane beside or below this one. */
  onSplit: (way: SplitWay, paneId: string) => void;
  /** Takes a pane away; its terminal keeps running. */
  onClosePane: (paneId: string) => void;
  onResizeSplit: (splitId: string, ratio: number) => void;
  onNotice: (text: string, tone: 'info' | 'ok' | 'error') => void;
  /** A terminal was closed from here: its program ended and it is gone. */
  onClosed: (ref: TermRef) => void;
  /** Files or changes in the folder of the terminal with the keys. */
  onOpenFiles: (kind: FilesKind) => void;
  theme: Theme;
}

const DARK = {
  background: '#191919',
  foreground: '#e0e0e0',
  cursor: '#e0e0e0',
  cursorAccent: '#191919',
  selectionBackground: '#2c4a80',
  black: '#262626',
  red: '#f16a6e',
  green: '#3ccf7a',
  yellow: '#f0b429',
  blue: '#5f9bf8',
  magenta: '#c08cf0',
  cyan: '#3cc4d6',
  white: '#d4d4d4',
  brightBlack: '#666666',
  brightRed: '#ff8f92',
  brightGreen: '#6fe09e',
  brightYellow: '#f7cd6b',
  brightBlue: '#8fb8ff',
  brightMagenta: '#d6acf7',
  brightCyan: '#79dceb',
  brightWhite: '#f5f5f5',
};

const LIGHT = {
  background: '#ffffff',
  foreground: '#191919',
  cursor: '#191919',
  cursorAccent: '#ffffff',
  selectionBackground: '#cfe0fd',
  black: '#191919',
  red: '#cf2e36',
  green: '#15803d',
  yellow: '#9a6a00',
  blue: '#1f63d6',
  magenta: '#9a3fc9',
  cyan: '#0b7d8c',
  white: '#737373',
  brightBlack: '#5c5c5c',
  brightRed: '#e5484d',
  brightGreen: '#1f9a4f',
  brightYellow: '#b07d05',
  brightBlue: '#2f7bf6',
  brightMagenta: '#b05bdc',
  brightCyan: '#1597a8',
  brightWhite: '#9a9a9a',
};

/** Colors for the theme; on a light page, faint colors a program picks are darkened enough to read. */
const termColors = (theme: Theme) => (theme === 'dark' ? { theme: DARK, minimumContrastRatio: 1 } : { theme: LIGHT, minimumContrastRatio: 4.5 });

const HIDE_CURSOR = '\x1b[?25l';
/** Room between two panes, and the line that moves it. */
const GAP = 8;
/** A pane is never made narrower or shorter than this by moving a line. */
const MIN_PANE_PX = 120;

const sameRef = (a: TermRef, b: TermRef) => a.id === b.id && a.machine === b.machine;

/** How a pane's terminal is doing, in words: empty while it runs and reports nothing. */
function statusText(state: State, exitCode: number | null, t: Term | undefined): string {
  if (state === 'connecting') return 'Connecting…';
  if (state === 'ended') return exitCode === null ? 'Ended' : `Ended with exit code ${exitCode}`;
  if (state === 'lost') return 'Connection lost';
  if (state === 'closed') return 'Closed';
  if (state === 'waiting') return 'Waiting to run again';
  const activity = t ? activityOf(t) : undefined;
  return activity ? cleanText(describeActivity(activity)) : '';
}

// Each showing of a terminal has a number of its own, in every pane. Numbers
// start from the clock, so they differ from any a page loaded earlier used.
let lastSeq = Date.now();
const nextSeq = () => ++lastSeq;

/** What a key press does to the panes: split one, close one, or give the keys to the next one that way. */
type PaneKey = { split: SplitWay } | { close: true } | { move: Direction };

const ARROWS: Record<string, Direction> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };

/** Ctrl (⌘ on macOS) and Shift with D, S or W; Ctrl (⌘) and Alt with an arrow. */
function paneKey(e: KeyboardEvent): PaneKey | undefined {
  const mod = api.platform === 'darwin' ? e.metaKey : e.ctrlKey;
  if (!mod) return undefined;
  if (e.shiftKey && !e.altKey) {
    if (e.code === 'KeyD') return { split: 'right' };
    if (e.code === 'KeyS') return { split: 'down' };
    if (e.code === 'KeyW') return { close: true };
    return undefined;
  }
  const way = e.altKey && !e.shiftKey ? ARROWS[e.key] : undefined;
  return way ? { move: way } : undefined;
}

const keyName = (letter: string) => (api.platform === 'darwin' ? `⌘⇧${letter}` : `Ctrl+Shift+${letter}`);

/** Where a part of the room is, with room left between it and the parts beside it. */
function edge(start: number, size: number): { start: string; size: string } {
  const before = start > 1e-6 ? GAP / 2 : 0;
  const after = start + size < 1 - 1e-6 ? GAP / 2 : 0;
  return { start: `calc(${start * 100}% + ${before}px)`, size: `calc(${size * 100}% - ${before + after}px)` };
}

function paneStyle(r: PaneRect): CSSProperties {
  const x = edge(r.x, r.w);
  const y = edge(r.y, r.h);
  return { left: x.start, width: x.size, top: y.start, height: y.size };
}

function dividerStyle(s: PaneGeometry['splits'][number]): CSSProperties {
  if (s.dir === 'row') {
    const y = edge(s.rect.y, s.rect.h);
    return { left: `calc(${(s.rect.x + s.rect.w * s.ratio) * 100}% - ${GAP / 2}px)`, width: GAP, top: y.start, height: y.size };
  }
  const x = edge(s.rect.x, s.rect.w);
  return { top: `calc(${(s.rect.y + s.rect.h * s.ratio) * 100}% - ${GAP / 2}px)`, height: GAP, left: x.start, width: x.size };
}

interface PaneProps {
  id: string;
  termRef: TermRef;
  info: Term | undefined;
  focused: boolean;
  /** More than one pane: each can be closed, and the ones without the keys step back. */
  many: boolean;
  home: string | undefined;
  style: CSSProperties;
  theme: Theme;
  onFocus: (id: string) => void;
  onStatus: (id: string, status: PaneStatus) => void;
  onClose: (id: string) => void;
  onMenu: (id: string, x: number, y: number) => void;
  onNotice: (text: string, tone: 'info' | 'ok' | 'error') => void;
}

/** One pane: one terminal on screen, with its own xterm for as long as the pane is there. */
function TermPane({ id, termRef, info, focused, many, home, style, theme, onFocus, onStatus, onClose, onMenu, onNotice }: PaneProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const termRefCurrent = useRef(termRef);
  termRefCurrent.current = termRef;
  const xterm = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  /** The number this pane shows its terminal under now; 0 before the first. */
  const seqRef = useRef(0);
  /** The showing, by its number, already heard that the program ended. */
  const endedSeq = useRef(-1);
  const [state, setState] = useState<State>('connecting');
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [attachTry, setAttachTry] = useState(0);
  const noticeRef = useRef(onNotice);
  noticeRef.current = onNotice;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const onFocusRef = useRef(() => onFocus(id));
  onFocusRef.current = () => onFocus(id);

  // One xterm for as long as the pane is there.
  useEffect(() => {
    const box = boxRef.current!;
    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, "SF Mono", Menlo, "DejaVu Sans Mono", monospace',
      fontSize: 13,
      lineHeight: 1.15,
      scrollback: HISTORY_LINES,
      ...termColors(themeRef.current),
      macOptionIsMeta: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = '11';
    term.open(box);
    // Drawn on the GPU when it can be; the plain renderer otherwise, and in automated checks so the text can be read.
    if (!api.testing) {
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => webgl.dispose());
        term.loadAddon(webgl);
      } catch {
        // the plain renderer stays
      }
    }
    xterm.current = term;
    fitRef.current = fit;
    try {
      fit.fit();
    } catch {
      // not laid out yet
    }

    term.onData((data) => api.terminals.input(seqRef.current, data));
    term.onBinary((data) => api.terminals.input(seqRef.current, data, true));
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      // The keys that split and close panes, and move between them, are the window's: the program never gets them.
      if (paneKey(e)) return false;
      const mac = api.platform === 'darwin';
      const mod = mac ? e.metaKey : e.ctrlKey;
      const key = e.key.toLowerCase();
      // Copy: Ctrl+C copies when text is selected, and interrupts the program otherwise. Ctrl+Shift+C always copies.
      if (mod && key === 'c' && (mac || e.shiftKey || term.hasSelection())) {
        if (term.hasSelection()) {
          api.copy(term.getSelection());
          term.clearSelection();
        }
        return false;
      }
      // Paste: the browser pastes, and the terminal sends it as pasted text.
      if (mod && key === 'v') return false;
      return true;
    });
    const textarea = term.textarea;
    const gotFocus = () => onFocusRef.current();
    textarea?.addEventListener('focus', gotFocus);

    // The program hears the new size a moment after the pane stops changing.
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    term.onResize(({ cols, rows }) => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => api.terminals.resize(seqRef.current, cols, rows), 60);
    });
    let fitTimer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(fitTimer);
      fitTimer = setTimeout(() => {
        if (box.clientWidth > 0 && box.clientHeight > 0) fit.fit();
      }, 30);
    });
    observer.observe(box);

    const off = api.terminals.onEvent((ev) => {
      if (ev.seq !== seqRef.current) return;
      if (ev.kind === 'data') term.write(ev.data);
      else if (ev.kind === 'exit') {
        endedSeq.current = ev.seq;
        // Nothing reads keys any more: no cursor.
        term.write(HIDE_CURSOR);
        setExitCode(ev.exitCode);
        setState('ended');
      } else if (ev.kind === 'lost') setState('lost');
      else setState('closed');
    });

    return () => {
      off();
      textarea?.removeEventListener('focus', gotFocus);
      observer.disconnect();
      clearTimeout(resizeTimer);
      clearTimeout(fitTimer);
      if (seqRef.current) api.terminals.detach(seqRef.current);
      term.dispose();
      xterm.current = null;
      fitRef.current = null;
    };
  }, []);

  useEffect(() => {
    const term = xterm.current;
    if (term) term.options = termColors(theme);
  }, [theme]);

  // Show the terminal asked for: a fresh screen, then what diptych-core sends.
  const key = termKey(termRef);
  useEffect(() => {
    const term = xterm.current;
    const fit = fitRef.current;
    if (!term || !fit) return;
    // What this pane showed before goes; the other panes keep theirs.
    if (seqRef.current) api.terminals.detach(seqRef.current);
    const seq = nextSeq();
    seqRef.current = seq;
    setState('connecting');
    setExitCode(null);
    term.reset();
    try {
      fit.fit();
    } catch {
      // keep the last size
    }
    api.terminals.attach(seq, termRefCurrent.current, term.cols, term.rows).then(
      (r) => {
        if (seq !== seqRef.current) return;
        if (r.state === 'waiting') {
          setState('waiting');
          return;
        }
        if (r.state === 'ended' || endedSeq.current === seq) {
          setState('ended');
          term.write(HIDE_CURSOR);
          if (r.state === 'ended') setExitCode(r.exitCode);
        } else setState('running');
        if (focusedRef.current) term.focus();
      },
      (err: Error) => {
        if (seq !== seqRef.current) return;
        setState('lost');
        noticeRef.current(err.message, 'error');
      },
    );
  }, [key, attachTry]);

  // Given the keys from elsewhere (a tab, a key press, another pane closing): the terminal takes them.
  useEffect(() => {
    if (focused) xterm.current?.focus();
  }, [focused]);

  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  useEffect(() => onStatusRef.current(id, { state, exitCode }), [id, state, exitCode]);

  // Started or stopped waiting elsewhere: show it as it is now.
  const waitingNow = info?.waiting === true;
  useEffect(() => {
    if (state === 'waiting' && info && !waitingNow) setAttachTry((n) => n + 1);
    else if ((state === 'ended' || state === 'lost') && waitingNow) setAttachTry((n) => n + 1);
  }, [info, state, waitingNow]);

  const resume = async (shell: boolean) => {
    try {
      await api.terminals.resume(termRef, shell);
      if (sameRef(termRefCurrent.current, termRef)) setAttachTry((n) => n + 1);
    } catch (err) {
      onNotice((err as Error).message, 'error');
    }
  };

  const t = info;
  const name = t ? cleanText(terminalName(t)) : `Terminal ${termRef.id}`;
  const branch = useBranch(termRef.machine, t?.cwd);
  const where = t?.cwd ? cleanText(folderText(t.cwd, home)) : '';
  const status = statusText(state, exitCode, t);
  return (
    <section
      className={`term-pane${focused ? ' focused' : ''}${many ? ' many' : ''}`}
      style={style}
      data-pane={id}
      aria-label={name}
      onMouseDown={() => onFocus(id)}
      onContextMenu={(e) => {
        e.preventDefault();
        onFocus(id);
        onMenu(id, e.clientX, e.clientY);
      }}
    >
      <div className="term-card">
        <div className="tp-head">
          {t ? <TermMark t={t} /> : <TerminalIcon size={14} className="term-mark" />}
          <span className="tp-name">{name}</span>
          {where ? (
            <span className="tp-where" title={cleanText(t?.cwd ?? '')}>
              {where}
              {branch?.branch ? <span className="tp-branch">{` · ${cleanText(branch.branch)}`}</span> : null}
            </span>
          ) : null}
          <span className="tp-fill" />
          {status ? <span className={`tp-status status state-${state}`}>{status}</span> : null}
          {t ? <TermState t={t} /> : null}
          {many ? (
            <button
              type="button"
              className="tp-close"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => onClose(id)}
              title={`Close pane (${keyName('W')}); the terminal keeps running`}
              aria-label="Close pane"
            >
              <CloseIcon size={12} />
            </button>
          ) : null}
        </div>
        <div className="term-body">
          <div className="term-box" ref={boxRef} data-state={state} />
        </div>
      </div>
      {state === 'waiting' && t ? (
        <div className="waiting">
          <div className="card">
            <div className="eyebrow">↻ Came back after a restart</div>
            <p>It runs nothing until you start it again.</p>
            <code className="command">{t.resume ? cleanText(commandText(t.resume.argv)) : cleanText(commandText(t.argv))}</code>
            {t.resume?.cwd || t.cwd ? <div className="folder">in {cleanText(t.resume?.cwd ?? t.cwd ?? '')}</div> : null}
            <div className="actions">
              <button type="button" className="primary" autoFocus={focused} onClick={() => void resume(false)}>
                Run it again
              </button>
              <button type="button" className="secondary" onClick={() => void resume(true)}>
                Open a shell there instead
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {state === 'lost' ? (
        <div className="banner">
          Lost the connection to this terminal.
          <button type="button" className="secondary" onClick={() => setAttachTry((n) => n + 1)}>
            Connect again
          </button>
        </div>
      ) : null}
      {state === 'closed' ? <div className="banner">This terminal was closed.</div> : null}
    </section>
  );
}

export function TerminalView({ layout, infoOf, tabs, space, home, onOpenTerm, onFocusPane, onNewTab, onSplit, onClosePane, onResizeSplit, onNotice, onClosed, onOpenFiles, theme }: Props) {
  const panes = leaves(layout.root);
  const focus = panes.find((p) => p.id === layout.focus) ?? panes[0]!;
  const termRef = focus.ref;
  const many = panes.length > 1;
  // While a line is dragged, the room is shared as it is dragged; the layout hears where it is let go.
  const [dragging, setDragging] = useState<{ id: string; ratio: number } | null>(null);
  const root = dragging ? resizeSplit(layout, dragging.id, dragging.ratio).root : layout.root;
  const geo = useMemo(() => geometry(root), [root]);
  const areaRef = useRef<HTMLDivElement>(null);
  const [statuses, setStatuses] = useState<Record<string, PaneStatus>>({});
  /** The terminal asked about closing, from its tab. */
  const [confirming, setConfirming] = useState<TermRef | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  /** The list of the space's terminals, open under its button: where its top right corner is. */
  const [listing, setListing] = useState<{ top: number; right: number } | null>(null);
  const latest = useRef({ layout, many, onSplit, onClosePane, onFocusPane, onResizeSplit });
  latest.current = { layout, many, onSplit, onClosePane, onFocusPane, onResizeSplit };

  const focusKey = termKey(termRef);
  useEffect(() => setConfirming(null), [focusKey]);

  // The keys that split and close panes and move between them, wherever the terminal section has the keys.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = paneKey(e);
      if (!k) return;
      const el = document.activeElement;
      if (el instanceof HTMLElement && el !== document.body && !el.closest('.view.terminal')) return;
      e.preventDefault();
      if (e.repeat) return;
      const l = latest.current;
      const at = l.layout.focus;
      setMenu(null);
      if ('split' in k) l.onSplit(k.split, at);
      else if ('close' in k) {
        if (l.many) l.onClosePane(at);
      } else {
        const next = neighbor(l.layout, at, k.move);
        if (next) l.onFocusPane(next);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The pane menu and the list of terminals close on a click elsewhere, Esc, or leaving the window.
  useEffect(() => {
    if (!menu && !listing) return;
    const close = () => {
      setMenu(null);
      setListing(null);
    };
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Element && e.target.closest('.pane-menu, .term-tab-list'))) close();
    };
    // Before the terminal sees it, which keeps the keys it handles to itself: Esc closes the menu and goes no further.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', close);
    };
  }, [menu, listing]);

  /** Moves the line between the two sides of a split with the pointer. */
  const drag = (s: PaneGeometry['splits'][number]) => (e: ReactPointerEvent<HTMLDivElement>) => {
    const area = areaRef.current;
    if (e.button !== 0 || !area) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const box = area.getBoundingClientRect();
    const row = s.dir === 'row';
    const span = row ? s.rect.w * box.width : s.rect.h * box.height;
    const least = Math.min(0.45, Math.max(0.05, MIN_PANE_PX / Math.max(1, span)));
    let ratio = s.ratio;
    let frame = 0;
    document.body.classList.add(row ? 'resizing-row' : 'resizing-column');
    const move = (ev: PointerEvent) => {
      const at = row ? (ev.clientX - box.left) / box.width : (ev.clientY - box.top) / box.height;
      ratio = Math.min(1 - least, Math.max(least, (at - (row ? s.rect.x : s.rect.y)) / (row ? s.rect.w : s.rect.h)));
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        setDragging({ id: s.id, ratio });
      });
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      if (frame) cancelAnimationFrame(frame);
      document.body.classList.remove('resizing-row', 'resizing-column');
      setDragging(null);
      if (ratio !== s.ratio) latest.current.onResizeSplit(s.id, ratio);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };

  const t = infoOf(termRef);
  const name = t ? cleanText(terminalName(t)) : `Terminal ${termRef.id}`;
  const refOf = (x: Term): TermRef => (x.machine ? { machine: x.machine, id: x.id } : { id: x.id });

  const kill = async (ref: TermRef) => {
    setConfirming(null);
    try {
      await api.terminals.kill(ref);
      onClosed(ref);
    } catch (err) {
      onNotice((err as Error).message, 'error');
    }
  };

  const setStatus = (id: string, s: PaneStatus) => setStatuses((cur) => (cur[id]?.state === s.state && cur[id]?.exitCode === s.exitCode ? cur : { ...cur, [id]: s }));
  const closing = confirming ? infoOf(confirming) : undefined;
  const closingName = confirming ? (closing ? cleanText(terminalName(closing)) : `Terminal ${confirming.id}`) : '';
  const closeWarning = closing?.waiting ? 'It will not run again.' : closing?.status === 'running' ? 'Its program will be ended.' : '';
  const onScreen = new Set(panes.map((p) => termKey(p.ref)));
  return (
    <main className="view terminal">
      <Bar>
        <div className="crumbs term-crumbs">
          <div className="term-tabs" role="tablist" aria-label={space ? `Terminals in ${cleanText(space)}` : 'Terminals'}>
            {tabs.map((tab) => {
              const key = termKey(tab);
              const on = key === focusKey;
              const shown = !on && onScreen.has(key);
              const tabName = cleanText(terminalName(tab));
              return (
                <div key={key} className={`term-tab${on ? ' active' : ''}${shown ? ' shown' : ''}`} data-term={key}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={on}
                    className="term-tab-main"
                    title={`${tab.cwd ? `${tabName} · ${cleanText(tab.cwd)}` : tabName}${shown ? ' · in another pane' : ''}`}
                    onClick={() => (on ? undefined : onOpenTerm(refOf(tab)))}
                  >
                    <TermMark t={tab} />
                    {on ? <h1 className="term-tab-name">{tabName}</h1> : <span className="term-tab-name">{tabName}</span>}
                    <TermState t={tab} />
                  </button>
                  <button type="button" className="term-tab-close" onClick={() => setConfirming(refOf(tab))} title="Close terminal" aria-label={`Close ${tabName}`}>
                    <CloseIcon size={12} />
                  </button>
                </div>
              );
            })}
            {tabs.length === 0 ? (
              <div className="term-tab active">
                <span className="term-tab-main">
                  {t ? <TermMark t={t} /> : <TerminalIcon size={14} className="term-mark" />}
                  <h1 className="term-tab-name">{name}</h1>
                </span>
              </div>
            ) : null}
          </div>
          <button type="button" className="term-tab-new" onClick={onNewTab} title="New terminal in this space" aria-label="New terminal in this space">
            <PlusIcon size={14} />
          </button>
          <div className="term-tab-list">
            <button
              type="button"
              className="term-tab-more"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setListing(listing ? null : { top: r.bottom + 6, right: Math.max(4, window.innerWidth - r.right) });
              }}
              title="All terminals in this space"
              aria-label="All terminals in this space"
              aria-expanded={Boolean(listing)}
            >
              <ChevronDownIcon size={14} />
            </button>
            {listing ? (
              <div className="pane-menu tab-menu" role="menu" aria-label="Terminals in this space" style={listing}>
                {(tabs.length ? tabs : t ? [t] : []).map((tab) => {
                  const on = termKey(tab) === focusKey;
                  return (
                    <button
                      key={termKey(tab)}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setListing(null);
                        if (!on) onOpenTerm(refOf(tab));
                      }}
                    >
                      <TermMark t={tab} />
                      <span className="menu-text">{cleanText(terminalName(tab))}</span>
                      <TermState t={tab} />
                      {on ? <CheckIcon size={13} className="menu-end" /> : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>
        <div className="bar-right">
          {confirming ? (
            <span className="confirm">
              Close “{closingName}”?{closeWarning ? ` ${closeWarning}` : ''}
              <button type="button" className="danger" onClick={() => void kill(confirming)}>
                Close
              </button>
              <button type="button" className="secondary" onClick={() => setConfirming(null)}>
                Keep
              </button>
            </span>
          ) : (
            <div className="split-btns">
              <button type="button" className="icon-btn" onClick={() => onSplit('right', focus.id)} title={`Split right (${keyName('D')})`} aria-label="Split right">
                <SplitRightIcon size={15} />
              </button>
              <button type="button" className="icon-btn" onClick={() => onSplit('down', focus.id)} title={`Split down (${keyName('S')})`} aria-label="Split down">
                <SplitDownIcon size={15} />
              </button>
              {t?.cwd ? (
                <>
                  <span className="bar-sep" aria-hidden="true" />
                  <button type="button" className="icon-btn" onClick={() => onOpenFiles('tree')} title="Files in its folder" aria-label="Files">
                    <FolderIcon size={15} />
                  </button>
                  <button type="button" className="icon-btn" onClick={() => onOpenFiles('changes')} title="What changed in its folder since the last commit" aria-label="Changes">
                    <ChangesIcon size={15} />
                  </button>
                </>
              ) : null}
            </div>
          )}
        </div>
      </Bar>
      <div className="term-area">
        <div className={`panes${many ? ' many' : ''}`} ref={areaRef}>
          {panes.map((p) => (
            <TermPane
              key={p.id}
              id={p.id}
              termRef={p.ref}
              info={infoOf(p.ref)}
              focused={p.id === focus.id}
              many={many}
              home={home}
              style={paneStyle(geo.panes.get(p.id)!)}
              theme={theme}
              onFocus={(id) => {
                if (id !== latest.current.layout.focus) onFocusPane(id);
              }}
              onStatus={setStatus}
              onClose={onClosePane}
              onMenu={(id, x, y) => setMenu({ id, x, y })}
              onNotice={onNotice}
            />
          ))}
          {geo.splits.map((s) => (
            <div
              key={s.id}
              className={`pane-divider ${s.dir}`}
              style={dividerStyle(s)}
              role="separator"
              aria-orientation={s.dir === 'row' ? 'vertical' : 'horizontal'}
              title="Drag to resize; double-click to share the room evenly"
              onPointerDown={drag(s)}
              onDoubleClick={() => onResizeSplit(s.id, 0.5)}
            />
          ))}
        </div>
        {menu ? (
          <div className="pane-menu" role="menu" style={{ left: Math.max(4, Math.min(menu.x, window.innerWidth - 228)), top: Math.max(4, Math.min(menu.y, window.innerHeight - 124)) }}>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                onSplit('right', menu.id);
              }}
            >
              <SplitRightIcon size={14} /> Split right <kbd>{keyName('D')}</kbd>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                onSplit('down', menu.id);
              }}
            >
              <SplitDownIcon size={14} /> Split down <kbd>{keyName('S')}</kbd>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={!many}
              onClick={() => {
                setMenu(null);
                onClosePane(menu.id);
              }}
            >
              <CloseIcon size={14} /> Close pane <kbd>{keyName('W')}</kbd>
            </button>
          </div>
        ) : null}
      </div>
    </main>
  );
}
