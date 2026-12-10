#!/bin/zsh
# Start de Werkplek in demo-stand: neptaken, nep-agents, eigen gegevensmap, eigen tmux-server
# en een eigen editorprofiel. Raakt niets van je echte taken, sessies of instellingen.
# Gebruik: ./demo.sh [--vers]   (--vers begint met een lege demo)
set -euo pipefail
here="${0:A:h}"
T="${TMPDIR:-/tmp}/werkplek"
data="$T/demo-data"; folder="$T/demo-map"
mkdir -p "$folder"; [[ -f "$folder/LEESMIJ.txt" ]] || echo "Demo-map van de Werkplek." > "$folder/LEESMIJ.txt"
cd "$here"
npm run build --silent
if [[ "${1:-}" == "--vers" || ! -d "$data/groups" ]]; then
  /opt/homebrew/bin/tmux -L werkplek-demo kill-server 2>/dev/null || true
  [[ -d "$data" ]] && mv "$data" "$T/demo-data-oud-$(date +%H%M%S)"
  node tools/demo-seed.mjs "$data" "$folder"
fi
EDITOR_BIN="${EDITOR_BIN:-/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code}" exec "$here/tools/open-test-editor.sh" "$folder" --ext "$here" \
  WERKPLEK_DEMO=1 WERKPLEK_DEMO_SHOW=1 WERKPLEK_DATA_DIR="$data" WERKPLEK_TMUX_SERVER=werkplek-demo
