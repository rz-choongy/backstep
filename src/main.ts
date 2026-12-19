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
let journal: Journal;
let desktop: Desktop;
let agent: Agent | undefined;
let busy = false;

// ---- screen capture (Electron, works on macOS and Windows) ----
async function grab(width: number, height: number) {
  const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height } });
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
    pushState();
  });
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
  try {
    const r = await undoRun(journal, run, { appUndo: () => desktop.appUndo(), setClipboard: async () => {}, trashDir }, uptoStepId);
    const parts = [`Undid ${r.undone} step${r.undone === 1 ? '' : 's'} of “${run.prompt}”.`];
    if (r.skipped.length) parts.push(`${r.skipped.length} click${r.skipped.length === 1 ? '' : 's'} can't be undone automatically.`);
    if (r.failed.length) parts.push(`${r.failed.length} failed: ${r.failed.map((s) => s.undoError).join('; ')}`);
    send('say', parts.join(' '));
  } finally {
    busy = false;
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
  desktop.mode = loadSettings().mode;
  busy = true;
  pushState();
  globalShortcut.register('Escape', () => {
    agent?.stop();
    pendingApproval?.('deny');
  });
  await stepAside();
  try {
    await desktop.init();
    const before = await capture.full(320, Math.round((320 * desktop.shot.height) / desktop.shot.width)).catch(() => undefined);
    await agent.run(text, before, { say: (t) => send('say', t), status: (t) => send('status', t) });
  } catch (e) {
    send('say', e instanceof Error ? e.message : String(e));
  } finally {
    globalShortcut.unregister('Escape');
    busy = false;
    stepBack();
    pushState();
  }
}

/** Dev only: write PNGs of the panel (idle, then with a sample approval card) and quit. */
async function snapshot(out: string) {
  while (win.webContents.isLoading()) await sleep(100);
  await sleep(800);
  fs.writeFileSync(`${out}-idle.png`, (await win.webContents.capturePage()).toPNG());
  send('say', 'Moved 14 files into 4 folders. Say “undo” to put them all back.');
  send('approve', { summary: 'Click at 812,604 (this often sends or submits)' });
  await sleep(400);
  fs.writeFileSync(`${out}-approve.png`, (await win.webContents.capturePage()).toPNG());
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
  globalShortcut.register(HOTKEY, toggle);
  if (process.env.BACKSTEP_SNAPSHOT) void snapshot(process.env.BACKSTEP_SNAPSHOT);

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
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
