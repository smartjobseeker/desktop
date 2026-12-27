/**
 * Signing in: getting a device key without pasting one.
 *
 * The app opens a page on the server the person uses, where they are signed in
 * or sign in. They click Allow, and the browser brings a one-time code to a
 * port the app listens on for that moment, on this computer only. The app
 * trades the code for a device key of its own. It never sees a password, and
 * the browser never sees the key.
 *
 * The code alone is worth nothing: the trade also needs the verifier, which
 * stays in this process (PKCE, S256).
 */

import { createHash, randomBytes } from "crypto";
import http from "http";
import type { AddressInfo } from "net";

export interface SignedIn {
  deviceKey: string;
  /** What the person called this device. */
  name: string;
}

export interface SignInOptions {
  /** The tunnel address the app is set to, e.g. wss://www.smartjobseeker.com/tunnel. */
  serverUrl: string;
  /** Suggested on the page, where it can be changed. */
  deviceName: string;
  /** Called with the page to open. */
  onOpen: (url: string) => void;
  /** Ends the wait, e.g. when the person clicks Cancel. */
  signal?: AbortSignal;
  /** How long to wait for the person. */
  timeoutMs?: number;
}

/** Long enough to look up a password or make an account first. */
const TIMEOUT_MS = 15 * 60 * 1000;
/** For each request to the server. */
const REQUEST_TIMEOUT_MS = 20 * 1000;

/** The person said no, here or on the page. Not an error to show. */
export class SignInCancelled extends Error {
  constructor() {
    super("Sign-in cancelled");
  }
}

/** The web address of the server a tunnel address belongs to. */
export function webOriginOf(serverUrl: string): string {
  let url: URL;
  try {
    url = new URL(serverUrl.trim());
  } catch {
    throw new Error("The server URL is not a valid address.");
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:") {
    throw new Error("The server URL must be a WebSocket URL (wss://...).");
  }
  return `${url.protocol === "ws:" ? "http:" : "https:"}//${url.host}`;
}

function page(title: string, text: string): string {
  const escape = (raw: string) =>
    raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} - Smart Job Seeker</title>
<style>
:root { color-scheme: light dark; }
body { font: 16px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem; }
h1 { font-size: 1.5rem; }
</style>
</head>
<body><h1>${escape(title)}</h1><p>${escape(text)}</p></body>
</html>`;
}

async function request(url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
  } catch {
    if (signal.aborted) throw new SignInCancelled();
    throw new Error(`Could not reach ${new URL(url).host}. Check the server and your connection.`);
  }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** A server from before signing in existed would show a page that is not there. */
async function requireSupport(endpoint: string, signal: AbortSignal): Promise<void> {
  const response = await request(endpoint, {}, signal);
  if (response.status >= 500) {
    throw new Error(`${new URL(endpoint).host} has a problem right now. Try again in a moment.`);
  }
  if (!response.ok || (await readJson(response)).sign_in !== true) {
    throw new Error("This server does not offer signing in yet. Paste a device key instead.");
  }
}

async function trade(
  endpoint: string,
  code: string,
  verifier: string,
  signal: AbortSignal,
): Promise<SignedIn> {
  const response = await request(
    endpoint,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, verifier }),
    },
    signal,
  );
  const body = await readJson(response);
  if (!response.ok) {
    throw new Error(
      typeof body.error === "string" ? body.error : `The server answered ${response.status}.`,
    );
  }
  if (typeof body.device_key !== "string" || !body.device_key.startsWith("sjs_")) {
    throw new Error("The server did not send a device key.");
  }
  return {
    deviceKey: body.device_key,
    name: typeof body.name === "string" ? body.name : "",
  };
}

/** Ask the person to allow this computer, and wait for the key. */
export async function signIn(options: SignInOptions): Promise<SignedIn> {
  const origin = webOriginOf(options.serverUrl);
  const endpoint = `${origin}/api/device-sign-in`;
  const signal = options.signal ?? new AbortController().signal;
  if (signal.aborted) throw new SignInCancelled();
  await requireSupport(endpoint, signal);

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(24).toString("base64url");

  const server = http.createServer();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<SignedIn>((resolve, reject) => {
      let answered = false;

      server.on("request", (req, res) => {
        const send = (status: number, title: string, text: string) =>
          new Promise<void>((sent) => {
            res.on("close", sent);
            res.writeHead(status, {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "referrer-policy": "no-referrer",
              connection: "close",
            });
            res.end(page(title, text));
          });

        // Split by hand: `new URL` throws on a path like `//`, and an error in
        // here would take the whole sidecar down.
        const [path, query] = (req.url ?? "").split("?", 2);
        const params = new URLSearchParams(query);
        const code = params.get("code");
        const refused = params.get("error") !== null;
        // Any page or program can reach this port. Only the answer to the
        // question asked here carries the state, and only the first one counts.
        if (
          req.method !== "GET" ||
          path !== "/" ||
          params.get("state") !== state ||
          (!code && !refused) ||
          answered
        ) {
          void send(404, "Nothing here", "Go back to the desktop app.");
          return;
        }
        answered = true;

        if (!code) {
          void send(200, "Not connected", "You can close this page.").then(() =>
            reject(new SignInCancelled()),
          );
          return;
        }
        trade(endpoint, code, verifier, signal).then(
          (signedIn) =>
            send(
              200,
              "This computer is connected",
              "You can close this page and go back to the desktop app.",
            ).then(() => resolve(signedIn)),
          (err: Error) => send(502, "That didn't work", err.message).then(() => reject(err)),
        );
      });

      server.on("error", (err) =>
        reject(new Error(`Could not wait for the browser's answer: ${err.message}`)),
      );

      timer = setTimeout(
        () => reject(new Error("Signing in took too long. Click Sign in to try again.")),
        options.timeoutMs ?? TIMEOUT_MS,
      );
      onAbort = () => reject(new SignInCancelled());
      signal.addEventListener("abort", onAbort, { once: true });

      // This computer only: nothing on the network can reach it.
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as AddressInfo;
        const query = new URLSearchParams({
          port: String(port),
          challenge,
          state,
          name: options.deviceName,
        });
        options.onOpen(`${origin}/connect-device?${query}`);
      });
    });
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
    server.close();
    server.closeAllConnections();
  }
}
