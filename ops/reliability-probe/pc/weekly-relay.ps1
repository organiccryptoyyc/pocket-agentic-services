# Weekly paid relay, PC side (owner decision 2026-11-30). Run by Windows Task Scheduler, once a week.
#  1. If Pocket Service Manager is not open, skip this week (logged; the Pi keeps those pairs "not probed").
#  2. probe.py relay-collect: one GET /v1/version relay per (network, service) pair named in relay.json, through PSM.
#  3. Copy the records to the Pi's inbox; the Pi's next 5-minute run files them (day log, last_relay, incidents).
# Nothing here reads, prints or stores a key. Install folder: this script's folder (see ../README.md).
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $here "weekly-relay.log"
function Write-Log($msg) { "$((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')) $msg" | Out-File -FilePath $log -Append -Encoding utf8 }

$py = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $py) { Write-Log "skipped: python not found"; exit 0 }
& $py -I (Join-Path $here "pc_relay.py") ping
if ($LASTEXITCODE -ne 0) { Write-Log "skipped: Pocket Service Manager is not open"; exit 0 }

$stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmssZ")
$out = Join-Path $here "out\relay-$stamp.json"
New-Item -ItemType Directory -Force (Join-Path $here "out") | Out-Null
$result = & $py -I (Join-Path $here "probe.py") relay-collect --targets (Join-Path $here "targets.json") --relay-config (Join-Path $here "relay.json") --out $out
Write-Log "collect: $result"
if (-not (Test-Path $out)) { Write-Log "no records written"; exit 1 }

ssh -o BatchMode=yes -o ConnectTimeout=15 muttb@muttb "mkdir -p reliability-probe-data/inbox"
scp -o BatchMode=yes -o ConnectTimeout=15 $out "muttb@muttb:reliability-probe-data/inbox/relay-$stamp.json"
if ($LASTEXITCODE -ne 0) { Write-Log "copy to the Pi failed; records kept in $out"; exit 1 }
Write-Log "copied relay-$stamp.json to the Pi inbox"
