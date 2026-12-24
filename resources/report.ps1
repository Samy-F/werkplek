# Werkplek: meldt de status van een sessie (Windows). Aangeroepen door de hooks van Claude Code:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File report.ps1 <running|waiting>   (de hook-JSON komt op stdin)
# Doet niets buiten een Werkplek-sessie, schrijft niets naar stdout en eindigt altijd met 0.
# Dezelfde regels als report.sh (Mac). Alleen ASCII in dit bestand: Windows PowerShell 5 leest het anders verkeerd.
param([string]$status = '')
$ErrorActionPreference = 'SilentlyContinue'
try {
  $key = $env:WERKPLEK_KEY
  $data = $env:WERKPLEK_DATA_DIR
  if (-not $key -or -not $data) { exit 0 }
  if ($key -notmatch '^[A-Za-z0-9_-]+$') { exit 0 }
  if ($status -ne 'running' -and $status -ne 'waiting') { exit 0 }

  $in = ''
  try { if ([Console]::IsInputRedirected) { $in = [Console]::In.ReadToEnd() } } catch { $in = '' }
  $id = ''
  if ($in -match '"session_id"\s*:\s*"([^"]*)"') { $id = $Matches[1] }
  if ($id -notmatch '^[A-Za-z0-9._-]*$') { $id = '' }

  $dir = Join-Path $data 'status'
  [void][IO.Directory]::CreateDirectory($dir)
  $file = Join-Path $dir "$key.json"
  # Vaste cultuur: in sommige landinstellingen is het scheidingsteken van de tijd een punt.
  $now = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture)

  # Een beurt die eindigde omdat het account op is: de Werkplek zet het gesprek voort met het reserve-account.
  if ($status -eq 'waiting' -and $in -match '"hook_event_name"\s*:\s*"StopFailure"' -and $in -match '"error"\s*:\s*"(rate_limit|billing_error)"') {
    try { [IO.File]::WriteAllText((Join-Path $dir "$key.limit"), $now + "`n") } catch { }
  }

  # Hij gaat weer verder: een limiet van eerder geldt niet meer.
  if ($status -eq 'running') { try { [IO.File]::Delete((Join-Path $dir "$key.limit")) } catch { } }

  $since = $now
  $oldStatus = ''; $oldSince = ''; $oldId = ''; $oldUsed = $false
  if ([IO.File]::Exists($file)) {
    $old = ''
    try { $old = [IO.File]::ReadAllText($file) } catch { $old = '' }
    if ($old -match '"status"\s*:\s*"([^"]*)"') { $oldStatus = $Matches[1] }
    if ($old -match '"since"\s*:\s*"([^"]*)"') { $oldSince = $Matches[1] }
    if ($old -match '"agentId"\s*:\s*"([^"]*)"') { $oldId = $Matches[1] }
    if ($old -match '"used"\s*:\s*true') { $oldUsed = $true }
  }

  # "used": er is in DIT gesprek ooit een opdracht gestuurd; pas dan valt er iets te hervatten.
  # De gebruikte gesprekken van deze sessie staan in <key>.used, een id per regel.
  $usedFile = Join-Path $dir "$key.used"
  if (-not $id) { $id = $oldId }
  $usedIds = @()
  if ([IO.File]::Exists($usedFile)) { try { $usedIds = @([IO.File]::ReadAllLines($usedFile)) } catch { $usedIds = @() } }
  $listed = [bool]($id -and ($usedIds -ccontains $id))
  $used = $listed
  if ($oldUsed -and $id -eq $oldId) { $used = $true }
  if ($status -eq 'running') { $used = $true }
  if ($used -and $id -and -not $listed) { try { [IO.File]::AppendAllText($usedFile, $id + "`n") } catch { } }

  # Niets veranderd (elke tool-aanroep meldt "running"): niet opnieuw schrijven.
  if ($status -eq $oldStatus -and $id -eq $oldId -and $used -eq $oldUsed) { exit 0 }
  # Dezelfde status opnieuw: het moment van ingaan blijft staan.
  if ($status -eq $oldStatus -and $oldSince) { $since = $oldSince }

  $agent = 'null'
  if ($id) { $agent = '"' + $id + '"' }
  $usedText = 'false'
  if ($used) { $usedText = 'true' }
  $json = '{"key":"' + $key + '","status":"' + $status + '","since":"' + $since + '","agentId":' + $agent + ',"used":' + $usedText + '}' + "`n"
  $tmp = Join-Path $dir (".$key.$PID.tmp")
  [IO.File]::WriteAllText($tmp, $json)
  # In een keer op zijn plek: een lezer ziet het oude bestand of het nieuwe, nooit een half.
  $done = $false
  # ([NullString]::Value: een kale $null wordt voor .NET een lege tekst, en daarmee weigert Replace)
  if ([IO.File]::Exists($file)) { try { [IO.File]::Replace($tmp, $file, [NullString]::Value); $done = $true } catch { $done = $false } }
  if (-not $done) {
    try { if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) }; [IO.File]::Move($tmp, $file) } catch { try { [IO.File]::Delete($tmp) } catch { } }
  }
} catch { }
exit 0
