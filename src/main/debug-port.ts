/**
 * The port the browser's debugging server listens on.
 *
 * It used to be any free port the system handed out. That left a way round
 * the command filter (cdp-guard.ts): the debugging server answers plain HTTP
 * on its port, so its own pages (`http://127.0.0.1:<port>/json/version`) are
 * web addresses the filter lets the server open, and current Chrome accepts a
 * debugging connection from a page that was loaded from that very address
 * (tried on Chrome 158; Chrome 149 refused it). A script in such a page could
 * then send the browser any command, past the filter and the device rules.
 *
 * So the port is taken from the ones the browser itself refuses to load
 * anything from (`net::ERR_UNSAFE_PORT`, a fixed list in Chromium for ports
 * that belong to other protocols). No page can be loaded from such a port, by
 * address, redirect, script or frame, and no page can open a connection to
 * it, whatever its origin. This client is not a page: it connects from Node
 * (`http` and `ws`), which has no such list.
 *
 * Each port below was tried on Chrome 149 and 158: Chrome listens on it and
 * is driven over it, a page at its address ends in ERR_UNSAFE_PORT, and a
 * connection from a page is refused. A port that is NOT on Chromium's list
 * would bring the gap back without anything failing, so do not add one
 * without trying it (4190 looked like a candidate and loads fine).
 *
 * If none of them is free the launch fails. Falling back to an open port
 * would be the gap again, silently.
 */

import net from "net";

export const PAGE_CLOSED_PORTS: readonly number[] = [
  6665, 6666, 6667, 6668, 6669, 6697, 10080, 5061, 5060, 3659, 4045, 1723, 1720, 1719,
];

/** True when nothing listens on 127.0.0.1:port and this process may bind it. */
export function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}

/**
 * The first of the ports above that is free. Throws when none is: see the
 * header for why there is no fallback.
 */
export async function pickDebugPort(
  isFree: (port: number) => Promise<boolean> = portIsFree,
): Promise<number> {
  for (const port of PAGE_CLOSED_PORTS) {
    if (await isFree(port)) return port;
  }
  throw new Error(
    `None of the ports the browser can be driven over is free (${PAGE_CLOSED_PORTS.join(", ")}). ` +
      "Close the program that holds them, or an earlier browser window of this app, and try again.",
  );
}
