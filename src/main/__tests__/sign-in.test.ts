/**
 * Signing in, against a stand-in for the server and with a plain request in
 * place of the browser.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { signIn, SignInCancelled, webOriginOf } from "../sign-in";

let server: http.Server;
let serverUrl = "";
let origin = "";
let trades: { code: string; verifier: string }[] = [];
let probe: { status: number; body: string };
let answer: { status: number; body: unknown };

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const reply = req.method === "GET" ? probe : { ...answer, body: JSON.stringify(answer.body) };
      if (req.method === "POST") trades.push(JSON.parse(raw));
      res.writeHead(req.url === "/api/device-sign-in" ? reply.status : 404);
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;
  serverUrl = `ws://127.0.0.1:${port}/tunnel`;
});

after(() => server.close());

beforeEach(() => {
  trades = [];
  probe = { status: 200, body: '{"sign_in":true}' };
  answer = { status: 200, body: { device_key: "sjs_abc", api_key_id: 1, name: "Home laptop" } };
});

/** Start signing in, and hand over the page's address once it would open. */
function start(options: { signal?: AbortSignal; timeoutMs?: number } = {}) {
  let opened!: (url: URL) => void;
  const page = new Promise<URL>((resolve) => (opened = resolve));
  const result = signIn({
    serverUrl,
    deviceName: "laptop-1",
    onOpen: (url) => opened(new URL(url)),
    ...options,
  });
  // Looked at later in each test; this keeps an early refusal from being "unhandled".
  result.catch(() => undefined);
  return { page, result };
}

/** What the browser does after a click on the page. */
function comeBack(page: URL, answerParams: Record<string, string>) {
  const query = new URLSearchParams({ state: page.searchParams.get("state")!, ...answerParams });
  return fetch(`http://127.0.0.1:${page.searchParams.get("port")}/?${query}`);
}

describe("webOriginOf", () => {
  it("is the site the tunnel is on", () => {
    assert.equal(
      webOriginOf("wss://www.smartjobseeker.com/tunnel"),
      "https://www.smartjobseeker.com",
    );
    assert.equal(webOriginOf(" ws://nas:9333/tunnel "), "http://nas:9333");
    assert.throws(() => webOriginOf("https://www.smartjobseeker.com"), /wss:/);
    assert.throws(() => webOriginOf(""), /valid address/);
  });
});

describe("signIn", () => {
  it("opens the page, and trades the code for a key", async () => {
    const { page, result } = start();
    const url = await page;
    assert.equal(url.origin + url.pathname, `${origin}/connect-device`);
    assert.equal(url.searchParams.get("name"), "laptop-1");

    const response = await comeBack(url, { code: "the.code" });
    assert.match(await response.text(), /This computer is connected/);
    assert.deepEqual(await result, { deviceKey: "sjs_abc", name: "Home laptop" });

    assert.equal(trades.length, 1);
    assert.equal(trades[0].code, "the.code");
    // The page got the challenge, and only the trade shows what it was made from.
    assert.equal(
      createHash("sha256").update(trades[0].verifier).digest("base64url"),
      url.searchParams.get("challenge"),
    );
    assert.equal(url.href.includes(trades[0].verifier), false);
  });

  it("stops listening once it is done", async () => {
    const { page, result } = start();
    const url = await page;
    await comeBack(url, { code: "the.code" });
    await result;
    await assert.rejects(comeBack(url, { code: "the.code" }));
  });

  it("ignores an answer to a question it did not ask, and keeps waiting", async () => {
    const { page, result } = start();
    const url = await page;
    assert.equal((await comeBack(url, { code: "evil", state: "other" })).status, 404);
    assert.equal((await comeBack(url, {})).status, 404);
    assert.equal(trades.length, 0);

    await comeBack(url, { code: "the.code" });
    assert.equal((await result).deviceKey, "sjs_abc");
  });

  it("survives a request that is not a web address, and keeps waiting", async () => {
    const { page, result } = start();
    const url = await page;
    for (const path of ["//", "//:bad", "http://", "*"]) {
      // fetch would tidy the path up first.
      const status = await new Promise((resolve, reject) => {
        const port = url.searchParams.get("port");
        http
          .get({ host: "127.0.0.1", port, path, agent: false }, (res) => {
            res.resume();
            resolve(res.statusCode);
          })
          .on("error", reject);
      });
      assert.equal(status, 404, path);
    }

    await comeBack(url, { code: "the.code" });
    assert.equal((await result).deviceKey, "sjs_abc");
  });

  it("takes no for an answer", async () => {
    const { page, result } = start();
    await comeBack(await page, { error: "access_denied" });
    await assert.rejects(result, SignInCancelled);
    assert.equal(trades.length, 0);
  });

  it("says why the server refused, in the browser and in the app", async () => {
    answer = { status: 409, body: { error: "This sign-in was <already> used." } };
    const { page, result } = start();
    const response = await comeBack(await page, { code: "the.code" });
    assert.match(await response.text(), /was &lt;already&gt; used/);
    await assert.rejects(result, /was <already> used/);
  });

  it("does not take something else for a key", async () => {
    answer = { status: 200, body: { device_key: "sjsmcp_abc" } };
    const { page, result } = start();
    await comeBack(await page, { code: "the.code" });
    await assert.rejects(result, /did not send a device key/);
  });

  it("opens nothing on a server that has no sign-in yet", async () => {
    for (const old of [
      { status: 401, body: '{"error":"Not authenticated"}' },
      { status: 404, body: "<html>" },
      { status: 200, body: "<html>" },
    ]) {
      probe = old;
      let opened = false;
      await assert.rejects(
        signIn({ serverUrl, deviceName: "x", onOpen: () => (opened = true) }),
        /Paste a device key instead/,
      );
      assert.equal(opened, false);
    }
  });

  it("tells a server in trouble from one without the sign-in", async () => {
    probe = { status: 502, body: "" };
    await assert.rejects(start().result, /has a problem right now/);
  });

  it("stops when it is cancelled, and when nobody answers", async () => {
    const abort = new AbortController();
    const cancelled = start({ signal: abort.signal });
    await cancelled.page;
    abort.abort();
    await assert.rejects(cancelled.result, SignInCancelled);

    await assert.rejects(start({ timeoutMs: 20 }).result, /took too long/);
  });
});
