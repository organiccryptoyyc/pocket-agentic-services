import datetime as dt
import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import unittest
import urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import probe  # noqa: E402

UTC = dt.timezone.utc
TARGETS = probe.read_json(os.path.join(os.path.dirname(HERE), "targets.json"), None)

FRONT_OK = (400, '{"error":"invalid relay request: body must be a valid RelayRequest protobuf"}', 700, None)
SIDE_OK = (404, '{"error":{"code":"not_found","message":"POST /ingest/evidence only"}}', 550, None)


def fake_fetch(overrides=None):
    overrides = overrides or {}

    def fetch(url, timeout_s, max_body, ua):
        if url in overrides:
            return overrides[url]
        return FRONT_OK if url.endswith(".com/") else SIDE_OK
    return fetch


def read_text(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


class Base(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.dir)

    def at(self, h, m=0, day=29):
        return dt.datetime(2026, 11, day, h, m, 0, tzinfo=UTC)


class TestTargets(Base):
    def test_twelve_services_both_networks(self):
        ids = [s["service_id"] for s in TARGETS["services"]]
        self.assertEqual(len(ids), 12)
        self.assertEqual(len(set(ids)), 12)
        self.assertEqual(sorted(TARGETS["networks"]), ["beta", "main"])

    def test_no_guessed_health_urls(self):
        # Every per-service health URL is null; side doors only on our own two hosts, never a token.
        hosts = ("https://beta.organiccryptoyyc.com/", "https://agentic.organiccryptoyyc.com/")
        for s in TARGETS["services"]:
            self.assertIsNone(s["health_url"])
            for net, url in s["side_door"].items():
                self.assertTrue(url.startswith(hosts[0] if net == "beta" else hosts[1]), url)
                self.assertNotIn("token", url.lower())

    def test_check_list(self):
        checks = probe.build_checks(TARGETS)
        kinds = [c[2] for c in checks]
        self.assertEqual(kinds.count("front_door"), 2)
        self.assertEqual(kinds.count("side_door"), 6)


class TestEvaluate(Base):
    fd = TARGETS["networks"]["main"]["front_door"]
    sd = TARGETS["side_door_expect"]

    def test_front_door_ok(self):
        self.assertEqual(probe.evaluate("front_door", *FRONT_OK[:2], self.fd), (True, None))

    def test_front_door_5xx(self):
        self.assertEqual(probe.evaluate("front_door", 502, "", self.fd), (False, "http_5xx"))

    def test_front_door_wrong_body(self):
        self.assertEqual(probe.evaluate("front_door", 400, '{"error":"other"}', self.fd), (False, "unexpected_body"))
        self.assertEqual(probe.evaluate("front_door", 400, "<html>", self.fd), (False, "unexpected_body"))

    def test_front_door_200_is_unexpected(self):
        self.assertEqual(probe.evaluate("front_door", 200, "{}", self.fd), (False, "unexpected_status"))

    def test_side_door(self):
        self.assertEqual(probe.evaluate("side_door", *SIDE_OK[:2], self.sd), (True, None))
        self.assertEqual(probe.evaluate("side_door", 404, "not json", self.sd), (False, "unexpected_body"))
        self.assertEqual(probe.evaluate("side_door", 503, "", self.sd), (False, "http_5xx"))

    def test_no_answer(self):
        self.assertEqual(probe.evaluate("side_door", None, "", self.sd), (False, None))


class TestClassify(Base):
    def test_exceptions(self):
        self.assertEqual(probe.classify_exception(urllib.error.URLError(socket.timeout("timed out"))), "timeout")
        self.assertEqual(probe.classify_exception(TimeoutError()), "timeout")
        self.assertEqual(probe.classify_exception(urllib.error.URLError(ssl.SSLError("bad cert"))), "tls")
        self.assertEqual(probe.classify_exception(urllib.error.URLError(socket.gaierror("x"))), "dns")
        self.assertEqual(probe.classify_exception(urllib.error.URLError(ConnectionRefusedError())), "refused")
        self.assertEqual(probe.classify_exception(ConnectionResetError()), "reset")
        self.assertEqual(probe.classify_exception(urllib.error.URLError(OSError("x"))), "network")


class TestHelpers(Base):
    def test_percentile(self):
        self.assertIsNone(probe.percentile([], 50))
        self.assertEqual(probe.percentile([5], 95), 5)
        vals = list(range(1, 101))
        self.assertEqual(probe.percentile(vals, 50), 50)
        self.assertEqual(probe.percentile(vals, 95), 95)
        self.assertEqual(probe.percentile([30, 10, 20], 50), 20)

    def test_both_times(self):
        self.assertEqual(probe.both_times(self.at(16, 5)), "2026-11-29 16:05 UTC (10:05 UTC-6)")
        self.assertEqual(probe.both_times(self.at(2, 0)), "2026-11-29 02:00 UTC (2026-11-28 20:00 UTC-6)")

    def test_redact(self):
        key = "a" * 64
        self.assertNotIn(key, probe.redact("token " + key))
        self.assertNotIn("CG-abcdefghijkl", probe.redact("CG-abcdefghijkl"))

    def test_json_path(self):
        self.assertEqual(probe.json_path_get({"a": {"b": 1}}, "$.a.b"), 1)
        self.assertIsNone(probe.json_path_get({"a": 1}, "$.b"))


class TestRound(Base):
    def test_records_and_files(self):
        recs = probe.run_round(TARGETS, self.dir, self.at(16, 5), fetch=fake_fetch())
        self.assertEqual(len(recs), 8)
        self.assertTrue(all(r["ok"] for r in recs))
        self.assertTrue(all(r["version"] is None for r in recs))
        lines = read_text(os.path.join(self.dir, "jsonl", "2026-11-29.jsonl")).splitlines()
        self.assertEqual(len(lines), 8)
        rec = json.loads(lines[0])
        for k in ("ts", "network", "target", "kind", "url", "http_status", "latency_ms", "ok", "failure", "version"):
            self.assertIn(k, rec)
        self.assertFalse(os.path.exists(os.path.join(self.dir, "incidents.md")))

    def test_network_failure_recorded(self):
        url = "https://agentic.organiccryptoyyc.com/"
        recs = probe.run_round(TARGETS, self.dir, self.at(16, 5),
                               fetch=fake_fetch({url: (None, "", 10000, "timeout")}))
        bad = [r for r in recs if not r["ok"]]
        self.assertEqual(len(bad), 1)
        self.assertEqual(bad[0]["failure"], "timeout")
        self.assertIsNone(bad[0]["http_status"])


class TestIncidents(Base):
    URL = "https://beta.organiccryptoyyc.com/tcs6-ingest-beta/"

    def rounds(self, pattern, start_min=0):
        """pattern: string of 'o'/'x' per 5-minute round for the Beta TCS side door."""
        for i, c in enumerate(pattern):
            over = {} if c == "o" else {self.URL: (502, "bad gateway", 30, None)}
            m = start_min + 5 * i
            probe.run_round(TARGETS, self.dir, self.at(16 + m // 60, m % 60), fetch=fake_fetch(over))

    def hist(self):
        return probe.read_json(os.path.join(self.dir, "state", "incidents.json"), [])

    def test_single_blip_is_not_an_incident(self):
        self.rounds("oxoo")
        self.assertEqual(self.hist(), [])

    def test_open_and_resolve(self):
        self.rounds("oxxxoo")
        h = self.hist()
        self.assertEqual(len(h), 1)
        inc = h[0]
        self.assertEqual(inc["id"], "INC-20261129-1605-beta-treasury-capital-score")
        self.assertEqual(inc["started_at"], "2026-11-29T16:05:00Z")
        self.assertEqual(inc["failed_checks"], 3)
        self.assertEqual(inc["modes"], {"http_5xx": 3})
        self.assertEqual(inc["resolved_at"], "2026-11-29T16:25:00Z")
        self.assertEqual(inc["duration_min"], 20)
        md = read_text(os.path.join(self.dir, "incidents.md"))
        self.assertIn("**OPEN** `INC-20261129-1605-beta-treasury-capital-score`", md)
        self.assertIn("**RESOLVED**", md)
        self.assertIn("UTC-6", md)

    def test_still_open(self):
        self.rounds("xxx")
        st = probe.summarize(TARGETS, self.dir, self.at(16, 20))
        self.assertEqual(len(st["open_incidents"]), 1)
        self.assertIsNone(st["services"]["treasury-capital-score"]["beta"]["last_incident"]["resolved_at"])


class TestSummary(Base):
    def test_status_shape(self):
        for m in (0, 5, 10):
            probe.run_round(TARGETS, self.dir, self.at(16, m), fetch=fake_fetch())
        st = probe.summarize(TARGETS, self.dir, self.at(16, 10))
        self.assertEqual(st["runs"], 3)
        self.assertEqual(st["front_door"]["main"]["success_rate"], 1.0)
        self.assertEqual(st["front_door"]["main"]["p50_ms"], 700)
        tcs = st["services"]["treasury-capital-score"]["beta"]
        self.assertEqual(tcs["health"], "side_door_only")
        self.assertEqual(tcs["side_door"]["checks"], 3)
        self.assertEqual(tcs["side_door"]["p95_ms"], 550)
        self.assertEqual(st["services"]["agent-trust"]["main"]["health"], "not_probed")
        # 9 services without a side door x 2 networks.
        self.assertEqual(len(st["not_probed"]), 18)
        self.assertTrue(os.path.exists(os.path.join(self.dir, "status.json")))

    def test_daily_rollover_and_prune(self):
        probe.run_round(TARGETS, self.dir, self.at(23, 55, day=28), fetch=fake_fetch())
        old = os.path.join(self.dir, "jsonl", "2026-10-01.jsonl")
        open(old, "w").close()
        st = probe.summarize(TARGETS, self.dir, self.at(0, 5, day=29))
        self.assertTrue(os.path.exists(os.path.join(self.dir, "daily", "2026-11-28.json")))
        self.assertEqual(st["previous_day"]["day_utc"], "2026-11-28")
        self.assertEqual(st["previous_day"]["runs"], 1)
        self.assertFalse(os.path.exists(old))  # older than 35 days

    def test_torn_line_skipped(self):
        probe.run_round(TARGETS, self.dir, self.at(16, 0), fetch=fake_fetch())
        with open(os.path.join(self.dir, "jsonl", "2026-11-29.jsonl"), "a", encoding="utf-8") as f:
            f.write('{"ts": "2026-11-29T16:05')
        st = probe.summarize(TARGETS, self.dir, self.at(16, 5))
        self.assertEqual(st["runs"], 1)


class FakeProc:
    def __init__(self, rc, out="", err=""):
        self.returncode, self.stdout, self.stderr = rc, out, err


class TestRelay(Base):
    def cfg(self, obj):
        path = os.path.join(self.dir, "relay.json")
        with open(path, "w", encoding="utf-8") as f:
            f.write(json.dumps(obj) if isinstance(obj, dict) else obj)
        return path

    def test_off_without_file(self):
        calls = []
        recs = probe.run_relays(TARGETS, self.dir, os.path.join(self.dir, "nope.json"), self.at(15, 20),
                                runner=lambda *a, **k: calls.append(a))
        self.assertEqual(recs, [])
        self.assertEqual(calls, [])

    def test_example_is_off(self):
        example = os.path.join(os.path.dirname(HERE), "relay.example.json")
        cfg, problem = probe.load_relay_config(example)
        self.assertIsNone(cfg)
        self.assertIn("enabled: false", problem)

    def test_refuses_key_like_config(self):
        path = self.cfg({"enabled": True, "command": ["x"], "key": "b" * 64})
        cfg, problem = probe.load_relay_config(path)
        self.assertIsNone(cfg)
        self.assertIn("key", problem)

    def test_relay_ok_and_failures(self):
        path = self.cfg({"enabled": True, "timeout_s": 5,
                         "command": ["relay-tool", "{network}", "{app}", "{service_id}", "{method}", "{path}"],
                         "apps": {"beta": {"treasury-capital-score": "app-a", "agent-trust": "app-b",
                                           "brand-protection": "app-c"}}})
        seen = []

        def runner(argv, **kw):
            seen.append(argv)
            if argv[3] == "treasury-capital-score":
                return FakeProc(0, json.dumps({"service": "treasury-capital-score", "version": "1.12.0"}))
            if argv[3] == "agent-trust":
                return FakeProc(1, "", "relay failed: session " + "c" * 64)
            raise subprocess.TimeoutExpired(argv, 5)

        recs = probe.run_relays(TARGETS, self.dir, path, self.at(15, 20), runner=runner)
        self.assertEqual(len(recs), 3)
        self.assertIn(["relay-tool", "beta", "app-a", "treasury-capital-score", "GET", "/v1/version"], seen)
        by = {r["target"]: r for r in recs}
        self.assertTrue(by["treasury-capital-score"]["ok"])
        self.assertEqual(by["treasury-capital-score"]["version"], "1.12.0")
        self.assertEqual(by["agent-trust"]["failure"], "relay_error")
        self.assertNotIn("c" * 64, by["agent-trust"]["detail"])
        self.assertEqual(by["brand-protection"]["failure"], "timeout")
        # A failed weekly relay opens an incident at once.
        hist = probe.read_json(os.path.join(self.dir, "state", "incidents.json"), [])
        self.assertEqual(sorted(i["target"] for i in hist), ["agent-trust", "brand-protection"])
        st = probe.summarize(TARGETS, self.dir, self.at(15, 21))
        tcs = st["services"]["treasury-capital-score"]["beta"]
        self.assertEqual(tcs["health"], "relay")
        self.assertEqual(tcs["relay"]["version"], "1.12.0")

    def test_wrong_service_name(self):
        path = self.cfg({"enabled": True, "command": ["t", "{service_id}"],
                         "apps": {"main": {"pocket-confidential": "app"}}})
        recs = probe.run_relays(TARGETS, self.dir, path, self.at(15, 20),
                                runner=lambda argv, **kw: FakeProc(0, '{"service":"pocket-confidential"}'))
        # The backend calls itself pocket-confidential-queue; the on-chain id differs.
        self.assertEqual(recs[0]["failure"], "unexpected_body")


class TestCli(Base):
    def test_summarize_cli_no_network(self):
        rc = probe.main(["summarize", "--data-dir", self.dir])
        self.assertEqual(rc, 0)
        st = probe.read_json(os.path.join(self.dir, "status.json"), None)
        self.assertEqual(st["runs"], 0)
        self.assertEqual(len(st["not_probed"]), 18)
        self.assertTrue(os.path.exists(os.path.join(self.dir, "state", "last_run.json")))


if __name__ == "__main__":
    unittest.main()


class PcRelayInboxTests(unittest.TestCase):
    """2026-11-30: the weekly paid relay runs on the PC (PSM signs); the Pi files the records from its inbox."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.targets = TARGETS
        self.now = probe.dt.datetime(2026, 12, 7, 15, 0, 0, tzinfo=probe.UTC)

    def rec(self, **kw):
        r = {"ts": "2026-12-07T14:00:00Z", "network": "beta", "target": "agent-trust", "kind": "relay", "url": "relay:GET /v1/version",
             "app": "test-app", "http_status": None, "latency_ms": 900, "ok": True, "failure": None, "version": "1.9.0"}
        r.update(kw)
        return r

    def drop(self, name, doc):
        os.makedirs(os.path.join(self.dir, "inbox"), exist_ok=True)
        with open(os.path.join(self.dir, "inbox", name), "w", encoding="utf-8") as f:
            json.dump(doc, f)

    def test_collect_writes_nothing(self):
        cfg = os.path.join(self.dir, "relay.json")
        with open(cfg, "w", encoding="utf-8") as f:
            json.dump({"enabled": True, "command": ["x", "{network}", "{app}", "{service_id}", "{method}", "{path}"], "apps": {"beta": {"agent-trust": "app1"}}}, f)
        fake = lambda argv, **kw: subprocess.CompletedProcess(argv, 0, stdout='{"service":"agent-trust","version":"1.9.0"}', stderr="")
        recs = probe.collect_relays(self.targets, cfg, self.now, runner=fake)
        self.assertEqual(len(recs), 1)
        self.assertTrue(recs[0]["ok"])
        self.assertFalse(os.path.exists(os.path.join(self.dir, "state")))

    def test_inbox_files_good_records_and_moves_the_file(self):
        self.drop("relay-1.json", [self.rec(), self.rec(network="main", ok=False, failure="relay_error", version=None)])
        got = probe.ingest_inbox(self.targets, self.dir, self.now)
        self.assertEqual(len(got), 2)
        last = probe.read_json(os.path.join(self.dir, "state", "last_relay.json"), {})
        self.assertTrue(last["beta|agent-trust"]["ok"])
        self.assertFalse(last["main|agent-trust"]["ok"])
        self.assertTrue(os.path.exists(os.path.join(self.dir, "inbox", "done", "relay-1.json")))
        lines = open(os.path.join(self.dir, "jsonl", "2026-12-07.jsonl"), encoding="utf-8").read().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertEqual(json.loads(lines[0])["source"], "pc-psm")

    def test_inbox_rejects_a_file_with_any_bad_record(self):
        self.drop("relay-2.json", [self.rec(), self.rec(target="not-a-service")])
        self.drop("relay-3.json", {"not": "a list"})
        self.assertEqual(probe.ingest_inbox(self.targets, self.dir, self.now), [])
        self.assertTrue(os.path.exists(os.path.join(self.dir, "inbox", "rejected", "relay-2.json")))
        self.assertTrue(os.path.exists(os.path.join(self.dir, "inbox", "rejected", "relay-3.json")))
        self.assertFalse(os.path.exists(os.path.join(self.dir, "state", "last_relay.json")))

    def test_relayed_pair_counts_as_probed_in_the_summary(self):
        self.drop("relay-4.json", [self.rec()])
        probe.ingest_inbox(self.targets, self.dir, self.now)
        probe.summarize(self.targets, self.dir, self.now)
        st = probe.read_json(os.path.join(self.dir, "status.json"), {})
        self.assertEqual(st["services"]["agent-trust"]["beta"]["health"], "relay")
        self.assertFalse(any(n["service_id"] == "agent-trust" and n["network"] == "beta" for n in st["not_probed"]))
