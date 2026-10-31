#!/usr/bin/env bash
# Generate the composed Hermes source map for an iOS release and archive it
# under sourcemaps/<version>-<build>/. Run from apps/mobile BEFORE/with each release archive.
# Usage: scripts/ios-sourcemaps.sh <version> <build>   e.g. 1.0.22 163
set -euo pipefail
VERSION="${1:?version}"; BUILD="${2:?build}"
OUT="sourcemaps/${VERSION}-${BUILD}"
mkdir -p "$OUT"
npx react-native bundle --platform ios --dev false --entry-file index.js \
  --bundle-output "$OUT/main.jsbundle" --sourcemap-output "$OUT/main.jsbundle.packager.map"
# Hermes: compile to bytecode with its own map, then compose with the Metro map.
HERMESC="ios/Pods/hermes-engine/destroot/bin/hermesc"
"$HERMESC" -O -emit-binary -output-source-map -out "$OUT/main.hbc" "$OUT/main.jsbundle"
node node_modules/react-native/scripts/compose-source-maps.js \
  "$OUT/main.jsbundle.packager.map" "$OUT/main.hbc.map" -o "$OUT/main.jsbundle.map"
echo "Source map: $OUT/main.jsbundle.map  (keep it; never ship it in the IPA)"
