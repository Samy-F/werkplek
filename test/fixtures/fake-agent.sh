#!/bin/sh
# Nep-agent voor de demo en de tests. Doet alsof hij een agent is en roept er nooit één aan.
# Meldt zijn status via hetzelfde script als Claude en Codex.
R="$WERKPLEK_DATA_DIR/bin/report.sh"
D="${FAKE_AGENT_DELAY:-2}"
# Meldt geen eigen gesprek-id: het id dat de Werkplek uitdeelde blijft staan.
say() { printf '{}' | "$R" "$1"; }
say waiting
echo "Nep-agent $WERKPLEK_KEY"
echo "Map: $(pwd)"
echo "Typ een regel en druk op Enter; ik doe dan even alsof ik werk."
say running
sleep "$D"
say waiting
printf '> '
while IFS= read -r line; do
  say running
  echo "⏺ Bezig met: $line"
  sleep "$D"
  echo "⏺ Klaar."
  say waiting
  printf '> '
done
