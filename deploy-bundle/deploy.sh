#!/bin/bash
# Backs up the live files this change replaces, copies the new ones in, and checks they load.
set -euo pipefail
APP=/home/wallet/public_html
HERE=$(cd "$(dirname "$0")" && pwd)
BACKUP=/home/wallet/deploy-backups/2026-12-14-calls
[ -s "$HERE/files.txt" ] || { echo "run build.sh first"; exit 1; }
if [ ! -e "$BACKUP/.complete" ]; then
  mkdir -p "$BACKUP"
  for f in $(cat "$HERE/files.txt"); do
    if [ -e "$APP/$f" ]; then mkdir -p "$BACKUP/$(dirname "$f")"; cp -a "$APP/$f" "$BACKUP/$f"; else echo "$f" >> "$BACKUP/new-files.txt"; fi
  done
  touch "$BACKUP/.complete"
fi
for f in $(cat "$HERE/files.txt"); do
  mkdir -p "$APP/$(dirname "$f")"
  cp "$HERE/build/$f" "$APP/$f"
  chown wallet:wallet "$APP/$f"; chmod 644 "$APP/$f"
done
echo "copied $(wc -l < "$HERE/files.txt") files"
cd "$APP"
node -e "require('./dist/app.module'); require('./dist/auth/account-eraser.service'); require('./dist/calls/call-ringer.service'); console.log('new modules load OK')"
echo "Backup: $BACKUP   Now: pm2 restart 0 --update-env"
