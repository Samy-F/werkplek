#!/bin/sh
# Werkplek: meldt de status van één sessie. Aangeroepen door de hooks van Claude Code en Codex.
# Gebruik: report.sh <running|waiting>   (de hook-JSON komt op stdin)
# Doet niets buiten een Werkplek-sessie, schrijft niets naar stdout en eindigt altijd met 0.
[ -n "${WERKPLEK_KEY:-}" ] && [ -n "${WERKPLEK_DATA_DIR:-}" ] || exit 0
status="$1"
case "$status" in running|waiting) ;; *) exit 0 ;; esac
input=""
[ -t 0 ] || input=$(cat 2>/dev/null || true)
id=$(printf '%s' "$input" | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)
dir="$WERKPLEK_DATA_DIR/status"
file="$dir/$WERKPLEK_KEY.json"
mkdir -p "$dir" 2>/dev/null || exit 0
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
old_status=""; old_since=""; old_id=""; old_used=false
if [ -f "$file" ]; then
  old_status=$(sed -n 's/.*"status":"\([^"]*\)".*/\1/p' "$file" 2>/dev/null | head -1)
  old_since=$(sed -n 's/.*"since":"\([^"]*\)".*/\1/p' "$file" 2>/dev/null | head -1)
  old_id=$(sed -n 's/.*"agentId":"\([^"]*\)".*/\1/p' "$file" 2>/dev/null | head -1)
  grep -q '"used":true' "$file" 2>/dev/null && old_used=true
fi
# "used": er is in DIT gesprek ooit een opdracht gestuurd; pas dan valt er iets te hervatten.
# Een nieuw gesprek-id (na /clear) begint dus weer op niet gebruikt. De gebruikte gesprekken van deze sessie
# staan in <key>.used: bij hervatten meldt Claude Code eerst een nieuw id en pas daarna het oude gesprek.
usedfile="$dir/$WERKPLEK_KEY.used"
[ -z "$id" ] && id="$old_id"
used=false
[ -n "$id" ] && grep -qxF "$id" "$usedfile" 2>/dev/null && used=true
[ "$old_used" = true ] && [ "$id" = "$old_id" ] && used=true
[ "$status" = running ] && used=true
if [ "$used" = true ] && [ -n "$id" ] && ! grep -qxF "$id" "$usedfile" 2>/dev/null; then printf '%s\n' "$id" >> "$usedfile" 2>/dev/null; fi
# Niets veranderd (elke tool-aanroep meldt "running"): niet opnieuw schrijven, dan hoeft ook niemand te hertekenen.
[ "$status" = "$old_status" ] && [ "$id" = "$old_id" ] && [ "$used" = "$old_used" ] && exit 0
# Dezelfde status opnieuw: het moment van ingaan blijft staan.
[ "$status" = "$old_status" ] && [ -n "$old_since" ] && since="$old_since"
if [ -n "$id" ]; then agent="\"$id\""; else agent=null; fi
tmp="$dir/.$WERKPLEK_KEY.$$.tmp"
printf '{"key":"%s","status":"%s","since":"%s","agentId":%s,"used":%s}\n' "$WERKPLEK_KEY" "$status" "$since" "$agent" "$used" > "$tmp" 2>/dev/null \
  && mv -f "$tmp" "$file" 2>/dev/null
exit 0
