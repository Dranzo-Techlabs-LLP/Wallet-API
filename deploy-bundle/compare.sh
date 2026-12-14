#!/bin/bash
# Compares the live app's copies of the files this deploy replaces with GitHub main (55a1fb3),
# which these changes were made on. Any difference is a server-only change that must be kept.
APP=${APP:-$HOME/public_html}
cd "$(dirname "$0")"
for f in $(cd base && find . -type f | sed 's|^\./||' | sort); do
  if diff -q --strip-trailing-cr "$APP/$f" "base/$f" >/dev/null; then
    echo "SAME    $f"
  else
    echo "DIFFERS $f ($(diff --strip-trailing-cr "$APP/$f" "base/$f" | grep -c '^[<>]') lines)"
  fi
done
