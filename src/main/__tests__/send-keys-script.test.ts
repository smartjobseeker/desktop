/**
 * The statements that type text on Windows.
 *
 * That PowerShell reads these strings back as the same text, and runs none of
 * it, was checked in a PowerShell container; nothing was typed on Windows.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { powerShellString, sendKeysLiteral } from "../send-keys-script";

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

describe("the keys SendKeys is given", () => {
  it("types a curly apostrophe as text", () => {
    assert.deepEqual(["I", "\u2019", "m"].map(sendKeysLiteral), ["'I'", "'\u2019\u2019'", "'m'"]);
  });

  it("wraps the characters SendKeys reserves", () => {
    assert.deepEqual(["+", "^", "~", "%", "(", ")", "{", "}", "[", "]"].map(sendKeysLiteral), [
      "'{+}'",
      "'{^}'",
      "'{~}'",
      "'{%}'",
      "'{(}'",
      "'{)}'",
      "'{{}'",
      "'{}}'",
      "'{[}'",
      "'{]}'",
    ]);
  });

  it("leaves every other character as it is", () => {
    assert.deepEqual(["a", " ", "$", '"', "@"].map(sendKeysLiteral), [
      "'a'",
      "' '",
      "'$'",
      "'\"'",
      "'@'",
    ]);
  });
});
