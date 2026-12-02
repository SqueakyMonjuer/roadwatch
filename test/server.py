"""Local test server: serves the app like GitHub Pages and fakes the Worker.

  /app/...           the app (index.html, js, ...)
  /app/data/...      camera data (from RW_SITE_DATA)
  /worker/sync       manifest
  /worker/pack/F     offline pack file with Range support (from RW_PACKS)
  /worker/incidents  one fake incident
  /worker/reports    in-memory shared reports
"""
import json
import os
import re
import sys
import time
import uuid
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

APP = Path(os.environ.get("RW_APP", Path(__file__).resolve().parent.parent / "app"))
DATA = Path(os.environ.get("RW_SITE_DATA", "/home/claude/rwsite/data"))
PACKS = Path(os.environ.get("RW_PACKS", "/home/claude/rwtest/packs"))
REPORTS = []
LOG = []


class H(SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        LOG.append(fmt % args)

    def send_json(self, obj, code=200):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(b)

    def serve_file(self, p: Path):
        if not p.exists() or not p.is_file():
            self.send_error(404)
            return
        size = p.stat().st_size
        rng = self.headers.get("Range")
        ctype = "application/octet-stream"
        for ext, ct in ((".html", "text/html"), (".js", "text/javascript"), (".css", "text/css"), (".json", "application/json"),
                        (".webmanifest", "application/manifest+json"), (".png", "image/png"), (".pbf", "application/x-protobuf")):
            if p.name.endswith(ext):
                ctype = ct
        with open(p, "rb") as f:
            if rng:
                m = re.match(r"bytes=(\d+)-(\d*)", rng)
                a = int(m.group(1))
                b = int(m.group(2)) if m.group(2) else size - 1
                b = min(b, size - 1)
                f.seek(a)
                data = f.read(b - a + 1)
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {a}-{b}/{size}")
            else:
                data = f.read()
                self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Expose-Headers", "Content-Range, Content-Length, ETag")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Range, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?")[0]
        if path.startswith("/worker/sync"):
            man = json.loads((DATA / "manifest.json").read_text())
            return self.send_json({"now": time.time(), "manifest": man, "changed": [], "rebuild": None})
        if path.startswith("/worker/pack/"):
            return self.serve_file(PACKS / path.split("/")[-1])
        if path.startswith("/worker/incidents"):
            return self.send_json({"status": {"qld": {"ok": True}}, "items": [
                {"id": "qld:test1", "src": "QLDTraffic", "cat": "crash", "title": "Crash – multi vehicle", "road": "Coronation Drive, Milton",
                 "desc": "Left lane blocked", "lat": -27.4700, "lon": 153.0060, "lines": []}]})
        if path.startswith("/worker/webcams"):
            return self.send_json({"status": {"qld": {"ok": True}}, "items": [
                {"id": "qld:cam1", "src": "QLDTraffic", "title": "Coronation Drive at Milton Road", "dir": "Facing east", "area": "Milton",
                 "lat": -27.4690, "lon": 153.0040, "img": ""}]})
        if path.startswith("/worker/reports"):
            now = time.time()
            return self.send_json({"items": [r for r in REPORTS if r["expires"] > now]})
        if path.startswith("/worker/health"):
            return self.send_json({"ok": True})
        if path.startswith("/app/data/"):
            return self.serve_file(DATA / path[len("/app/data/"):])
        if path.startswith("/app/"):
            rel = path[len("/app/"):] or "index.html"
            from urllib.parse import unquote
            return self.serve_file(APP / unquote(rel))
        if path == "/log":
            return self.send_json(LOG[-200:])
        self.send_error(404)

    def do_POST(self):
        path = self.path.split("?")[0]
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        if path == "/worker/reports":
            rid = uuid.uuid4().hex[:12]
            now = int(time.time())
            REPORTS.append({"id": rid, "type": body["type"], "lat": body["lat"], "lon": body["lon"], "heading": body.get("heading"),
                            "created": now, "expires": now + 7200, "up": 0, "down": 0})
            return self.send_json({"ok": True, "id": rid})
        m = re.match(r"/worker/reports/([^/]+)/vote", path)
        if m:
            return self.send_json({"ok": True})
        self.send_error(404)


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
