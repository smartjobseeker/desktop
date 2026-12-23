/**
 * When input may go through the system, and what waits while it does.
 */
import { somePageHasKeyboardFocus } from "../page-focus";
import { state } from "./state";

/**
 * Whether the rules are in the browser right now. Without them nothing is
 * typed or clicked through the system for the server: a click could open the
 * system's file dialog and typed text would land in it. Input then goes
 * through the browser, which reaches pages only.
 */
export function deviceRulesHold(): boolean {
  return state.currentDeviceRules?.holding === true;
}

/**
 * Whether one of the session's pages has the keyboard focus right now
 * (page-focus.ts). When none has, typed text would go somewhere else: the
 * address bar, for one.
 */
export async function somePageHasKeyboard(): Promise<boolean> {
  const port = state.currentChromeSession?.cdpWsUrl.match(/:(\d+)\//)?.[1];
  return port ? somePageHasKeyboardFocus(port) : false;
}

// Input-vs-capture gate. While an OS/CDP input command (click, type,
// scroll) is running, screenshot captures are skipped so the live-view
// poll can't compete for the X server / Chrome CDP and starve the input.
// Run 523: live-view polling at ~5/sec made every opener clickAt exceed
// its budget and time out; gating drops the overlap to at most the one
// capture already in flight when the input starts.
export let inputInFlight = 0;

export function withInputGate<T>(fn: () => Promise<T>): Promise<T> {
  inputInFlight++;
  return fn().finally(() => {
    inputInFlight--;
  });
}
