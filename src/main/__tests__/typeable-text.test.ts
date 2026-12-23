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

  it("keeps ordinary text on the system's keyboard", () => {
    for (const text of ["", "react developer", "I\u2019m Zo\u00EB", "\u20AC 80"]) {
      assert.equal(systemCanType(text, "darwin"), true);
      assert.equal(systemCanType(text, "win32"), true);
    }
  });
});
