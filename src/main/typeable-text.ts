/**
 * Whether the system's typing command can type a text. What it cannot type
 * goes through the browser, which takes any character.
 *
 * - macOS: `keystroke` types only what the active keyboard layout has. People
 *   report an "a" for anything else, an é included, and no error. Which
 *   characters a layout has differs per layout, so only plain ASCII goes to
 *   it. Reports, not tried on a Mac.
 * - Windows: SendKeys gets its text one UTF-16 unit at a time. An emoji, like
 *   every character past U+FFFF, is two, and half of one is no character.
 * - Linux: xdotool gets whole characters and maps a key for each.
 */
export function systemCanType(text: string, platform: NodeJS.Platform): boolean {
  if (platform === "darwin") return /^[\x20-\x7E]*$/.test(text);
  if (platform === "win32") return !/[\uD800-\uDFFF]/.test(text);
  return true;
}
