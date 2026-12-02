"""Screenshots of real camera data in Brisbane, Sydney and Melbourne (light and dark)."""
import subprocess, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright
sys.path.insert(0, str(Path(__file__).parent))
from e2e import INIT, PORT, BASE, OUT
VIEWS = [("bne", 153.025, -27.468, 14.2), ("bne2", 153.03, -27.475, 13.5), ("syd", 151.205, -33.875, 13.6), ("mel", 144.965, -37.815, 13.8), ("mel-wide", 144.98, -37.83, 11.5)]
srv = subprocess.Popen([sys.executable, str(Path(__file__).parent / "server.py"), str(PORT)])
time.sleep(1)
try:
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--use-gl=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"])
        for style in ("dark",):
            ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True,
                                geolocation={"latitude": -27.47, "longitude": 153.02}, permissions=["geolocation"])
            ctx.add_init_script(INIT + f"localStorage.setItem('rw:cfg', JSON.stringify({{mapStyle:'{style}'}}));")
            page = ctx.new_page()
            page.goto(BASE + "?nosw", wait_until="load")
            page.wait_for_function("window.RW && window.RW.map", timeout=20000)
            page.click("#btn-start")
            page.wait_for_function("Object.keys(window.RW.store.versions).length === 3", timeout=30000)
            page.evaluate("Promise.all(['QLD','NSW','VIC'].map(s => window.RW.packs.download(s)))")
            page.wait_for_function("['QLD','NSW','VIC'].every(s => window.RW.packs.has(s,'tiles'))", timeout=60000)
            for name, lon, lat, z in VIEWS:
                page.evaluate(f"window.RW.map.setFollow(false); window.RW.map.map.jumpTo({{center:[{lon},{lat}], zoom:{z}}})")
                page.wait_for_timeout(3500)
                page.screenshot(path=str(OUT / f"real-{name}-{style}.png"))
            print(style, "counts", page.evaluate("window.RW.store.counts()"))
            ctx.close()
        b.close()
finally:
    srv.terminate()
