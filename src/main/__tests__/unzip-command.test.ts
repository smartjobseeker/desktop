/**
 * Unpacking the browser under a home folder with a quote in its name.
 *
 * The Windows script was run in a PowerShell container on such a folder, not
 * on Windows.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { unzipCommand } from "../unzip-command";

describe("the unzip command", () => {
  it("quotes the paths for PowerShell", () => {
    assert.deepEqual(unzipCommand("C:\\Users\\O'Brien\\c.zip", "C:\\Users\\O'Brien", "win32"), {
      command: "powershell",
      args: [
        "-NoProfile",
        "-Command",
        "Expand-Archive -Force -LiteralPath 'C:\\Users\\O''Brien\\c.zip' -DestinationPath 'C:\\Users\\O''Brien'",
      ],
    });
  });

  it("hands unzip the paths as they are", () => {
    assert.deepEqual(unzipCommand('/home/a "b" $c/c.zip', "/home/d'e", "linux"), {
      command: "unzip",
      args: ["-o", "-q", '/home/a "b" $c/c.zip', "-d", "/home/d'e"],
    });
  });
});
