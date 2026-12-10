# Werkplek

Een VS Code-extensie die je Claude Code-sessies (en terminals) op **werkbladen** zet: links alle werkbladen met hun taken, rechts per werkblad de taken als kolommen en de sessies als tabs. Alles is te slepen. Sessies lopen door als je VS Code sluit of herlaadt.

Werkt op **Windows** en **macOS**.

## Installeren

1. Download `werkplek-<versie>.vsix` bij [Releases](../../releases).
2. VS Code: `Ctrl+Shift+P` (Mac: `Cmd+Shift+P`) → **Extensions: Install from VSIX...** → kies het bestand.
3. **Developer: Reload Window**, daarna **Werkplek openen**.

Nodig: VS Code en Claude Code (`claude` werkt in je terminal). Op Windows ook Git for Windows (heeft Claude Code zelf al nodig). Op een Mac ook tmux (`brew install tmux`).

## Gebruik

- **＋ Sessie**: nieuwe Claude-sessie in de map die open staat. Rechtsklik op ＋ voor een andere starter (PowerShell / Shell / Codex).
- Eigen startcommando's: instelling `werkplek.starters`.

| Windows | Mac | Wat |
|---|---|---|
| Ctrl+Shift+T | Cmd+T | Sessie erbij in deze taak |
| Ctrl+Shift+W | Cmd+W | Deze sessie sluiten |
| Ctrl+1 … 9 | Cmd+1 … 9 | Naar werkblad 1 … 9 |
| Ctrl+Shift+E | Cmd+E | Zijbalk tonen/verbergen |
| Ctrl+Shift+F | Cmd+F | Sessie zoeken |

## Hoe het werkt

- macOS: sessies draaien op een eigen tmux-server (`tmux -L werkplek`).
- Windows: sessies draaien in een eigen achtergrondproces (`resources/ptyhost.js`) dat de node-pty van VS Code gebruikt; geen extra installatie.
- De terminals gebruiken xterm.js en node-pty zoals VS Code ze zelf meelevert: de extensie heeft geen eigen afhankelijkheden.
- Claude Code meldt via hooks of een sessie bezig is of wacht.

## Zelf bouwen

```
npm ci
npm run build
npx @vscode/vsce package --no-dependencies --allow-missing-repository --skip-license -o werkplek.vsix
```

Tests: `npm test` (kern), `npm run test:board` (het werkvlak in een browser).
