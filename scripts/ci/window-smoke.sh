#!/usr/bin/env bash
# The app's window, for real: build the UI, the sidecar and the app, start it
# on a virtual display and wait for the UI to say it is up.
#
# Nothing else runs the UI. A start-up that threw left the window empty in
# three beta releases (the Svelte 4 way of mounting, under Svelte 5) while
# type check, lint and tests were green. This also covers the window's
# Content Security Policy: a policy that stops the UI's script, or its calls
# to the app, fails here.
#
# Needs: the Tauri build dependencies, xvfb-run, dbus-run-session, node.
# Linux only (the virtual display).
set -euo pipefail

cd "$(dirname "$0")/../.."

npm run ui:build
# The sidecar as a node script: quick to build, and node is here anyway.
npm run sidecar:dev
# Debug profile with the UI bundled in, as a release has it (without the
# feature the app loads the dev server's address instead).
( cd src-tauri && cargo build --features tauri/custom-protocol )

# A home of its own: the app reads and writes its settings there, not in the
# settings of whoever runs this.
SMOKE_HOME=$(mktemp -d)
trap 'rm -rf "$SMOKE_HOME"' EXIT

APP="${CARGO_TARGET_DIR:-src-tauri/target}/debug/sjs-desktop"
WAIT="${SMOKE_TIMEOUT:-120}"

if HOME="$SMOKE_HOME" SJS_WINDOW_SMOKE=1 timeout "$WAIT" \
  xvfb-run -a dbus-run-session -- "$APP"; then
  echo "window smoke test: the UI came up"
else
  echo "window smoke test: the UI did not come up within $WAIT seconds" >&2
  exit 1
fi
