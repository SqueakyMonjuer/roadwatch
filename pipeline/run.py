"""Pipeline entry point.

  python run.py osm      [STATES]   download OSM, cut per-state extracts, build indices
  python run.py cameras  [STATES]   fetch sources, parse, geocode, write site/data
  python run.py packs    [STATES]   routing graphs, map tiles, search index (for Releases)

Environment:
  RW_OSM_PBF   use this local .osm.pbf instead of downloading Australia from Geofabrik
  RW_SKIP_TILES=1   skip the map tile extract (packs)
"""
import os
import subprocess
import sys
from pathlib import Path

import requests

from common import BUILD, OUT, STATES, read_json, write_json

GEOFABRIK = "https://download.geofabrik.de/australia-oceania/australia-latest.osm.pbf"
# Fallback: ready-cut state files (no overlap at borders, so Geofabrik is preferred).
OSMFR = "https://download.openstreetmap.fr/extracts/oceania/australia/{}-latest.osm.pbf"
OSMFR_NAMES = {"QLD": ["queensland"], "NSW": ["new_south_wales", "australian_capital_territory"], "VIC": ["victoria"]}
PROTOMAPS_BUILDS = "https://build-metadata.protomaps.dev/builds.json"
OSM_DIR = BUILD / "osm"


def sh(*cmd):
    print("+", " ".join(map(str, cmd)), flush=True)
    subprocess.run(list(map(str, cmd)), check=True)


def australia_pbf():
    local = os.environ.get("RW_OSM_PBF")
    if local:
        return Path(local)
    p = OSM_DIR / "australia-latest.osm.pbf"
    if not p.exists():
        OSM_DIR.mkdir(parents=True, exist_ok=True)
        sh("curl", "-sSL", "--retry", "3", "-o", p, GEOFABRIK)
    return p


def state_pbf(st):
    p = OSM_DIR / f"{st}.osm.pbf"
    if p.exists() and not os.environ.get("RW_OSM_PBF"):
        return p
    if os.environ.get("RW_OSM_PBF"):
        return Path(os.environ["RW_OSM_PBF"])  # test mode: one file stands in for every state
    try:
        src = australia_pbf()
        w, s, e, n = STATES[st]
        # 'smart' keeps whole suburb boundaries that cross the box edge
        sh("osmium", "extract", "-b", f"{w},{s},{e},{n}", "-s", "smart", "--overwrite", "-o", p, src)
    except Exception as err:  # Geofabrik down: use the per-state files instead
        print(f"Geofabrik route failed ({err}); using openstreetmap.fr state extracts")
        parts = []
        for name in OSMFR_NAMES[st]:
            part = OSM_DIR / f"{name}.osm.pbf"
            sh("curl", "-sSL", "--retry", "3", "-o", part, OSMFR.format(name))
            parts.append(part)
        if len(parts) == 1:
            parts[0].rename(p)
        else:
            sh("osmium", "merge", "--overwrite", "-o", p, *parts)
    return p


def cmd_osm(states):
    import osm_index
    for st in states:
        osm_index.build(st, str(state_pbf(st)))


def cmd_cameras(states):
    import build_output
    import fetch_sources
    import geocode
    import parse_sources
    fetch_sources.main()
    recs = parse_sources.main()
    # Records for a source that failed today: reuse the previous run's records.
    prev = read_json(BUILD / "records-prev.json", []) or []
    have = {r["src"] for r in recs}
    meta = read_json(BUILD / "raw" / "sources.json", {})
    for sid, m in meta.items():
        if not m.get("ok") and sid not in have:
            old = [r for r in prev if r["src"] == sid]
            if old:
                print(f"reusing {len(old)} records from last good run of {sid}")
                recs += old
    write_json(BUILD / "records-prev.json", recs)
    for st in states:
        if not (OSM_DIR / f"{st}.pkl").exists():
            print(f"{st}: no OSM index; run `python run.py osm {st}` first")
            continue
        done, missing = geocode.run(st, recs)
        write_json(BUILD / f"geo-{st}.json", done)
        write_json(BUILD / f"missing-{st}.json", missing)
    build_output.main(states)


def latest_protomaps():
    builds = requests.get(PROTOMAPS_BUILDS, timeout=60).json()
    return "https://build.protomaps.com/" + sorted(b["key"] for b in builds if b["key"].endswith(".pmtiles"))[-1]


def cmd_packs(states):
    import build_graph
    import build_places
    packs = BUILD / "packs"
    packs.mkdir(parents=True, exist_ok=True)
    pmtiles = os.environ.get("RW_PMTILES_BIN", "pmtiles")
    src = None if os.environ.get("RW_SKIP_TILES") else latest_protomaps()
    for st in states:
        pbf = state_pbf(st)
        build_graph.build(st, str(pbf), packs / f"graph-{st}.bin")
        if not (OSM_DIR / f"{st}.pkl").exists():
            import osm_index
            osm_index.build(st, str(pbf))
        build_places.build(st)
        if src:
            w, s, e, n = STATES[st]
            out = packs / f"tiles-{st}.pmtiles"
            sh(pmtiles, "extract", src, out, f"--bbox={w},{s},{e},{n}", "--maxzoom=15")
            # GitHub release assets must be under 2 GiB; drop to z14 if a state ever gets that big.
            if out.stat().st_size > 1.9e9:
                sh(pmtiles, "extract", src, out, f"--bbox={w},{s},{e},{n}", "--maxzoom=14")
    print("packs ready in", packs)


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "cameras"
    sts = [s.upper() for s in sys.argv[2:]] or list(STATES)
    {"osm": cmd_osm, "cameras": cmd_cameras, "packs": cmd_packs}[cmd](sts)
