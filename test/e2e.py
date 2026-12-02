"""End-to-end test in headless Chrome with an iPhone-sized screen.

Starts the app, downloads the Queensland test pack through the fake Worker, plans a
route, drives it with simulated GPS and records every spoken line.
"""
import json
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

OUT = Path("/home/claude/rwtest/shots")
OUT.mkdir(parents=True, exist_ok=True)
PORT = 8765
BASE = f"http://127.0.0.1:{PORT}/app/"

INIT = """
window.__said = [];
const fakeSpeech = {
  speak(u) { window.__said.push(u.text); setTimeout(() => u.onend && u.onend(), 30); },
  cancel() {}, getVoices() { return [{ name: 'Karen', lang: 'en-AU' }]; }, onvoiceschanged: null,
};
Object.defineProperty(window, 'speechSynthesis', { value: fakeSpeech });
window.SpeechSynthesisUtterance = function (t) { this.text = t; };
localStorage.setItem('rw:workerUrl', JSON.stringify('http://127.0.0.1:%d/worker'));
""" % PORT


def main():
    srv = subprocess.Popen([sys.executable, str(Path(__file__).parent / "server.py"), str(PORT)])
    time.sleep(1.0)
    errors = []
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--use-gl=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"])
            ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True,
                                geolocation={"latitude": -27.4660, "longitude": 153.0190}, permissions=["geolocation"],
                                locale="en-AU")
            ctx.add_init_script(INIT)
            page = ctx.new_page()
            page.on("console", lambda m: errors.append(f"[{m.type}] {m.text}") if m.type in ("error", "warning") else None)
            page.on("pageerror", lambda e: errors.append(f"[pageerror] {e}"))
            page.goto(BASE, wait_until="load")
            page.wait_for_function("window.RW && window.RW.map", timeout=20000)
            page.screenshot(path=str(OUT / "01-start.png"))
            page.click("#btn-start")
            page.wait_for_function("Object.keys(window.RW.store.versions).length === 3 && window.RW.packs.info", timeout=30000)
            print("camera data loaded:", page.evaluate("window.RW.store.versions"),
                  "points", page.evaluate("window.RW.store.points.length"), "zones", page.evaluate("window.RW.store.zones.length"))
            # offline pack download via the menu
            page.click("#btn-menu")
            page.click("text=Offline packs")
            page.screenshot(path=str(OUT / "02-packs.png"))
            page.click("button:has-text('Get')")
            page.wait_for_function("(() => { const l = window.RW.settings.get('packsLocal', {}).QLD || {}; return l.tiles && l.tiles.done && l.graph && l.graph.done && l.places && l.places.done; })()", timeout=60000)
            time.sleep(0.5)
            page.screenshot(path=str(OUT / "03-packs-done.png"))
            print("packs:", json.dumps(page.evaluate("window.RW.settings.get('packsLocal', {})"))[:300])
            loaded = page.evaluate("window.RW.loadGraphs()")
            print("graphs loaded in router:", loaded)
            page.click("#sheet-close")
            # map tiles from the local pack
            page.evaluate("window.RW.map.map.jumpTo({center:[153.025,-27.47], zoom: 14})")
            page.wait_for_timeout(3500)
            page.screenshot(path=str(OUT / "04-map.png"))
            # search offline
            page.click("#btn-search")
            page.fill("#sheet-body input", "kangaroo point")
            page.wait_for_timeout(1200)
            page.screenshot(path=str(OUT / "05-search.png"))
            res = page.evaluate("[...document.querySelectorAll('#sheet-body .row .t')].slice(0,5).map(e=>e.textContent)")
            print("search results:", res)
            page.click("#sheet-close")
            # plan a route Roma St -> Woolloongabba (passes Vulture St cameras & Main St)
            page.evaluate("window.RW.onFix({lat:-27.4660, lon:153.0190, acc:5, speed:0, heading:90, t:Date.now()})")
            page.evaluate("window.RW.planTo({name:'Woolloongabba test', ctx:'Brisbane', lat:-27.4880, lon:153.0390})")
            page.wait_for_selector("text=Cameras on this route", timeout=15000)
            page.wait_for_timeout(1200)
            page.screenshot(path=str(OUT / "06-route-preview.png"))
            print("preview:", page.inner_text("#sheet-body")[:400].replace("\n", " | "))
            page.click("#sheet-body button:has-text('Start')")
            page.wait_for_function("window.RW.nav.route", timeout=10000)
            # drive it
            route = page.evaluate("({c: window.RW.nav.route.coords, cum: window.RW.nav.route.cum, d: window.RW.nav.route.distance})")
            print(f"driving {route['d']:.0f} m")
            shots = {400: "07-driving-a", 1600: "08-driving-b", 2600: "09-driving-c"}
            s = 0.0
            i = 0
            c, cum = route["c"], route["cum"]
            import math
            while s < route["d"] - 5:
                s += 14.0
                while i < len(cum) - 2 and cum[i + 1] < s:
                    i += 1
                t = (s - cum[i]) / max(0.01, cum[i + 1] - cum[i])
                a, bb = c[i], c[i + 1]
                lat, lon = a[0] + t * (bb[0] - a[0]), a[1] + t * (bb[1] - a[1])
                brg = (math.degrees(math.atan2(math.sin(math.radians(bb[1] - a[1])) * math.cos(math.radians(bb[0])),
                       math.cos(math.radians(a[0])) * math.sin(math.radians(bb[0])) - math.sin(math.radians(a[0])) * math.cos(math.radians(bb[0])) * math.cos(math.radians(bb[1] - a[1])))) + 360) % 360
                page.evaluate(f"window.RW.onFix({{lat:{lat}, lon:{lon}, acc:5, speed:14, heading:{brg}, t:Date.now()}})")
                page.wait_for_timeout(40)
                for k, name in list(shots.items()):
                    if s >= k:
                        page.wait_for_timeout(900)
                        page.screenshot(path=str(OUT / f"{name}.png"))
                        shots.pop(k)
            page.wait_for_timeout(1500)
            said = page.evaluate("window.__said")
            print("\nSPOKEN:")
            for x in said:
                print("  ", x)
            # report flow
            page.click("#btn-report")
            page.screenshot(path=str(OUT / "10-report.png"))
            page.click(".tile:has-text('Police')")
            page.wait_for_timeout(800)
            print("my reports:", page.evaluate("window.RW.settings.get('myReports', []).map(r => [r.type, r.pending, r.remoteId])"))
            # offline: tiles + route must still work
            ctx.set_offline(True)
            page.evaluate("window.RW.map.map.jumpTo({center:[153.03,-27.475], zoom: 15})")
            page.wait_for_timeout(2500)
            page.screenshot(path=str(OUT / "11-offline-map.png"))
            r = page.evaluate("window.RW.rpc('route', {from:{lat:-27.482,lon:153.010}, to:{lat:-27.457,lon:153.035}}).then(r => r.error || (Math.round(r.distance)+' m, '+r.steps.length+' steps'))")
            print("offline route:", r)
            print("area-only sites:", page.evaluate("window.RW.store.areas.length"),
                  "webcams:", page.evaluate("window.RW.store.webcams.map(w => w.title)"),
                  "webcam layer features:", page.evaluate("window.RW.map.map.getSource('rw-webcams')._data.features ? window.RW.map.map.getSource('rw-webcams')._data.features.length : 'n/a'"))
            page.evaluate("window.RW.onFix({lat:-27.4690, lon:153.0040, acc:5, speed:0, heading:0, t:Date.now()})")
            page.click("#btn-menu")
            page.click("text=Data and sources")
            page.wait_for_timeout(300)
            page.screenshot(path=str(OUT / "12-data.png"))
            b.close()
    finally:
        srv.terminate()
    print("\nCONSOLE ERRORS/WARNINGS:")
    for e in errors[:40]:
        print("  ", e[:300])


if __name__ == "__main__":
    main()
