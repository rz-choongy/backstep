// File tools the agent uses instead of dragging files around on screen.
// Each one records an exact inverse, so file work is fully undoable.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import type { Inverse } from './journal';
import { moveToTrash } from './undo';

export interface FsResult {
  text: string;
  summary: string;
  inverse: Inverse | null;
}

export const FS_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'list_folder',
    description: 'List what is in a folder (names, and whether each is a folder). Use ~ for the home folder.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'move_path',
    description:
      'Move or rename a file or folder. Fails if the destination exists. Prefer this to dragging files on screen: it can be undone exactly.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' } },
      required: ['from', 'to'],
      additionalProperties: false,
    },
  },
  {
    name: 'make_folder',
    description: 'Create a folder (and any missing parent folders).',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a text file. An overwritten file is backed up so it can be restored.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_path',
    description: "Remove a file or folder. It goes to Backstep's trash, so it can be restored.",
    strict: true,
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
];

export const FS_TOOL_NAMES = new Set(FS_TOOLS.map((t) => t.name));

export class FsTools {
  constructor(
    private trashDir: string,
    private home = os.homedir(),
  ) {}

  /** Expand ~ and refuse anything outside the home folder. */
  resolve(p: string): string {
    if (typeof p !== 'string' || !p.trim()) throw new Error('path is empty');
    const expanded = p === '~' ? this.home : p.startsWith('~/') || p.startsWith('~\\') ? path.join(this.home, p.slice(2)) : p;
    const abs = path.resolve(this.home, expanded);
    const rel = path.relative(this.home, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${p} is outside your home folder; Backstep only touches files inside it`);
    if (abs === this.trashDir || abs.startsWith(this.trashDir + path.sep)) throw new Error("that's Backstep's own trash");
    return abs;
  }

  run(name: string, input: Record<string, unknown>): FsResult {
    const str = (k: string) => {
      const v = input[k];
      if (typeof v !== 'string') throw new Error(`${k} must be a string`);
      return v;
    };
    switch (name) {
      case 'list_folder': {
        const dir = this.resolve(str('path'));
        const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.'));
        const text = entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).join('\n') || '(empty)';
        return { text, summary: `Looked in ${short(dir, this.home)}`, inverse: null };
      }
      case 'move_path': {
        const from = this.resolve(str('from'));
        const to = this.resolve(str('to'));
        if (!fs.existsSync(from)) throw new Error(`${str('from')} doesn't exist`);
        if (fs.existsSync(to)) throw new Error(`${str('to')} already exists`);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.renameSync(from, to);
        return {
          text: 'moved',
          summary: `Moved ${short(from, this.home)} → ${short(to, this.home)}`,
          inverse: { kind: 'fs_move', from: to, to: from },
        };
      }
      case 'make_folder': {
        const dir = this.resolve(str('path'));
        if (fs.existsSync(dir)) return { text: 'already exists', summary: `${short(dir, this.home)} already existed`, inverse: null };
        // Undo should remove only what we created: find the topmost new folder.
        let top = dir;
        while (!fs.existsSync(path.dirname(top))) top = path.dirname(top);
        fs.mkdirSync(dir, { recursive: true });
        return { text: 'created', summary: `Created folder ${short(dir, this.home)}`, inverse: { kind: 'fs_remove', path: top } };
      }
      case 'write_file': {
        const file = this.resolve(str('path'));
        const content = str('content');
        let inverse: Inverse;
        if (fs.existsSync(file)) {
          const backup = path.join(this.trashDir, 'backups', `${Date.now()}-${path.basename(file)}`);
          fs.mkdirSync(path.dirname(backup), { recursive: true });
          fs.copyFileSync(file, backup);
          inverse = { kind: 'fs_restore', backup, path: file };
        } else {
          inverse = { kind: 'fs_remove', path: file };
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
        return { text: 'written', summary: `Wrote ${short(file, this.home)}`, inverse };
      }
      case 'delete_path': {
        const p = this.resolve(str('path'));
        if (!fs.existsSync(p)) throw new Error(`${str('path')} doesn't exist`);
        const trashed = moveToTrash(p, this.trashDir);
        return { text: 'removed', summary: `Removed ${short(p, this.home)}`, inverse: { kind: 'fs_move', from: trashed, to: p } };
      }
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }
}

function short(p: string, home: string) {
  const rel = path.relative(home, p);
  return rel ? `~/${rel.split(path.sep).join('/')}` : '~';
}
