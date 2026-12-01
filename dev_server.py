"""
Run the tool on your laptop with no Azure account.

    python dev_server.py          -> http://localhost:8080

Serves the frontend and the same API routes the Azure Function exposes
(/api/health, /api/analyze, /api/summary). Saving needs Azure storage, so
it is off here.
"""
import json
import os
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(ROOT, "api"))
from cba_engine import ValidationError, analyze  # noqa: E402
from leads_engine import FIELDS, guess_mapping, score_all  # noqa: E402


def rule_summary(result):
    # Same fallback text the Azure Function produces without Azure OpenAI.
    cur = result["currency"]
    lines = [result["recommendation"]["summary"], ""]
    for alt in result["alternatives"]:
        m, mc, s = alt["metrics"], alt["monteCarlo"], alt["scenarios"]
        lines.append(
            f"{alt['name']}: {alt['verdict']}. NPV {cur} {m['npv']:,.0f}, "
            f"worst case {cur} {s['worst']['npv']:,.0f}, best case {cur} {s['best']['npv']:,.0f}. "
            f"80% of simulations land between {cur} {mc['p10Npv']:,.0f} and {cur} {mc['p90Npv']:,.0f}."
        )
        for w in alt["dataQuality"]["warnings"]:
            lines.append(f"  Data check: {w}")
    return "\n".join(lines)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=os.path.join(ROOT, "frontend"), **kw)

    def _send(self, data, status=200):
        body = json.dumps(data, default=str).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/api/leads/fields"):
            return self._send({"fields": [{"key": k, "label": v["label"]} for k, v in FIELDS.items()]})
        if self.path.startswith("/api/health"):
            return self._send({"status": "ok", "storage": False, "openai": False})
        if self.path.startswith("/api/"):
            return self._send({"error": "Saving is off in local mode."}, 501)
        return super().do_GET()

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        try:
            payload = json.loads(self.rfile.read(length) or b"{}")
            if self.path.startswith("/api/leads/fields"):
                fields = [{"key": k, "label": v["label"]} for k, v in FIELDS.items()]
                return self._send({"fields": fields, "mapping": guess_mapping([str(h) for h in payload.get("headers") or []])})
            if self.path.startswith("/api/leads/score"):
                return self._send(score_all(payload))
            result = analyze(payload)
        except (ValidationError, ValueError) as exc:
            return self._send({"error": str(exc)}, 400)
        if self.path.startswith("/api/analyze"):
            return self._send(result)
        if self.path.startswith("/api/summary"):
            return self._send({"summary": rule_summary(result), "source": "rules"})
        return self._send({"error": "Saving is off in local mode."}, 501)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8080))
    print(f"Cost Benefit Analyzer running at http://localhost:{port}")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
