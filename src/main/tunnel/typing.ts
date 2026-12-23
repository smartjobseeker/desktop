/**
 * Typing through the system's keyboard, or through the browser when it must not.
 */
import { foregroundCheckPowerShell, frontAppCheckAppleScript } from "../front-app-guard";
import { isPlainText } from "../page-focus";
import { runProc } from "./run-process";
import { browserPid, withDirectPageCdp } from "./chrome-window";
import { isChromeFocusedLinux } from "./linux-window";
import { log, send } from "./log";
import { deviceRulesHold, somePageHasKeyboard } from "./input-gate";

/**
 * Linux: type each character via xdotool with random delay between chars.
 * Produces real X11 keypress events, the same ones manual input does.
 */
async function typeViaXdotool(text: string, charDelayMs: number): Promise<void> {
  for (const ch of text) {
    await runProc("xdotool", ["type", "--delay", "0", "--", ch]);
    if (charDelayMs > 0) {
      const variance = charDelayMs * 0.4;
      const delay = charDelayMs + (Math.random() * 2 - 1) * variance;
      await new Promise((r) => setTimeout(r, Math.max(8, delay)));
    }
  }
}

/**
 * macOS: build a single AppleScript that issues `keystroke` + `delay` per
 * char. One osascript invocation total — avoids the ~150ms startup overhead
 * per character. Generates real OS-level key events through System Events.
 *
 * Note: requires Accessibility permission for the host app. Without it,
 * osascript fails and we fall back to CDP.
 */
async function typeViaOsascript(text: string, charDelayMs: number): Promise<void> {
  const escapeApplescript = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const lines: string[] = [];
  for (let i = 0; i < text.length; i++) {
    lines.push(`keystroke "${escapeApplescript(text[i])}"`);
    if (i < text.length - 1 && charDelayMs > 0) {
      const variance = charDelayMs * 0.4;
      const delay = Math.max(8, charDelayMs + (Math.random() * 2 - 1) * variance);
      lines.push(`delay ${(delay / 1000).toFixed(3)}`);
    }
  }
  // The keystrokes go to the app in front, so the script first makes sure
  // that is our browser (front-app-guard.ts).
  const script = `tell application "System Events"\n${frontAppCheckAppleScript(browserPid())}\n${lines.join("\n")}\nend tell`;
  await runProc("osascript", ["-e", script]);
}

/**
 * Windows: build a single PowerShell that calls SendKeys + Start-Sleep per
 * char. SendKeys synthesizes real Win32 keyboard events.
 */
async function typeViaSendKeys(text: string, charDelayMs: number): Promise<void> {
  // SendKeys reserves these chars; wrap them in {} to type literally.
  const sendKeysSpecial = /[+^~%(){}[\]]/;
  const stmts: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const wrapped = sendKeysSpecial.test(ch) ? `{${ch}}` : ch;
    // Single-quote escaping for PowerShell string literal
    const lit = wrapped.replace(/'/g, "''");
    stmts.push(`[System.Windows.Forms.SendKeys]::SendWait('${lit}')`);
    if (i < text.length - 1 && charDelayMs > 0) {
      const variance = charDelayMs * 0.4;
      const delay = Math.max(8, charDelayMs + (Math.random() * 2 - 1) * variance);
      stmts.push(`Start-Sleep -Milliseconds ${Math.floor(delay)}`);
    }
  }
  // The keystrokes go to the window in front, so the script first makes
  // sure that is our browser's (front-app-guard.ts).
  const script = `${foregroundCheckPowerShell(browserPid())}Add-Type -AssemblyName System.Windows.Forms; ${stmts.join("; ")}`;
  await runProc("powershell", ["-NoProfile", "-Command", script]);
}

/**
 * Clear the focused input via OS-level select-all + delete. Same path as
 * handleTypeText: xdotool / osascript / SendKeys produce real OS keyboard
 * events, with CDP as the fallback.
 */
export async function handleClearInput(): Promise<void> {
  const platform = process.platform;
  try {
    if (platform === "linux") {
      if (!(await isChromeFocusedLinux())) {
        log("Chrome not focused, clearing via CDP to avoid input leakage");
      } else {
        // xdotool can chain keys in a single call: ctrl+a then BackSpace
        await runProc("xdotool", ["key", "ctrl+a", "BackSpace"]);
        log("Cleared input via xdotool");
        return;
      }
    }
    if (platform === "darwin") {
      // System Events: Cmd+A select all, then key code 51 (delete/backspace)
      // Select-all and delete in whichever app is in front would empty
      // someone's document, so the script checks first (front-app-guard.ts).
      const script = `tell application "System Events"\n${frontAppCheckAppleScript(browserPid())}\nkeystroke "a" using command down\ndelay 0.05\nkey code 51\nend tell`;
      await runProc("osascript", ["-e", script]);
      log("Cleared input via osascript");
      return;
    }
    if (platform === "win32") {
      // SendKeys: ^a = Ctrl+A, {BACKSPACE} = backspace
      const script = `${foregroundCheckPowerShell(browserPid())}Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^a'); Start-Sleep -Milliseconds 50; [System.Windows.Forms.SendKeys]::SendWait('{BACKSPACE}')`;
      await runProc("powershell", ["-NoProfile", "-Command", script]);
      log("Cleared input via SendKeys");
      return;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`OS-level clearInput failed (${msg}), falling back to CDP`);
  }

  // CDP fallback
  await withDirectPageCdp("clearInput", 30_000, async (pageWs, nextId) => {
    const sendKey = (eventType: string, key: string, code: string, modifiers = 0) => {
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchKeyEvent",
          params: { type: eventType, key, code, modifiers },
        }),
      );
    };
    sendKey("keyDown", "a", "KeyA", 2); // Ctrl modifier
    sendKey("keyUp", "a", "KeyA", 2);
    await new Promise((r) => setTimeout(r, 50));
    sendKey("keyDown", "Backspace", "Backspace");
    sendKey("keyUp", "Backspace", "Backspace");
  });
  log("Cleared input via CDP");
}

/**
 * Press Enter via OS-level injection. Used for Send/Submit so submission
 * doesn't need a CDP attach either.
 */
async function pressEnterOsLevel(): Promise<void> {
  if (process.platform === "linux") {
    await runProc("xdotool", ["key", "Return"]);
  } else if (process.platform === "darwin") {
    await runProc("osascript", [
      "-e",
      `tell application "System Events"\n${frontAppCheckAppleScript(browserPid())}\nkey code 36\nend tell`,
    ]);
  } else if (process.platform === "win32") {
    await runProc("powershell", [
      "-NoProfile",
      "-Command",
      `${foregroundCheckPowerShell(browserPid())}Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('~')`,
    ]);
  } else {
    throw new Error(`Unsupported platform for OS-level Enter: ${process.platform}`);
  }
}

/**
 * Enter delivered to the page through the browser, for when no page has the
 * keyboard at the moment Enter is due (page-focus.ts).
 */
async function pressEnterThroughBrowser(): Promise<void> {
  await withDirectPageCdp("typeText", 10_000, async (pageWs, nextId) => {
    pageWs.send(
      JSON.stringify({
        id: nextId(),
        method: "Input.dispatchKeyEvent",
        params: { type: "keyDown", key: "Enter", code: "Enter", text: "\r" },
      }),
    );
    pageWs.send(
      JSON.stringify({
        id: nextId(),
        method: "Input.dispatchKeyEvent",
        params: { type: "keyUp", key: "Enter", code: "Enter" },
      }),
    );
  });
}

/**
 * Type text locally into Chrome via OS-level keyboard injection.
 *
 * - Linux:   xdotool          (real X11 events)
 * - macOS:   osascript        (System Events keystrokes)
 * - Windows: PowerShell SendKeys (Win32 keyboard events)
 *
 * Falls back to CDP Input.dispatchKeyEvent if the OS-level path fails.
 * OS-level input is the path a keyboard takes, so CDP is only the last
 * resort.
 *
 * If submitAfter is true, presses Enter at the end (also via OS-level).
 */
export async function handleTypeText(
  text: string,
  charDelayMs: number,
  submitAfter = false,
  requestId?: string,
): Promise<void> {
  const platform = process.platform;
  let osMethod: string | null = null;
  let osTyper: ((t: string, d: number) => Promise<void>) | null = null;
  if (platform === "linux") {
    osMethod = "xdotool";
    osTyper = typeViaXdotool;
  } else if (platform === "darwin") {
    osMethod = "osascript";
    osTyper = typeViaOsascript;
  } else if (platform === "win32") {
    osMethod = "SendKeys";
    osTyper = typeViaSendKeys;
  }

  // On Linux, xdotool/XTest sends keys to whichever window owns X focus —
  // so if the user has tabbed away to another app, our keystrokes would
  // leak into that app. Skip OS-level injection (and fall through to CDP)
  // when Chrome isn't currently focused.
  if (platform === "linux" && !(await isChromeFocusedLinux())) {
    log("Chrome not focused, typing via CDP to avoid input leakage");
    osTyper = null;
  }
  if (osTyper && !deviceRulesHold()) {
    log("The device's rules are not in the browser, typing via CDP");
    osTyper = null;
  }
  // The system gives typed text to whatever has the keyboard, and in the
  // address bar text is an address (page-focus.ts).
  if (osTyper && !isPlainText(text)) {
    log("The text holds a control character, typing via CDP");
    osTyper = null;
  }
  if (osTyper && !(await somePageHasKeyboard())) {
    log("No page has the keyboard focus, typing via CDP");
    osTyper = null;
  }

  if (osTyper) {
    try {
      if (text) await osTyper(text, charDelayMs);
      if (submitAfter) {
        // Brief settle so the page processes the typing event before we hit Enter.
        if (text) await new Promise((r) => setTimeout(r, 80 + Math.random() * 60));
        // Asked again: Enter is what opens an address, should the focus
        // have left the page while the text was typed.
        if (await somePageHasKeyboard()) await pressEnterOsLevel();
        else {
          log("No page has the keyboard focus, Enter via CDP");
          await pressEnterThroughBrowser();
        }
      }
      log(
        `Typed ${text.length} chars via ${osMethod}${submitAfter ? " + Enter" : ""} (${charDelayMs}ms/char)`,
      );
      if (requestId) send({ type: "typeTextResponse", requestId, success: true });
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`${osMethod} typing failed (${msg}), falling back to CDP`);
    }
  }

  await withDirectPageCdp("typeText", 30_000, async (pageWs, nextId) => {
    for (const char of text) {
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchKeyEvent",
          params: { type: "keyDown", text: char, key: char, code: "" },
        }),
      );
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchKeyEvent",
          params: { type: "keyUp", key: char, code: "" },
        }),
      );

      if (charDelayMs > 0) {
        const variance = charDelayMs * 0.4;
        const delay = charDelayMs + (Math.random() * 2 - 1) * variance;
        await new Promise((r) => setTimeout(r, Math.max(8, delay)));
      }
    }
    if (submitAfter) {
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchKeyEvent",
          params: { type: "keyDown", key: "Enter", code: "Enter", text: "\r" },
        }),
      );
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchKeyEvent",
          params: { type: "keyUp", key: "Enter", code: "Enter" },
        }),
      );
    }
  });
  log(
    `Typed ${text.length} chars locally via CDP${submitAfter ? " + Enter" : ""} (${charDelayMs}ms/char)`,
  );
  if (requestId) send({ type: "typeTextResponse", requestId, success: true });
}
