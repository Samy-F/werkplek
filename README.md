# Werkplek

Een VS Code-extensie die je Claude Code-sessies (en terminals) op **werkbladen** zet: links alle werkbladen met hun taken, rechts per werkblad de taken als kolommen en de sessies als tabs. Alles is te slepen. Sessies lopen door als je VS Code sluit.

Werkt op **Windows** en **macOS**.

## Installeren

1. Download `werkplek-<versie>.vsix` bij [Releases](../../releases).
2. VS Code: `Ctrl+Shift+P` (Mac: `Cmd+Shift+P`) → **Extensions: Install from VSIX...** → kies het bestand.
3. **Developer: Reload Window**, daarna **Werkplek openen**.

Nodig: VS Code en Claude Code (`claude` werkt in je terminal). Op een Mac ook tmux (`brew install tmux`).

Bijwerken vanaf 0.2.1: sluit eerst je open sessies in de Werkplek. Sessies die nog lopen blijven werken, maar slapen en wisselen van account kan pas na een nieuwe start van die sessies.

## Gebruik

- **＋ Sessie**: nieuwe Claude-sessie in de map die open staat. Rechtsklik op ＋ voor een andere starter (PowerShell / Shell / Codex).
- **Meerdere Claude-accounts**: accountknop bovenin → **Account toevoegen…** → naam → typ `/login` in de nieuwe sessie. Per project kies je een standaardaccount en reserves (**Rotatie bij limiet**): zit een account aan zijn limiet, dan gaat de chat vanzelf verder met het volgende vrije account, in hetzelfde gesprek. Met de hand: rechtsklik op een tab → **Verder met ander account…**
- **2e venster**: knop **⧉ 2e venster** bovenin, voor een tweede scherm. Rechtsklik op een werkblad of taak → **Openen in nieuw venster**.
- **Slaapstand**: een agent die anderhalf uur op je wacht gaat slapen en gebruikt dan geen geheugen. Typ je bericht en druk op Enter: hij gaat verder met dat bericht. Rechtsklik op een tab: **Laten slapen** of **Wakker maken**. Instelling: `werkplek.sleepAfterMinutes` (0 = nooit vanzelf).
- Eigen startcommando's: instelling `werkplek.starters`.

| Windows | Mac | Wat |
|---|---|---|
| Ctrl+Shift+T | Cmd+T | Sessie erbij in deze taak |
| Ctrl+Shift+W | Cmd+W | Deze sessie sluiten |
| Ctrl+1 … 9 | Cmd+1 … 9 | Naar werkblad 1 … 9 |
| Ctrl+Shift+E | Cmd+E | Zijbalk tonen/verbergen |
| Ctrl+Shift+F | Cmd+F | Sessie zoeken |
| Ctrl+Alt+A | Cmd+Alt+A | Deze chat verder met het volgende vrije account |

## Als het niet werkt

- "De sessie stopte meteen": typ `claude` in je terminal. Werkt dat niet, dan eerst Claude Code repareren. Net geïnstalleerd? Start VS Code helemaal opnieuw.
- De tabs tonen geen status (draait / wacht op jou): start die sessie opnieuw; de status komt van een hook die Claude bij het starten laadt.
- Windows: gegevens en logboek staan in `%APPDATA%\Werkplek` (logboek van de sessiehost: `bin\ptyhost.log`).

## Hoe het werkt

- macOS: sessies draaien op een eigen tmux-server (`tmux -L werkplek`).
- Windows: sessies draaien in een eigen achtergrondproces (`resources/ptyhost.js`) dat de node-pty van VS Code gebruikt; geen extra installatie.
- De terminals gebruiken xterm.js en node-pty zoals VS Code ze zelf meelevert: de extensie heeft geen eigen afhankelijkheden.
- Claude Code meldt via hooks of een sessie bezig is of wacht.
- Accounts zijn eigen mappen (`CLAUDE_CONFIG_DIR`) die hun gesprekken delen, zodat een chat op een ander account verder kan.

## Zelf bouwen

```
npm ci
npm run build
npx @vscode/vsce package --no-dependencies --allow-missing-repository --skip-license -o werkplek.vsix
```

Tests: `npm test` (kern), `npm run test:board` (het werkvlak in een browser). Op Windows: `node tools/test-win.mjs`.
