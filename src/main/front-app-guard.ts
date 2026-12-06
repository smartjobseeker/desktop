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
 * Neither script has been run on its own system by the people who wrote it;
 * see the review notes (3.1) before trusting it.
 */

/** In the error of a script that stopped because the browser was not in front. */
export const NOT_FRONT = "SJS_NOT_FRONT";

/**
 * AppleScript, for inside a `tell application "System Events"` block: stop
 * unless the process with this id is the frontmost app.
 */
export function frontAppCheckAppleScript(browserPid: number): string {
  return `if (unix id of first application process whose frontmost is true) is not ${pid(browserPid)} then error "${NOT_FRONT}"`;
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
  return (
    `$q = [char]34; ` +
    `Add-Type -Namespace SJS -Name FrontApp -MemberDefinition (${declaration}); ` +
    `[uint32]$front = 0; ` +
    `[void][SJS.FrontApp]::GetWindowThreadProcessId([SJS.FrontApp]::GetForegroundWindow(), [ref]$front); ` +
    `if ($front -ne ${pid(browserPid)}) { throw '${NOT_FRONT}' }; `
  );
}

/** A process id as it may be written into a script: a positive whole number, nothing else. */
function pid(value: number): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error("no browser process to check");
  return value;
}
