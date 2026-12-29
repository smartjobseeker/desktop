/**
 * Typing through the system's keyboard, or through the browser when it must not.
 */
import { NOT_FRONT, typedBeforeNotFront } from "../front-app-guard";
import { isPlainText } from "../page-focus";
import { systemCanType } from "../typeable-text";
import {
  WINDOWS_SCRIPT_LIMIT,
  cdpClearKeyEvents,
  charPause,
  osascriptClearScript,
  osascriptEnterScript,
  osascriptTypingScript,
  sendKeysClearScript,
  sendKeysEnterScript,
  sendKeysTypingScript,
  typeCharByChar,
} from "../typing-scripts";
import { runProc } from "./run-process";
import { browserPid, withDirectPageCdp } from "./chrome-window";
import { isChromeFocusedLinux } from "./linux-window";
import { log, send } from "./log";
import { deviceRulesHold, somePageHasKeyboard, systemInputOff } from "./input-gate";

/**
 * Linux: type each character via xdotool with random delay between chars.
 * Produces real X11 keypress events, the same ones manual input does. The
 * window system is asked before every character whether Chrome still has the
 * keyboard (typing-scripts.ts).
 */
async function typeViaXdotool(text: string, charDelayMs: number): Promise<void> {
  await typeCharByChar(text, {
    type: (ch) => runProc("xdotool", ["type", "--delay", "0", "--", ch]),
    stillInFront: () => isChromeFocusedLinux(),
    pause: () =>
      charDelayMs > 0
        ? new Promise((r) => setTimeout(r, charPause(charDelayMs)))
        : Promise.resolve(),
  });
}

/**
 * macOS: one AppleScript that issues a keystroke and a delay per character,
 * through System Events, each keystroke after the check that our browser is
 * the app in front (typing-scripts.ts).
 *
 * Note: requires Accessibility permission for the host app. Without it,
 * osascript fails and we fall back to CDP.
 */
async function typeViaOsascript(text: string, charDelayMs: number): Promise<void> {
  await runProc("osascript", ["-e", osascriptTypingScript(text, charDelayMs, browserPid())]);
}

/**
 * Windows: one PowerShell command that calls SendKeys and Start-Sleep per
 * character, each after the check that our browser owns the foreground window
 * (typing-scripts.ts). SendKeys synthesizes real Win32 keyboard events.
 */
async function typeViaSendKeys(text: string, charDelayMs: number): Promise<void> {
  const script = sendKeysTypingScript(text, charDelayMs, browserPid());
  // Windows refuses a longer command line, and nothing would be typed.
  if (script.length > WINDOWS_SCRIPT_LIMIT) {
    throw new Error(`the text makes a ${script.length}-character script, too long for Windows`);
  }
  await runProc("powershell", ["-NoProfile", "-Command", script]);
}

/**
 * Clear the focused input via OS-level select-all + delete. Same path as
 * handleTypeText: xdotool / osascript / SendKeys produce real OS keyboard
 * events, with CDP as the fallback, and CDP only where input through the
 * system is off (input-gate.ts).
 */
export async function handleClearInput(): Promise<void> {
  const platform = process.platform;
  const off = systemInputOff();
  if (off) log(`${off}, clearing via CDP`);
  else {
    try {
      if (await clearThroughSystem(platform)) return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`OS-level clearInput failed (${msg}), falling back to CDP`);
    }
  }

  // CDP fallback: key events that carry their editing command (typing-scripts.ts)
  const { selectAll, remove } = cdpClearKeyEvents();
  await withDirectPageCdp("clearInput", 30_000, async (pageWs, nextId) => {
    const dispatch = (params: Record<string, unknown>) =>
      pageWs.send(JSON.stringify({ id: nextId(), method: "Input.dispatchKeyEvent", params }));
    selectAll.forEach(dispatch);
    await new Promise((r) => setTimeout(r, 50));
    remove.forEach(dispatch);
  });
  log("Cleared input via CDP");
}

/**
 * Select-all and delete through the system's keyboard. False when it was not
 * tried (the log says why), and throws when it failed: either way the caller
 * clears through the browser instead.
 */
async function clearThroughSystem(platform: NodeJS.Platform): Promise<boolean> {
  if (platform === "linux") {
    if (!(await isChromeFocusedLinux())) {
      log("Chrome not focused, clearing via CDP to avoid input leakage");
      return false;
    }
    // xdotool can chain keys in a single call: ctrl+a then BackSpace
    await runProc("xdotool", ["key", "ctrl+a", "BackSpace"]);
    log("Cleared input via xdotool");
    return true;
  }
  if (platform === "darwin") {
    // System Events: Cmd+A select all, then key code 51 (delete/backspace).
    // Select-all and delete in whichever app is in front would empty
    // someone's document, so the script checks before each (typing-scripts.ts).
    await runProc("osascript", ["-e", osascriptClearScript(browserPid())]);
    log("Cleared input via osascript");
    return true;
  }
  if (platform === "win32") {
    // SendKeys: ^a = Ctrl+A, {BACKSPACE} = backspace, each after the check
    await runProc("powershell", ["-NoProfile", "-Command", sendKeysClearScript(browserPid())]);
    log("Cleared input via SendKeys");
    return true;
  }
  return false;
}

/**
 * Press Enter via OS-level injection. Used for Send/Submit so submission
 * doesn't need a CDP attach either.
 */
async function pressEnterOsLevel(): Promise<void> {
  if (process.platform === "linux") {
    // Asked again, as before every keystroke of the text (typing-scripts.ts):
    // Enter in another app would send or confirm something there.
    if (!(await isChromeFocusedLinux())) throw new Error(NOT_FRONT);
    await runProc("xdotool", ["key", "Return"]);
  } else if (process.platform === "darwin") {
    await runProc("osascript", ["-e", osascriptEnterScript(browserPid())]);
  } else if (process.platform === "win32") {
    await runProc("powershell", ["-NoProfile", "-Command", sendKeysEnterScript(browserPid())]);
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
 * resort, except on macOS and Windows while input through the system is off
 * on the device (input-gate.ts). When the OS-level path stops in the middle
 * of the text because the browser left the front, CDP types the rest.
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

  const off = systemInputOff();
  if (osTyper && off) {
    log(`${off}, typing via CDP`);
    osTyper = null;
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
  if (osTyper && !systemCanType(text, platform)) {
    log("The text holds a character the system cannot type, typing via CDP");
    osTyper = null;
  }
  if (osTyper && !(await somePageHasKeyboard())) {
    log("No page has the keyboard focus, typing via CDP");
    osTyper = null;
  }

  // What is left for the browser to type: all of it, unless the OS-level path
  // stopped part of the way through.
  let rest = text;
  if (osTyper) {
    let typedAll = false;
    const started = Date.now();
    try {
      if (text) await osTyper(text, charDelayMs);
      typedAll = true;
      const tookMs = Date.now() - started;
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
      // The time a character took, against the pace asked: the server waits
      // about the pace plus 30 ms a character before it goes on.
      log(
        `Typed ${text.length} chars via ${osMethod}${submitAfter ? " + Enter" : ""} in ${tookMs} ms` +
          ` (${charDelayMs}ms/char asked, ${text ? Math.round(tookMs / text.length) : 0}ms/char taken)`,
      );
      if (requestId) send({ type: "typeTextResponse", requestId, success: true });
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Typed again from the start, the part that went in would be there twice.
      const typed = typedAll ? text.length : typedBeforeNotFront(err);
      rest = text.slice(typed);
      log(
        typedAll
          ? `${osMethod} Enter failed (${msg}), Enter via CDP`
          : `${osMethod} typing failed (${msg}), falling back to CDP` +
              (typed > 0 ? ` for the last ${rest.length} of ${text.length} chars` : ""),
      );
    }
  }

  // Long enough for the whole text at its pace. A fixed 30 s stopped a text of
  // about 400 characters at 75 ms each, and the keys after it went nowhere.
  const cdpTimeoutMs = 30_000 + rest.length * (Math.max(charDelayMs, 0) * 1.4 + 20);
  await withDirectPageCdp("typeText", cdpTimeoutMs, async (pageWs, nextId) => {
    for (const char of rest) {
      // Closed (by the timeout), a send is dropped without an error.
      if (pageWs.readyState !== pageWs.OPEN) throw new Error("the page's connection closed");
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

      if (charDelayMs > 0) await new Promise((r) => setTimeout(r, charPause(charDelayMs)));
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
    `Typed ${rest.length} chars locally via CDP${submitAfter ? " + Enter" : ""} (${charDelayMs}ms/char)`,
  );
  if (requestId) send({ type: "typeTextResponse", requestId, success: true });
}
