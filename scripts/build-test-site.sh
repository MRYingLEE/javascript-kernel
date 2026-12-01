#!/usr/bin/env bash
# Builds the JupyterLite test site with the examples/ notebooks and stages the
# pi-coding-agent bundle at files/pi-coding-agent/dist/index.js, the URL the
# Pi notebooks import from. jupyter lite build does not copy that folder.
#
# Usage: scripts/build-test-site.sh [output-dir]   (default: _output)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUTPUT_DIR="${1:-_output}"

cd "$ROOT/pi-coding-agent"
npm run build

cd "$ROOT"
jupyter lite build --output-dir "$OUTPUT_DIR" --contents examples

mkdir -p "$OUTPUT_DIR/files/pi-coding-agent/dist"
cp pi-coding-agent/dist/index.js "$OUTPUT_DIR/files/pi-coding-agent/dist/"
echo "Staged pi-coding-agent bundle in $OUTPUT_DIR/files/pi-coding-agent/dist/"
