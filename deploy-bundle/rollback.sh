#!/bin/bash
# Puts back the files deploy.sh replaced and removes the ones it added.
set -euo pipefail
APP=/home/wallet/public_html
BACKUP=/home/wallet/deploy-backups/2026-12-14-calls
[ -e "$BACKUP/.complete" ] || { echo "no backup"; exit 1; }
(cd "$BACKUP" && find src dist -type f 2>/dev/null) | while read -r f; do cp -a "$BACKUP/$f" "$APP/$f"; echo "restored $f"; done
if [ -f "$BACKUP/new-files.txt" ]; then while read -r f; do rm -f "$APP/$f"; echo "removed $f"; done < "$BACKUP/new-files.txt"; fi
echo "Now: pm2 restart 0 --update-env"
