import { BrowserWindow, app, desktopCapturer, globalShortcut, ipcMain, safeStorage, screen as eScreen, systemPreferences } from 'electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Agent, type ModelConfig, PRESETS, isUndoRequest } from './agent';
import type { Decision, Mode } from './policy';
import { type Capture, Desktop, sleep } from './desktop';
import { Journal } from './journal';
import { undoRun } from './undo';

const HOTKEY = 'CommandOrControl+Shift+Space';
// Smoke tests run with their own settings, away from yours.
if (process.env.BACKSTEP_USER_DATA) app.setPath('userData', process.env.BACKSTEP_USER_DATA);
const dataDir = path.join(os.homedir(), '.backstep');
const trashDir = path.join(dataDir, 'trash');
const keyFile = () => path.join(app.getPath('userData'), 'key.bin');
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

interface Settings {
  preset: string;
  model: string;
  baseUrl: string;
  mode: Mode;
}
function loadSettings(): Settings {
  try {
    return { preset: 'claude', model: '', baseUrl: '', mode: 'careful', ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) };
  } catch {
    return { preset: 'claude', model: '', baseUrl: '', mode: 'careful' };
  }
}
function saveSettings(s: Settings) {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2));
}
function modelConfig(): ModelConfig {
  const s = loadSettings();
  const p = PRESETS[s.preset] ?? PRESETS.claude;
  return { provider: p.provider, model: s.model || p.model, baseUrl: s.baseUrl || p.baseUrl, apiKey: loadKey() };
}
function ready(): string | undefined {
  const s = loadSettings();
  const p = PRESETS[s.preset] ?? PRESETS.claude;
  if (p.needsKey && !loadKey()) return 'Add your API key in settings (⚙).';
  if (!(s.model || p.model)) return 'Set the model name in settings (⚙).';
  return undefined;
}
let pendingApproval: ((d: Decision) => void) | undefined;

let win: BrowserWindow;
let overlay: BrowserWindow;
let journal: Journal;
let desktop: Desktop;
let agent: Agent | undefined;
let busy = false;

// ---- screen capture (Electron, works on macOS and Windows) ----
async function grab(width: number, height: number) {
  // Always the primary display: that's where clicks land. The first listed screen can be another monitor.
  const primary = String(eScreen.getPrimaryDisplay().id);
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height } });
  const src = sources.find((s) => s.display_id === primary) ?? (sources.length === 1 ? sources[0] : undefined);
  if (!src || src.thumbnail.isEmpty()) {
    throw new Error(process.platform === 'darwin' ? 'Screen capture is blocked. Allow Backstep under System Settings → Privacy & Security → Screen Recording, then reopen it.' : 'Screen capture failed.');
  }
  return src.thumbnail;
}
const capture: Capture = {
  async full(w, h) {
    return (await grab(w, h)).resize({ width: w, height: h }).toPNG().toString('base64');
  },
  async region(rect, shot, outW, outH) {
    const d = eScreen.getPrimaryDisplay();
    const nw = Math.round(d.size.width * d.scaleFactor);
    const nh = Math.round(d.size.height * d.scaleFactor);
    const img = await grab(nw, nh);
    const sx = img.getSize().width / shot.width;
    const sy = img.getSize().height / shot.height;
    const crop = img.crop({ x: Math.round(rect.x * sx), y: Math.round(rect.y * sy), width: Math.max(1, Math.round(rect.width * sx)), height: Math.max(1, Math.round(rect.height * sy)) });
    return crop.resize({ width: outW, height: outH }).toPNG().toString('base64');
  },
};

// ---- API key ----
function loadKey(): string | undefined {
  const envKey = loadSettings().preset === 'claude' ? process.env.ANTHROPIC_API_KEY : undefined;
  if (envKey) return envKey;
  try {
    const buf = fs.readFileSync(keyFile());
    return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8');
  } catch {
    return undefined;
  }
}
function saveKey(k: string) {
  fs.mkdirSync(path.dirname(keyFile()), { recursive: true });
  fs.writeFileSync(keyFile(), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(k) : Buffer.from(k));
}

// ---- window ----
function send(channel: string, payload: unknown) {
  if (!win.isDestroyed()) win.webContents.send(channel, payload);
}
function pushState() {
  const st = loadSettings();
  send('state', { runs: journal.runs.slice(-15).reverse(), busy, setupNeeded: ready(), hasKey: !!loadKey(), settings: st, presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, { label: v.label, model: v.model, baseUrl: v.baseUrl ?? '', needsKey: v.needsKey }])), hotkey: HOTKEY, platform: process.platform });
}

function createWindow() {
  const { workArea } = eScreen.getPrimaryDisplay();
  win = new BrowserWindow({
    width: 400,
    height: 620,
    x: workArea.x + workArea.width - 420,
    y: workArea.y + 20,
    frame: false,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#00000000',
    transparent: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  // Keep the panel out of the agent's screenshots so it never tries to click it.
  // Set BACKSTEP_RECORDING=1 when screen-recording a demo so the panel shows up in the video.
  win.setContentProtection(process.env.BACKSTEP_RECORDING !== '1');
  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.loadFile(path.join(__dirname, '..', 'src', 'ui', 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    if (!process.env.BACKSTEP_SNAPSHOT) pushState();
  });
}

/** Full-screen, click-through layer that shows where the agent acts. Hidden from the agent's own screenshots. */
function createOverlay() {
  const { bounds } = eScreen.getPrimaryDisplay();
  overlay = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  overlay.setIgnoreMouseEvents(true);
  overlay.setContentProtection(process.env.BACKSTEP_RECORDING !== '1');
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlay.loadFile(path.join(__dirname, '..', 'src', 'ui', 'overlay.html'));
}
function fx(kind: 'working' | 'idle' | 'rewind' | 'action', payload?: unknown) {
  if (!overlay || overlay.isDestroyed()) return;
  if (kind !== 'idle' && !overlay.isVisible()) overlay.showInactive();
  overlay.webContents.send('fx', { kind, ...(payload as object) });
  if (kind === 'idle') setTimeout(() => !busy && overlay.hide(), 900);
}

function toggle() {
  if (win.isVisible() && win.isFocused()) win.hide();
  else {
    win.show();
    win.focus();
    send('focus-input', null);
  }
}

/** Give focus back to whatever app the user was in, and keep the panel visible without focus. */
async function stepAside() {
  win.hide();
  if (process.platform === 'darwin') app.hide();
  await sleep(350);
  win.showInactive();
  win.setIgnoreMouseEvents(true, { forward: true });
}
function stepBack() {
  win.setIgnoreMouseEvents(false);
}

async function doUndo(runId?: number, uptoStepId?: number) {
  const run = runId ? journal.get(runId) : journal.lastUndoable();
  if (!run) return send('say', 'Nothing to undo yet.');
  busy = true;
  pushState();
  const needsApp = run.steps.some((s) => !s.undone && s.inverse?.kind === 'app_undo' && (uptoStepId === undefined || s.id >= uptoStepId));
  if (needsApp) await stepAside();
  fx('rewind');
  send('rewind', run.id);
  try {
    const r = await undoRun(journal, run, { appUndo: () => desktop.appUndo(), setClipboard: async () => {}, trashDir }, uptoStepId);
    const parts = [`Undid ${r.undone} step${r.undone === 1 ? '' : 's'} of “${run.prompt}”.`];
    if (r.skipped.length) parts.push(`${r.skipped.length} click${r.skipped.length === 1 ? '' : 's'} can't be undone automatically.`);
    if (r.failed.length) parts.push(`${r.failed.length} failed: ${r.failed.map((s) => s.undoError).join('; ')}`);
    send('say', parts.join(' '));
  } finally {
    busy = false;
    fx('idle');
    stepBack();
    pushState();
  }
}

async function doRun(text: string) {
  if (isUndoRequest(text)) return doUndo();
  const missing = ready();
  if (missing) return send('say', missing);
  if (process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(true)) {
    return send('say', 'Backstep needs Accessibility access to click and type. Allow it in System Settings → Privacy & Security → Accessibility, then try again.');
  }
  agent = new Agent(modelConfig(), desktop, journal, trashDir);
  agent.onFile = (summary) => fx('action', { name: 'file', text: summary });
  desktop.mode = loadSettings().mode;
  busy = true;
  pushState();
  globalShortcut.register('Escape', () => {
    agent?.stop();
    pendingApproval?.('deny');
  });
  await stepAside();
  fx('working');
  try {
    await desktop.init();
    const before = await capture.full(320, Math.round((320 * desktop.shot.height) / desktop.shot.width)).catch(() => undefined);
    await agent.run(text, before, { say: (t) => send('say', t), status: (t) => send('status', t) });
  } catch (e) {
    send('say', e instanceof Error ? e.message : String(e));
  } finally {
    globalShortcut.unregister('Escape');
    busy = false;
    fx('idle');
    stepBack();
    pushState();
  }
}

/** Dev only: write PNGs of the panel and overlay with sample data, then quit. Never touches the real journal. */
async function snapshot(out: string) {
  const shot = async (w: BrowserWindow, name: string) => fs.writeFileSync(`${out}-${name}.png`, (await w.webContents.capturePage()).toPNG());
  while (win.webContents.isLoading() || overlay.webContents.isLoading()) await sleep(100);
  win.webContents.send('state', { runs: [], busy: false, settings: { preset: 'claude', model: '', baseUrl: '', mode: 'careful' }, presets: {}, hotkey: HOTKEY, platform: process.platform });
  await sleep(700);
  await shot(win, 'empty');
  const steps = ['Created folder ~/Downloads/PDFs', 'Moved invoice.pdf → PDFs/', 'Moved receipt.pdf → PDFs/', 'Click at 640,412', 'Typed “Q3 numbers”'].map((summary, i) => ({ id: i + 1, tool: 'x', summary, inverse: i === 3 ? null : { kind: 'fs_move' }, at: Date.now(), undone: false }));
  const run = { id: 1, prompt: 'Tidy my Downloads by file type', startedAt: Date.now() - 40000, status: 'running', steps: steps.slice(0, 3) };
  const base = { busy: true, settings: { preset: 'claude', model: '', baseUrl: '', mode: 'careful' }, presets: {}, hotkey: HOTKEY, platform: process.platform };
  win.webContents.send('state', { ...base, runs: [run] });
  await sleep(50);
  win.webContents.send('state', { ...base, runs: [{ ...run, steps }] });
  win.webContents.send('status', 'Moving the images next');
  await sleep(120);
  await shot(win, 'working');
  overlay.showInactive();
  fx('working');
  fx('action', { name: 'left_click', at: { x: 0.42, y: 0.38 } });
  fx('action', { name: 'type', text: 'Q3 numbers for the board' });
  await sleep(350);
  await shot(overlay, 'overlay');
  const done = { ...run, status: 'undone', steps: steps.map((st) => ({ ...st, undone: !!st.inverse })) };
  win.webContents.send('state', { ...base, busy: false, runs: [{ ...run, status: 'done', steps }] });
  await sleep(50);
  win.webContents.send('rewind', 1);
  win.webContents.send('state', { ...base, busy: false, runs: [done] });
  win.webContents.send('say', 'Undid 4 steps of “Tidy my Downloads by file type”. 1 click can’t be undone automatically.');
  await sleep(160);
  await shot(win, 'rewind');
  await sleep(900);
  await shot(win, 'undone');
  app.quit();
}

// ---------- Dev only: scripted demo + screen recorder (BACKSTEP_DEMO=1, BACKSTEP_RECORD_TO=path.webm) ----------
const marks: Array<[string, number]> = [];
const t0 = Date.now();
const mark = (name: string) => marks.push([name, (Date.now() - t0) / 1000]);
let recorder: BrowserWindow | undefined;

async function startRecorder(file: string) {
  // Record the primary display (where Backstep and the work are), not whichever screen is listed first.
  const primary = String(eScreen.getPrimaryDisplay().id);
  const sources = await desktopCapturer.getSources({ types: ['screen'] });
  const src = sources.find((s) => s.display_id === primary);
  if (!src) throw new Error(`Primary display not found among ${sources.length} screens; not recording.`);
  recorder = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
  await recorder.loadFile(path.join(__dirname, '..', 'src', 'ui', 'record.html'));
  recorder.webContents.send('rec-start', { id: src.id, file });
  await new Promise<void>((r) => ipcMain.once('rec-started', () => r()));
}
async function stopRecorder() {
  if (!recorder) return;
  recorder.webContents.send('rec-stop');
  await new Promise<void>((r) => ipcMain.once('rec-saved', () => r()));
}
async function until(cond: () => boolean, ms = 45 * 60000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(200);
}
async function demoType(text: string) {
  win.show();
  win.focus();
  win.setIgnoreMouseEvents(false);
  send('demo-type', text);
  await new Promise<void>((r) => ipcMain.once('demo-typed', () => r()));
}
async function runDemo() {
  while (win.webContents.isLoading() || overlay.webContents.isLoading()) await sleep(100);
  const out = process.env.BACKSTEP_RECORD_TO;
  if (out) await startRecorder(out);
  // Without screen-recording permission: grab Backstep's own panel as frames.
  const framesDir = process.env.BACKSTEP_FRAMES;
  let frameTimer: NodeJS.Timeout | undefined;
  if (framesDir) {
    fs.mkdirSync(framesDir, { recursive: true });
    let n = 0;
    let grabbing = false;
    frameTimer = setInterval(async () => {
      if (grabbing) return;
      grabbing = true;
      try {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(path.join(framesDir, `f${String(n++).padStart(5, '0')}.png`), img.toPNG());
        fs.appendFileSync(path.join(framesDir, 'times.txt'), `${(Date.now() - t0) / 1000}\n`);
      } finally {
        grabbing = false;
      }
    }, 100);
  }
  mark('start');
  if (!framesDir) win.hide();
  await sleep(1500);
  mark('panel');
  await demoType(process.env.BACKSTEP_DEMO_PROMPT || 'Tidy ~/Desktop/demo by file type');
  await until(() => busy);
  mark('task-start');
  await until(() => !busy);
  mark('task-end');
  await sleep(2500);
  await demoType('undo');
  mark('undo-start');
  await sleep(300);
  await until(() => !busy);
  await sleep(2500);
  mark('undo-end');
  await stopRecorder();
  if (frameTimer) clearInterval(frameTimer);
  if (out) fs.writeFileSync(out.replace(/\.webm$/, '.marks.json'), JSON.stringify(Object.fromEntries(marks)));
  if (framesDir) fs.writeFileSync(path.join(framesDir, 'marks.json'), JSON.stringify(Object.fromEntries(marks)));
  app.quit();
}

app.whenReady().then(() => {
  if (process.platform === 'darwin') app.dock?.hide();
  journal = new Journal(path.join(dataDir, 'journal.json'));
  journal.onChange(() => pushState());
  desktop = new Desktop(journal, capture);
  // Careful mode: the panel takes focus, shows the action with a zoomed preview, and waits.
  desktop.approver = (ask) =>
    new Promise<Decision>((resolve) => {
      win.setIgnoreMouseEvents(false);
      win.show();
      win.focus();
      send('approve', ask);
      pendingApproval = (d) => {
        pendingApproval = undefined;
        send('approve', null);
        void stepAside().then(() => resolve(d));
      };
    });
  createWindow();
  createOverlay();
  desktop.onAction = (name, at, text) => fx('action', { name, at, text });
  globalShortcut.register(HOTKEY, toggle);
  if (process.env.BACKSTEP_SNAPSHOT) {
    void snapshot(process.env.BACKSTEP_SNAPSHOT);
    return;
  }

  ipcMain.on('submit', (_e, text: string) => void doRun(String(text)));
  ipcMain.on('undo', (_e, runId?: number, stepId?: number) => void doUndo(runId, stepId));
  ipcMain.on('stop', () => {
    agent?.stop();
    pendingApproval?.('deny');
  });
  ipcMain.on('decide', (_e, d: Decision) => pendingApproval?.(d));
  ipcMain.on('set-settings', (_e, next: Partial<Settings> & { key?: string }) => {
    const { key, ...rest } = next;
    if (key && key.trim()) saveKey(key.trim());
    saveSettings({ ...loadSettings(), ...rest });
    pushState();
  });
  ipcMain.on('hide', () => win.hide());
  ipcMain.on('ready', () => pushState());
  if (process.env.BACKSTEP_DEMO === '1') void runDemo();
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
