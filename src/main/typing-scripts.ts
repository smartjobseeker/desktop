/**
 * What typing and clearing send, as text and data: the scripts for macOS and
 * Windows, the loop Linux types in, and the key events the browser gets.
 *
 * Kept apart from the code that runs them so their order can be checked
 * without a Mac or a Windows machine. The question whether our browser is the
 * app in front (front-app-guard.ts) goes before every keystroke, not only the
 * first: a text is typed at a person's pace and takes seconds, and a click
 * into another app meanwhile would hand that app the rest of it.
 */

import {
  NOT_FRONT,
  foregroundCheckPowerShell,
  foregroundRecheckPowerShell,
  frontAppCheckAppleScript,
} from "./front-app-guard";
import { sendKeysStatements } from "./send-keys-script";

/** A pause of about `charDelayMs`, up to 40% either way, and never under 8 ms. */
export function charPause(charDelayMs: number): number {
  const variance = charDelayMs * 0.4;
  return Math.max(8, charDelayMs + (Math.random() * 2 - 1) * variance);
}

const appleScriptString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * macOS: one AppleScript that types `text` through System Events, a keystroke
 * and a pause per character, asking before each keystroke whether the browser
 * is the app in front. One osascript run for the whole text: a run per
 * character would add about 150 ms to each.
 */
export function osascriptTypingScript(
  text: string,
  charDelayMs: number,
  browserPid: number,
): string {
  const lines: string[] = [];
  for (let i = 0; i < text.length; i++) {
    lines.push(frontAppCheckAppleScript(browserPid, i === 0 ? undefined : i));
    lines.push(`keystroke ${appleScriptString(text[i])}`);
    if (i < text.length - 1 && charDelayMs > 0) {
      lines.push(`delay ${(charPause(charDelayMs) / 1000).toFixed(3)}`);
    }
  }
  return `tell application "System Events"\n${lines.join("\n")}\nend tell`;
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

/**
 * Windows: one PowerShell command that types `text` through SendKeys, asking
 * before every character whether the browser owns the foreground window. The
 * first check adds the type the later ones use.
 */
export function sendKeysTypingScript(
  text: string,
  charDelayMs: number,
  browserPid: number,
): string {
  const keys = sendKeysStatements(text, charDelayMs, (typed) =>
    foregroundRecheckPowerShell(browserPid, typed),
  );
  return `${foregroundCheckPowerShell(browserPid)}Add-Type -AssemblyName System.Windows.Forms; ${keys}`;
}

/** Windows: select-all and delete, asking before each whether the browser is in front. */
export function sendKeysClearScript(browserPid: number): string {
  return (
    `${foregroundCheckPowerShell(browserPid)}Add-Type -AssemblyName System.Windows.Forms; ` +
    `[System.Windows.Forms.SendKeys]::SendWait('^a'); Start-Sleep -Milliseconds 50; ` +
    `${foregroundRecheckPowerShell(browserPid, 1)}; ` +
    `[System.Windows.Forms.SendKeys]::SendWait('{BACKSPACE}')`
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
 * Linux: types `text` a character at a time, asking before every character
 * but the first whether the browser still has the keyboard (the caller asked
 * before the first). When it has not, stops with `NOT_FRONT` and how much of
 * the text went in, in the string's own units, so `text.slice` gives the rest.
 */
export async function typeCharByChar(text: string, steps: CharByCharSteps): Promise<void> {
  let typed = 0;
  for (const char of text) {
    if (typed > 0) {
      await steps.pause();
      if (!(await steps.stillInFront())) throw new Error(`${NOT_FRONT} after ${typed}`);
    }
    await steps.type(char);
    typed += char.length;
  }
}

/**
 * Select-all and delete through the browser, as the key events
 * `Input.dispatchKeyEvent` takes. Each carries the editing command it stands
 * for, and the command does the work: a shortcut sent this way is not one on
 * every system (on macOS Ctrl+A moves to the start of the line, and the
 * browser takes no system shortcut from these events). Checked in Chrome 159
 * on Linux: an input, a textarea and an editable element end up empty, with
 * one input event each.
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
