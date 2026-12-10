#!/bin/zsh
# Start een aparte editor (eigen profiel, eigen extensiemap) voor proeven en demo's.
# Standaard de testkopie van VS Code 1.128 (een vers Cursor-profiel toont een inlogmuur).
# EDITOR_BIN=/Applications/Cursor.app/Contents/Resources/app/bin/cursor kiest Cursor.
# Gebruik: open-test-editor.sh <map> [--ext <pad naar extensie>] [VAR=waarde ...]
set -euo pipefail
P="${TMPDIR:-/tmp}/werkplek/editor-profiel"
mkdir -p "$P/user/User" "$P/ext"
[[ -f "$P/user/User/settings.json" ]] || cat > "$P/user/User/settings.json" <<'JSON'
{ "workbench.startupEditor": "none", "telemetry.telemetryLevel": "off", "update.mode": "none",
  "security.workspace.trust.enabled": false, "terminal.integrated.tabs.title": "${sequence}", "git.enabled": false, "chat.disableAIFeatures": true, "window.restoreWindows": "none", "workbench.colorTheme": "Default Dark Modern" }
JSON
[[ -f "$P/user/User/keybindings.json" ]] || cat > "$P/user/User/keybindings.json" <<'JSON'
[ { "key": "shift+enter", "command": "workbench.action.terminal.sendSequence", "args": { "text": "\u001b\r" }, "when": "terminalFocus" } ]
JSON
folder="$1"; shift
args=(--user-data-dir "$P/user" --extensions-dir "$P/ext" --new-window --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --disable-features=CalculateNativeWinOcclusion)
extra=()
while (( $# )); do
  case "$1" in
    --ext) args+=("--extensionDevelopmentPath=$2"); shift 2 ;;
    *=*) extra+=("$1"); shift ;;
    *) shift ;;
  esac
done
BIN="${EDITOR_BIN:-$HOME/Library/Caches/werkplek-vscode-test/vscode-darwin-arm64-1.128.0/Visual Studio Code.app/Contents/Resources/app/bin/code}"
exec env -i HOME="$HOME" USER="$USER" LOGNAME="$USER" SHELL=/bin/zsh LANG=en_US.UTF-8 \
  PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin "${extra[@]}" \
  "$BIN" "${args[@]}" "$folder"
