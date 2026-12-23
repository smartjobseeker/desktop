/**
 * Whether the system's typing command can type a text.
 *
 * An emoji, like every character past U+FFFF, is two units in a JavaScript
 * string and is on no keyboard. The macOS and Windows commands get their text
 * one unit at a time, and half an emoji is no character. Handing them a whole
 * one is no way out: `keystroke` on macOS types only what the keyboard layout
 * has, and nothing says SendKeys does better. xdotool gets whole characters
 * and maps a key for each, so Linux types them.
 */
export function systemCanType(text: string, platform: NodeJS.Platform): boolean {
  if (platform !== "darwin" && platform !== "win32") return true;
  return !/[\uD800-\uDFFF]/.test(text);
}
