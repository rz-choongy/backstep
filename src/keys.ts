// Map the model's key names ("ctrl+s", "Return", "alt+Tab") to nut.js keys.
// Kept free of nut.js imports so it can be unit-tested anywhere.

const ALIASES: Record<string, string> = {
  ctrl: 'LeftControl',
  control: 'LeftControl',
  shift: 'LeftShift',
  alt: 'LeftAlt',
  option: 'LeftAlt',
  opt: 'LeftAlt',
  super: 'LeftSuper',
  cmd: 'LeftSuper',
  command: 'LeftSuper',
  meta: 'LeftSuper',
  win: 'LeftSuper',
  windows: 'LeftSuper',
  return: 'Return',
  enter: 'Enter',
  kp_enter: 'Enter',
  tab: 'Tab',
  esc: 'Escape',
  escape: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  space: 'Space',
  ' ': 'Space',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  page_up: 'PageUp',
  pagedown: 'PageDown',
  page_down: 'PageDown',
  insert: 'Insert',
  minus: 'Minus',
  '-': 'Minus',
  equal: 'Equal',
  '=': 'Equal',
  plus: 'Equal',
  comma: 'Comma',
  ',': 'Comma',
  period: 'Period',
  '.': 'Period',
  slash: 'Slash',
  '/': 'Slash',
  backslash: 'Backslash',
  '\\': 'Backslash',
  semicolon: 'Semicolon',
  ';': 'Semicolon',
  quote: 'Quote',
  apostrophe: 'Quote',
  "'": 'Quote',
  grave: 'Grave',
  '`': 'Grave',
  bracketleft: 'LeftBracket',
  '[': 'LeftBracket',
  bracketright: 'RightBracket',
  ']': 'RightBracket',
  capslock: 'CapsLock',
  caps_lock: 'CapsLock',
};

/** Returns nut.js Key enum member names, modifiers first. Throws on an unknown key. */
export function parseCombo(combo: string): string[] {
  const parts = combo === '+' ? ['plus'] : combo.split('+').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error('empty key');
  return parts.map(keyName);
}

export function keyName(raw: string): string {
  const k = raw.toLowerCase();
  if (ALIASES[k]) return ALIASES[k];
  if (/^[a-z]$/.test(k)) return k.toUpperCase();
  if (/^[0-9]$/.test(k)) return `Num${k}`;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(k)) return k.toUpperCase();
  throw new Error(`I don't know the key "${raw}"`);
}

/** Keys whose effect an app's own undo reverses. */
export function isEditingKey(names: string[]): boolean {
  return names.length === 1 && (names[0] === 'Backspace' || names[0] === 'Delete');
}

export const UNDO_COMBO = (platform: NodeJS.Platform) => (platform === 'darwin' ? ['LeftSuper', 'Z'] : ['LeftControl', 'Z']);
export const PASTE_COMBO = (platform: NodeJS.Platform) => (platform === 'darwin' ? ['LeftSuper', 'V'] : ['LeftControl', 'V']);
