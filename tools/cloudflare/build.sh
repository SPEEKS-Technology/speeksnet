#!/usr/bin/env bash
# Cloudflare Pages build for speeksnet.com (2026-12-05 security review).
#
#   Build command:           bash tools/cloudflare/build.sh
#   Build output directory:  dist
#
# WHY A BUILD AT ALL, when the site has no build step: GitHub Pages serves the
# whole repo root, so supabase/, scripts/, google-apps-scripts/, docs/ and the
# handoff notes were all fetchable from speeksnet.com. This copies ONLY what the
# browser loads into dist/ — an allow-list, so a new folder stays private until
# someone adds it here on purpose. Nothing is transformed: speeks.js and the
# pages ship byte for byte, cache-busters and all.
#
# Adding a file the site loads (a new page, image folder, download)? Add it
# below, or it will 404 on the live site. The check at the end fails the build
# if a listed file is missing, so a rename can't silently ship a broken page.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=dist
rm -rf "$OUT"
mkdir -p "$OUT"

FILES=(
  index.html operations.html b2b.html workspace.html stats.html docs.html dev.html tv.html
  speeks.js styles.css dev.js dev.css xlsx.full.min.js
  sw.js manifest.json favicon.svg
  tools/fb-lister/SPEEKS-Marketplace-Lister.zip
)
DIRS=( icons images tutorial )

for f in "${FILES[@]}"; do
  [ -f "$f" ] || { echo "build.sh: missing $f" >&2; exit 1; }
  mkdir -p "$OUT/$(dirname "$f")"
  cp "$f" "$OUT/$f"
done
for d in "${DIRS[@]}"; do
  [ -d "$d" ] || { echo "build.sh: missing folder $d" >&2; exit 1; }
  cp -R "$d" "$OUT/$d"
done
cp tools/cloudflare/_headers "$OUT/_headers"

echo "build.sh: $(find "$OUT" -type f | wc -l) files in $OUT/"
