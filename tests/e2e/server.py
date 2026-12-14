"""Test server for the bundle: static files, a stand-in Anna SDK, and /invoke.

/invoke runs the real cmc_plugin over the recorded snapshot in tests/fixtures,
so the browser sees exactly what the Executa would return for that data.
The page's ?mode= picks a scenario:
  ok       - normal responses
  fail     - every screen returns {success: false} (data source outage)
  reject   - tools.invoke itself rejects (tool not installed)
  wrapped  - results arrive wrapped as MCP-style text content
  nohost   - AnnaAppRuntime.connect() fails (opened outside Anna)
  nollm    - like ok, but the host has no language model
"""
import json
import os
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "tests"))
sys.path.insert(0, os.path.join(ROOT, "executas", "cmc-screener"))

import test_cmc_plugin as snapshot  # noqa: E402
import cmc_plugin  # noqa: E402

snapshot.use_snapshot()

FAKE_SDK = r"""
const mode = new URLSearchParams(location.search).get("mode") || "ok";
window.__calls = [];
export const AnnaAppRuntime = {
  async connect() {
    if (mode === "nohost") throw new Error("not inside Anna");
    return {
      tools: {
        async invoke(req) {
          window.__calls.push(req.args && req.args.action);
          const r = await fetch("/invoke?mode=" + mode, { method: "POST", body: JSON.stringify(req) });
          const body = await r.json();
          if (body && body.__reject) throw new Error(body.__reject);
          return body;
        },
      },
      llm: mode === "nollm" ? undefined : {
        async complete({ messages }) {
          window.__llm = messages;
          return { content: { type: "text", text: "E2E model reply." } };
        },
      },
      chat: { async write_message(text) { window.__chat = text; } },
    };
  },
};
"""


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=os.path.join(ROOT, "bundle"), **kw)

    def log_message(self, *_a):
        pass

    def do_GET(self):
        if urlparse(self.path).path == "/static/anna-apps/_sdk/latest/index.js":
            return self._send(200, FAKE_SDK.encode(), "application/javascript")
        return super().do_GET()

    def do_POST(self):
        url = urlparse(self.path)
        if url.path != "/invoke":
            return self._send(404, b"{}", "application/json")
        mode = parse_qs(url.query).get("mode", ["ok"])[0]
        req = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        if mode == "reject":
            body = {"__reject": "tool tool-ishantpanchal-cmc-screener-hayqy5yh is not installed"}
        elif mode == "fail":
            body = {"success": False, "error": "Hyperliquid could not be reached: test outage", "error_type": "data_unavailable"}
        else:
            body = cmc_plugin.handle_invoke({"tool": req.get("method", "screener"), "arguments": req.get("args") or {}})
            if mode == "wrapped":
                body = {"result": {"content": [{"type": "text", "text": json.dumps(body)}]}}
        self._send(200, json.dumps(body).encode(), "application/json")

    def _send(self, code, payload, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"serving on {port}", flush=True)
    server.serve_forever()
