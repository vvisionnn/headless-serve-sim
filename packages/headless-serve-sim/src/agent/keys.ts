import { US_KEYBOARD_MAP, type KeyEvent } from "../text-to-keys";

const MODIFIERS: Record<string, number> = {
  ctrl: 0xe0,
  control: 0xe0,
  shift: 0xe1,
  alt: 0xe2,
  option: 0xe2,
  opt: 0xe2,
  cmd: 0xe3,
  command: 0xe3,
  meta: 0xe3,
};

/** Named keys, as HID keyboard usages. */
const NAMED: Record<string, number> = {
  enter: 0x28,
  return: 0x28,
  escape: 0x29,
  esc: 0x29,
  delete: 0x2a,
  backspace: 0x2a,
  tab: 0x2b,
  space: 0x2c,
  forwarddelete: 0x4c,
  right: 0x4f,
  left: 0x50,
  down: 0x51,
  up: 0x52,
  pageup: 0x4b,
  pagedown: 0x4e,
  home: 0x4a,
  end: 0x4d,
};

function usageOf(key: string): number {
  const named = NAMED[key.toLowerCase()];
  if (named !== undefined) return named;
  const char = US_KEYBOARD_MAP[key.length === 1 ? key.toLowerCase() : ""];
  if (char) return char.usage;
  throw new Error(
    `Unknown key "${key}". Use a character or one of: ${Object.keys(NAMED).join(", ")}, with modifiers like cmd+a.`,
  );
}

/** Key events for a combo like "enter", "a" or "cmd+shift+z". */
export function keyComboEvents(combo: string): KeyEvent[] {
  const parts = combo
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  const key = parts.pop();
  if (!key) throw new Error("No key given");
  const mods = parts.map((m) => {
    const usage = MODIFIERS[m.toLowerCase()];
    if (usage === undefined)
      throw new Error(`Unknown modifier "${m}". Use cmd, shift, ctrl or alt.`);
    return usage;
  });
  const usage = usageOf(key);
  return [
    ...mods.map((u) => ({ type: "down" as const, usage: u })),
    { type: "down", usage },
    { type: "up", usage },
    ...mods.reverse().map((u) => ({ type: "up" as const, usage: u })),
  ];
}
