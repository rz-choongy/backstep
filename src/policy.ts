// Which actions can't be undone and so need the user's OK in Careful mode.
// Pure logic, no desktop access, so it is unit-tested.

import { parseCombo } from './keys';

type XY = [number, number];
export type Mode = 'careful' | 'auto';

export interface ApprovalAsk {
  /** Plain-words description shown on the approval card. */
  summary: string;
  /** Where on the screenshot the action lands, for the zoomed preview. */
  at?: XY;
}

export type Decision = 'allow' | 'deny' | 'allow-rest';

const CLICK_LABEL: Record<string, string> = {
  left_click: 'Click',
  right_click: 'Right-click',
  middle_click: 'Middle-click',
  double_click: 'Double-click',
  triple_click: 'Triple-click',
};

// Shortcuts that only copy, paste, undo, select, find or move focus: never gated.
const SAFE_WITH_MODIFIER = new Set(['C', 'V', 'Z', 'A', 'F', 'L', 'T', 'Tab', 'Left', 'Right', 'Up', 'Down', 'Home', 'End']);
const MODIFIERS = new Set(['LeftControl', 'LeftShift', 'LeftAlt', 'LeftSuper']);

export function needsApproval(name: string, input: Record<string, unknown>): ApprovalAsk | null {
  if (CLICK_LABEL[name]) {
    const at = input.coordinate as XY | undefined;
    const mods = typeof input.text === 'string' && input.text ? ` with ${input.text} held` : '';
    return { summary: `${CLICK_LABEL[name]}${at ? ` at ${at[0]},${at[1]}` : ' where the pointer is'}${mods}`, at };
  }
  if (name === 'left_click_drag') {
    const to = input.coordinate as XY;
    return { summary: `Drag from ${(input.start_coordinate as XY).join(',')} to ${to.join(',')}`, at: to };
  }
  if (name === 'left_mouse_up') return { summary: 'Release the mouse button (finishes a drag or click)' };
  if (name === 'key' || name === 'hold_key') {
    const combo = String(input.text ?? '');
    let keys: string[];
    try {
      keys = parseCombo(combo);
    } catch {
      return { summary: `Press ${combo}` };
    }
    const main = keys.filter((k) => !MODIFIERS.has(k));
    const hasMod = keys.some((k) => MODIFIERS.has(k));
    const isEnter = main.some((k) => k === 'Return' || k === 'Enter');
    const risky = isEnter || (hasMod && !main.every((k) => SAFE_WITH_MODIFIER.has(k))) || name === 'hold_key';
    return risky ? { summary: `Press ${combo}${isEnter ? ' (this often sends or submits)' : ''}` } : null;
  }
  return null;
}
