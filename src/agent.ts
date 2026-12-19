// The agent loop. Two backends share one desktop driver, one approval gate
// and one undo journal:
//   - Claude, through its native computer-use toolset;
//   - any OpenAI-compatible server (OpenAI, OpenRouter, Gemini, Ollama, LM Studio, vLLM…)
//     through a single function-calling "computer" tool.

import Anthropic from '@anthropic-ai/sdk';
import { ToolError } from '@anthropic-ai/sdk/helpers/beta/toolsets';
import type * as B from '@anthropic-ai/sdk/resources/beta';
import type { Desktop } from './desktop';
import { StoppedError } from './desktop';
import { FS_TOOLS, FS_TOOL_NAMES, FsTools } from './fsTools';
import type { Journal, Run } from './journal';

export const CLAUDE_MODEL = 'claude-opus-5-5';
const MAX_TURNS = 60;

export interface ModelConfig {
  provider: 'anthropic' | 'openai-compatible';
  /** e.g. claude-opus-5-5, or whatever your server calls the model (qwen2.5vl:7b, gpt-…, google/gemini-…) */
  model: string;
  /** OpenAI-compatible only, e.g. http://localhost:11434/v1 for Ollama */
  baseUrl?: string;
  apiKey?: string;
}

export const PRESETS: Record<string, Omit<ModelConfig, 'apiKey'> & { label: string; needsKey: boolean }> = {
  claude: { label: 'Claude (Anthropic)', provider: 'anthropic', model: CLAUDE_MODEL, needsKey: true },
  openai: { label: 'OpenAI', provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: '', needsKey: true },
  openrouter: { label: 'OpenRouter (any model)', provider: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', model: '', needsKey: true },
  gemini: { label: 'Google Gemini', provider: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: '', needsKey: true },
  ollama: { label: 'Ollama (local)', provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5vl:7b', needsKey: false },
  lmstudio: { label: 'LM Studio (local)', provider: 'openai-compatible', baseUrl: 'http://localhost:1234/v1', model: '', needsKey: false },
};

const platformName = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : process.platform;

export const SYSTEM = `You are Backstep, an assistant that operates the user's computer for them. You see the screen through screenshots and act with the mouse and keyboard.

Everything you do is recorded so the user can undo it, but the undo is only exact for some actions:
- File work (moving, renaming, creating, writing, deleting files and folders inside the home folder): always use the file tools, never drag files in Finder or Explorer. File tools are undone exactly.
- Typing text and Backspace/Delete are undone with the app's own undo.
- Clicks, Enter, shortcuts and drags can't be reversed. In Careful mode the user is asked to approve each of these before it happens; if they decline, don't retry it, ask what they want instead.

So: prefer the file tools for anything to do with files, and prefer typing over clicking through menus when either works.

Never do something that can't be taken back on the user's behalf without checking first: sending a message or email, posting, buying or paying, submitting a form to someone else, or deleting outside the home folder. Stop and ask in plain words instead.

Start with a screenshot unless the task is purely about files. Work in small steps and check the screen after anything that changes it. Before your first action, say in one short sentence what you're about to do. When you're done, say in one or two sentences what changed. The user is on ${platformName}.`;

export interface AgentEvents {
  say(text: string): void;
  status(text: string): void;
}

export class Agent {
  private fs: FsTools;
  busy = false;

  constructor(
    private config: ModelConfig,
    private desktop: Desktop,
    private journal: Journal,
    trashDir: string,
  ) {
    this.fs = new FsTools(trashDir);
  }

  stop() {
    this.desktop.stopped = true;
  }

  async run(prompt: string, before: string | undefined, ev: AgentEvents): Promise<Run> {
    if (this.busy) throw new Error('Already working on something');
    this.busy = true;
    this.desktop.stopped = false;
    this.desktop.allowRest = false;
    const run = this.journal.startRun(prompt, before);
    this.desktop.currentRun = run;
    try {
      const finished = this.config.provider === 'anthropic' ? await this.loopClaude(run, prompt, ev) : await this.loopCompat(run, prompt, ev);
      if (!finished) {
        this.journal.finish(run, 'stopped', `Stopped after ${MAX_TURNS} turns.`);
        ev.say(`I stopped after ${MAX_TURNS} turns. Say what to do next, or undo.`);
      }
      return run;
    } catch (e) {
      if (e instanceof StoppedError || this.desktop.stopped) {
        this.journal.finish(run, 'stopped');
        ev.say('Stopped. Everything so far is in the timeline if you want to undo it.');
      } else {
        const m = e instanceof Error ? e.message : String(e);
        this.journal.finish(run, 'error', m);
        ev.say(`Something went wrong: ${m}`);
      }
      return run;
    } finally {
      this.busy = false;
      this.desktop.currentRun = undefined;
    }
  }

  // ---------- Claude: native computer toolset ----------
  private async loopClaude(run: Run, prompt: string, ev: AgentEvents): Promise<boolean> {
    const client = new Anthropic({ apiKey: this.config.apiKey });
    const messages: B.BetaMessageParam[] = [{ role: 'user', content: prompt }];
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      if (this.desktop.stopped) throw new StoppedError();
      ev.status('Thinking…');
      const stream = client.beta.messages.stream({
        model: this.config.model || CLAUDE_MODEL,
        max_tokens: 32000,
        system: SYSTEM,
        thinking: { type: 'adaptive', display: 'updates' },
        output_config: { effort: 'medium' },
        betas: ['thinking-display-updates-2026-08-18', 'server-side-fallback-2026-07-01', 'context-management-2025-06-27'],
        fallbacks: 'default',
        context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] },
        tools: [this.desktop.toJSON(), ...FS_TOOLS],
        messages,
      });
      const msg = await stream.finalMessage();
      messages.push({ role: 'assistant', content: msg.content as B.BetaContentBlockParam[] });

      for (const b of msg.content) {
        if (b.type === 'text' && b.text.trim()) ev.say(b.text.trim());
        if (b.type === 'thinking' && b.thinking.trim()) ev.status(b.thinking.trim());
      }
      if (msg.stop_reason === 'refusal') {
        this.journal.finish(run, 'error', 'Claude declined this request.');
        ev.say('Claude declined this request.');
        return true;
      }
      if (msg.stop_reason !== 'tool_use') {
        this.journal.finish(run, 'done');
        return true;
      }

      const results: B.BetaToolResultBlockParam[] = [];
      for (const b of msg.content) {
        if (b.type !== 'tool_use') continue;
        if (this.desktop.stopped) throw new StoppedError();
        if (b.toolset_name === 'computer') {
          ev.status(b.name.replace(/_/g, ' '));
          results.push(await this.desktop.toolResult(b));
          if (this.desktop.stopped) throw new StoppedError();
        } else if (FS_TOOL_NAMES.has(b.name)) {
          const r = this.fileTool(run, b.name, b.input);
          results.push({ type: 'tool_result', tool_use_id: b.id, content: r.text, ...(r.error ? { is_error: true } : {}) });
        } else {
          results.push({ type: 'tool_result', tool_use_id: b.id, is_error: true, content: `Unknown tool ${b.name}` });
        }
      }
      messages.push({ role: 'user', content: results });
    }
    return false;
  }

  // ---------- Any OpenAI-compatible server ----------
  private async loopCompat(run: Run, prompt: string, ev: AgentEvents): Promise<boolean> {
    const base = (this.config.baseUrl || '').replace(/\/+$/, '');
    if (!base) throw new Error('Set the server URL for your model in settings.');
    if (!this.config.model) throw new Error('Set the model name in settings.');
    const { width, height } = this.desktop.shot;
    const tools = [
      { type: 'function', function: { name: 'computer', description: computerToolDescription(width, height), parameters: COMPUTER_PARAMS } },
      ...FS_TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })),
    ];
    const first = (await this.desktop.perform('screenshot', {})) as { data: string };
    const messages: CompatMessage[] = [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: [{ type: 'text', text: `${prompt}\n\n(Current screen attached, ${width}x${height} pixels.)` }, imagePart(first.data)] },
    ];

    for (let turn = 0; turn < MAX_TURNS; turn++) {
      if (this.desktop.stopped) throw new StoppedError();
      ev.status('Thinking…');
      trimImages(messages, 3);
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}) },
        body: JSON.stringify({ model: this.config.model, messages, tools, tool_choice: 'auto' }),
      });
      if (!res.ok) throw new Error(`${this.config.model} returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const data = (await res.json()) as { choices?: Array<{ message: CompatAssistant; finish_reason?: string }> };
      const msg = data.choices?.[0]?.message;
      if (!msg) throw new Error('The model returned no message.');
      messages.push({ role: 'assistant', content: msg.content ?? '', ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}) });
      const said = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (said) ev.say(said);
      if (!msg.tool_calls?.length) {
        this.journal.finish(run, 'done');
        return true;
      }

      const images: string[] = [];
      for (const call of msg.tool_calls) {
        if (this.desktop.stopped) throw new StoppedError();
        let args: Record<string, unknown>;
        try {
          args = JSON.parse(call.function.arguments || '{}');
        } catch {
          messages.push({ role: 'tool', tool_call_id: call.id, content: 'Error: arguments were not valid JSON. Try again.' });
          continue;
        }
        if (call.function.name === 'computer') {
          const action = String(args.action ?? '');
          ev.status(action.replace(/_/g, ' '));
          try {
            if (!MEMBERS.includes(action)) throw new ToolError(`Unknown action "${action}". Use one of: ${MEMBERS.join(', ')}`);
            const out = await this.desktop.perform(action as B.BetaComputerMemberName, normalizeArgs(args));
            if (out && typeof out === 'object' && 'data' in out) {
              images.push((out as { data: string }).data);
              messages.push({ role: 'tool', tool_call_id: call.id, content: 'Screenshot taken; it is attached in the next message.' });
            } else if (out && typeof out === 'object' && 'x' in out) {
              const p = out as { x: number; y: number };
              messages.push({ role: 'tool', tool_call_id: call.id, content: `X=${p.x},Y=${p.y}` });
            } else {
              messages.push({ role: 'tool', tool_call_id: call.id, content: typeof out === 'string' && out ? out : 'OK' });
            }
          } catch (e) {
            if (e instanceof StoppedError || this.desktop.stopped) throw new StoppedError();
            const text = e instanceof ToolError ? (typeof e.content === 'string' ? e.content : 'The action failed.') : e instanceof Error ? e.message : String(e);
            messages.push({ role: 'tool', tool_call_id: call.id, content: `Error: ${text}` });
          }
        } else if (FS_TOOL_NAMES.has(call.function.name)) {
          const r = this.fileTool(run, call.function.name, args);
          messages.push({ role: 'tool', tool_call_id: call.id, content: r.error ? `Error: ${r.text}` : r.text });
        } else {
          messages.push({ role: 'tool', tool_call_id: call.id, content: `Error: unknown tool ${call.function.name}` });
        }
      }
      // Most OpenAI-compatible servers only accept images in user messages.
      if (images.length) messages.push({ role: 'user', content: [{ type: 'text', text: `Screen after your actions (${width}x${height}):` }, ...images.map(imagePart)] });
    }
    return false;
  }

  private fileTool(run: Run, name: string, input: unknown): { text: string; error?: boolean } {
    try {
      const r = this.fs.run(name, (input ?? {}) as Record<string, unknown>);
      if (name !== 'list_folder') this.journal.record(run, name, r.summary, r.inverse);
      return { text: r.text };
    } catch (e) {
      return { text: e instanceof Error ? e.message : String(e), error: true };
    }
  }
}

// ---------- OpenAI-compatible helpers ----------
type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
interface CompatAssistant {
  content: string | null;
  tool_calls?: ToolCall[];
}
type CompatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | Part[] }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export const MEMBERS = [
  'screenshot', 'zoom', 'left_click', 'right_click', 'middle_click', 'double_click', 'triple_click',
  'left_click_drag', 'mouse_move', 'left_mouse_down', 'left_mouse_up', 'cursor_position', 'scroll',
  'type', 'key', 'hold_key', 'wait',
];

const XY_SCHEMA = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 };
export const COMPUTER_PARAMS = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: MEMBERS },
    coordinate: { ...XY_SCHEMA, description: '[x, y] in screenshot pixels, origin top-left' },
    start_coordinate: { ...XY_SCHEMA, description: 'left_click_drag: where the drag starts' },
    text: { type: 'string', description: 'type: the text to type. key/hold_key: a key or combo like "Return", "ctrl+s", "cmd+shift+t". Clicks/scroll: modifier keys to hold.' },
    scroll_direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
    scroll_amount: { type: 'number', description: 'scroll-wheel clicks' },
    region: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4, description: 'zoom: [x0, y0, x1, y1]' },
    duration: { type: 'number', description: 'hold_key/wait: seconds' },
    repeat: { type: 'number', description: 'key: how many times to press' },
  },
  required: ['action'],
};

function computerToolDescription(w: number, h: number) {
  return `Control the computer. Screenshots are ${w}x${h} pixels; all coordinates are in that space, origin top-left. Take a screenshot to see the screen. Use zoom to look closely at a small area. Text goes in with "type" (one undoable paste).`;
}

/** Local models often send numbers as strings or coordinates as "x,y". */
export function normalizeArgs(a: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a };
  delete out.action;
  const xy = (v: unknown) => {
    if (typeof v === 'string') v = v.split(/[ ,]+/).filter(Boolean).map(Number);
    if (Array.isArray(v) && v.length >= 2) return [Math.round(Number(v[0])), Math.round(Number(v[1]))];
    return undefined;
  };
  for (const k of ['coordinate', 'start_coordinate']) {
    if (k in out) {
      const v = xy(out[k]);
      if (v && v.every(Number.isFinite)) out[k] = v;
      else delete out[k];
    }
  }
  if (typeof out.region === 'string') out.region = (out.region as string).split(/[ ,]+/).map(Number);
  for (const k of ['scroll_amount', 'duration', 'repeat']) if (k in out) out[k] = Number(out[k]);
  for (const k of Object.keys(out)) if (out[k] === null || out[k] === '') delete out[k];
  return out;
}

function imagePart(b64: string): Part {
  return { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } };
}

/** Keep only the newest `keep` screenshots so local models don't run out of context. */
export function trimImages(messages: CompatMessage[], keep: number) {
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user' || typeof m.content === 'string') continue;
    m.content = m.content.map((p) => {
      if (p.type !== 'image_url') return p;
      seen++;
      return seen > keep ? { type: 'text', text: '(older screenshot removed)' } : p;
    });
  }
}

/** "undo", "undo that", "take it back", "revert": handled locally, no model call. */
export function isUndoRequest(text: string): boolean {
  return /^\s*(undo|take (that|it) back|revert|go back|put it back)\b/i.test(text);
}
