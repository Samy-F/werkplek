#!/bin/zsh
# Bouwt de Werkplek en installeert hem in VS Code. Je sessies en taken worden niet aangeraakt.
set -euo pipefail
cd "${0:A:h}"
npm ci --no-audit --no-fund
npm run build
npx --yes @vscode/vsce@3 package --no-dependencies --allow-missing-repository --skip-license -o werkplek.vsix
"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" --install-extension werkplek.vsix --force
echo "Geinstalleerd. Herlaad VS Code (Cmd+Shift+P, 'Reload Window') of start hem opnieuw."
