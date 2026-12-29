/**
 * The statements that type text on Windows.
 *
 * That PowerShell reads these strings back as the same text, and runs none of
 * it, was checked in a PowerShell container; nothing was typed on Windows.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { powerShellString, sendKeysStatements } from "../send-keys-script";

const send = (literal: string) => `[System.Windows.Forms.SendKeys]::SendWait(${literal})`;

describe("a PowerShell string", () => {
  it("doubles every character PowerShell takes for a single quote", () => {
    for (const quote of ["'", "\u2018", "\u2019", "\u201A", "\u201B"]) {
      assert.equal(powerShellString(`a${quote}b`), `'a${quote}${quote}b'`);
    }
  });

  it("leaves everything else alone", () => {
    assert.equal(
      powerShellString('$x `n "q" \u201Cq\u201D \u00E9'),
      "'$x `n \"q\" \u201Cq\u201D \u00E9'",
    );
  });
});

describe("the Windows typing statements", () => {
  it("types a curly apostrophe as text", () => {
    assert.equal(
      sendKeysStatements("I\u2019m", 0),
      [send("'I'"), send("'\u2019\u2019'"), send("'m'")].join("; "),
    );
  });

  it("wraps the characters SendKeys reserves", () => {
    assert.equal(sendKeysStatements("+}", 0), [send("'{+}'"), send("'{}}'")].join("; "));
  });

  it("puts the statement it is given before every character but the first", () => {
    assert.equal(
      sendKeysStatements("abc", 0, (typed) => `check ${typed}`),
      [send("'a'"), "check 1", send("'b'"), "check 2", send("'c'")].join("; "),
    );
  });

  it("pauses between characters, not after the last", () => {
    assert.match(
      sendKeysStatements("ab", 50),
      /^\S+\('a'\); Start-Sleep -Milliseconds \d+; \S+\('b'\)$/,
    );
  });
});
