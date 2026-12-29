/**
 * What the parts of the tunnel client share: the connection, and the session's browser with
 * everything attached to it. One object, because a variable can only be assigned by the file
 * that declares it.
 */
import { launchChrome } from "../chrome-manager";
import type { DeviceRules } from "../device-rules";
import { TunnelConnection } from "../tunnel-connection";

interface TunnelState {
  /**
   * Re-minimize Chrome after a new tab steals focus.
   * Always active — the probe for Target.createTarget doesn't predict
   * whether Ctrl+click-opened tabs (browser UI gesture) will steal focus.
   */
  sessionKeepMinimized: boolean;
  /**
   * Where the cursor sits in viewport CSS pixels after the most recent
   * click/move. Lets bezier paths start from the real last position instead
   * of jumping to a fresh random origin between actions: a pointer keeps
   * its place between a person's clicks. Reset between Chrome sessions,
   * since each new browser window starts the cursor at an unknown
   * OS-cursor location anyway.
   */
  lastCursorPos: { x: number; y: number } | null;
  conn: TunnelConnection | null;
  status: TunnelStatus;
  currentChromeSession: Awaited<ReturnType<typeof launchChrome>> | null;
  currentCdpBridge: { close: () => void } | null;
  /**
   * The device's own rules in the session's browser (device-rules.ts): no file
   * dialog for a page, no downloads. They go in before the server gets its line
   * to the browser and stay until the browser is closed, through every bridge
   * in between.
   */
  currentDeviceRules: DeviceRules | null;
  events: TunnelClientEvents;
  logForwardingVerbose: boolean;
  // Guards forwardLog so it never sends ahead of the `auth` message. The
  // tunnel server hard-closes any connection whose first frame isn't `auth`
  // (code 4003), so a stray clientLog emitted during setStatus("authenticating")
  // — which fires *between* socket open and the actual auth send — would
  // crash the entire connection. Flipped true in `connect()`'s onAuthOk
  // wiring, reset false in onDisconnect.
  cloudLogsEnabled: boolean;
  /**
   * Set the instant `stopSession` is enqueued, cleared when it actually
   * begins executing. Lets earlier-queued handlers (specifically
   * `handleReleaseCdp`) skip work that's about to be undone.
   */
  pendingStopSession: boolean;
  /**
   * The "Show browser window" setting of this device, as it was when it
   * connected. The server asks for a visible window with every session, and
   * until this was read here its word was the only one: the checkbox was saved
   * and nothing looked at it. It is this person's machine, so a window they
   * switched off stays off whatever the server asks.
   */
  showBrowserWindow: boolean;
  /**
   * Whether this device's owner turned on typing and clicking through the
   * system (the settings' `systemInput`). It counts on macOS and Windows only
   * (input-gate.ts), and is set when the device connects and again whenever
   * the setting is saved, so a change counts from the next action on.
   */
  systemInput: boolean;
}

export const state: TunnelState = {
  sessionKeepMinimized: true,
  lastCursorPos: null,
  conn: null,
  status: "disconnected",
  currentChromeSession: null,
  currentCdpBridge: null,
  currentDeviceRules: null,
  events: {},
  logForwardingVerbose: false,
  cloudLogsEnabled: false,
  pendingStopSession: false,
  showBrowserWindow: true,
  systemInput: false,
};

export type TunnelStatus =
  "disconnected" | "connecting" | "authenticating" | "connected" | "scraping" | "reconnecting";

export interface TunnelClientEvents {
  onStatusChange?: (status: TunnelStatus) => void;
  onError?: (error: string) => void;
  onLog?: (message: string) => void;
}
