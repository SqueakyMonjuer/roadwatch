"""Writes ios/altstore.json, the AltStore / SideStore source for the RoadWatch app.

Usage: python ios/make_source.py VERSION BUILD SIZE IPA_URL APP_URL
AltStore reads this file from GitHub Pages: <APP_URL>altstore.json
"""
import datetime
import json
import pathlib
import sys

version, build, size, ipa_url, app_url = sys.argv[1:6]
here = pathlib.Path(__file__).parent
prev = {}
try:
    prev = json.loads((here / "altstore.json").read_text())
except (OSError, ValueError):
    pass
old = [v for v in (prev.get("apps") or [{}])[0].get("versions", []) if v.get("version") != version][:4]

about = ("Camera warnings (fixed, red light, mobile, average speed, phone and seatbelt) for Queensland, "
         "NSW and Victoria from the official government lists, offline maps and spoken directions with "
         "banned turns, live incidents and driver reports. Keeps warning with the screen off.")
source = {
    "name": "RoadWatch",
    "identifier": "io.github.roadwatch.source",
    "subtitle": "Camera warnings and offline directions",
    "description": about,
    "iconURL": app_url + "icons/icon-512.png",
    "website": app_url,
    "tintColor": "#f97316",
    "apps": [{
        "name": "RoadWatch",
        "bundleIdentifier": "io.github.roadwatch.app",
        "developerName": "RoadWatch",
        "subtitle": "Camera warnings and offline directions",
        "localizedDescription": about,
        "iconURL": app_url + "icons/icon-512.png",
        "tintColor": "#f97316",
        "category": "navigation",
        "screenshotURLs": [],
        "versions": [{
            "version": version,
            "buildVersion": build,
            "date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "localizedDescription": "Build " + build,
            "downloadURL": ipa_url,
            "size": int(size),
            "minOSVersion": "16.4",
        }] + old,
        "appPermissions": {
            "entitlements": [],
            "privacy": {
                "NSLocationWhenInUseUsageDescription": "RoadWatch uses your location to warn you about cameras and to give directions.",
                "NSLocationAlwaysAndWhenInUseUsageDescription": "RoadWatch keeps warning you about cameras and giving directions while the screen is off or another app is open.",
            },
        },
    }],
    "news": [],
}
(here / "altstore.json").write_text(json.dumps(source, indent=2) + "\n")
print("wrote", here / "altstore.json")
