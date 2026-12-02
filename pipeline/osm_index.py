"""Read one state's OpenStreetMap extract and keep what geocoding needs.

Output (pickle): named road geometries, place points, locality polygons and
OpenStreetMap's own camera positions.
"""
import pickle
import sys
from collections import defaultdict

import numpy as np
import osmium
from shapely import wkb as shp_wkb
from shapely.geometry import Polygon

from common import BUILD, norm_place, norm_road

DRIVABLE = {
    "motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential",
    "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link",
    "living_street", "service", "road", "busway",
}
NAME_KEYS = ("name", "alt_name", "official_name", "old_name", "loc_name", "short_name", "name:en", "ref",
             "tunnel:name", "bridge:name")
PLACE_R = {"city": 12000, "town": 5000, "suburb": 2500, "quarter": 1500, "village": 3000,
           "hamlet": 2000, "locality": 2500, "neighbourhood": 1200, "isolated_dwelling": 1000}
POI_KIND = {("amenity", "fuel"): "fuel", ("amenity", "hospital"): "hospital", ("amenity", "charging_station"): "charger",
            ("shop", "mall"): "shopping", ("shop", "supermarket"): "shop", ("aeroway", "aerodrome"): "airport",
            ("tourism", "attraction"): "attraction", ("amenity", "police"): "police", ("tourism", "hotel"): "hotel",
            ("tourism", "motel"): "hotel", ("amenity", "university"): "school", ("amenity", "school"): "school",
            ("amenity", "fast_food"): "food", ("amenity", "restaurant"): "food", ("amenity", "cafe"): "food",
            ("amenity", "parking"): "parking", ("amenity", "toilets"): "toilets", ("tourism", "camp_site"): "camping"}
CAM_ENF = {"maxspeed": "speed", "traffic_signals": "red_light", "average_speed": "average",
           "mobile_phone": "phone", "seatbelt": "phone", "check": None}


class RelPass(osmium.SimpleHandler):
    """Pass 1: enforcement relations and the node ids they reference."""

    def __init__(self):
        super().__init__()
        self.rels = []
        self.need = set()

    def relation(self, r):
        if r.tags.get("type") != "enforcement":
            return
        mem = [(m.type, m.ref, m.role) for m in r.members]
        self.rels.append((r.id, dict(r.tags), mem))
        for t, ref, _ in mem:
            if t == "n":
                self.need.add(ref)


class MainPass(osmium.SimpleHandler):
    def __init__(self, need_nodes):
        super().__init__()
        self.need = need_nodes
        self.node_loc = {}
        self.cams = []           # (lat, lon, kind, tags)
        self.places = defaultdict(list)  # norm name -> [(lat, lon, type, name)]
        self.coords = []          # flat float list
        self.offsets = [0]
        self.way_meta = []        # (way id, highway, names(list of norm), display name, tunnel)
        self.by_name = defaultdict(list)
        self.areas = defaultdict(list)   # norm name -> [(polygon, admin_level, name)]
        self.pois = []                   # (name, kind, lat, lon)

    def node(self, n):
        t = n.tags
        if n.id in self.need:
            self.node_loc[n.id] = (n.location.lat, n.location.lon)
        if not len(t):
            return
        hw = t.get("highway")
        if hw == "speed_camera" or t.get("enforcement") in ("maxspeed", "traffic_signals") or (
                t.get("man_made") == "surveillance" and t.get("surveillance:type") == "ALPR"):
            self.cams.append((n.location.lat, n.location.lon,
                              "red_light" if t.get("enforcement") == "traffic_signals" else "speed", dict(t)))
        nm = t.get("name")
        if nm:
            k = POI_KIND.get((("amenity", t.get("amenity")))) or POI_KIND.get(("shop", t.get("shop"))) or \
                POI_KIND.get(("aeroway", t.get("aeroway"))) or POI_KIND.get(("tourism", t.get("tourism")))
            if k:
                self.pois.append((nm, k, n.location.lat, n.location.lon))
        pl = t.get("place")
        if pl in PLACE_R and t.get("name"):
            for k in ("name", "alt_name", "official_name"):
                if t.get(k):
                    self.places[norm_place(t[k])].append((n.location.lat, n.location.lon, pl, t.get("name")))

    def way(self, w):
        t = w.tags
        hw = t.get("highway")
        if hw not in DRIVABLE:
            return
        names = []
        for k in NAME_KEYS:
            v = t.get(k)
            if v:
                for part in v.split(";"):
                    nn = norm_road(part)
                    if nn and nn not in names:
                        names.append(nn)
        if not names:
            return
        try:
            pts = [(n.lat, n.lon) for n in w.nodes]
        except osmium.InvalidLocationError:
            return
        if len(pts) < 2:
            return
        idx = len(self.way_meta)
        self.way_meta.append((w.id, hw, names, t.get("name") or t.get("ref"), t.get("tunnel") == "yes"))
        for p in pts:
            self.coords.extend(p)
        self.offsets.append(len(self.coords) // 2)
        for nn in names:
            self.by_name[nn].append(idx)

    def area(self, a):
        t = a.tags
        park = t.get("boundary") in ("national_park", "protected_area") or t.get("leisure") == "nature_reserve"
        if not (t.get("boundary") == "administrative" and t.get("admin_level") in ("9", "10")) and \
                t.get("place") not in PLACE_R and not park:
            return
        name = t.get("name")
        if not name:
            return
        try:
            wkb = osmium.geom.WKBFactory().create_multipolygon(a)
            geom = shp_wkb.loads(wkb, hex=True).simplify(0.0002)
        except Exception:
            return
        lvl = "park" if park else (t.get("admin_level") or "place")
        self.areas[norm_place(name)].append((geom, lvl, name))


def build(state, pbf):
    p1 = RelPass()
    p1.apply_file(pbf)
    h = MainPass(p1.need)
    # 'flex_mem' scales from small test files to a whole state.
    h.apply_file(pbf, locations=True, idx="flex_mem")
    rels = []
    for rid, tags, mem in p1.rels:
        kind = CAM_ENF.get(tags.get("enforcement"), "speed")
        if kind is None:
            continue
        pts = {"device": [], "from": [], "to": [], "force": []}
        for t, ref, role in mem:
            if t == "n" and ref in h.node_loc:
                pts.setdefault(role or "device", []).append(h.node_loc[ref])
        if any(pts.values()):
            rels.append({"id": rid, "kind": kind, "tags": tags, **pts})
    idx = {
        "state": state,
        "coords": np.array(h.coords, dtype=np.float64).reshape(-1, 2),
        "offsets": np.array(h.offsets, dtype=np.int64),
        "way_meta": h.way_meta,
        "by_name": dict(h.by_name),
        "places": dict(h.places),
        "areas": dict(h.areas),
        "cams": h.cams,
        "pois": h.pois,
        "rels": rels,
    }
    out = BUILD / "osm" / f"{state}.pkl"
    out.parent.mkdir(parents=True, exist_ok=True)
    with open(out, "wb") as f:
        pickle.dump(idx, f, protocol=5)
    print(f"{state}: {len(h.way_meta):,} named roads, {len(h.places):,} place names, "
          f"{len(h.areas):,} areas, {len(h.cams)} camera nodes, {len(rels)} enforcement relations -> {out}")
    return idx


if __name__ == "__main__":
    build(sys.argv[1], sys.argv[2])
