"""Checks the web app inside the iOS app's web view, with a fake native bridge.

The page must: ask the app for GPS instead of using the browser's, send speech to the app,
send camera files to the background engine, and hand over / take back trip progress.
"""
import json
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

PORT = 8766
BASE = f"http://127.0.0.1:{PORT}/app/"
INIT = """
window.__native = [];
window.webkit = { messageHandlers: { rw: { postMessage(m) { window.__native.push(m); } } } };
localStorage.setItem('rw:workerUrl', JSON.stringify('http://127.0.0.1:%d/worker'));
""" % PORT


def main():
    srv = subprocess.Popen([sys.executable, str(Path(__file__).parent / "server.py"), str(PORT)])
    time.sleep(1.0)
    fails = 0

    def ok(c, m):
        nonlocal fails
        print(("PASS  " if c else "FAIL  ") + m)
        fails += 0 if c else 1

    try:
        with sync_playwright() as p:
            b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--use-gl=swiftshader", "--enable-unsafe-swiftshader"])
            ctx = b.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, locale="en-AU")
            ctx.add_init_script(INIT)
            page = ctx.new_page()
            errs = []
            page.on("pageerror", lambda e: errs.append(str(e)))
            page.goto(BASE, wait_until="load")
            page.wait_for_function("window.RW && window.RW.map", timeout=20000)
            page.click("#btn-start")
            page.wait_for_function("Object.keys(window.RW.store.versions).length === 3", timeout=30000)
            page.wait_for_function("window.__native.filter(m => m.op === 'cameras').length === 3", timeout=10000)
            msgs = page.evaluate("window.__native.map(m => m.op === 'cameras' ? {op: m.op, state: m.state, n: m.json.length} : m)")
            ok(any(m["op"] == "location" and m.get("on") for m in msgs), "asks the app for GPS")
            cams = [m for m in msgs if m["op"] == "cameras"]
            ok(len(cams) == 3 and all(m["n"] > 100000 for m in cams), "sends the three camera files to the engine " + str([(m["state"], m["n"]) for m in cams]))
            page.evaluate("window.RW.nativeFix({lat:-27.4660, lon:153.0190, acc:5, speed:0, heading:null, t:Date.now()})")
            page.evaluate("window.RW.planTo({name:'Test', ctx:'Brisbane', lat:-27.4880, lon:153.0390})")
            page.wait_for_timeout(2500)
            page.click("#sheet-body button:has-text('Start')")
            page.wait_for_timeout(800)
            said = page.evaluate("window.__native.filter(m => m.op === 'say').map(m => m.text)")
            ok(len(said) > 0, "speech goes to the app: " + json.dumps(said[:2]))
            h = json.loads(page.evaluate("window.RW.handoff()"))
            ok(h["route"] and len(h["route"]["coords"]) > 10 and h["nav"] and "cool" in h["alerts"], "hand-off has the route, progress and warning state")
            rid = h["route"]["id"]
            # the app comes back: progress from the engine is taken over
            page.evaluate("""s => window.RW.resume(s)""", {"routeId": rid, "nav": {"idx": 5, "along": 777, "stepK": 2, "spoken": [[1, 2], [2, 1]], "arrived": False},
                                                         "alerts": {"cool": [["x", 9e15]], "state": []}, "last": None})
            st = page.evaluate("({along: window.RW.nav.along, k: window.RW.nav.stepK, cool: window.RW.alerts.cool.has('x')})")
            ok(st["along"] == 777 and st["k"] == 2 and st["cool"], "resume takes over progress " + json.dumps(st))
            ok(not errs, "no page errors " + json.dumps(errs[:3]))
    finally:
        srv.terminate()
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
