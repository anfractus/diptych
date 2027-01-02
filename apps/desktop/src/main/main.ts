// The desktop app's main process: the main window, the settings shown over
// it as a page of their own, and everything that needs Node (the chat
// service, diptych-core). Both pages run sandboxed, without Node, and may
// only send the requests in checks.ts; keys and sign-in are taken only from
// the settings page.
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BrowserWindow,
  Menu,
  Notification,
  app,
  clipboard,
  dialog,
  ipcMain,
  protocol,
  session,
  shell,
  WebContentsView,
  type BrowserWindowConstructorOptions,
  type Rectangle,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import { setServiceMain } from '@diptych/client/service.js';
import { cleanText, describeActivity } from '@diptych/client/terminal/activity.js';
import { terminalName } from '@diptych/client/terminal/names.js';
import type { ProgramStatus } from '@diptych/client/terminal/core.js';
import type { Term, TermRef } from '@diptych/client/terminal/link.js';
import type { ExtensionInfo } from '@diptych/protocol/types.js';
import { TITLEBAR_HEIGHT, type SettingsPageId, type Tone, type WindowTheme } from '../shared/api.js';
import { Accounts } from './accounts.js';
import { alertFor } from './alerts.js';
import { ChatBridge } from './chat.js';
import { FilesHub, startsProgram } from './files.js';
import * as check from './checks.js';
import { APP_ID } from './identity.js';
import { TerminalHub } from './terminals.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// A packaged app carries the chat service in one file beside this one.
const OWN_SERVICE = path.join(here, 'service.js');
if (existsSync(OWN_SERVICE)) setServiceMain(OWN_SERVICE);
/** The window icon on Linux; elsewhere the program's own icon is used. */
const ICON = path.join(here, '..', 'icon.png');
const PAGE_DIR = path.join(here, '..', 'renderer');
const PRELOAD = path.join(here, '..', 'preload', 'preload.cjs');
const SETTINGS_PRELOAD = path.join(here, '..', 'preload', 'settings.cjs');
const SETTINGS_PAGE = 'settings.html';
const SCHEME = 'app';
const ORIGIN = `${SCHEME}://diptych`;
const TESTING = process.env.DIPTYCH_DESKTOP_TEST === '1';

/** While developing, the page can come from Vite's server on this computer, so changes show at once. */
const DEV_URL = (() => {
  const url = process.env.DIPTYCH_DESKTOP_DEV_URL;
  if (app.isPackaged || !url) return undefined;
  const m = /^http:\/\/(?:localhost|127\.0\.0\.1):\d{2,5}\/?$/.exec(url);
  return m ? new URL(url).origin : undefined;
})();

// Nothing in the page may run outside its sandbox, or load from anywhere but the app.
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  // The terminal and React set styles as they draw.
  "style-src 'self' 'unsafe-inline'",
  // Pictures sent with messages are shown from blob: addresses the page makes.
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
app.enableSandbox();
app.setAppUserModelId(APP_ID);

let win: BrowserWindow | null = null;
/**
 * Settings: a page of its own, shown over the main window's page. It is
 * drawn inside the window but stays a separate page with its own way to the
 * main process: the main window's page can neither reach its requests nor
 * draw over it.
 */
let settingsView: WebContentsView | null = null;
let lastAlert = 0;

function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/**
 * Web links open in the browser, never in the app. Automated checks of an
 * unpackaged app keep them instead, so a check can follow a sign-in page
 * without a real browser opening.
 */
const KEEP_LINKS = TESTING && !app.isPackaged;
const keptLinks: string[] = [];
if (KEEP_LINKS) (globalThis as { diptychOpenedLinks?: string[] }).diptychOpenedLinks = keptLinks;
function openExternal(url: unknown): void {
  const link = check.webLink(url);
  if (!link) return;
  if (KEEP_LINKS) keptLinks.push(link);
  else void shell.openExternal(link);
}

const chat = new ChatBridge(
  { client: 'desktop', version: app.getVersion() },
  {
    event: (e) => {
      send('chat:event', e);
      if (e.event === 'extensions.updated' || e.event === 'settings.updated') pushAccounts();
    },
    status: (s) => {
      send('chat:status', s);
      if (s === 'lost') accounts.lost();
    },
    login: (r) => accounts.loginFinished(r),
  },
);

const accounts = new Accounts((method, params) => chat.request(method, params), app.getVersion(), {
  openUrl: openExternal,
  changed: () => pushAccounts(),
  warnings: (list) => {
    for (const w of list) notice(w, 'error');
  },
});

/** The settings hear of changes to keys, sign-in and settings, gathered into one update. */
let pushQueued = false;
function pushAccounts(): void {
  if (pushQueued || !settingsView) return;
  pushQueued = true;
  queueMicrotask(() => {
    pushQueued = false;
    accounts.state().then(
      (state) => {
        if (settingsView) settingsView.webContents.send('settings:changed', state);
      },
      () => undefined,
    );
  });
}

let hub: TerminalHub | null = null;
let files: FilesHub | null = null;

function notice(text: string, tone: Tone): void {
  send('notice', { text, tone });
}

/** A program in a terminal needs the user: say so in the window, and outside it when the window is not in front. */
function onActivity(t: Term, status: ProgramStatus, shown: boolean): void {
  const name = cleanText(terminalName(t));
  const where = t.machine ? ` on ${t.machine}` : '';
  const what = describeActivity(status);
  // A minimized window is never in front, whatever focus it last had: minimized from code while
  // another program was in front, Windows still calls it focused.
  const focused = Boolean(win && !win.isDestroyed() && win.isFocused() && !win.isMinimized());
  const now = Date.now();
  const tell = alertFor({ shown, focused, supported: Notification.isSupported(), lastAlert, now });
  if (tell.notice) send('notice', { text: `"${name}"${where}: ${what}`, tone: status.state === 'done' ? 'ok' : status.state === 'error' ? 'error' : 'info' });
  if (!tell.notification) return;
  lastAlert = now;
  const n = new Notification({ title: `${name}${where}`, body: what, silent: false });
  const ref: TermRef = t.machine ? { machine: t.machine, id: t.id } : { id: t.id };
  n.on('click', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    send('term:show', ref);
  });
  n.show();
}

/**
 * The canvas and its ink in each theme, as styles.css has them, and the
 * canvas under the page's dimming while the settings are open: the window's
 * buttons dim with it, their symbols do not.
 */
// `color` is the canvas, behind the page before it draws; the window's buttons sit over the
// main panel, so theirs is the panel's, darkened like the page while the settings are open.
const WINDOW_COLORS: Record<WindowTheme, { color: string; buttons: string; dimmed: string; symbolColor: string }> = {
  light: { color: '#fafafa', buttons: '#ffffff', dimmed: '#a6a6a6', symbolColor: '#383838' },
  dark: { color: '#1f1f1f', buttons: '#191919', dimmed: '#0d0d0d', symbolColor: '#c2c2c2' },
};

/** Whether the main page has dimmed itself under something of its own, as the search. */
let pageDimmed = false;

/** The system's window buttons, drawn in the page's colors. */
function buttons(theme: WindowTheme): { color: string; symbolColor: string; height: number } {
  const c = WINDOW_COLORS[theme];
  return { color: settingsView || pageDimmed ? c.dimmed : c.buttons, symbolColor: c.symbolColor, height: TITLEBAR_HEIGHT };
}

/** The theme the last page asked for; a new window starts in it. */
let windowTheme: WindowTheme = 'dark';

/**
 * The page draws the whole window, its top row too: the system's window
 * buttons sit over the row's right end, or its left on macOS.
 */
function frame(): BrowserWindowConstructorOptions {
  const colors = WINDOW_COLORS[windowTheme];
  const icon = process.platform === 'linux' && existsSync(ICON) ? { icon: ICON } : {};
  if (process.platform === 'darwin') return { backgroundColor: colors.color, titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 16 } };
  return { ...icon, backgroundColor: colors.color, titleBarStyle: 'hidden', titleBarOverlay: buttons(windowTheme) };
}

/** Draws a window's buttons and background in the page's theme. */
function paintFrame(w: BrowserWindow | null, theme: WindowTheme): void {
  windowTheme = theme;
  if (!w || w.isDestroyed()) return;
  w.setBackgroundColor(WINDOW_COLORS[theme].color);
  if (process.platform !== 'darwin') w.setTitleBarOverlay(buttons(theme));
}

type Sender = IpcMainInvokeEvent | IpcMainEvent;

/** Whether a request comes from `page` of the app, shown in `w`, in its main frame. */
function fromPage(e: Sender, w: BrowserWindow | null, page: string): boolean {
  const frame = e.senderFrame;
  if (!frame || frame !== e.sender.mainFrame || !w || w.isDestroyed() || e.sender !== w.webContents) return false;
  return frame.url.startsWith(`${ORIGIN}/${page}`) || (DEV_URL !== undefined && frame.url.startsWith(`${DEV_URL}/${page}`));
}

/** Requests come only from the app's own page, in its main frame. */
function trusted(e: Sender): boolean {
  return fromPage(e, win, '');
}

/** Keys and sign-in are taken only from the settings page, in its own view. */
function fromSettings(e: Sender): boolean {
  const frame = e.senderFrame;
  if (!settingsView || !frame || e.sender !== settingsView.webContents || frame !== e.sender.mainFrame) return false;
  return frame.url.startsWith(`${ORIGIN}/${SETTINGS_PAGE}`) || (DEV_URL !== undefined && frame.url.startsWith(`${DEV_URL}/${SETTINGS_PAGE}`));
}

/** A request that wants an answer. Errors go back as text; the window shows them. */
function handle(channel: string, fn: (...args: unknown[]) => unknown, allowed: (e: Sender) => boolean = trusted): void {
  ipcMain.handle(channel, async (e, ...args: unknown[]) => {
    if (!allowed(e)) return { ok: false, message: 'Not allowed.' };
    try {
      return { ok: true, value: await fn(...args) };
    } catch (err) {
      return { ok: false, message: (err as Error).message || 'Something went wrong.' };
    }
  });
}

/** A request that wants no answer. */
function listen(channel: string, fn: (...args: unknown[]) => void, allowed: (e: Sender) => boolean = trusted): void {
  ipcMain.on(channel, (e, ...args: unknown[]) => {
    if (!allowed(e)) return;
    try {
      fn(...args);
    } catch {
      // A bad request is dropped.
    }
  });
}

/**
 * Installs diptych-core from its latest release. Automated checks of an
 * unpackaged app may name another release folder (on this computer).
 */
const CORE_RELEASE = TESTING && !app.isPackaged ? process.env.DIPTYCH_CORE_LATEST || undefined : undefined;
const PROGRESS_MS = 100;
function installCore(): Promise<string> {
  let last = 0;
  return terminals().install({
    from: CORE_RELEASE,
    onProgress: (p) => {
      const done = p.total !== undefined && p.received >= p.total;
      if (!done && Date.now() - last < PROGRESS_MS) return;
      last = Date.now();
      send('term:install', p);
    },
  });
}

function terminals(): TerminalHub {
  hub ??= new TerminalHub({
    list: (groups) => send('term:list', groups),
    term: (event) => send('term:event', event),
    notice,
    activity: onActivity,
  });
  return hub;
}

function fileViews(): FilesHub {
  files ??= new FilesHub((machine) => terminals().link(machine), (state) => send('files:state', state));
  return files;
}

function registerRequests(): void {
  handle('chat:call', (method, params) => chat.call(method, params));

  handle('term:missing', () => terminals().missing());
  handle('term:install-core', () => installCore());
  handle('term:list', () => terminals().groups());
  listen('term:refresh', () => terminals().refresh());
  handle('term:create', (machine, cols, rows, folder) => terminals().create(check.machine(machine), check.size(cols, rows), check.optionalPath(folder)));
  handle('term:pick-folder', (cols, rows) => pickTerminalFolder(check.size(cols, rows)));
  handle('term:branches', (machine, folders) => terminals().branches(check.machine(machine), check.folders(folders)));
  handle('term:attach', (seq, ref, cols, rows) => terminals().attach(check.seq(seq), check.termRef(ref), check.size(cols, rows)));
  listen('term:input', (seq, data, binary) => terminals().input(check.seq(seq), check.text(data), binary === true));
  listen('term:resize', (seq, cols, rows) => terminals().resize(check.seq(seq), check.size(cols, rows)));
  listen('term:detach', (seq) => terminals().detach(seq === undefined || seq === null ? undefined : check.seq(seq)));
  handle('term:kill', (ref) => terminals().kill(check.termRef(ref)));
  handle('term:resume', (ref, shell) => terminals().resume(check.termRef(ref), shell === true));

  handle('files:open', (kind, machine, where, select) => fileViews().open(check.filesKind(kind), check.machine(machine), check.optionalPath(where), check.optionalPath(select)));
  handle('files:select', (path) => fileViews().select(check.filePath(path)));
  handle('files:toggle', (path) => fileViews().toggle(check.filePath(path)));
  handle('files:act', (action) => fileViews().act(check.filesAction(action)));
  handle('files:stage', (shown) => fileViews().stage(check.changes(shown)));
  handle('files:stage-hunk', (key, version, hunk) => fileViews().stageHunk(check.changeKey(key), check.seq(version), check.seq(hunk)));
  handle('files:commit', (message, staged) => fileViews().commit(check.commitMessage(message), check.changes(staged)));
  handle('files:make', (kind, folder, name) => fileViews().make(check.makeKind(kind), check.filePath(folder), check.fileName(name)));
  handle('files:rename', (where, name) => fileViews().rename(check.filePath(where), check.fileName(name)));
  handle('files:move', (where, folder) => fileViews().move(check.filePath(where), check.filePath(folder)));
  handle('files:duplicate', (where) => fileViews().duplicate(check.filePath(where)));
  handle('files:keep', (where) => fileViews().keep(check.filePath(where)));
  handle('files:paste', (folder) => fileViews().paste(check.filePath(folder)));
  handle('files:trash', (where) => fileViews().trash(check.filePath(where)));
  handle('files:undo', () => fileViews().undo());
  handle('files:reveal', (where) => shell.showItemInFolder(fileViews().localEntry(check.filePath(where)).path));
  handle('files:open-default', (where) => openWithSystem(check.filePath(where)));
  handle('files:add', (folder) => addFiles(check.filePath(folder)));
  listen('files:close', () => files?.close());

  listen('open-link', (url) => openExternal(url));
  listen('copy', (value) => clipboard.writeText(check.text(value)));
  listen('settings:open', (page) => openSettings(page === undefined ? undefined : check.settingsPage(page)));
  handle('extensions:add-folder', () => addExtensionFolder());
  listen('window:theme', (theme) => paintFrame(win, check.windowTheme(theme)));
  listen('window:dim', (dimmed) => {
    pageDimmed = check.flag(dimmed);
    paintButtons();
  });

  // The settings page, and nothing else.
  handle('settings:state', () => accounts.state(), fromSettings);
  handle('settings:key', (extension, key) => accounts.setKey(check.extensionId(extension), check.apiKey(key)), fromSettings);
  handle('settings:sign-in', (extension, options) => accounts.signIn(check.extensionId(extension), check.signInOptions(options)), fromSettings);
  handle('settings:cancel-sign-in', () => accounts.cancelSignIn(), fromSettings);
  handle('settings:sign-out', (extension, account) => accounts.signOut(check.extensionId(extension), account === undefined ? undefined : check.accountId(account)), fromSettings);
  handle('settings:use-account', (extension, account) => accounts.useAccount(check.extensionId(extension), check.accountId(account)), fromSettings);
  handle('settings:save', (patch) => accounts.save(check.preferencesPatch(patch)), fromSettings);
  handle('settings:usage', () => accounts.usage(), fromSettings);
  listen('settings:open-link', (url) => openExternal(url), fromSettings);
  listen(
    'settings:show-extensions',
    () => {
      closeSettings();
      send('show-extensions', null);
    },
    fromSettings,
  );
  // Either page may close the settings.
  listen('settings:close', () => closeSettings(), (e) => trusted(e) || fromSettings(e));
}

/** Serves the page's own files, and nothing outside their folder. */
function servePage(): void {
  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.host !== 'diptych') return new Response('Not found', { status: 404 });
    const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const file = path.resolve(PAGE_DIR, `.${rel}`);
    const inside = path.relative(PAGE_DIR, file);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return new Response('Not found', { status: 404 });
    try {
      const body = await fs.readFile(file);
      const type = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
      return new Response(body, { headers: { 'content-type': type, 'content-security-policy': CSP, 'x-content-type-options': 'nosniff' } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

/** The page may not go anywhere else, open windows, or embed other pages; web links open in the browser. */
function guardContents(contents: WebContents): void {
  contents.on('will-navigate', (e, url) => {
    const ok = url.startsWith(`${ORIGIN}/`) || (DEV_URL !== undefined && url.startsWith(`${DEV_URL}/`));
    if (!ok) e.preventDefault();
  });
  contents.on('will-redirect', (e, url) => {
    if (!url.startsWith(`${ORIGIN}/`) && !(DEV_URL && url.startsWith(`${DEV_URL}/`))) e.preventDefault();
  });
  contents.on('will-attach-webview', (e) => e.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
}

/** Developer tools while developing only. */
function devTools(contents: WebContents): void {
  if (app.isPackaged) return;
  contents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') {
      contents.toggleDevTools();
      e.preventDefault();
    }
  });
}

/** How large the settings are at most, and the room kept around them. */
const SETTINGS_SIZE = { width: 1024, height: 820, side: 48, bottom: 44 };
/**
 * Their corners, as styles.css has them: at the top the close button's (8) plus the 9 px between it and
 * the edge, at the bottom the panel's (14) plus the 8 px around it.
 */
const SETTINGS_RADIUS = { top: 17, bottom: 22 };

/** Where the settings sit: below the top row, in the middle of the window. */
function settingsBounds(): Rectangle {
  const [w, h] = win && !win.isDestroyed() ? win.getContentSize() : [0, 0];
  const width = Math.max(0, Math.min(SETTINGS_SIZE.width, w - 2 * SETTINGS_SIZE.side));
  const room = Math.max(0, h - TITLEBAR_HEIGHT - SETTINGS_SIZE.bottom);
  const height = Math.min(SETTINGS_SIZE.height, room);
  return { x: Math.round((w - width) / 2), y: TITLEBAR_HEIGHT + Math.round((room - height) / 2), width, height };
}

/** Dims the window's buttons with the page, when the settings or the page's own dimming cover it, and brings them back after. */
let buttonsDimmed = false;

function paintButtons(): void {
  if (!win || win.isDestroyed() || process.platform === 'darwin') return;
  const dimmed = Boolean(settingsView) || pageDimmed;
  if (buttonsDimmed === dimmed) return;
  buttonsDimmed = dimmed;
  win.setTitleBarOverlay(buttons(windowTheme));
}

/** Tells the main window's page where the settings are, or that they are closed, so it can dim itself. */
function sayWhereSettingsAre(): void {
  if (!win || win.isDestroyed()) return;
  paintButtons();
  win.webContents.send('settings:shown', settingsView ? { ...settingsBounds(), radius: SETTINGS_RADIUS } : null);
}

function placeSettings(): void {
  if (!settingsView) return;
  settingsView.setBounds(settingsBounds());
  sayWhereSettingsAre();
}

/** Keys, sign-in, preferences and usage, over the main window, where they stay until closed. */
function openSettings(page?: SettingsPageId): void {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.focus();
  if (settingsView) {
    if (page) settingsView.webContents.send('settings:page', page);
    settingsView.webContents.focus();
    return;
  }
  const view = new WebContentsView({
    webPreferences: {
      preload: SETTINGS_PRELOAD,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  settingsView = view;
  // See-through: the page draws their corners itself, as they are not the same at the top and bottom.
  view.setBackgroundColor('#00000000');
  win.contentView.addChildView(view);
  placeSettings();
  view.webContents.once('did-finish-load', () => {
    if (settingsView === view) view.webContents.focus();
  });
  // Gone some other way (it crashed, or was closed from outside): the window is the main page's again.
  view.webContents.once('destroyed', () => {
    if (settingsView === view) closeSettings();
  });
  devTools(view.webContents);
  const at = page ? `#${page}` : '';
  void view.webContents.loadURL(DEV_URL ? `${DEV_URL}/${SETTINGS_PAGE}${at}` : `${ORIGIN}/${SETTINGS_PAGE}${at}`);
}

/** A new space: a folder chosen in the system's dialog, and a terminal there. */
async function pickTerminalFolder(size: { cols: number; rows: number }): Promise<TermRef | null> {
  if (!win || win.isDestroyed()) return null;
  const picked = await dialog.showOpenDialog(win, { title: 'Open a space', buttonLabel: 'Open', defaultPath: os.homedir(), properties: ['openDirectory'] });
  const folder = picked.canceled ? undefined : picked.filePaths[0];
  return folder ? terminals().create(undefined, size, folder) : null;
}

/** Opens a file of the tree on this computer in the system's app for it; programs are not started. */
async function openWithSystem(where: string): Promise<void> {
  const entry = fileViews().localEntry(where);
  if (await startsProgram(entry.path)) throw new Error('Diptych opens files, not programs. Show it in the file manager instead.');
  if (await shell.openPath(entry.path)) throw new Error('No app on this computer opens it.');
}

/**
 * Copies files the person picks into a folder of the tree. The paths stay in
 * the main process; the window hears only how many were added.
 */
async function addFiles(folder: string): Promise<number> {
  if (!win || win.isDestroyed()) return 0;
  const picked = await dialog.showOpenDialog(win, { title: 'Add files', buttonLabel: 'Add', defaultPath: os.homedir(), properties: ['openFile', 'multiSelections'] });
  if (picked.canceled || !picked.filePaths.length) return 0;
  return fileViews().addFiles(folder, picked.filePaths);
}

/**
 * Adds an extension from a folder the person picks. The path stays in the main
 * process; the window hears only the extension's name.
 */
async function addExtensionFolder(): Promise<string | null> {
  if (!win || win.isDestroyed()) return null;
  const picked = await dialog.showOpenDialog(win, { title: 'Add an extension from a folder', buttonLabel: 'Add extension', properties: ['openDirectory'] });
  const folder = picked.canceled ? undefined : picked.filePaths[0];
  if (!folder) return null;
  const before = await chat.request('extensions.list', {});
  let after: ExtensionInfo[];
  try {
    after = await chat.request('extensions.addLocal', { path: folder });
  } catch (err) {
    // The service names the folder; the window is told of "that folder".
    throw new Error((err as Error).message.split(folder).join('that folder'));
  }
  const added = after.find((e) => !before.some((b) => b.id === e.id && b.version === e.version)) ?? after.find((e) => e.local);
  return added?.name ?? 'The extension';
}

function closeSettings(): void {
  const view = settingsView;
  if (!view) return;
  settingsView = null;
  if (win && !win.isDestroyed()) {
    win.contentView.removeChildView(view);
    win.webContents.focus();
  }
  if (!view.webContents.isDestroyed()) view.webContents.close();
  sayWhereSettingsAre();
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 760,
    minHeight: 480,
    title: 'Diptych',
    ...frame(),
    show: false,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      additionalArguments: TESTING ? ['--diptych-test'] : [],
    },
  });
  win.once('ready-to-show', () => win?.show());
  win.on('resize', placeSettings);
  // A page loaded again dims itself again while the settings are open.
  win.webContents.on('did-finish-load', sayWhereSettingsAre);
  // A page loaded again starts with nothing on screen.
  win.webContents.on('did-start-loading', () => {
    hub?.detach();
    files?.close();
  });
  win.on('closed', () => {
    closeSettings();
    win = null;
    hub?.detach();
    files?.close();
  });
  devTools(win.webContents);
  void win.loadURL(DEV_URL ? `${DEV_URL}/` : `${ORIGIN}/index.html`);
}

function setMenu(): void {
  // macOS needs an Edit menu for copy and paste to work; elsewhere the window has no menu bar.
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.on('web-contents-created', (_e, contents) => guardContents(contents));
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('activate', () => {
    if (!win && app.isReady()) createWindow();
  });
  app.on('will-quit', () => {
    // Terminals keep running in diptych-core and replies in the service.
    files?.close();
    hub?.close();
    chat.dispose();
  });
  void app.whenReady().then(() => {
    // The page needs no camera, microphone, location or the like.
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, done) => done(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    servePage();
    registerRequests();
    setMenu();
    createWindow();
    void chat.connect().catch(() => undefined);
  });
}
