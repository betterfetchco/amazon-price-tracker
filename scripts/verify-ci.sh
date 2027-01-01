#!/usr/bin/env bash
# engineering-standard v1: local and CI verification
set -euo pipefail
cd "$(dirname "$0")/.."

git ls-files -z -- '*.js' '*.mjs' ':!.github/*' | while IFS= read -r -d '' file; do
  node --check "$file"
done
node -e "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8'))"
node -e "JSON.parse(require('node:fs').readFileSync('targets.json', 'utf8'))"
