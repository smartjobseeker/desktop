/**
 * When input may go through the system: the device's own switch, on the
 * systems where it decides.
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { systemInputOff, systemInputSwitchCounts } from "../tunnel/input-gate";
import { state } from "../tunnel/state";

// Read before any case here sets it; each test file runs in a process of its own.
const atStart = state.systemInput;

afterEach(() => {
  state.systemInput = false;
});

describe("typing and clicking through the system", () => {
  it("are off on macOS and Windows until the device's owner turns them on", () => {
    for (const platform of ["darwin", "win32"] as const) {
      state.systemInput = false;
      assert.match(systemInputOff(platform) ?? "", /off on this device/);
      state.systemInput = true;
      assert.equal(systemInputOff(platform), null);
    }
  });

  it("are not decided by the switch on Linux, where they have always been on", () => {
    for (const on of [false, true]) {
      state.systemInput = on;
      assert.equal(systemInputOff("linux"), null);
    }
    assert.equal(systemInputSwitchCounts("linux"), false);
  });

  it("start off before a device has connected", () => {
    assert.equal(atStart, false);
  });
});
