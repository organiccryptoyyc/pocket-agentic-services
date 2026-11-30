# Reliability probe (Pi, every 5 minutes)

Owner-approved 2026-11-29 (decision 4, `Agent-intelligence-30-day-plan.md`, plan item R / P6). The goal is to
**measure** uptime, latency and failure modes from outside Hetzner before any SLA wording. The probe runs on the Pi
(`muttb`), a vantage point independent of `pmi-mainnet-supplier`. It uses Python's standard library only.

## What it can and cannot see

Every URL in `targets.json` was documented and checked by hand on 2026-11-29. Nothing is guessed.

| Check | URL | "Up" means | Covers |
|---|---|---|---|
| Front door, per network | `https://beta.organiccryptoyyc.com/`, `https://agentic.organiccryptoyyc.com/` | HTTP 400 `{"error":"invalid relay request: ..."}` | DNS + TLS + Caddy + that network's RelayMiner, so **all services on that network** |
| Side door, 3 services × 2 networks | TCS-6 `/tcs6-ingest[-beta]/`, brand-protection `/bp-ingest[-beta]/`, pocket-confidential `/cq-job[-beta]/` | HTTP 404 `{"error":{"code":"not_found"}}` from the service container | That service's container is up (its ingest/job listener, not the paid route) |
| Weekly paid relay (**off**) | `GET /v1/version` through a signed relay | `$.service` matches the backend name (from each card's `serving.healthcheck`) | The real paid path end to end, plus the **reported version** |

**Not probed (recorded as such):** each service's `/v1/health` and `/v1/version` are reachable only through a
signed Pocket relay, because the RelayMiner is the only route to the backend's `:8080`. Without the weekly relay, the
5 pmic packs, prediction-market-intel, capital-integrity-dossier, agent-trust and pokt-network-intel (9 services × 2
networks = 18 pairs) show `"health": "not_probed"` in `status.json`, with the shared front door's success rate beside
them. `version` stays `null` until a relay answers. No token is sent to any side door.

## Files it writes (`~/reliability-probe-data/`)

| File | What |
|---|---|
| `jsonl/YYYY-MM-DD.jsonl` | One line per check: `ts, network, target, kind, url, http_status, latency_ms, ok, failure, version` (+ `detail` on failures, with key-like strings redacted). Rolling: files older than 35 days are deleted |
| `status.json` | The current UTC day so far: per network front door and per service × network `checks, ok, success_rate, p50_ms, p95_ms, failure_modes, last_incident`, the `not_probed` list, `open_incidents`, plus `previous_day` (the last complete day) |
| `daily/YYYY-MM-DD.json` | The same summary, frozen at each UTC day's end. Kept forever (small) |
| `incidents.md` | Human log. An incident opens after 2 failed 5-minute checks in a row and closes after 2 good ones (a weekly relay opens/closes on one). Times are UTC with UTC-6 in brackets |
| `state/` | Streaks, incident history, last relay per service, last run time |

Failure modes: `timeout`, `dns`, `tls`, `refused`, `reset`, `network`, `http_5xx`, `unexpected_status`,
`unexpected_body`; relays add `relay_error`, `relay_tool_missing`.

## Weekly paid relay: live from the PC (owner decision 2026-11-30)

The test-app keys live in Pocket Service Manager (PSM) on the owner's PC, so the weekly relay runs there and the Pi only
files the results:

1. Windows Task Scheduler runs `pc/weekly-relay.ps1` every Monday 10:00 UTC-6 (16:00 UTC) from its install folder
   (`probe.py`, `targets.json`, `pc/pc_relay.py`, `pc/weekly-relay.ps1` and a `relay.json` made from
   `pc/relay.pc.example.json`).
2. If PSM is not open the week is skipped and logged; those pairs stay "not probed", never "failed".
3. `probe.py relay-collect` makes one `GET /v1/version` relay per pair named in `relay.json`, through PSM
   (`pc_relay.py`; PSM signs, nothing reads or prints a key), and writes the records to a file.
4. The file is copied to the Pi's `~/reliability-probe-data/inbox/`. The next 5-minute run files it exactly like a
   Pi-side relay (day log, `state/last_relay.json`, incidents) and moves it to `inbox/done/` (or `inbox/rejected/`
   if any record is malformed). Latency includes the PSM round trip, so it is an availability check, not a speed
   measurement.

### Pi-side relay (alternative, switched off)

`probe.py relay` (timer `reliability-relay.timer`, Mondays 15:20 UTC = 09:20 UTC-6) makes one relay per service per
network, **only** if `relay.json` exists, has `"enabled": true`, and names a test app for that pair. Plain Python can't
sign a Pocket relay, so `relay.json` names a relay tool the owner installs on the Pi, which keeps the app key in its
own keyring. `relay.json` holds the command template and app **names** only; `probe.py` refuses a `relay.json` that
looks like it contains a key or token. Start from `relay.example.json` (enabled: false, empty app list). `relay.json` is
gitignored. Before switching on: re-check live app stakes (a relay burns stake, and an app at exactly the minimum gets
unstaked) and fetch the live relay cost. 24 relays a week at most.

## Owner steps (beginner)

Each step says where it runs. Run one command at a time.

1. **PowerShell (PC)**: copy the folder to the Pi (it lands in `/home/muttb/reliability-probe`):
   ```powershell
   scp -r <your clone>\ops\reliability-probe muttb@muttb:/home/muttb/
   ```
   You should see about 10 file names scroll past (`probe.py`, `targets.json`, `test_probe.py`, the 4 systemd files...).
   *(After the owner OKs a public push, the folder can instead come from git: see "Updating later" below.)*
2. **PowerShell (PC)**: open the Pi window:
   ```powershell
   ssh muttb@muttb
   ```
   The prompt changes to `muttb@muttb:~ $`.
3. **Pi window** `muttb@muttb`: run the tests:
   ```
   cd ~/reliability-probe && python3 -m unittest discover tests
   ```
   You should see `Ran 28 tests` and `OK` (one line `relay: relay.json not found ...` is expected).
4. **Pi window** `muttb@muttb`: one real round by hand:
   ```
   python3 probe.py run
   ```
   You should see `run 2026-...Z: 8 checks, 0 failed`.
5. **Pi window** `muttb@muttb`: install the 5-minute service and timer (only these two; leave the relay ones):
   ```
   sudo cp systemd/reliability-probe.service systemd/reliability-probe.timer /etc/systemd/system/
   ```
   No output means it worked.
6. **Pi window** `muttb@muttb`:
   ```
   sudo systemctl daemon-reload
   ```
7. **Pi window** `muttb@muttb`: turn the timer on:
   ```
   sudo systemctl enable --now reliability-probe.timer
   ```
   You should see `Created symlink ... reliability-probe.timer`.
8. **Pi window** `muttb@muttb`: check that it's scheduled:
   ```
   systemctl list-timers reliability-probe.timer
   ```
   `NEXT` should be less than 5 minutes away.
9. **Pi window** `muttb@muttb`, about 10 minutes later: check the last runs:
   ```
   journalctl -u reliability-probe.service -n 6 --no-pager
   ```
   You should see `8 checks, 0 failed` lines, one every 5 minutes.
10. **Pi window** `muttb@muttb`: look at the summary:
    ```
    python3 -m json.tool ~/reliability-probe-data/status.json | head -40
    ```
    `front_door` shows `success_rate` and `p50_ms` for `beta` and `main`.

Do **not** copy or enable `reliability-relay.service` / `.timer` yet. That waits until the owner wires a test app.

To stop the probe: **Pi window** `sudo systemctl disable --now reliability-probe.timer`.

### Updating later (after a public push the owner OKs)

**Pi window** `muttb@muttb`, once: `git clone --depth 1 -b reliability-probe https://github.com/organiccryptoyyc/pocket-agentic-services.git ~/pas-probe-src`
(or `-b main` once merged). Then, for each update: `cd ~/pas-probe-src && git pull && cp -r ops/reliability-probe/. ~/reliability-probe/`.
The timer picks up the new code on its next run; re-copy the systemd files and `daemon-reload` only if they changed.

## Development

```
python -m unittest discover tests     # from ops/reliability-probe; no network
python probe.py run --data-dir <tmp>  # one live round
python probe.py summarize --data-dir <tmp>
```
