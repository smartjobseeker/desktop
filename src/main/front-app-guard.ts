/**
 * A check that goes in front of every keystroke script on macOS and Windows:
 * is our browser the app in front?
 *
 * Keystrokes sent through the operating system (System Events, SendKeys) go
 * to whichever app has the keyboard. The Linux paths have asked the window
 * system first for a long time and type through the browser's own protocol
 * when the browser is not in front. On macOS and Windows nothing asked, so an
 * import that ran while its owner was writing an email typed into the email,
 * after a select-all and a delete.
 *
 * The check is part of the same script as the keystrokes, so nothing can
 * change between asking and typing, and it costs no extra process. When the
 * browser is not in front the script stops with `NOT_FRONT` in its error, and
 * the caller falls back to typing through the browser, as it does for any
 * other failure of the script. That is also what happens if the check itself
 * is wrong on some machine: the typing still works, only not through the
 * operating system.
 *
 * Clicks at screen coordinates get the same check, for the same reason: a
 * mouse event sent through the operating system lands on whatever window is
 * under that point. The click scripts stop with `NOT_FRONT` before the first
 * event, and the caller clicks through the browser instead.
 *
 * A text is typed a character at a time at a person's pace, so it takes
 * seconds, and a click into another app meanwhile would hand that app the rest
 * of it. The typing scripts therefore ask again before every keystroke, not
 * only before the first, and say in their error how many characters went in
 * (`typedBeforeNotFront`), so the caller types only the rest through the
 * browser.
 *
 * None of these scripts has been run on its own system by the people who
 * wrote them; see the review notes (3.1) before trusting them.
 */

/** In the error of a script that stopped because the browser was not in front. */
export const NOT_FRONT = "SJS_NOT_FRONT";

/**
 * AppleScript, for inside a `tell application "System Events"` block: stop
 * unless the process with this id is the frontmost app.
 *
 * Before a keystroke in the middle of a text, `typed` is how many characters
 * went in before it (`TypedCount`), and the error says so, also when System
 * Events cannot say which app is in front: the caller types the rest through
 * the browser, and a stop without the count would have it type the whole text
 * again.
 */
export function frontAppCheckAppleScript(browserPid: number, typed?: TypedCount): string {
  const front = "unix id of first application process whose frontmost is true";
  if (typed === undefined) {
    return `if (${front}) is not ${pid(browserPid)} then error "${NOT_FRONT}"`;
  }
  const stop = `"${NOT_FRONT} after " & ${countIn(typed)}`;
  return [
    "try",
    `set sjsFront to ${front}`,
    "on error sjsReason",
    `error ${stop} & ": could not ask: " & sjsReason`,
    "end try",
    `if sjsFront is not ${pid(browserPid)} then error ${stop}`,
  ].join("\n");
}

/**
 * How many characters went in before a check: a number, or `{ counter }`, an
 * expression of the script's own that holds it while the script runs (the
 * typing loops' counters, typing-scripts.ts). Never outside input: it is
 * written into the script as it is.
 */
export type TypedCount = number | { counter: string };

/**
 * JavaScript for Automation, for the start of a click script: stop unless the
 * process with this id is the frontmost app. A check that cannot run at all
 * stops the script the same way, so the caller never has to tell "not in
 * front" from "could not ask".
 */
export function frontAppCheckJxa(browserPid: number): string {
  return (
    `ObjC.import("AppKit"); ` +
    `var sjsFront; ` +
    `try { sjsFront = Number($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier); } ` +
    `catch (e) { throw new Error("${NOT_FRONT}: could not ask: " + e); } ` +
    `if (sjsFront !== ${pid(browserPid)}) { throw new Error("${NOT_FRONT}"); }`
  );
}

/** Whether a script stopped because the browser was not in front, or the check could not run. */
export function stoppedNotFront(error: unknown): boolean {
  return (error instanceof Error ? error.message : String(error)).includes(NOT_FRONT);
}

/**
 * How many characters a typing script put in before a check stopped it, in
 * the string's own units (`text.slice` takes it as it is): 0 when it stopped
 * before the first, and for any other failure, which has the browser type the
 * whole text again, as every failure did before the checks counted.
 */
export function typedBeforeNotFront(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  const match = message.match(new RegExp(`${NOT_FRONT} after (\\d+)`));
  return match ? Number(match[1]) : 0;
}

/**
 * PowerShell statements: stop unless the process with this id owns the
 * foreground window. Ends with a semicolon, ready to be followed by the
 * keystrokes.
 *
 * Written without a double quote, because the script travels as one
 * command-line argument and Windows mangles quotes inside those; the quote
 * the C# declaration needs is built from its character code.
 */
export function foregroundCheckPowerShell(browserPid: number): string {
  const lib = "$q + 'user32.dll' + $q";
  const declaration =
    `'[DllImport(' + ${lib} + ')] public static extern System.IntPtr GetForegroundWindow(); ` +
    `[DllImport(' + ${lib} + ')] public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint processId);'`;
  // Inside a try, so a check that cannot run (the type does not compile, the
  // call fails) stops the script with the same word as "not in front".
  return (
    `try { ` +
    `$q = [char]34; ` +
    `Add-Type -Namespace SJS -Name FrontApp -MemberDefinition (${declaration}); ` +
    `${foregroundComparison(browserPid)} ` +
    `} catch { throw ('${NOT_FRONT}: ' + $_) }; `
  );
}

/**
 * The Windows check again, as one statement, for before a keystroke in the
 * middle of a text: `typed` characters went in before it, and the error says
 * so. It uses the type `foregroundCheckPowerShell` adds, so it only goes after
 * that check, in the same script.
 */
export function foregroundRecheckPowerShell(browserPid: number, typed: TypedCount): string {
  // The count is joined on when the check fails, not written out here.
  // PowerShell's error output quotes the line of the script it stopped at,
  // and that line holds the check itself: only the message is to read as
  // "after N" (`typedBeforeNotFront`).
  return (
    `try { ${foregroundComparison(browserPid)} } ` +
    `catch { throw ('${NOT_FRONT} after ' + ${countIn(typed)} + ': ' + $_) }`
  );
}

/** Whether the foreground window is the browser's, given the type the check adds. */
function foregroundComparison(browserPid: number): string {
  return (
    `[uint32]$front = 0; ` +
    `[void][SJS.FrontApp]::GetWindowThreadProcessId([SJS.FrontApp]::GetForegroundWindow(), [ref]$front); ` +
    `if ($front -ne ${pid(browserPid)}) { throw 'other app in front' }`
  );
}

/** `typed` as the script is to read it. */
function countIn(typed: TypedCount): string {
  if (typeof typed !== "number") return typed.counter;
  if (!Number.isInteger(typed) || typed < 0) throw new Error("not a count of characters");
  return String(typed);
}

/** A process id as it may be written into a script: a positive whole number, nothing else. */
function pid(value: number): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error("no browser process to check");
  return value;
}
