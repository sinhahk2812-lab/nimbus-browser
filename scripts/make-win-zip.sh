#!/usr/bin/env bash
#
# Build the full Windows download: a portable folder that needs no installer.
#
#   dist/win/Nimbus-<version>-win-x64.zip
#     Nimbus/Nimbus.exe            Electron's electron.exe, renamed
#     Nimbus/resources/app/        package.json and src/ (plain files, no asar)
#     Nimbus/...                   the rest of Electron, untouched
#
# The Electron version is the one installed in node_modules (the same one
# scripts/make-release.js writes into the update manifest). Its official
# win32-x64 zip and SHASUMS256.txt are downloaded from Electron's GitHub
# releases once, kept in dist/cache/, and the zip is checked against
# SHASUMS256.txt every time before it is used.
#
# Usage:  scripts/make-win-zip.sh
#   ELECTRON_ZIP=<file>   use this electron-v<version>-win32-x64.zip instead of downloading
#   SHASUMS=<file>        use this SHASUMS256.txt instead of downloading
#   OUT_DIR=<dir>         write here instead of dist/win
#
# Needs: bash, node, curl, unzip, zip, sha256sum (or shasum). Runs on Linux,
# macOS and Git Bash/WSL on Windows. Nothing is signed: Windows SmartScreen
# will say the publisher is unknown.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

for tool in node curl unzip zip; do
  command -v "$tool" >/dev/null 2>&1 || { echo "make-win-zip: '$tool' is needed but not installed" >&2; exit 1; }
done
if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  echo "make-win-zip: sha256sum or shasum is needed" >&2; exit 1
fi

VERSION="$(node -p "require('./package.json').version")"
ELECTRON_VERSION="$(node -p "require('./node_modules/electron/package.json').version" 2>/dev/null || true)"
if [ -z "$ELECTRON_VERSION" ]; then
  echo "make-win-zip: Electron is not installed here; run 'npm install' first" >&2; exit 1
fi

ASSET="electron-v${ELECTRON_VERSION}-win32-x64.zip"
BASE_URL="https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}"
CACHE="$ROOT/dist/cache/electron-v${ELECTRON_VERSION}"
OUT_DIR="${OUT_DIR:-$ROOT/dist/win}"
ZIP="${ELECTRON_ZIP:-$CACHE/$ASSET}"
SUMS="${SHASUMS:-$CACHE/SHASUMS256.txt}"

mkdir -p "$CACHE" "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

fetch() { # url, file — to a temporary name first, so an interrupted download is not mistaken for the file
  echo "Downloading $1"
  curl --fail --location --proto '=https' --retry 3 --progress-bar --output "$2.part" "$1"
  mv "$2.part" "$2"
}
[ -f "$SUMS" ] || fetch "$BASE_URL/SHASUMS256.txt" "$SUMS"
[ -f "$ZIP" ] || fetch "$BASE_URL/$ASSET" "$ZIP"

# SHASUMS256.txt lines look like: "<64 hex> *electron-v45.4.1-win32-x64.zip"
EXPECTED="$(awk -v name="$ASSET" '{ file = $2; sub(/^\*/, "", file); if (file == name) print $1 }' "$SUMS" | head -n 1)"
if [ -z "$EXPECTED" ]; then
  echo "make-win-zip: $ASSET is not listed in $SUMS" >&2; exit 1
fi
ACTUAL="$(sha256 "$ZIP")"
if [ "$EXPECTED" != "$ACTUAL" ]; then
  echo "make-win-zip: checksum mismatch for $ZIP" >&2
  echo "  expected $EXPECTED" >&2
  echo "  actual   $ACTUAL" >&2
  echo "  Delete the file and run again." >&2
  exit 1
fi
echo "Electron $ELECTRON_VERSION verified against SHASUMS256.txt"

STAGE="$OUT_DIR/Nimbus"
TARGET="$OUT_DIR/Nimbus-${VERSION}-win-x64.zip"
rm -rf "$STAGE" "$TARGET"
mkdir -p "$STAGE"
unzip -q "$ZIP" -d "$STAGE"

mv "$STAGE/electron.exe" "$STAGE/Nimbus.exe"
# Electron's placeholder app; with resources/app present it is never used.
rm -f "$STAGE/resources/default_app.asar"
mkdir -p "$STAGE/resources/app"
cp "$ROOT/package.json" "$STAGE/resources/app/package.json"
cp -R "$ROOT/src" "$STAGE/resources/app/src"
find "$STAGE/resources/app" \( -name '.DS_Store' -o -name 'Thumbs.db' -o -name '*.swp' -o -name '*.log' -o -name '*.tmp' \) -delete

(cd "$OUT_DIR" && zip -q -r -X "$TARGET" Nimbus)

echo "Nimbus $VERSION for Windows (Electron $ELECTRON_VERSION):"
echo "  $TARGET"
echo "  sha256 $(sha256 "$TARGET")"
