#!/usr/bin/env bash
# Installs dependencies and builds the extension from source.
#
# Requirements:
#   - Node.js 20.x or later (includes npm) — https://nodejs.org/en/download
#   - Any OS supported by Node.js (Windows, macOS, Linux)
#
# Usage:
#   ./build.sh
#
# Output:
#   build/js/*.js is (re)generated from src/*.ts via the TypeScript
#   compiler (tsc), using the settings in tsconfig.json. The rest of
#   build/ (manifest.json, icons/, _locales/, popup.html) is static
#   and already present in the repository.
#
#   The loadable/reviewable extension is the entire build/ directory.

set -euo pipefail
cd "$(dirname "$0")"

npm ci
npm run build

echo
echo "Build complete."
echo "Load the extension by pointing your browser at the 'build/' directory:"
echo "  - Chrome/Brave: chrome://extensions -> Developer mode -> Load unpacked -> select 'build/'"
echo "  - Firefox: about:debugging#/runtime/this-firefox -> Load Temporary Add-on -> select 'build/manifest.json'"
