import { describe, expect, it } from 'vitest';
import { COMPUTER_PARAMS, MEMBERS, isUndoRequest, normalizeArgs, trimImages } from '../src/agent';

describe('OpenAI-compatible backend helpers', () => {
  it('cleans up sloppy local-model arguments', () => {
    expect(normalizeArgs({ action: 'left_click', coordinate: '120, 340' })).toEqual({ coordinate: [120, 340] });
    expect(normalizeArgs({ action: 'scroll', coordinate: [1.6, 2.2], scroll_amount: '3', scroll_direction: 'down', text: '' })).toEqual({ coordinate: [2, 2], scroll_amount: 3, scroll_direction: 'down' });
    expect(normalizeArgs({ action: 'left_click', coordinate: 'nowhere' })).toEqual({});
  });
  it('keeps only the newest screenshots', () => {
    const img = { type: 'image_url' as const, image_url: { url: 'data:' } };
    const msgs = [1, 2, 3, 4, 5].map(() => ({ role: 'user' as const, content: [img] }));
    trimImages(msgs, 2);
    const kept = msgs.map((m) => m.content[0].type);
    expect(kept).toEqual(['text', 'text', 'text', 'image_url', 'image_url']);
  });
  it('exposes every computer action', () => {
    expect(MEMBERS.length).toBe(17);
    expect((COMPUTER_PARAMS.properties.action as { enum: string[] }).enum).toEqual(MEMBERS);
  });
  it('spots undo requests', () => {
    for (const t of ['undo', 'Undo that', 'take it back', 'revert please']) expect(isUndoRequest(t)).toBe(true);
    expect(isUndoRequest('open the undo menu in Word')).toBe(false);
  });
});

import { parseTextToolCalls } from '../src/agent';
describe('text tool calls (models without tool calling)', () => {
  it('reads a fenced calls block', () => {
    const r = parseTextToolCalls('Making the folders.\n```json\n{"calls":[{"tool":"make_folder","args":{"path":"~/a"}}]}\n```');
    expect(r.say).toBe('Making the folders.');
    expect(r.calls).toEqual([{ name: 'make_folder', args: { path: '~/a' } }]);
  });
  it('reads a bare single call and a list', () => {
    expect(parseTextToolCalls('{"tool":"computer","args":{"action":"screenshot"}}').calls[0].name).toBe('computer');
    expect(parseTextToolCalls('[{"name":"list_folder","arguments":{"path":"~"}}]').calls[0].args).toEqual({ path: '~' });
  });
  it('treats prose with no JSON as the final answer', () => {
    expect(parseTextToolCalls('All done, moved 4 files.').calls).toEqual([]);
  });
});
