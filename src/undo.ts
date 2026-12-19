// Walks a run's steps backwards and applies each step's inverse.

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Inverse, Journal, Run, Step } from './journal';

export interface UndoHost {
  /** Press the platform undo shortcut (Cmd+Z / Ctrl+Z) in the app that was in front. */
  appUndo(): Promise<void>;
  setClipboard(text: string): Promise<void>;
  /** Where removed things go, so an undo is never a hard delete. */
  trashDir: string;
}

export interface UndoReport {
  undone: number;
  skipped: Step[]; // steps that had no inverse
  failed: Step[];
}

export async function undoRun(journal: Journal, run: Run, host: UndoHost, uptoStepId?: number): Promise<UndoReport> {
  const report: UndoReport = { undone: 0, skipped: [], failed: [] };
  const steps = [...run.steps].reverse();
  for (const step of steps) {
    if (step.undone) continue;
    if (uptoStepId !== undefined && step.id < uptoStepId) break;
    if (!step.inverse) {
      report.skipped.push(step);
      continue;
    }
    try {
      await applyInverse(step.inverse, host);
      step.undone = true;
      step.undoError = undefined;
      report.undone++;
    } catch (e) {
      step.undoError = e instanceof Error ? e.message : String(e);
      report.failed.push(step);
    }
  }
  const remaining = run.steps.filter((s) => !s.undone && s.inverse);
  journal.finish(run, remaining.length === 0 && report.failed.length === 0 ? 'undone' : 'partly-undone');
  return report;
}

export async function applyInverse(inv: Inverse, host: UndoHost): Promise<void> {
  switch (inv.kind) {
    case 'fs_move': {
      if (!fs.existsSync(inv.from)) throw new Error(`${inv.from} is gone, so it can't be moved back`);
      if (fs.existsSync(inv.to)) throw new Error(`${inv.to} already exists, so I left ${inv.from} where it is`);
      fs.mkdirSync(path.dirname(inv.to), { recursive: true });
      fs.renameSync(inv.from, inv.to);
      return;
    }
    case 'fs_remove': {
      if (!fs.existsSync(inv.path)) return; // already gone
      moveToTrash(inv.path, host.trashDir);
      return;
    }
    case 'fs_restore': {
      if (!fs.existsSync(inv.backup)) throw new Error(`the backup of ${inv.path} is missing`);
      if (fs.existsSync(inv.path)) moveToTrash(inv.path, host.trashDir);
      fs.mkdirSync(path.dirname(inv.path), { recursive: true });
      fs.cpSync(inv.backup, inv.path, { recursive: true });
      return;
    }
    case 'app_undo':
      await host.appUndo();
      return;
    case 'clipboard':
      await host.setClipboard(inv.text);
      return;
  }
}

export function moveToTrash(p: string, trashDir: string): string {
  fs.mkdirSync(trashDir, { recursive: true });
  const dest = path.join(trashDir, `${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${path.basename(p)}`);
  try {
    fs.renameSync(p, dest);
  } catch {
    // Different volume: copy then remove.
    fs.cpSync(p, dest, { recursive: true });
    fs.rmSync(p, { recursive: true, force: true });
  }
  return dest;
}
