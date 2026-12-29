/**
 * What typing, clearing and Enter send, as text and data: the scripts for
 * macOS and Windows, the loop Linux types in, and the key events the browser
 * gets.
 *
 * Kept apart from the code that runs them so their order can be checked
 * without a Mac or a Windows machine. Two rules hold in each:
 *
 * - The question whether our browser is the app in front (front-app-guard.ts)
 *   goes before every keystroke, not only the first. A text is typed at a
 *   person's pace and takes seconds, and a click into another app meanwhile
 *   would hand that app the rest of it.
 * - Whatever takes time to set up comes before the first question, so the
 *   first key follows it at once. On Windows loading SendKeys's assembly takes
 *   a moment; asked before it, the answer could be stale by the first key.
 *
 * Typing is a loop over one list of keys, so a script grows by a few
 * characters per character typed. A Windows command line holds at most 32,767
 * characters, and a check written out for every key took about 240 of them.
 */

import {
  NOT_FRONT,
  foregroundCheckPowerShell,
  foregroundRecheckPowerShell,
  frontAppCheckAppleScript,
} from "./front-app-guard";
import { sendKeysLiteral } from "./send-keys-script";

/** A pause of about `charDelayMs`, up to 40% either way, and never under 8 ms. */
export function charPause(charDelayMs: number): number {
  const variance = charDelayMs * 0.4;
  return Math.max(8, charDelayMs + (Math.random() * 2 - 1) * variance);
}

/** The pauses between the keys of a text of `count` characters, in milliseconds. */
function pausesBetween(count: number, charDelayMs: number): number[] {
  return Array.from({ length: Math.max(count - 1, 0) }, () =>
    charDelayMs > 0 ? Math.floor(charPause(charDelayMs)) : 0,
  );
}

const appleScriptString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * macOS: one AppleScript that types `text` through System Events, a keystroke
 * and a pause per character, asking before each keystroke whether the browser
 * is the app in front. One osascript run for the whole text: a run per
 * character would add about 150 ms to each.
 *
 * The characters go one per UTF-16 unit, which is one per character: only
 * plain ASCII reaches this (typeable-text.ts). AppleScript counts from 1, so
 * before key `i`, `i - 1` went in.
 */
export function osascriptTypingScript(
  text: string,
  charDelayMs: number,
  browserPid: number,
): string {
  const keys = text.split("");
  const pauses = pausesBetween(keys.length, charDelayMs).map((ms) => (ms / 1000).toFixed(3));
  return [
    `set sjsKeys to {${keys.map(appleScriptString).join(", ")}}`,
    `set sjsPauses to {${pauses.join(", ")}}`,
    `tell application "System Events"`,
    frontAppCheckAppleScript(browserPid),
    `repeat with i from 1 to ${keys.length}`,
    `if i > 1 then`,
    `delay (item (i - 1) of sjsPauses)`,
    frontAppCheckAppleScript(browserPid, { counter: "(i - 1)" }),
    `end if`,
    `keystroke (item i of sjsKeys)`,
    `end repeat`,
    `end tell`,
  ].join("\n");
}

/** macOS: select-all and delete, asking before each whether the browser is in front. */
export function osascriptClearScript(browserPid: number): string {
  return [
    `tell application "System Events"`,
    frontAppCheckAppleScript(browserPid),
    `keystroke "a" using command down`,
    `delay 0.05`,
    frontAppCheckAppleScript(browserPid, 1),
    `key code 51`,
    `end tell`,
  ].join("\n");
}

/** macOS: Enter, after the check. */
export function osascriptEnterScript(browserPid: number): string {
  return [
    `tell application "System Events"`,
    frontAppCheckAppleScript(browserPid),
    `key code 36`,
    `end tell`,
  ].join("\n");
}

/** Windows: what goes before the first check, so the check is right before the first key. */
const LOAD_SENDKEYS = "Add-Type -AssemblyName System.Windows.Forms; ";

/**
 * Windows: one PowerShell command that types `text` through SendKeys, asking
 * before every character whether the browser owns the foreground window. The
 * first check adds the type the later ones use. One key per UTF-16 unit, which
 * is one per character: no text with surrogates reaches this
 * (typeable-text.ts). `$i` counts the keys sent so far.
 */
export function sendKeysTypingScript(
  text: string,
  charDelayMs: number,
  browserPid: number,
): string {
  const keys = text.split("").map(sendKeysLiteral);
  const pauses = pausesBetween(keys.length, charDelayMs);
  return (
    LOAD_SENDKEYS +
    `$sjsKeys = @(${keys.join(", ")}); ` +
    `$sjsPauses = @(${pauses.join(", ")}); ` +
    foregroundCheckPowerShell(browserPid) +
    `for ($i = 0; $i -lt ${keys.length}; $i++) { ` +
    `if ($i -gt 0) { Start-Sleep -Milliseconds ($sjsPauses[$i - 1]); ` +
    `${foregroundRecheckPowerShell(browserPid, { counter: "$i" })} }; ` +
    `[System.Windows.Forms.SendKeys]::SendWait($sjsKeys[$i]) }`
  );
}

/**
 * The longest command line Windows takes is 32,767 characters, the program's
 * name included. A typing script longer than this is not tried, and the text
 * goes through the browser.
 */
export const WINDOWS_SCRIPT_LIMIT = 30_000;

/** Windows: select-all and delete, asking before each whether the browser is in front. */
export function sendKeysClearScript(browserPid: number): string {
  return (
    LOAD_SENDKEYS +
    foregroundCheckPowerShell(browserPid) +
    `[System.Windows.Forms.SendKeys]::SendWait('^a'); Start-Sleep -Milliseconds 50; ` +
    `${foregroundRecheckPowerShell(browserPid, 1)}; ` +
    `[System.Windows.Forms.SendKeys]::SendWait('{BACKSPACE}')`
  );
}

/** Windows: Enter, after the check. */
export function sendKeysEnterScript(browserPid: number): string {
  return (
    LOAD_SENDKEYS +
    foregroundCheckPowerShell(browserPid) +
    `[System.Windows.Forms.SendKeys]::SendWait('~')`
  );
}

/** What typing a character at a time needs from the system it runs on. */
export interface CharByCharSteps {
  /** Types one character (a whole code point). */
  type(char: string): Promise<unknown>;
  /** Whether the browser still has the keyboard. */
  stillInFront(): Promise<boolean>;
  /** The pause between two characters. */
  pause(): Promise<void>;
}

/**
 * Linux: types `text` a character at a time, asking right before every
 * character whether the browser still has the keyboard. When it has not,
 * stops with `NOT_FRONT` and how much of the text went in, in the string's
 * own units, so `text.slice` gives the rest.
 *
 * The caller asked once already, to choose this route; the question is asked
 * again before the first character because other checks ran in between.
 */
export async function typeCharByChar(text: string, steps: CharByCharSteps): Promise<void> {
  let typed = 0;
  for (const char of text) {
    if (typed > 0) await steps.pause();
    if (!(await steps.stillInFront())) throw new Error(`${NOT_FRONT} after ${typed}`);
    await steps.type(char);
    typed += char.length;
  }
}

/**
 * Select-all and delete through the browser, as the key events
 * `Input.dispatchKeyEvent` takes. Each carries the editing command it stands
 * for, and the command does the work: a shortcut sent this way is not one on
 * every system (on macOS Ctrl+A is not select-all, and Cmd+A is a menu's
 * shortcut, which these events do not reach). Checked in Chrome 159 on Linux:
 * an input, a textarea and an editable element end up empty, with one input
 * event each.
 */
export function cdpClearKeyEvents(): {
  selectAll: Record<string, unknown>[];
  remove: Record<string, unknown>[];
} {
  return {
    selectAll: [
      { type: "rawKeyDown", key: "a", code: "KeyA", commands: ["selectAll"] },
      { type: "keyUp", key: "a", code: "KeyA" },
    ],
    remove: [
      { type: "rawKeyDown", key: "Backspace", code: "Backspace", commands: ["deleteBackward"] },
      { type: "keyUp", key: "Backspace", code: "Backspace" },
    ],
  };
}
