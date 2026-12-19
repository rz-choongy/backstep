// The undo journal: every action the agent takes is recorded with the
// operation that reverses it (or null when it can't be reversed).

import * as fs from 'node:fs';
import * as path from 'node:path';

export type Inverse =
  /** Move `from` back to `to` (reverses a move or rename). */
  | { kind: 'fs_move'; from: string; to: string }
  /** Put a created file or folder in Backstep's trash (reverses a create). */
  | { kind: 'fs_remove'; path: string }
  /** Copy a backup over `path` (reverses an overwrite or delete). */
  | { kind: 'fs_restore'; backup: string; path: string }
  /** Press the app's own undo (reverses one paste or key edit). */
  | { kind: 'app_undo' }
  /** Put the user's clipboard back. */
  | { kind: 'clipboard'; text: string };

export interface Step {
  id: number;
  tool: string;
  summary: string;
  inverse: Inverse | null;
  at: number;
  undone: boolean;
  undoError?: string;
}

export type RunStatus = 'running' | 'done' | 'stopped' | 'error' | 'undone' | 'partly-undone';

export interface Run {
  id: number;
  prompt: string;
  startedAt: number;
  status: RunStatus;
  steps: Step[];
  /** Base64 PNG of the screen before the run started, for the timeline. */
  before?: string;
  note?: string;
}

export class Journal {
  runs: Run[] = [];
  private nextStep = 1;
  private listeners: Array<(runs: Run[]) => void> = [];

  constructor(private file?: string) {
    if (file && fs.existsSync(file)) {
      try {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Run[];
        this.runs = saved;
        this.nextStep = 1 + Math.max(0, ...saved.flatMap((r) => r.steps.map((s) => s.id)));
      } catch {
        // A corrupt journal shouldn't stop the app; start fresh.
        this.runs = [];
      }
    }
  }

  onChange(fn: (runs: Run[]) => void) {
    this.listeners.push(fn);
  }

  startRun(prompt: string, before?: string): Run {
    const id = 1 + Math.max(0, ...this.runs.map((r) => r.id));
    const run: Run = { id, prompt, startedAt: Date.now(), status: 'running', steps: [], before };
    this.runs.push(run);
    this.save();
    return run;
  }

  record(run: Run, tool: string, summary: string, inverse: Inverse | null): Step {
    const step: Step = { id: this.nextStep++, tool, summary, inverse, at: Date.now(), undone: false };
    run.steps.push(step);
    this.save();
    return step;
  }

  finish(run: Run, status: RunStatus, note?: string) {
    run.status = status;
    if (note) run.note = note;
    this.save();
  }

  lastUndoable(): Run | undefined {
    return [...this.runs].reverse().find((r) => r.status !== 'undone' && r.status !== 'running');
  }

  get(id: number) {
    return this.runs.find((r) => r.id === id);
  }

  save() {
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // Keep the "before" screenshots only for the last 20 runs so the file stays small.
      const keep = this.runs.map((r, i) => (i < this.runs.length - 20 ? { ...r, before: undefined } : r));
      fs.writeFileSync(this.file, JSON.stringify(keep));
    }
    for (const fn of this.listeners) fn(this.runs);
  }
}
