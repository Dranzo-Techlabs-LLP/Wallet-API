#!/bin/bash
# Builds this change against the LIVE source in a scratch copy. Touches nothing in the app.
set -euo pipefail
APP=/home/wallet/public_html
HERE=$(cd "$(dirname "$0")" && pwd)
BUILD="$HERE/build"
rm -rf "$BUILD"; mkdir -p "$BUILD"
cp -a "$APP/src" "$APP/tsconfig.json" "$APP/tsconfig.build.json" "$APP/package.json" "$BUILD/"
ln -s "$APP/node_modules" "$BUILD/node_modules"
# The live code plus this change's files.
(cd "$HERE/new" && find src -type f) | while read -r f; do mkdir -p "$BUILD/$(dirname "$f")"; cp "$HERE/new/$f" "$BUILD/$f"; done
cp "$HERE/server/account-eraser.service.ts" "$BUILD/src/auth/account-eraser.service.ts"
# app.module.ts: keep the live one (it has UpiLookup), add VoipToken.
M="$BUILD/src/app.module.ts"
sed -i "s#^import { CallIntent } from './calls/call-intent.entity';#&\nimport { VoipToken } from './calls/voip-token.entity';#" "$M"
sed -i 's/CallIntent\]/CallIntent, VoipToken]/' "$M"
[ "$(grep -c VoipToken "$M")" = 2 ] || { echo "app.module.ts patch failed"; exit 1; }
cd "$BUILD"
echo "node $(node -v)"
node_modules/.bin/tsc -p tsconfig.build.json --outDir "$BUILD/dist"
[ -f "$BUILD/dist/main.js" ] || { echo "unexpected dist layout"; ls "$BUILD/dist" | head; exit 1; }
# What deploy.sh copies: the changed sources and their compiled output.
(cd "$BUILD" && diff -rq --strip-trailing-cr "$APP/src" src | sed -n 's#^Files .* and \(src/.*\) differ$#\1#p; s#^Only in \(src[^:]*\): \(.*\)$#\1/\2#p') | sort > "$HERE/files.txt"
for f in $(cat "$HERE/files.txt"); do
  b="dist/${f#src/}"; b="${b%.ts}"
  for ext in .js .js.map .d.ts; do if [ -f "$BUILD/$b$ext" ]; then echo "$b$ext"; fi; done
done >> "$HERE/files.txt"
echo "BUILD OK, files to deploy:"; cat "$HERE/files.txt"
