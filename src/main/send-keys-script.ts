/**
 * The statements that type text on Windows, as text.
 *
 * Kept apart from the code that runs them so the quoting can be checked
 * without a Windows machine.
 */

/**
 * A PowerShell string that holds exactly `value`.
 *
 * PowerShell ends a single-quoted string at a curly quote as well as at a
 * straight one: ' and the four from U+2018 to U+201B all count. Each is
 * written twice to stand for itself. Left single, the script stops parsing, or
 * types part of itself into the page.
 */
export function powerShellString(value: string): string {
  return `'${value.replace(/['\u2018-\u201B]/g, "$&$&")}'`;
}

/** The characters SendKeys reserves, which it types only inside braces. */
const SENDKEYS_SPECIAL = /[+^~%(){}[\]]/;

/**
 * What SendKeys is to be given for one character (one UTF-16 unit: the
 * caller sends no text with surrogates, typeable-text.ts), as a PowerShell
 * string that holds it.
 */
export function sendKeysLiteral(ch: string): string {
  return powerShellString(SENDKEYS_SPECIAL.test(ch) ? `{${ch}}` : ch);
}
