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

/**
 * One SendKeys call per character, with a varying pause between them of about
 * `charDelayMs`. `beforeKey`, when given, makes the statement that goes in
 * front of every character but the first, from how many went in before it:
 * the check that the browser is still in front (front-app-guard.ts).
 */
export function sendKeysStatements(
  text: string,
  charDelayMs: number,
  beforeKey?: (typed: number) => string,
): string {
  // SendKeys reserves these chars; wrap them in {} to type literally.
  const sendKeysSpecial = /[+^~%(){}[\]]/;
  const stmts: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const keys = sendKeysSpecial.test(ch) ? `{${ch}}` : ch;
    if (i > 0 && beforeKey) stmts.push(beforeKey(i));
    stmts.push(`[System.Windows.Forms.SendKeys]::SendWait(${powerShellString(keys)})`);
    if (i < text.length - 1 && charDelayMs > 0) {
      const variance = charDelayMs * 0.4;
      const delay = Math.max(8, charDelayMs + (Math.random() * 2 - 1) * variance);
      stmts.push(`Start-Sleep -Milliseconds ${Math.floor(delay)}`);
    }
  }
  return stmts.join("; ");
}
