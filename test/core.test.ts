import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { FsTools } from '../src/fsTools';
import { Journal } from '../src/journal';
import { isEditingKey, parseCombo } from '../src/keys';
import { needsApproval } from '../src/policy';
import { undoRun } from '../src/undo';

let home: string;
let trash: string;
let journal: Journal;
let tools: FsTools;
const host = () => ({ appUndo: async () => { appUndos++; }, setClipboard: async () => {}, trashDir: trash });
let appUndos = 0;

function act(run: ReturnType<Journal['startRun']>, name: string, input: Record<string, unknown>) {
  const r = tools.run(name, input);
  journal.record(run, name, r.summary, r.inverse);
  return r;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'backstep-home-'));
  trash = path.join(home, '.backstep', 'trash');
  journal = new Journal(path.join(home, '.backstep', 'journal.json'));
  tools = new FsTools(trash, home);
  appUndos = 0;
});

describe('file tools + undo', () => {
  it('tidies a folder and puts every file back exactly', async () => {
    const dl = path.join(home, 'Downloads');
    fs.mkdirSync(dl);
    for (const f of ['a.pdf', 'b.png', 'c.pdf']) fs.writeFileSync(path.join(dl, f), f);
    const run = journal.startRun('tidy downloads');
    act(run, 'make_folder', { path: '~/Downloads/PDFs' });
    act(run, 'move_path', { from: '~/Downloads/a.pdf', to: '~/Downloads/PDFs/a.pdf' });
    act(run, 'move_path', { from: '~/Downloads/c.pdf', to: '~/Downloads/PDFs/c.pdf' });
    act(run, 'write_file', { path: '~/Downloads/notes.txt', content: 'hi' });
    act(run, 'delete_path', { path: '~/Downloads/b.png' });
    journal.finish(run, 'done');
    expect(fs.readdirSync(dl).sort()).toEqual(['PDFs', 'notes.txt']);

    const rep = await undoRun(journal, run, host());
    expect(rep.failed).toEqual([]);
    expect(rep.undone).toBe(5);
    expect(fs.readdirSync(dl).sort()).toEqual(['a.pdf', 'b.png', 'c.pdf']);
    expect(fs.readFileSync(path.join(dl, 'b.png'), 'utf8')).toBe('b.png');
    expect(run.status).toBe('undone');
  });

  it('restores an overwritten file from backup', async () => {
    const f = path.join(home, 'todo.txt');
    fs.writeFileSync(f, 'original');
    const run = journal.startRun('rewrite');
    act(run, 'write_file', { path: '~/todo.txt', content: 'changed' });
    expect(fs.readFileSync(f, 'utf8')).toBe('changed');
    await undoRun(journal, run, host());
    expect(fs.readFileSync(f, 'utf8')).toBe('original');
  });

  it('refuses to clobber a file the user created after the run', async () => {
    fs.writeFileSync(path.join(home, 'x.txt'), 'x');
    const run = journal.startRun('rename');
    act(run, 'move_path', { from: '~/x.txt', to: '~/y.txt' });
    fs.writeFileSync(path.join(home, 'x.txt'), 'new one by the user');
    const rep = await undoRun(journal, run, host());
    expect(rep.failed.length).toBe(1);
    expect(run.status).toBe('partly-undone');
    expect(fs.readFileSync(path.join(home, 'x.txt'), 'utf8')).toBe('new one by the user');
  });

  it('undoes back to a chosen step only', async () => {
    const run = journal.startRun('folders');
    act(run, 'make_folder', { path: '~/one' });
    const second = act(run, 'make_folder', { path: '~/two' });
    expect(second).toBeTruthy();
    const stepTwo = run.steps[1];
    await undoRun(journal, run, host(), stepTwo.id);
    expect(fs.existsSync(path.join(home, 'one'))).toBe(true);
    expect(fs.existsSync(path.join(home, 'two'))).toBe(false);
  });

  it('presses app undo for typed text and reports clicks as skipped', async () => {
    const run = journal.startRun('type');
    journal.record(run, 'left_click', 'Click at 10,10', null);
    journal.record(run, 'type', 'Typed "hello"', { kind: 'app_undo' });
    journal.record(run, 'key', 'Pressed Backspace', { kind: 'app_undo' });
    const rep = await undoRun(journal, run, host());
    expect(appUndos).toBe(2);
    expect(rep.skipped.length).toBe(1);
  });

  it('keeps paths inside the home folder', () => {
    expect(() => tools.run('delete_path', { path: '/etc/hosts' })).toThrow();
    expect(() => tools.run('move_path', { from: '~/../../etc/hosts', to: '~/h' })).toThrow();
  });

  it('persists the journal across restarts', () => {
    const run = journal.startRun('x');
    journal.record(run, 'type', 't', { kind: 'app_undo' });
    journal.finish(run, 'done');
    const again = new Journal(path.join(home, '.backstep', 'journal.json'));
    expect(again.runs.at(-1)?.prompt).toBe('x');
    expect(again.lastUndoable()?.id).toBe(run.id);
  });
});

describe('keys', () => {
  it('parses combos', () => {
    expect(parseCombo('ctrl+shift+t')).toEqual(['LeftControl', 'LeftShift', 'T']);
    expect(parseCombo('cmd+s')).toEqual(['LeftSuper', 'S']);
    expect(parseCombo('Return')).toEqual(['Return']);
    expect(isEditingKey(parseCombo('BackSpace'))).toBe(true);
  });
});

describe('approval policy (Careful mode)', () => {
  it('asks before clicks, drags and Enter', () => {
    expect(needsApproval('left_click', { coordinate: [5, 6] })?.at).toEqual([5, 6]);
    expect(needsApproval('left_click_drag', { start_coordinate: [1, 1], coordinate: [2, 2] })).not.toBeNull();
    expect(needsApproval('key', { text: 'Return' })?.summary).toMatch(/submits/);
    expect(needsApproval('key', { text: 'cmd+q' })).not.toBeNull();
    expect(needsApproval('key', { text: 'ctrl+w' })).not.toBeNull();
  });
  it("doesn't ask for things that are undoable or harmless", () => {
    for (const [n, i] of [
      ['screenshot', {}],
      ['type', { text: 'hi' }],
      ['mouse_move', { coordinate: [1, 1] }],
      ['scroll', { coordinate: [1, 1], scroll_direction: 'down', scroll_amount: 3 }],
      ['key', { text: 'BackSpace' }],
      ['key', { text: 'cmd+z' }],
      ['key', { text: 'ctrl+c' }],
      ['key', { text: 'Tab' }],
    ] as const) expect(needsApproval(n, i as Record<string, unknown>), n).toBeNull();
  });
});
