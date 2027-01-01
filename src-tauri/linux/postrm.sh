#!/bin/sh
# Take away what postinst.sh put in, when the package goes and not when a new
# version replaces it.
set -e

TARGET=/etc/apparmor.d/sjs-desktop-chrome

case "$1" in
  remove | purge)
    if [ -f "$TARGET" ]; then
      if command -v apparmor_parser > /dev/null; then
        apparmor_parser --remove "$TARGET" > /dev/null 2>&1 || true
      fi
      rm -f "$TARGET"
    fi
    ;;
esac

exit 0
