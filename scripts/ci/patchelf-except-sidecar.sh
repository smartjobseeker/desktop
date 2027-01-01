#!/usr/bin/env bash
# patchelf for linuxdeploy, which builds the AppImage: it runs this instead of
# its own when $PATCHELF names it.
#
# linuxdeploy gives every program in the AppImage a library path. Writing one
# into the sidecar moves everything after it by 8 KB, and pkg, which makes the
# sidecar, finds its JavaScript by a fixed position in the file: the sidecar
# then ends at once. That was the AppImage of v0.4.2 to v0.4.4. The sidecar
# needs no library path, as it uses the system's libraries only.
set -euo pipefail

case "$*" in
  *--set-rpath*/sjs-sidecar) exit 0 ;;
esac

exec patchelf "$@"
