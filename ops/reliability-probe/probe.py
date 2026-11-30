#!/usr/bin/env python3
"""Reliability probe for our Pocket services (stdlib only).

Runs on the Pi (muttb) from systemd:
  probe.py run      every 5 minutes: front doors + side doors, JSONL, status.json, incidents.md
  probe.py relay    weekly: one paid relay per service per network (OFF unless relay.json says enabled)
  probe.py summarize  rebuild status.json and the daily files from the JSONL (no network)

What is probed is listed in targets.json; nothing is guessed. Services whose /v1/health is reachable
only through a signed relay are recorded as not probed until the weekly paid relay is switched on.
No token, key or bearer is ever sent or stored by this script.
"""

import argparse
import datetime as dt
import glob
import json
import math
import os
import re
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_TARGETS = os.path.join(HERE, "targets.json")
DEFAULT_RELAY_CONFIG = os.path.join(HERE, "relay.json")
DEFAULT_DATA_DIR = os.path.expanduser("~/reliability-probe-data")

UTC = dt.timezone.utc
ALBERTA = dt.timezone(dt.timedelta(hours=-6))  # Alberta is UTC-6 all year (no DST any more)

KEYLIKE = re.compile(r"\b[0-9a-fA-F]{64}\b|CG-[A-Za-z0-9]{10,}|-----BEGIN")


# ---------- small helpers ----------

def iso(t):
    return t.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def both_times(t):
    """'2026-11-29 16:05 UTC (10:05 UTC-6)'."""
    u = t.astimezone(UTC)
    a = t.astimezone(ALBERTA)
    day = "" if a.date() == u.date() else a.strftime("%Y-%m-%d ")
    return "%s UTC (%s%s UTC-6)" % (u.strftime("%Y-%m-%d %H:%M"), day, a.strftime("%H:%M"))


def parse_iso(s):
    return dt.datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)


def read_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def write_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(obj, f, indent=2, sort_keys=True)
        f.write("\n")
    os.replace(tmp, path)


def append_lines(path, lines):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a", encoding="utf-8", newline="\n") as f:
        for line in lines:
            f.write(line + "\n")


def percentile(values, p):
    """Nearest-rank percentile; None for an empty list."""
    if not values:
        return None
    s = sorted(values)
    k = max(0, math.ceil(p / 100.0 * len(s)) - 1)
    return s[k]


def redact(text, limit=200):
    text = KEYLIKE.sub("[redacted]", str(text))
    return text[:limit]


def json_path_get(obj, path):
    """Supports '$.a' and '$.a.b' only."""
    if not path.startswith("$."):
        return None
    cur = obj
    for part in path[2:].split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None
        cur = cur[part]
    return cur


# ---------- HTTP ----------

def http_get(url, timeout_s, max_body, user_agent):
    """Returns (status, body_text, latency_ms, failure). failure is None when an HTTP answer came back."""
    req = urllib.request.Request(url, method="GET", headers={"User-Agent": user_agent, "Accept": "application/json"})
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as r:
            body = r.read(max_body)
            return r.status, body.decode("utf-8", "replace"), round((time.monotonic() - t0) * 1000), None
    except urllib.error.HTTPError as e:
        try:
            body = e.read(max_body).decode("utf-8", "replace")
        except Exception:
            body = ""
        return e.code, body, round((time.monotonic() - t0) * 1000), None
    except Exception as e:  # network-level failure: classify it
        return None, "", round((time.monotonic() - t0) * 1000), classify_exception(e)


def classify_exception(e):
    reason = getattr(e, "reason", e)
    if isinstance(reason, (socket.timeout, TimeoutError)) or "timed out" in str(reason):
        return "timeout"
    if isinstance(reason, ssl.SSLError) or isinstance(reason, ssl.CertificateError):
        return "tls"
    if isinstance(reason, socket.gaierror):
        return "dns"
    if isinstance(reason, ConnectionRefusedError):
        return "refused"
    if isinstance(reason, ConnectionResetError):
        return "reset"
    return "network"


def evaluate(kind, status, body, expect):
    """Decide ok/failure for a front door or side door answer."""
    if status is None:
        return False, None
    try:
        doc = json.loads(body) if body else None
    except ValueError:
        doc = None
    if kind == "front_door":
        good = (status == expect["expect_status"] and isinstance(doc, dict)
                and isinstance(doc.get("error"), str)
                and doc["error"].startswith(expect["expect_body_prefix"]))
    else:
        err = doc.get("error") if isinstance(doc, dict) else None
        good = (status == expect["expect_status"] and isinstance(err, dict)
                and err.get("code") == expect["expect_error_code"])
    if good:
        return True, None
    if status >= 500:
        return False, "http_5xx"
    if status != expect["expect_status"]:
        return False, "unexpected_status"
    return False, "unexpected_body"


# ---------- probe round ----------

def build_checks(targets):
    """Yields (network, target, kind, url, expect) for every public URL in targets.json."""
    checks = []
    for net in sorted(targets["networks"]):
        fd = targets["networks"][net]["front_door"]
        checks.append((net, "front_door", "front_door", fd["url"], fd))
    for svc in targets["services"]:
        for net in sorted(svc.get("side_door", {})):
            checks.append((net, svc["service_id"], "side_door", svc["side_door"][net], targets["side_door_expect"]))
    return checks


def run_round(targets, data_dir, now, fetch=http_get):
    ts = iso(now)
    records = []
    for net, target, kind, url, expect in build_checks(targets):
        status, body, latency, failure = fetch(url, targets["timeout_s"], targets["max_body_bytes"], targets["user_agent"])
        ok, bad = evaluate(kind, status, body, expect)
        rec = {"ts": ts, "network": net, "target": target, "kind": kind, "url": url,
               "http_status": status, "latency_ms": latency, "ok": ok,
               "failure": failure or bad, "version": None}
        if not ok:
            rec["detail"] = redact(body)
        records.append(rec)
    append_lines(os.path.join(data_dir, "jsonl", now.strftime("%Y-%m-%d") + ".jsonl"),
                 [json.dumps(r, sort_keys=True) for r in records])
    update_incidents(targets, data_dir, records, now)
    return records


# ---------- incidents ----------

def check_key(rec):
    return "%s|%s|%s" % (rec["network"], rec["target"], rec["kind"])


def update_incidents(targets, data_dir, records, now):
    rules = targets["incident_rules"]
    state_path = os.path.join(data_dir, "state", "checks.json")
    hist_path = os.path.join(data_dir, "state", "incidents.json")
    md_path = os.path.join(data_dir, "incidents.md")
    state = read_json(state_path, {})
    hist = read_json(hist_path, [])
    lines = []
    for rec in records:
        # A weekly relay check opens and closes on a single result; 5-minute checks need a streak.
        n_open = 1 if rec["kind"] == "relay" else rules["open_after_failures"]
        n_close = 1 if rec["kind"] == "relay" else rules["close_after_successes"]
        key = check_key(rec)
        st = state.setdefault(key, {"fail_streak": 0, "ok_streak": 0, "open": None, "first_fail_at": None})
        if rec["ok"]:
            st["ok_streak"] += 1
            st["fail_streak"] = 0
            st["first_fail_at"] = None
            if st["open"] and st["ok_streak"] >= n_close:
                inc = next(i for i in hist if i["id"] == st["open"])
                inc["resolved_at"] = rec["ts"]
                mins = round((parse_iso(rec["ts"]) - parse_iso(inc["started_at"])).total_seconds() / 60)
                inc["duration_min"] = mins
                lines.append("- %s · **RESOLVED** `%s` · %s · down about %d min, %d failed checks" % (
                    both_times(parse_iso(rec["ts"])), inc["id"], label(rec), mins, inc["failed_checks"]))
                st["open"] = None
        else:
            st["fail_streak"] += 1
            st["ok_streak"] = 0
            if st["first_fail_at"] is None:
                st["first_fail_at"] = rec["ts"]
            if st["open"]:
                inc = next(i for i in hist if i["id"] == st["open"])
                inc["failed_checks"] += 1
                inc["modes"][rec["failure"] or "unknown"] = inc["modes"].get(rec["failure"] or "unknown", 0) + 1
            elif st["fail_streak"] >= n_open:
                started = st["first_fail_at"]
                inc_id = "INC-%s-%s-%s" % (parse_iso(started).strftime("%Y%m%d-%H%M"), rec["network"], rec["target"])
                inc = {"id": inc_id, "network": rec["network"], "target": rec["target"], "kind": rec["kind"],
                       "started_at": started, "detected_at": rec["ts"], "resolved_at": None,
                       "failed_checks": st["fail_streak"], "modes": {rec["failure"] or "unknown": st["fail_streak"]},
                       "first_status": rec["http_status"], "detail": rec.get("detail", "")}
                hist.append(inc)
                st["open"] = inc_id
                lines.append("- %s · **OPEN** `%s` · %s · %s (HTTP %s) since %s" % (
                    both_times(parse_iso(rec["ts"])), inc_id, label(rec), rec["failure"],
                    rec["http_status"] if rec["http_status"] is not None else "none",
                    both_times(parse_iso(started))))
    if lines:
        if not os.path.exists(md_path):
            lines = ["# Incident log (reliability probe on the Pi)", "",
                     "Times are UTC with Alberta time (UTC-6) in brackets. An incident opens after %d failed "
                     "5-minute checks in a row and closes after %d good ones (weekly relays: one each)." % (
                         rules["open_after_failures"], rules["close_after_successes"]), ""] + lines
        append_lines(md_path, lines)
    write_json(state_path, state)
    write_json(hist_path, hist)


def label(rec):
    if rec["kind"] == "front_door":
        return "%s front door (all services on %s)" % (rec["network"], rec["network"])
    return "%s %s (%s)" % (rec["network"], rec["target"], rec["kind"].replace("_", " "))


# ---------- summaries ----------

def stats(records):
    n = len(records)
    good = [r for r in records if r["ok"]]
    lat = [r["latency_ms"] for r in good if r.get("latency_ms") is not None]
    modes = {}
    for r in records:
        if not r["ok"]:
            modes[r["failure"] or "unknown"] = modes.get(r["failure"] or "unknown", 0) + 1
    return {"checks": n, "ok": len(good),
            "success_rate": round(len(good) / n, 4) if n else None,
            "p50_ms": percentile(lat, 50), "p95_ms": percentile(lat, 95),
            "failure_modes": modes}


def last_incident(hist, network, target):
    mine = [i for i in hist if i["network"] == network and i["target"] == target]
    if not mine:
        return None
    i = max(mine, key=lambda x: x["started_at"])
    return {"id": i["id"], "kind": i["kind"], "started_at": i["started_at"], "resolved_at": i["resolved_at"],
            "duration_min": i.get("duration_min"), "modes": i["modes"]}


def summarize_day(targets, records, hist, last_relay, day, generated):
    by = {}
    for r in records:
        by.setdefault((r["network"], r["target"], r["kind"]), []).append(r)
    nets = sorted(targets["networks"])
    out = {"schema": "reliability-probe-status/1", "day_utc": day,
           "generated_at": iso(generated), "generated_at_local": both_times(generated),
           "runs": len({r["ts"] for r in records if r["kind"] != "relay"}),
           "front_door": {}, "services": {}, "not_probed": [], "open_incidents": []}
    for net in nets:
        s = stats(by.get((net, "front_door", "front_door"), []))
        s["url"] = targets["networks"][net]["front_door"]["url"]
        s["last_incident"] = last_incident(hist, net, "front_door")
        out["front_door"][net] = s
    for svc in targets["services"]:
        sid = svc["service_id"]
        out["services"][sid] = {}
        for net in nets:
            entry = {"health": "not_probed", "side_door": None, "relay": None,
                     "shared_front_door_success_rate": out["front_door"][net]["success_rate"]}
            if net in svc.get("side_door", {}):
                sd = stats(by.get((net, sid, "side_door"), []))
                sd["url"] = svc["side_door"][net]
                entry["side_door"] = sd
                entry["health"] = "side_door_only"
            rl = last_relay.get("%s|%s" % (net, sid))
            if rl:
                entry["relay"] = rl
                entry["health"] = "relay"
            entry["last_incident"] = last_incident(hist, net, sid)
            out["services"][sid][net] = entry
            if entry["health"] == "not_probed":
                out["not_probed"].append({"service_id": sid, "network": net,
                                          "reason": "no public health URL; /v1/health is reachable only through a signed relay, and the weekly paid relay is off"})
    out["open_incidents"] = [{"id": i["id"], "started_at": i["started_at"], "modes": i["modes"]}
                             for i in hist if not i["resolved_at"]]
    return out


def load_day(data_dir, day):
    path = os.path.join(data_dir, "jsonl", day + ".jsonl")
    recs = []
    try:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line:
                    try:
                        recs.append(json.loads(line))
                    except ValueError:
                        pass  # a torn last line after a power cut: skip it
    except FileNotFoundError:
        pass
    return recs


def summarize(targets, data_dir, now):
    hist = read_json(os.path.join(data_dir, "state", "incidents.json"), [])
    last_relay = read_json(os.path.join(data_dir, "state", "last_relay.json"), {})
    today = now.strftime("%Y-%m-%d")
    # Finalise every earlier day that has JSONL but no daily file yet.
    for path in sorted(glob.glob(os.path.join(data_dir, "jsonl", "*.jsonl"))):
        day = os.path.basename(path)[:-6]
        daily = os.path.join(data_dir, "daily", day + ".json")
        if day < today and not os.path.exists(daily):
            write_json(daily, summarize_day(targets, load_day(data_dir, day), hist, last_relay, day, now))
    status = summarize_day(targets, load_day(data_dir, today), hist, last_relay, today, now)
    days = sorted(glob.glob(os.path.join(data_dir, "daily", "*.json")))
    status["previous_day"] = read_json(days[-1], None) if days else None
    write_json(os.path.join(data_dir, "status.json"), status)
    prune(targets, data_dir, now)
    return status


def prune(targets, data_dir, now):
    cutoff = (now - dt.timedelta(days=targets["retention_days"])).strftime("%Y-%m-%d")
    for path in glob.glob(os.path.join(data_dir, "jsonl", "*.jsonl")):
        if os.path.basename(path)[:-6] < cutoff:
            os.remove(path)


# ---------- weekly paid relay (off by default) ----------

def load_relay_config(path):
    """Returns (config, problem). The config names a relay command and test app names only, never keys."""
    if not os.path.exists(path):
        return None, "relay.json not found (the weekly paid relay is off)"
    with open(path, "r", encoding="utf-8") as f:
        raw = f.read()
    if KEYLIKE.search(raw):
        return None, "relay.json looks like it holds a key or token; it must only name the app (keys stay in the relay tool's keyring)"
    try:
        cfg = json.loads(raw)
    except ValueError:
        return None, "relay.json is not valid JSON"
    if cfg.get("enabled") is not True:
        return None, "relay.json has enabled: false (the weekly paid relay is off)"
    if not isinstance(cfg.get("command"), list) or not cfg["command"]:
        return None, "relay.json has no command"
    return cfg, None


def run_relays(targets, data_dir, relay_config_path, now, runner=subprocess.run):
    records = collect_relays(targets, relay_config_path, now, runner)
    store_relays(targets, data_dir, records, now)
    return records


def collect_relays(targets, relay_config_path, now, runner=subprocess.run):
    """Makes the paid relays and returns the records; writes nothing (the PC side of the weekly relay)."""
    cfg, problem = load_relay_config(relay_config_path)
    if problem:
        print("relay: " + problem)
        return []
    rc = targets["relay_check"]
    timeout = int(cfg.get("timeout_s", 60))
    ts = iso(now)
    records = []
    for svc in targets["services"]:
        for net in sorted(targets["networks"]):
            app = cfg.get("apps", {}).get(net, {}).get(svc["service_id"])
            if not app:
                continue  # no test app wired for this pair: stays not probed
            values = {"network": net, "app": app, "service_id": svc["service_id"],
                      "method": rc["method"], "path": rc["path"]}
            argv = [part.format(**values) for part in cfg["command"]]
            t0 = time.monotonic()
            rec = {"ts": ts, "network": net, "target": svc["service_id"], "kind": "relay",
                   "url": "relay:%s %s" % (rc["method"], rc["path"]), "app": app,
                   "http_status": None, "latency_ms": None, "ok": False, "failure": None, "version": None}
            try:
                p = runner(argv, capture_output=True, text=True, timeout=timeout)
                rec["latency_ms"] = round((time.monotonic() - t0) * 1000)
                if p.returncode != 0:
                    rec["failure"] = "relay_error"
                    rec["detail"] = redact(p.stderr)
                else:
                    try:
                        doc = json.loads(p.stdout)
                    except ValueError:
                        doc = None
                    name = json_path_get(doc, rc["json_path"]) if isinstance(doc, dict) else None
                    if name == svc["backend_name"]:
                        rec["ok"] = True
                        rec["version"] = json_path_get(doc, rc["version_path"])
                    else:
                        rec["failure"] = "unexpected_body"
                        rec["detail"] = redact(p.stdout)
            except subprocess.TimeoutExpired:
                rec["latency_ms"] = round((time.monotonic() - t0) * 1000)
                rec["failure"] = "timeout"
            except OSError as e:
                rec["failure"] = "relay_tool_missing"
                rec["detail"] = redact(e)
            records.append(rec)
    return records


def store_relays(targets, data_dir, records, now):
    """Files relay records: day log (by each record's own date), last_relay.json, incidents."""
    if records:
        by_day = {}
        for r in records:
            by_day.setdefault(r["ts"][:10], []).append(json.dumps(r, sort_keys=True))
        for day, lines in sorted(by_day.items()):
            append_lines(os.path.join(data_dir, "jsonl", day + ".jsonl"), lines)
        last = read_json(os.path.join(data_dir, "state", "last_relay.json"), {})
        for r in records:
            prev = last.get("%s|%s" % (r["network"], r["target"]), {})
            last["%s|%s" % (r["network"], r["target"])] = {
                "at": r["ts"], "ok": r["ok"], "latency_ms": r["latency_ms"], "failure": r["failure"],
                "version": r["version"] or prev.get("version"), "app": r["app"]}
        write_json(os.path.join(data_dir, "state", "last_relay.json"), last)
        update_incidents(targets, data_dir, records, now)


RELAY_FIELDS = {"ts", "network", "target", "kind", "url", "app", "http_status", "latency_ms", "ok", "failure", "version"}


def valid_relay_record(r, targets):
    """Inbox files come from the PC over scp: accept only well-formed relay records for known pairs."""
    ids = {s["service_id"] for s in targets["services"]}
    return (isinstance(r, dict) and RELAY_FIELDS <= set(r) and r["kind"] == "relay" and r["network"] in targets["networks"]
            and r["target"] in ids and isinstance(r["ok"], bool) and isinstance(r["ts"], str)
            and re.match(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$", r["ts"]) is not None)


def ingest_inbox(targets, data_dir, now):
    """Files relay results the PC dropped in <data>/inbox (weekly paid relay made through PSM on the PC).
    Each file is a JSON list of relay records; it is moved to inbox/done (or inbox/rejected) afterwards."""
    inbox = os.path.join(data_dir, "inbox")
    taken = []
    for path in sorted(glob.glob(os.path.join(inbox, "*.json"))):
        doc = read_json(path, None)
        good = [r for r in doc if valid_relay_record(r, targets)] if isinstance(doc, list) else []
        dest = "done" if doc is not None and isinstance(doc, list) and len(good) == len(doc) else "rejected"
        if dest == "done":
            for r in good:
                r["source"] = "pc-psm"
            store_relays(targets, data_dir, good, now)
            taken.extend(good)
        os.makedirs(os.path.join(inbox, dest), exist_ok=True)
        os.replace(path, os.path.join(inbox, dest, os.path.basename(path)))
    return taken


# ---------- CLI ----------

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("command", choices=["run", "relay", "relay-collect", "summarize"])
    ap.add_argument("--out", help="relay-collect: where to write the records (JSON list)")
    ap.add_argument("--targets", default=DEFAULT_TARGETS)
    ap.add_argument("--data-dir", default=os.environ.get("RELIABILITY_DATA_DIR", DEFAULT_DATA_DIR))
    ap.add_argument("--relay-config", default=DEFAULT_RELAY_CONFIG)
    args = ap.parse_args(argv)
    targets = read_json(args.targets, None)
    if targets is None:
        print("targets file not found: " + args.targets, file=sys.stderr)
        return 2
    now = dt.datetime.now(UTC).replace(microsecond=0)
    t0 = time.monotonic()
    if args.command == "relay-collect":
        recs = collect_relays(targets, args.relay_config, now)
        if not args.out:
            print("relay-collect needs --out", file=sys.stderr)
            return 2
        write_json(args.out, recs)
        print("relay-collect %s: %d relays, %d failed" % (iso(now), len(recs), len([r for r in recs if not r["ok"]])))
        return 0
    if args.command == "run":
        got = ingest_inbox(targets, args.data_dir, now)
        if got:
            print("inbox: filed %d relay records from the PC" % len(got))
        recs = run_round(targets, args.data_dir, now)
        bad = [r for r in recs if not r["ok"]]
        print("run %s: %d checks, %d failed%s" % (iso(now), len(recs), len(bad),
              "" if not bad else " (" + ", ".join("%s %s: %s" % (r["network"], r["target"], r["failure"]) for r in bad) + ")"))
    elif args.command == "relay":
        recs = run_relays(targets, args.data_dir, args.relay_config, now)
        if recs:
            print("relay %s: %d relays, %d failed" % (iso(now), len(recs), len([r for r in recs if not r["ok"]])))
    summarize(targets, args.data_dir, now)
    write_json(os.path.join(args.data_dir, "state", "last_run.json"),
               {"command": args.command, "at": iso(now), "duration_s": round(time.monotonic() - t0, 1)})
    return 0


if __name__ == "__main__":
    sys.exit(main())
