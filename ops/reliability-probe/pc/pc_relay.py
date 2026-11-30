# Weekly paid relay, PC side (owner decision 2026-11-30): one relay through Pocket Service Manager (PSM) on this PC,
# signed by a test app that PSM already holds. No key is read, printed or written here: PSM signs, and the PSM
# MCP token is read at run time from the user's Claude config, only to talk to PSM on 127.0.0.1.
#
#   python -I pc_relay.py ping                                   exit 0 if PSM answers, else 3
#   python -I pc_relay.py <network> <app> <service_id> <method> <path>
#       prints the backend's JSON body on stdout and exits 0 on HTTP 200; otherwise a short reason on stderr, exit 1.
# probe.py relay-collect runs the second form for every (network, service) pair in relay.json.
import json
import os
import sys
import urllib.request

PSM_URL = "http://127.0.0.1:41777/mcp"


def call(tool, args, timeout):
    cfg = json.load(open(os.path.join(os.path.expanduser("~"), ".claude.json"), encoding="utf-8"))
    auth = cfg["mcpServers"]["psm"]["headers"]["Authorization"]
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}}
    req = urllib.request.Request(PSM_URL, data=json.dumps(body).encode(), headers={
        "Authorization": auth, "Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
    text = urllib.request.urlopen(req, timeout=timeout).read().decode("utf-8")
    d = json.loads(text[text.index("{"):])
    r = d.get("result") or d
    return r.get("structuredContent") or r


def main(argv):
    if argv[:1] == ["ping"]:
        try:
            ok = call("psm_status", {}, 15).get("ok") is True
        except Exception:
            ok = False
        return 0 if ok else 3
    if len(argv) != 5:
        print("usage: pc_relay.py <network> <app> <service_id> <method> <path>", file=sys.stderr)
        return 2
    network, app, service_id, method, path = argv
    try:
        out = call("psm_relay_call", {"network": network, "service_id": service_id, "method": method, "path": path, "wallet": app}, 120)
    except Exception as e:
        print("psm unreachable or failed: %s" % type(e).__name__, file=sys.stderr)
        return 1
    status = out.get("http")
    if status != 200:
        print("relay answered http %s: %s" % (status, str(out.get("error") or out.get("body") or "")[:300]), file=sys.stderr)
        return 1
    sys.stdout.write(out.get("body") or "")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
