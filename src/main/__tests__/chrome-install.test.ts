/** The first download of the browser, which the app starts by itself. */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { downloadFile, ensureChromeForTesting, isInstallingChrome } from "../chrome-for-testing";

let scratch: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "chrome-install-test-"));
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("downloading the browser", () => {
  let server: http.Server;
  let base: string;
  const get = http.get as typeof https.get;

  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/moved") {
        res.writeHead(302, { location: `${base}/whole` }).end();
      } else if (req.url === "/whole") {
        res.writeHead(200, { "content-length": "8" }).end("complete");
      } else if (req.url === "/gone") {
        res.writeHead(404).end();
      } else {
        res.writeHead(200, { "content-length": "1000" });
        res.write("half", () => {
          if (req.url === "/cut") res.destroy();
        });
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const fetchTo = (what: string, dest: string, onProgress?: (percent: number) => void) =>
    downloadFile(`${base}/${what}`, dest, onProgress, { get, idleMs: 200 });

  it("follows a redirect and writes the whole file", async () => {
    const dest = path.join(scratch, "chrome.zip");
    const seen: number[] = [];
    await fetchTo("moved", dest, (percent) => seen.push(percent));
    assert.equal(fs.readFileSync(dest, "utf-8"), "complete");
    assert.equal(seen.at(-1), 100);
  });

  for (const [what, when] of [
    ["cut", "the connection ends halfway"],
    ["silent", "nothing more arrives"],
    ["gone", "the file is not there"],
  ] as const) {
    it(`fails, and leaves no file, when ${when}`, { timeout: 5_000 }, async () => {
      const dest = path.join(scratch, "chrome.zip");
      await assert.rejects(fetchTo(what, dest));
      assert.equal(fs.existsSync(dest), false);
    });
  }
});

describe("installing the browser", () => {
  const home = process.env["HOME"];
  const localAppData = process.env["LOCALAPPDATA"];
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };

  beforeEach(() => {
    process.env["HOME"] = scratch;
    process.env["LOCALAPPDATA"] = scratch;
  });

  afterEach(() => {
    restore("HOME", home);
    restore("LOCALAPPDATA", localAppData);
  });

  it("downloads once when asked twice, and can be asked again after a failure", async () => {
    let started = 0;
    let fail: (err: Error) => void = () => {};
    const install = () => {
      started++;
      return new Promise<string>((_resolve, reject) => (fail = reject));
    };

    const first = ensureChromeForTesting(undefined, install);
    const second = ensureChromeForTesting(undefined, install);
    assert.equal(started, 1);
    assert.equal(isInstallingChrome(), true);

    fail(new Error("no network"));
    await assert.rejects(first, /no network/);
    await assert.rejects(second, /no network/);
    assert.equal(isInstallingChrome(), false);

    assert.equal(await ensureChromeForTesting(undefined, async () => "/chrome"), "/chrome");
  });
});
