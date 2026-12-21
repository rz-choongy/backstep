// End-to-end smoke test of the real app: a scripted model asks for a screenshot, moves the mouse,
// tidies a folder with the file tools, then the driver types "undo" and we check the folder is back.
// Usage: node scripts/smoke.mjs [path to packaged app executable]   (default: electron .)
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backstep-smoke-'));
const home = path.join(root, 'home');
const box = path.join(home, 'smoke');
fs.mkdirSync(box, { recursive: true });
for (const f of ['a.jpg', 'b.pdf']) fs.writeFileSync(path.join(box, f), f);
const userData = path.join(root, 'userdata');
fs.mkdirSync(userData);

// Scripted "model": one reply per turn, OpenAI-compatible.
let turn = 0;
let sawImage = false;
const call = (name, args) => ({ id: `c${turn}_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const script = [
  () => [call('computer', { action: 'screenshot' })],
  () => [call('computer', { action: 'mouse_move', coordinate: [200, 200] })],
  () => [call('make_folder', { path: '~/smoke/Images' }), call('move_path', { from: '~/smoke/a.jpg', to: '~/smoke/Images/a.jpg' })],
];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const msgs = JSON.parse(body).messages ?? [];
    if (JSON.stringify(msgs).includes('data:image/png;base64,')) sawImage = true;
    const next = script[turn++];
    const message = next ? { role: 'assistant', content: '', tool_calls: next() } : { role: 'assistant', content: 'Moved the photo into Images.' };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
fs.writeFileSync(
  path.join(userData, 'settings.json'),
  JSON.stringify({ preset: 'lmstudio', model: 'smoke', baseUrl: `http://127.0.0.1:${port}/v1`, mode: 'auto' }),
);

const exe = process.argv[2];
const electron = (await import('electron')).default;
const [cmd, args] = exe ? [exe, []] : [electron, ['.']];
const env = { ...process.env, HOME: home, USERPROFILE: home, BACKSTEP_USER_DATA: userData, BACKSTEP_DEMO: '1', BACKSTEP_DEMO_PROMPT: 'Tidy ~/smoke' };
const child = spawn(cmd, args, { env, stdio: 'inherit' });
const timer = setTimeout(() => { console.error('Timed out'); child.kill(); }, 180000);
const code = await new Promise((r) => child.on('exit', r));
clearTimeout(timer);
server.close();

const runs = JSON.parse(fs.readFileSync(path.join(home, '.backstep', 'journal.json'), 'utf8'));
const run = (Array.isArray(runs) ? runs : runs.runs).at(-1);
const files = fs.readdirSync(box).sort();
const checks = {
  'app exited cleanly': code === 0,
  'model was called for every turn': turn > script.length,
  'run recorded 2 file steps': run?.steps.filter((s) => s.inverse).length === 2,
  'undo marked the run undone': run?.status === 'undone',
  'folder is back as it was': JSON.stringify(files) === JSON.stringify(['a.jpg', 'b.pdf']),
  // macOS CI runners have no screen-recording permission; Windows has no such gate.
  ...(process.platform === 'win32' || process.env.SMOKE_REQUIRE_SCREEN ? { 'screenshot reached the model': sawImage } : {}),
};
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
console.log(`steps: ${JSON.stringify(run?.steps.map((s) => [s.summary, !!s.undone]))}`);
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
