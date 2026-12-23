/** Which texts go through the browser because the system cannot type them. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { systemCanType } from "../typeable-text";

describe("what the system can type", () => {
  it("leaves emoji to the browser on macOS and Windows", () => {
    for (const text of ["\u{1F600}", "Thanks \u{1F44D}\u{1F3FD}", "\u{1F1F3}\u{1F1F1}"]) {
      assert.equal(systemCanType(text, "darwin"), false);
      assert.equal(systemCanType(text, "win32"), false);
      assert.equal(systemCanType(text, "linux"), true);
    }
  });

  it("leaves accents, curly quotes and symbols to the browser on macOS only", () => {
    for (const text of ["Jos\u00E9", "I\u2019m", "\u20AC 80", "a\u00A0b"]) {
      assert.equal(systemCanType(text, "darwin"), false, JSON.stringify(text));
      assert.equal(systemCanType(text, "win32"), true);
      assert.equal(systemCanType(text, "linux"), true);
    }
  });

  it("keeps plain text on the system's keyboard", () => {
    for (const text of ["", "react developer", 'I\'m at a+b@example.com, $80/h ~ "ok" {1}']) {
      for (const platform of ["darwin", "win32", "linux"] as const) {
        assert.equal(systemCanType(text, platform), true);
      }
    }
  });
});
