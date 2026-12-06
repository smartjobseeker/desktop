/**
 * Keeping the installed browser current, in a scratch install directory.
 *
 * The version list and the download are stand-ins; the archive is a real zip
 * and is unpacked by the code under test. The "browser" is a text file that
 * holds its version, which is how a test reads what would have been started.
 * Runs where the app's own unpacking does on Linux and macOS (`unzip`); the
 * Windows path (PowerShell) is not covered here.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { isNewerVersion, updateChromeForTesting } from "../chrome-for-testing";

const DAY_MS = 24 * 60 * 60 * 1000;
const PLATFORM_DIR =
  os.platform() === "darwin"
    ? os.arch() === "arm64"
      ? "chrome-mac-arm64"
      : "chrome-mac-x64"
    : "chrome-linux64";
const BINARY =
  os.platform() === "darwin"
    ? path.join(
        PLATFORM_DIR,
        "Google Chrome for Testing.app",
        "Contents",
        "MacOS",
        "Google Chrome for Testing",
      )
    : path.join(PLATFORM_DIR, "chrome");

let installDir: string;
let scratch: string;
let clock: number;
let log: string[];
let downloads: number;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "chrome-update-test-"));
  installDir = path.join(scratch, "chrome-for-testing");
  clock = Date.parse("2026-12-06T12:00:00Z");
  log = [];
  downloads = 0;
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** An install as the app leaves it. */
function installed(version: string, checkedAt?: number): void {
  fs.mkdirSync(path.dirname(path.join(installDir, BINARY)), { recursive: true });
  fs.writeFileSync(path.join(installDir, BINARY), version);
  fs.writeFileSync(path.join(installDir, PLATFORM_DIR, `left-by-${version}`), "");
  fs.writeFileSync(
    path.join(installDir, "metadata.json"),
    JSON.stringify({
      version,
      platform: "test",
      downloadedAt: "2026-01-01T00:00:00Z",
      chromePath: path.join(installDir, BINARY),
      ...(checkedAt ? { checkedAt: new Date(checkedAt).toISOString() } : {}),
    }),
  );
}

/** A download stand-in that writes a real zip of a browser of `version`. */
function archiveOf(version: string, options: { empty?: boolean } = {}) {
  return async (_url: string, destPath: string): Promise<void> => {
    downloads++;
    const staging = path.join(scratch, `zip-${version}`);
    fs.rmSync(staging, { recursive: true, force: true });
    if (options.empty) {
      fs.mkdirSync(path.join(staging, "nothing"), { recursive: true });
      fs.writeFileSync(path.join(staging, "nothing", "readme"), "");
    } else {
      fs.mkdirSync(path.dirname(path.join(staging, BINARY)), { recursive: true });
      fs.writeFileSync(path.join(staging, BINARY), version);
    }
    execFileSync("python3", [
      "-c",
      "import shutil, sys; shutil.make_archive(sys.argv[1], 'zip', sys.argv[2])",
      destPath.replace(/\.zip$/, ""),
      staging,
    ]);
  };
}

function update(latest: string, options: { running?: boolean; empty?: boolean } = {}) {
  return updateChromeForTesting({
    installDir,
    canReplace: () => !options.running,
    log: (message) => log.push(message),
    now: () => clock,
    fetchLatest: async () => ({ version: latest, downloadUrl: "https://dl.test/chrome.zip" }),
    download: archiveOf(latest, options),
  });
}

const runningVersion = () => fs.readFileSync(path.join(installDir, BINARY), "utf-8");
const metadata = () => JSON.parse(fs.readFileSync(path.join(installDir, "metadata.json"), "utf-8"));

describe("comparing versions", () => {
  it("goes by number, part by part", () => {
    assert.equal(isNewerVersion("131.0.6778.108", "131.0.6778.85"), true);
    assert.equal(isNewerVersion("131.0.6778.85", "131.0.6778.108"), false);
    assert.equal(isNewerVersion("132.0.1.1", "131.9.9999.999"), true);
    assert.equal(isNewerVersion("131.0.6778.85", "131.0.6778.85"), false);
  });
});

describe("a newer browser version", () => {
  it("replaces the installed one, and nothing of the old one stays behind", async () => {
    installed("130.0.1.1");

    assert.equal(await update("131.0.2.2"), "updated");

    assert.equal(runningVersion(), "131.0.2.2");
    assert.equal(metadata().version, "131.0.2.2");
    assert.deepEqual(fs.readdirSync(installDir).sort(), [PLATFORM_DIR, "metadata.json"]);
    assert.equal(fs.existsSync(path.join(installDir, PLATFORM_DIR, "left-by-130.0.1.1")), false);
  });

  it("waits while a browser is running, then goes in without a second download", async () => {
    installed("130.0.1.1");

    assert.equal(await update("131.0.2.2", { running: true }), "staged");
    assert.equal(runningVersion(), "130.0.1.1");
    assert.equal(metadata().version, "130.0.1.1");

    assert.equal(await update("131.0.2.2"), "updated");
    assert.equal(runningVersion(), "131.0.2.2");
    assert.equal(downloads, 1);
  });

  it("is looked for once a day, not on every ask", async () => {
    installed("130.0.1.1");
    assert.equal(await update("130.0.1.1"), "current");

    clock += DAY_MS - 60_000;
    assert.equal(await update("131.0.2.2"), "current");
    assert.equal(runningVersion(), "130.0.1.1");

    clock += 120_000;
    assert.equal(await update("131.0.2.2"), "updated");
  });
});

describe("when there is nothing to do", () => {
  it("leaves the same version alone", async () => {
    installed("131.0.2.2");

    assert.equal(await update("131.0.2.2"), "current");

    assert.equal(downloads, 0);
    assert.equal(metadata().checkedAt, new Date(clock).toISOString());
  });

  it("does not step back when the list names an older version", async () => {
    installed("131.0.2.2");

    assert.equal(await update("130.0.1.1"), "current");

    assert.equal(downloads, 0);
    assert.equal(runningVersion(), "131.0.2.2");
  });

  it("does nothing where no browser is installed", async () => {
    assert.equal(await update("131.0.2.2"), "not-installed");
    assert.equal(fs.existsSync(installDir), false);
  });
});

describe("when the update goes wrong", () => {
  it("keeps the installed browser when the version list cannot be reached", async () => {
    installed("130.0.1.1");

    const result = await updateChromeForTesting({
      installDir,
      canReplace: () => true,
      log: (message) => log.push(message),
      now: () => clock,
      fetchLatest: async () => {
        throw new Error("offline");
      },
    });

    assert.equal(result, "current");
    assert.equal(runningVersion(), "130.0.1.1");
    assert.match(log.at(-1)!, /kept the installed version \(offline\)/);
  });

  it("keeps the installed browser when the download holds no browser", async () => {
    installed("130.0.1.1");

    assert.equal(await update("131.0.2.2", { empty: true }), "current");

    assert.equal(runningVersion(), "130.0.1.1");
    assert.equal(metadata().version, "130.0.1.1");
    assert.match(log.at(-1)!, /kept the installed version/);
    // And the broken download is not taken for a staged version next time.
    clock += DAY_MS + 1;
    assert.equal(await update("131.0.2.2"), "updated");
    assert.equal(runningVersion(), "131.0.2.2");
  });
});
