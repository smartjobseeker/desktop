/**
 * The choice of the browser's debugging port. That each port in the list is
 * one the browser refuses to load pages from was tried against a real Chrome
 * (149 and 158); debug-port.ts has the notes. These cases guard the list
 * against an edit and the choice against a fallback to an open port.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { PAGE_CLOSED_PORTS, pickDebugPort, portIsFree } from "../debug-port";

/** The ports that were tried. A change here needs a trial, not just an edit. */
const TRIED = [6665, 6666, 6667, 6668, 6669, 6697, 10080, 5061, 5060, 3659, 4045, 1723, 1720, 1719];

describe("the browser's debugging port", () => {
  it("comes from the list that was tried against a real browser", () => {
    assert.deepEqual([...PAGE_CLOSED_PORTS], TRIED);
  });

  it("is never a port below 1024, which a user's account may not bind", () => {
    for (const port of PAGE_CLOSED_PORTS) assert.ok(port >= 1024, String(port));
  });

  it("is the first free one", async () => {
    assert.equal(await pickDebugPort(async () => true), TRIED[0]);
    assert.equal(await pickDebugPort(async (port) => port === 10080), 10080);
    const taken = new Set([6665, 6666]);
    assert.equal(await pickDebugPort(async (port) => !taken.has(port)), 6667);
  });

  it("fails when none is free, with no fallback to an open port", async () => {
    const asked: number[] = [];
    await assert.rejects(
      pickDebugPort(async (port) => {
        asked.push(port);
        return false;
      }),
      /None of the ports/,
    );
    assert.deepEqual(asked, TRIED);
  });

  it("sees a port that is held as not free, and a released one as free", async () => {
    const holder = net.createServer();
    const port = await new Promise<number>((resolve) => {
      holder.listen(0, "127.0.0.1", () => resolve((holder.address() as net.AddressInfo).port));
    });
    assert.equal(await portIsFree(port), false);
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    assert.equal(await portIsFree(port), true);
  });

  it("is what the browser is started with", () => {
    const source = fs.readFileSync(path.join(__dirname, "..", "chrome-manager.ts"), "utf8");
    assert.match(source, /const port = await pickDebugPort\(\);/);
    assert.doesNotMatch(source, /listen\(0\b/);
  });
});
