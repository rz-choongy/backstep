// The computer toolset driver: real mouse, keyboard and screenshots, with
// every action recorded in the undo journal.

import { BetaAbstractComputerToolset20260801, ToolError } from '@anthropic-ai/sdk/helpers/beta/toolsets';
import { type ApprovalAsk, type Decision, type Mode, needsApproval } from './policy';
import type { BetaScreenshotResult, BetaToolsetCallContext } from '@anthropic-ai/sdk/helpers/beta/toolsets';
import type * as B from '@anthropic-ai/sdk/resources/beta';
import { Button, Key, Point, clipboard, keyboard, mouse, screen } from '@nut-tree-fork/nut-js';
import type { Inverse, Journal, Run } from './journal';
import { PASTE_COMBO, UNDO_COMBO, isEditingKey, parseCombo } from './keys';

type XY = [number, number];

export interface Capture {
  /** Whole primary screen, scaled to width x height, as base64 PNG. */
  full(width: number, height: number): Promise<string>;
  /** A region given in screenshot pixels, scaled to fit outW x outH, as base64 PNG. */
  region(rect: { x: number; y: number; width: number; height: number }, shot: { width: number; height: number }, outW: number, outH: number): Promise<string>;
}

export class StoppedError extends Error {
  constructor() {
    super('Stopped by you');
  }
}

const MAX_EDGE = 1280;

export class Desktop extends BetaAbstractComputerToolset20260801 {
  currentRun?: Run;
  stopped = false;
  mode: Mode = 'careful';
  /** Set per run when the user picks "Allow the rest of this task". */
  allowRest = false;
  /** For the on-screen overlay: what is about to happen and where (0..1 of the screen). */
  onAction?: (name: string, at?: { x: number; y: number }, text?: string) => void;
  approver?: (a: ApprovalAsk & { preview?: string; point?: { x: number; y: number } }) => Promise<Decision>;
  /** Screenshot size in pixels (what the model sees). */
  shot = { width: MAX_EDGE, height: 800 };
  /** nut.js mouse coordinate space. */
  private space = { width: 0, height: 0 };

  constructor(
    private journal: Journal,
    private capture: Capture,
    private platform: NodeJS.Platform = process.platform,
  ) {
    // The SDK asks who approves key/type/hold_key. Approval for every member, on both
    // backends, happens in gate() inside execute(), so its hook always hands off to that.
    super({ confirm: () => true });
    keyboard.config.autoDelayMs = 8;
    mouse.config.autoDelayMs = 20;
    mouse.config.mouseSpeed = 4000;
  }

  async init() {
    this.space = { width: await screen.width(), height: await screen.height() };
    const scale = Math.min(1, MAX_EDGE / Math.max(this.space.width, this.space.height));
    this.shot = { width: Math.round(this.space.width * scale), height: Math.round(this.space.height * scale) };
  }

  private toScreen([x, y]: XY): Point {
    return new Point(Math.round((x * this.space.width) / this.shot.width), Math.round((y * this.space.height) / this.shot.height));
  }

  private record(tool: string, summary: string, inverse: Inverse | null) {
    if (this.currentRun) this.journal.record(this.currentRun, tool, summary, inverse);
  }

  protected override async execute(ctx: BetaToolsetCallContext, name: B.BetaComputerMemberName, input: B.BetaComputerMemberInput) {
    if (this.stopped) throw new StoppedError();
    await this.gate(name, input as unknown as Record<string, unknown>);
    if (this.stopped) throw new StoppedError();
    const i = input as unknown as Record<string, unknown>;
    const at = (i.coordinate as XY | undefined) ?? undefined;
    this.onAction?.(name, at ? { x: at[0] / this.shot.width, y: at[1] / this.shot.height } : undefined, typeof i.text === 'string' ? i.text : undefined);
    return super.execute(ctx, name, input);
  }

  /** Careful mode: anything that can't be undone waits for the user's OK. */
  private async gate(name: string, input: Record<string, unknown>) {
    if (this.mode === 'auto' || this.allowRest || !this.approver) return;
    const ask = needsApproval(name, input);
    if (!ask) return;
    let preview: string | undefined;
    let point: { x: number; y: number } | undefined;
    if (ask.at) {
      // A 180px square around the target, shown at 2x with a marker where it will click.
      const [x, y] = ask.at;
      const r = 90;
      const rect = { x: Math.max(0, x - r), y: Math.max(0, y - r), width: r * 2, height: r * 2 };
      preview = await this.capture.region(rect, this.shot, 360, 360).catch(() => undefined);
      point = { x: (x - rect.x) * 2, y: (y - rect.y) * 2 };
    }
    const d = await this.approver({ ...ask, preview, point });
    if (d === 'allow-rest') this.allowRest = true;
    if (d === 'deny') {
      this.record(name, `Skipped (you said no): ${ask.summary}`, null);
      throw new ToolError("The user declined this action because it can't be undone. Don't retry it; ask them what they'd like instead.");
    }
  }

  /** Run one member by name. The OpenAI-compatible backend uses this; it goes through the same gate and journal. */
  async perform(name: B.BetaComputerMemberName, input: Record<string, unknown>) {
    return this.execute({}, name, input as unknown as B.BetaComputerMemberInput);
  }

  private keys(names: string[]) {
    return names.map((n) => (Key as unknown as Record<string, Key>)[n]);
  }

  private async withModifiers(mods: string | undefined | null, fn: () => Promise<unknown>) {
    const held = mods ? this.keys(parseCombo(mods)) : [];
    if (held.length) await keyboard.pressKey(...held);
    try {
      await fn();
    } finally {
      if (held.length) await keyboard.releaseKey(...held);
    }
  }

  private async clickAt(coord: XY | null | undefined, mods: string | null | undefined, btn: Button, times: number, label: string) {
    if (coord) await mouse.setPosition(this.toScreen(coord));
    await this.withModifiers(mods, async () => {
      for (let i = 0; i < times; i++) await mouse.click(btn);
    });
    const where = coord ? ` at ${coord[0]},${coord[1]}` : '';
    this.record(label, `${label[0].toUpperCase()}${label.slice(1)}${where}`, null);
  }

  // ---- screen ----
  protected override async screenshot(): Promise<BetaScreenshotResult> {
    return { data: await this.capture.full(this.shot.width, this.shot.height), mediaType: 'image/png' };
  }

  protected override async zoom(_ctx: BetaToolsetCallContext, input: B.BetaComputerZoomInput): Promise<BetaScreenshotResult> {
    const [x0, y0, x1, y1] = input.region as unknown as number[];
    const rect = { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0) || 1, height: Math.abs(y1 - y0) || 1 };
    const fit = Math.min(MAX_EDGE / rect.width, 800 / rect.height);
    return {
      data: await this.capture.region(rect, this.shot, Math.round(rect.width * fit), Math.round(rect.height * fit)),
      mediaType: 'image/png',
    };
  }

  protected override async cursor_position() {
    const p = await mouse.getPosition();
    return { x: Math.round((p.x * this.shot.width) / this.space.width), y: Math.round((p.y * this.shot.height) / this.space.height) };
  }

  // ---- mouse ----
  protected override async mouse_move(_c: BetaToolsetCallContext, input: B.BetaComputerMouseMoveInput) {
    await mouse.setPosition(this.toScreen(input.coordinate as XY));
  }
  protected override async left_click(_c: BetaToolsetCallContext, i: B.BetaComputerLeftClickInput) {
    await this.clickAt(i.coordinate as XY | undefined, i.text, Button.LEFT, 1, 'clicked');
  }
  protected override async right_click(_c: BetaToolsetCallContext, i: B.BetaComputerRightClickInput) {
    await this.clickAt(i.coordinate as XY | undefined, i.text, Button.RIGHT, 1, 'right-clicked');
  }
  protected override async middle_click(_c: BetaToolsetCallContext, i: B.BetaComputerMiddleClickInput) {
    await this.clickAt(i.coordinate as XY | undefined, i.text, Button.MIDDLE, 1, 'middle-clicked');
  }
  protected override async double_click(_c: BetaToolsetCallContext, i: B.BetaComputerDoubleClickInput) {
    await this.clickAt(i.coordinate as XY | undefined, i.text, Button.LEFT, 2, 'double-clicked');
  }
  protected override async triple_click(_c: BetaToolsetCallContext, i: B.BetaComputerTripleClickInput) {
    await this.clickAt(i.coordinate as XY | undefined, i.text, Button.LEFT, 3, 'triple-clicked');
  }
  protected override async left_click_drag(_c: BetaToolsetCallContext, i: B.BetaComputerLeftClickDragInput) {
    const from = i.start_coordinate as XY;
    const to = i.coordinate as XY;
    await this.withModifiers(i.text, async () => {
      await mouse.setPosition(this.toScreen(from));
      await mouse.pressButton(Button.LEFT);
      await mouse.setPosition(this.toScreen(to));
      await mouse.releaseButton(Button.LEFT);
    });
    this.record('drag', `Dragged ${from.join(',')} → ${to.join(',')}`, null);
  }
  protected override async left_mouse_down() {
    await mouse.pressButton(Button.LEFT);
  }
  protected override async left_mouse_up() {
    await mouse.releaseButton(Button.LEFT);
  }
  protected override async scroll(_c: BetaToolsetCallContext, i: B.BetaComputerScrollInput) {
    if (i.coordinate) await mouse.setPosition(this.toScreen(i.coordinate as XY));
    const n = Math.max(1, Math.min(30, Math.round(i.scroll_amount ?? 3)));
    await this.withModifiers(i.text, async () => {
      if (i.scroll_direction === 'up') await mouse.scrollUp(n);
      else if (i.scroll_direction === 'down') await mouse.scrollDown(n);
      else if (i.scroll_direction === 'left') await mouse.scrollLeft(n);
      else await mouse.scrollRight(n);
    });
  }

  // ---- keyboard ----
  /** Text goes in as one paste: one paste is one step in an app's undo history. */
  protected override async type_(_c: BetaToolsetCallContext, i: B.BetaComputerTypeInput) {
    const text = i.text;
    let saved: string | null = null;
    try {
      saved = await clipboard.getContent();
    } catch {
      saved = null;
    }
    await clipboard.setContent(text);
    const paste = this.keys(PASTE_COMBO(this.platform));
    await keyboard.pressKey(...paste);
    await keyboard.releaseKey(...paste);
    await sleep(150); // let the app read the clipboard before we put it back
    if (saved !== null) await clipboard.setContent(saved);
    const preview = text.length > 40 ? `${text.slice(0, 40)}…` : text;
    this.record('type', `Typed "${preview.replace(/\n/g, '⏎')}"`, { kind: 'app_undo' });
  }

  protected override async key(_c: BetaToolsetCallContext, i: B.BetaComputerKeyInput) {
    const names = parseCombo(i.text);
    const keys = this.keys(names);
    const times = Math.max(1, Math.min(100, i.repeat ?? 1));
    for (let n = 0; n < times; n++) {
      await keyboard.pressKey(...keys);
      await keyboard.releaseKey(...keys);
    }
    const label = times > 1 ? `${i.text} ×${times}` : i.text;
    // Each Backspace/Delete is its own undo step in most apps, so record one inverse per press.
    if (isEditingKey(names)) for (let n = 0; n < times; n++) this.record('key', `Pressed ${i.text}`, { kind: 'app_undo' });
    else this.record('key', `Pressed ${label}`, null);
  }

  protected override async hold_key(_c: BetaToolsetCallContext, i: B.BetaComputerHoldKeyInput) {
    const keys = this.keys(parseCombo(i.text));
    await keyboard.pressKey(...keys);
    await sleep(Math.min(10, i.duration) * 1000);
    await keyboard.releaseKey(...keys);
    this.record('key', `Held ${i.text}`, null);
  }

  protected override async wait(_c: BetaToolsetCallContext, i: B.BetaComputerWaitInput) {
    await sleep(Math.min(10, i.duration) * 1000);
  }

  /** Used by undo: press the app's own undo shortcut. */
  async appUndo() {
    const keys = this.keys(UNDO_COMBO(this.platform));
    await keyboard.pressKey(...keys);
    await keyboard.releaseKey(...keys);
    await sleep(120);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
