#!/bin/bash
# Compares the live app's src with GitHub main (55a1fb3). Prints only differences.
APP=${APP:-$HOME/public_html}
cd "$(dirname "$0")"
for f in $(cd base && find . -type f | sed 's|^\./||' | sort); do
  if [ ! -e "$APP/$f" ]; then echo "MISSING $f"
  elif ! diff -q --strip-trailing-cr "$APP/$f" "base/$f" >/dev/null; then
    echo "DIFFERS $f ($(diff --strip-trailing-cr "$APP/$f" "base/$f" | grep -c '^[<>]'))"
  fi
done
for f in $(cd "$APP" && find src -type f -name '*.ts' ! -name '*.spec.ts' | sort); do
  [ -e "base/$f" ] || echo "EXTRA   $f"
done
echo "compare done"
