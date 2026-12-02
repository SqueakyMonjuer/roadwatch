"""Offline search index: suburbs and towns, named streets (one entry per street
per suburb) and useful places such as petrol stations and hospitals.

places-<STATE>.json: {"v":1, "items": [[name, kind, lat, lon, context], ...]}
"""
import pickle
import sys
from collections import defaultdict

import numpy as np

from common import BUILD, write_json

RANK = {"city": 0, "town": 1, "suburb": 2, "village": 3, "quarter": 4, "locality": 5, "hamlet": 6,
        "neighbourhood": 7, "isolated_dwelling": 8}


def build(state):
    with open(BUILD / "osm" / f"{state}.pkl", "rb") as f:
        d = pickle.load(f)
    items = []
    pl_pts = []
    seen = set()
    for _, lst in d["places"].items():
        for la, lo, t, name in lst:
            key = (name, round(la, 3), round(lo, 3))
            if key in seen:
                continue
            seen.add(key)
            items.append([name, t, round(la, 5), round(lo, 5), ""])
            pl_pts.append((la, lo, name, RANK.get(t, 9)))
    # nearest place for context: a coarse grid
    grid = defaultdict(list)
    for la, lo, name, rk in pl_pts:
        grid[(int(la * 20), int(lo * 20))].append((la, lo, name, rk))

    def near(la, lo):
        best, bd = "", 9e9
        gx, gy = int(la * 20), int(lo * 20)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for pla, plo, name, rk in grid.get((gx + dx, gy + dy), []):
                    dd = (pla - la) ** 2 + ((plo - lo) * 0.88) ** 2 + rk * 1e-6
                    if dd < bd:
                        best, bd = name, dd
        return best

    coords, off = d["coords"], d["offsets"]
    groups = {}
    for i, (wid, hw, names, disp, tun) in enumerate(d["way_meta"]):
        if not disp:
            continue
        a, b = off[i], off[i + 1]
        mid = coords[(a + b) // 2]
        ctx = near(mid[0], mid[1])
        key = (disp, ctx)
        if key not in groups:
            groups[key] = (round(float(mid[0]), 5), round(float(mid[1]), 5))
    for (disp, ctx), (la, lo) in groups.items():
        items.append([disp, "road", la, lo, ctx])
    for name, kind, la, lo in d.get("pois", []):
        items.append([name, kind, round(la, 5), round(lo, 5), near(la, lo)])
    write_json(BUILD / "packs" / f"places-{state}.json", {"v": 1, "state": state, "items": items})
    print(f"{state}: {len(items):,} search entries")


if __name__ == "__main__":
    build(sys.argv[1])
