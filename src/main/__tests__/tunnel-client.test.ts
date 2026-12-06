/**
 * The desktop client's own behaviour on top of the shared connection: which key
 * it sends after the settings change, and what it answers to requests it cannot
 * serve. Runs against a real WebSocket server on a local port; no browser is
 * started.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import type { AppConfig } from "../config";
import { connect, disconnect } from "../tunnel-client";

interface ServerSide {
  socket: WebSocket;
  received: Array<Record<string, unknown>>;
}

let server: WebSocketServer;
let url: string;
let sessions: ServerSide[] = [];
/** Keys the server accepts; any other is refused the way the real server does. */
let accepted: string[] = [];

before(async () => {
  server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("connection", (socket) => {
    const session: ServerSide = { socket, received: [] };
    sessions.push(session);
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      session.received.push(msg);
      if (msg.type !== "auth") return;
      if (accepted.includes(msg.token as string)) {
        socket.send(JSON.stringify({ type: "authOk", profileId: "1" }));
      } else {
        socket.send(JSON.stringify({ type: "authFail", error: "Invalid device key" }));
        socket.close(4004, "Invalid device key");
      }
    });
  });
});

afterEach(() => {
  disconnect();
  for (const session of sessions) session.socket.terminate();
  sessions = [];
  accepted = [];
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(condition: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function settings(apiToken: string): AppConfig {
  return {
    server: "custom",
    serverUrl: url,
    apiToken,
    apiTokens: {},
    autoConnect: false,
    headed: false,
    autoReconnect: false,
  } as AppConfig;
}

/** The key each connection presented, in order. */
function keysSent(): unknown[] {
  return sessions.map((session) => session.received.find((msg) => msg.type === "auth")?.token);
}

async function connectedWith(key: string): Promise<ServerSide> {
  accepted = [key];
  const statuses: string[] = [];
  connect(settings(key), { onStatusChange: (status) => statuses.push(status) });
  await until(() => statuses.includes("connected"), "the connection");
  return sessions.at(-1)!;
}

describe("the device key", () => {
  it("is sent without the space or line break it was pasted with", async () => {
    accepted = ["good-key"];
    const statuses: string[] = [];
    connect(settings("  good-key\n"), { onStatusChange: (status) => statuses.push(status) });
    await until(() => statuses.includes("connected"), "the connection");

    assert.deepEqual(keysSent(), ["good-key"]);
  });

  it("is replaced by the corrected one on the next connect, without a restart", async () => {
    accepted = ["good-key"];
    const errors: string[] = [];
    connect(settings("wrong-key"), { onError: (error) => errors.push(error) });
    await until(() => errors.length === 1, "the refusal");
    assert.deepEqual(errors, ["Invalid device key"]);

    const statuses: string[] = [];
    connect(settings("good-key"), { onStatusChange: (status) => statuses.push(status) });
    await until(() => statuses.includes("connected"), "the second connection");

    assert.deepEqual(keysSent(), ["wrong-key", "good-key"]);
  });

  it("is not presented again while the same settings are already connected", async () => {
    await connectedWith("good-key");

    connect(settings("good-key"), {});
    await sleep(200);

    assert.deepEqual(keysSent(), ["good-key"]);
  });
});

describe("requests this app cannot serve", () => {
  it("answers an open-page request at once, with the reason", async () => {
    const session = await connectedWith("good-key");

    session.socket.send(
      JSON.stringify({ type: "openPage", requestId: "r1", url: "https://example.com" }),
    );
    await until(
      () => session.received.some((msg) => msg.type === "openPageResponse"),
      "the answer",
    );

    const answer = session.received.find((msg) => msg.type === "openPageResponse");
    assert.equal(answer?.requestId, "r1");
    assert.equal(answer?.success, false);
    assert.match(answer?.error as string, /Open Browser/);
  });

  it("answers a live-view request with an error instead of leaving it to time out", async () => {
    const session = await connectedWith("good-key");

    session.socket.send(JSON.stringify({ type: "startVnc" }));
    await until(() => session.received.some((msg) => msg.type === "vncError"), "the answer");

    assert.match(
      session.received.find((msg) => msg.type === "vncError")?.error as string,
      /no live view/,
    );
  });
});
