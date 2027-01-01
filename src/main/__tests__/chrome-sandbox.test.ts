/**
 * Ubuntu's block on the app's Chrome, and the way out of it. Whether Chrome
 * really starts after that is `scripts/ci/chrome-smoke.sh`, on real Ubuntu.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { getCfTInstallDir } from "../chrome-for-testing";
import {
  CHROME_PROFILE,
  isChromeBlocked,
  prepareAllowCommand,
  profileFor,
} from "../chrome-sandbox";

const root = path.join(__dirname, "..", "..", "..");
const linuxOnly = { skip: process.platform === "win32" };

let scratch: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "chrome-sandbox-test-"));
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("whether the system blocks Chrome", linuxOnly, () => {
  /** A Chrome that says `stderr` and ends, and leaves a file to show that it ran. */
  const chrome = (stderr: string, code = 1) => {
    const file = path.join(scratch, "chrome");
    fs.writeFileSync(
      file,
      `#!/bin/sh\ntouch '${scratch}/ran'\necho '${stderr}' >&2\nexit ${code}\n`,
      { mode: 0o755 },
    );
    return file;
  };
  const rule = (value: string) => {
    const file = path.join(scratch, "restriction");
    fs.writeFileSync(file, value);
    return { restriction: file };
  };
  const refusal =
    "[1:1:0101/1:FATAL:zygote_host_impl_linux.cc:145] No usable sandbox! If you are running on Ubuntu 23.10+";

  it("is so when Chrome is refused its sandbox", async () => {
    assert.equal(await isChromeBlocked(chrome(refusal), rule("1\n")), true);
  });

  it("is not so when Chrome starts, or fails for another reason", async () => {
    assert.equal(await isChromeBlocked(chrome("", 0), rule("1\n")), false);
    assert.equal(await isChromeBlocked(chrome("missing library"), rule("1\n")), false);
    assert.equal(await isChromeBlocked(path.join(scratch, "nothing"), rule("1\n")), false);
  });

  it("does not start Chrome where the rule is off or unknown", async () => {
    assert.equal(await isChromeBlocked(chrome(refusal), rule("0\n")), false);
    assert.equal(
      await isChromeBlocked(chrome(refusal), { restriction: path.join(scratch, "none") }),
      false,
    );
    assert.equal(fs.existsSync(path.join(scratch, "ran")), false);
  });

  it("does not wait for a Chrome that hangs", async () => {
    const file = path.join(scratch, "chrome");
    fs.writeFileSync(file, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    assert.equal(await isChromeBlocked(file, { ...rule("1"), timeoutMs: 100 }), false);
  });
});

describe("the profile that allows it", () => {
  const packaged = fs.readFileSync(
    path.join(root, "src-tauri", "linux", "chrome.apparmor"),
    "utf-8",
  );

  it("is the one the .deb installs", () => {
    assert.equal(packaged.replace(/^#.*\n/gm, ""), CHROME_PROFILE);
  });

  it("is for the Chrome the app downloads", { skip: process.platform !== "linux" }, () => {
    const inHome = path.relative(os.homedir(), getCfTInstallDir());
    assert.ok(CHROME_PROFILE.includes(` @{HOME}/${inHome}/chrome-linux64/chrome flags=`));
  });

  it("names a home folder outside /home in full", () => {
    assert.equal(profileFor("/home/ada"), CHROME_PROFILE);
    assert.match(
      profileFor("/home/OFFICE/ada"),
      /^profile sjs-desktop-chrome "\/home\/OFFICE\/ada\/\.local\/share\/.*\/chrome" flags=\(unconfined\) \{$/m,
    );
  });

  it("is written for the command to install", linuxOnly, () => {
    const dir = path.join(scratch, "O'Brien", "sjs-desktop");
    const command = prepareAllowCommand(dir, "/home/ada");
    assert.equal(fs.readFileSync(path.join(dir, "chrome.apparmor"), "utf-8"), CHROME_PROFILE);

    // Run with a sudo that only says what it was asked to do.
    const bin = path.join(scratch, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "sudo"), `#!/bin/sh\nprintf '%s|' "$@"\n`, { mode: 0o755 });
    const asked = execFileSync("sh", ["-c", command], {
      env: { PATH: `${bin}:${process.env["PATH"]}` },
    }).toString();
    assert.equal(
      asked,
      `install|-m|644|${dir}/chrome.apparmor|/etc/apparmor.d/sjs-desktop-chrome|` +
        "apparmor_parser|-r|/etc/apparmor.d/sjs-desktop-chrome|",
    );
  });
});

describe("the .deb", () => {
  it("carries the profile and the scripts that install and remove it", () => {
    const config = JSON.parse(
      fs.readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf-8"),
    );
    const { files, postInstallScript, postRemoveScript } = config.bundle.linux.deb;
    const profile = files["/usr/share/sjs-desktop/chrome.apparmor"];
    for (const file of [profile, postInstallScript, postRemoveScript]) {
      assert.ok(fs.existsSync(path.join(root, "src-tauri", file)), file);
    }
  });
});
