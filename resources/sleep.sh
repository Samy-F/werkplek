#!/bin/zsh -f
# Werkplek: een sessie die slaapt. Het proces van de agent is gestopt (geen geheugen meer); dit kleine
# script houdt zijn plek in tmux vast, zodat het venster op het bord open blijft.
# Enter maakt hem wakker: het gesprek gaat verder, met wat je typte als eerste bericht.
# Gebruik: sleep.sh <statusmap> <key>
#   <statusmap>/<key>.sleep  bestaat zolang hij slaapt en bevat het hervatcommando (gezet door de extensie)
#   <statusmap>/<key>.woke   wordt aangeraakt bij het wakker worden (de extensie telt de stilte vanaf dan)
dir="$1"
key="$2"
marker="$dir/$key.sleep"
cmd=""
[[ -r "$marker" ]] && cmd=$(<"$marker")

# Per ongeluk Ctrl+C of Ctrl+Z mag de plek niet weggooien.
trap '' INT QUIT TSTP

# Wat de agent aan modi aanzette, uit: andere schermbuffer, verborgen cursor, geplakte tekst tussen haakjes,
# muis, toetsenbordprotocollen. Daarna een gewone regel om in te typen.
printf '\e[?1049l\e[?25h\e[?2004l\e[?1000l\e[?1002l\e[?1003l\e[?1006l\e[<u\e[>4;0m\e[0m\e[2J\e[H'
stty sane 2>/dev/null

if [[ -z "$cmd" ]]; then
  printf '\n\n  Deze sessie slaapt, maar weet niet meer hoe hij verder moet.\n  Sluit hem en open de taak opnieuw.\n'
  while :; do read -r _ || command sleep 3600; done
fi

since=$(date +%H:%M)
printf '\n  \e[2m💤 Slaapt sinds %s en gebruikt geen geheugen.\e[0m\n' "$since"
printf '  Typ je bericht en druk op Enter om verder te gaan. Alleen Enter maakt hem wakker zonder bericht.\n\n› '

line=""
IFS= read -r line
# Geplakte tekst met meerdere regels: wat nog klaarstaat hoort bij hetzelfde bericht.
while IFS= read -r -t 0.05 more; do line+=$'\n'"$more"; done

rm -f "$marker"
: >| "$dir/$key.woke"
printf '\n  Wordt wakker…\n'
if [[ -n "${line//[[:space:]]/}" ]]; then
  # Een bericht dat met een streepje begint, is geen optie voor de agent.
  [[ "$line" == -* ]] && line=" $line"
  cmd="$cmd ${(q)line}"
fi
exec /bin/zsh -ilc "$cmd"
