"""Write the files the app downloads: cameras-<STATE>.json and manifest.json.

cameras-<STATE>.json is compact:
  points: [id, type, lat, lon, bearing|-1, flags, label#, src#]
  zones:  [id, type, flags, label#, src#, [polyline, ...]]   (Google polyline, precision 5)
flags bits: 1 school, 2 parked, 4 OSM-confirmed position, 8 approximate, 16 OSM only,
            32 area only (road not identifiable on the map; point = area centre, radius in metres as 9th field)
"""
import datetime as dt
import hashlib
import json
import sys

from common import BUILD, OUT, RAW, ROOT, STATES, read_json, write_json

TYPE_INFO = {
    "fixed_speed": ["Fixed speed camera", "point"],
    "red_light": ["Red light camera", "point"],
    "red_light_speed": ["Red light and speed camera", "point"],
    "average_speed": ["Average speed zone", "zone"],
    "mobile_speed": ["Mobile speed camera road", "zone"],
    "trailer": ["Speed camera trailer site", "zone"],
    "school_trailer": ["School zone camera", "zone"],
    "roadworks_camera": ["Roadworks speed camera", "zone"],
    "tunnel_speed": ["Tunnel speed cameras", "zone"],
    "phone_seatbelt": ["Phone and seatbelt camera", "point"],
    "phone_seatbelt_road": ["Phone and seatbelt camera road", "zone"],
}

SOURCE_INFO = {
    "qld_fixed_html": "Qld Government: fixed, red light and point-to-point camera list",
    "qld_mobile_csv": "Qld Open Data: active mobile speed camera sites",
    "qld_trailer_csv": "Qld Open Data: road safety camera trailer sites",
    "qld_rti_pdf": "TMR RTI release 5795: camera site register",
    "nsw_fixed_pdf": "Transport for NSW: fixed speed camera locations",
    "nsw_fixed_csv": "TfNSW Open Data: fixed speed cameras (GPS)",
    "nsw_school_pdf": "Transport for NSW: fixed speed cameras in school zones",
    "nsw_avg_pdf": "Transport for NSW: average speed camera sections",
    "nsw_rlsc_pdf":"Transport for NSW: red-light speed camera locations",
    "nsw_rlsc_csv": "TfNSW Open Data: red-light speed cameras (GPS)",
    "nsw_mobile_pdf": "Transport for NSW: mobile speed camera locations",
    "nsw_mobile_csv": "TfNSW Open Data: mobile speed camera locations",
    "vic_mobile_xlsx": "Victoria: approved mobile camera locations",
    "vic_dds_xlsx": "Victoria: mobile phone and seatbelt camera locations",
    "vic_fixed_xlsx": "Victoria: fixed camera locations",
    "osm": "OpenStreetMap contributors",
}


def enc_num(v):
    v = ~(v << 1) if v < 0 else (v << 1)
    out = []
    while v >= 0x20:
        out.append(chr((0x20 | (v & 0x1F)) + 63))
        v >>= 5
    out.append(chr(v + 63))
    return "".join(out)


def polyline(pts, prec=5):
    f = 10 ** prec
    out, pla, plo = [], 0, 0
    for la, lo in pts:
        a, b = int(round(la * f)), int(round(lo * f))
        out.append(enc_num(a - pla) + enc_num(b - plo))
        pla, plo = a, b
    return "".join(out)


def flags(g):
    f = 0
    fl = g.get("flags") or []
    if g.get("school"):
        f |= 1
    if g.get("parked"):
        f |= 2
    if "osm" in fl:
        f |= 4
    if "approx" in fl or "fuzzy" in fl:
        f |= 8
    if "osm_only" in fl:
        f |= 16
    if "area" in fl:
        f |= 32
    return f


DIR_DEG = {"N": 0, "E": 90, "S": 180, "W": 270}


def build_state(state, geo, prev=None):
    labels, srcs = [], []
    li, si = {}, {}

    def L(s):
        if s not in li:
            li[s] = len(labels)
            labels.append(s)
        return li[s]

    def S(s):
        if s not in si:
            si[s] = len(srcs)
            srcs.append(s)
        return si[s]

    points, zones = [], []
    seen_pts = {}
    seen_zones = set()
    for g in geo:
        typ = g["type"]
        f = flags(g)
        b = g.get("bearing")
        if b is None and g.get("dir") in DIR_DEG and TYPE_INFO.get(typ, ["", "point"])[1] == "point":
            b = DIR_DEG[g["dir"]]
        kind = TYPE_INFO.get(typ, ["", "zone"])[1]
        if g.get("pts") and (kind == "point" or not g.get("lines")):
            for k, (la, lo) in enumerate(g["pts"]):
                key = (round(la, 4), round(lo, 4), typ)
                if key in seen_pts:  # same camera listed twice (e.g. both streets of an intersection)
                    continue
                seen_pts[key] = True
                row = [f"{g['id']}" + (f"#{k}" if k else ""), typ, round(la, 6), round(lo, 6),
                       -1 if b is None else int(b), f, L(g["label"]), S(g["src"])]
                if g.get("area"):
                    row.append(g["area"])
                points.append(row)
        if g.get("lines"):
            enc = [polyline(ln) for ln in g["lines"] if len(ln) >= 2]
            zkey = (typ, tuple(sorted(enc)))
            if enc and zkey in seen_zones:  # several site numbers on the same stretch
                continue
            seen_zones.add(zkey)
            if enc:
                z = [g["id"], typ, f, L(g["label"]), S(g["src"]), enc]
                if g.get("dir"):
                    z.append(g["dir"])
                zones.append(z)
            # a fixed camera with a known stretch also gets its midpoint as a point
            if kind == "point" and g.get("pts") is None:
                pass
    body = {"state": state, "points": points, "zones": zones, "labels": labels, "srcs": srcs}
    ver = hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()[:12]
    body["v"] = ver
    return body


def main(states=None, pack_info=None):
    states = states or list(STATES)
    sources = read_json(RAW / "sources.json", {})
    prev_manifest = read_json(OUT / "manifest.json", {}) or {}
    man = {
        "generated": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "types": TYPE_INFO, "source_names": SOURCE_INFO,
        "sources": {k: {kk: v.get(kk) for kk in ("state", "url", "fetched", "ok", "error", "manual", "last_modified")}
                    for k, v in sources.items()},
        "states": dict(prev_manifest.get("states", {})),
        # Written by the packs workflow after it uploads a release.
        "packs": pack_info or read_json(ROOT / "pipeline" / "packs.json", None) or prev_manifest.get("packs", {}),
    }
    for st in states:
        geo = read_json(BUILD / f"geo-{st}.json")
        if geo is None:
            print(f"{st}: no geocoded data, keeping previous file")
            continue
        body = build_state(st, geo)
        name = f"cameras-{st}.json"
        write_json(OUT / name, body)
        missing = read_json(BUILD / f"missing-{st}.json", [])
        write_json(OUT / f"missing-{st}.json", missing)
        size = (OUT / name).stat().st_size
        man["states"][st] = {"file": name, "v": body["v"], "bytes": size, "points": len(body["points"]),
                             "zones": len(body["zones"]), "missing": len(missing)}
        print(f"{st}: {len(body['points'])} points, {len(body['zones'])} zones, {len(missing)} missing, {size/1024:.0f} KB")
    man["v"] = hashlib.sha256(json.dumps(man["states"], sort_keys=True).encode()).hexdigest()[:12]
    write_json(OUT / "manifest.json", man, compact=False)
    return man


if __name__ == "__main__":
    main(sys.argv[1:] or None)
