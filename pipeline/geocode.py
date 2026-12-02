"""Turn camera records into map geometry, using one state's OSM index.

* intersection cameras -> the point where the two named roads meet
* 'X between A and B'   -> the stretch of X between those crossings (+ midpoint)
* mobile / trailer / phone-camera roads -> the whole named road inside the
  listed suburbs, so the app can light it up
* point-to-point zones  -> the named road between the two places
* official points are snapped to OpenStreetMap's exact camera node nearby,
  and OSM cameras that no official list mentions are added as extra points.
"""
import math
import os
import pickle
import re
import sys
import time
from collections import defaultdict

import numpy as np
from rapidfuzz import fuzz, process
from shapely import affinity
from shapely.geometry import LineString, MultiLineString, Point, box
from shapely.ops import linemerge, nearest_points, substring, unary_union

from common import BUILD, CACHE, ROAD_TYPES, ROOT, UA, get, haversine, norm_place, norm_road, read_json, road_core, write_json

DEG = 111320.0
POINT_TYPES = {"fixed_speed", "red_light", "red_light_speed"}
ZONE_TYPES = {"mobile_speed", "trailer", "school_trailer", "roadworks_camera", "phone_seatbelt_road",
              "average_speed", "tunnel_speed"}
MAJOR = {"motorway", "trunk", "primary", "motorway_link", "trunk_link"}

# Roads where the official fixed cameras also enforce average speed, but no section
# ends are published. The zone runs along the road from the first official camera
# site to the last. Source: vic.gov.au/fixed-digital-road-safety-camera-locations
# (updated 6 Nov 2026): Hume Freeway and Peninsula Link enforce average speed in both directions.
AVG_FROM_SITES = {
    "VIC": {"vic_fixed_xlsx": ["Hume Freeway", "Peninsula Link"]},
}


def m2deg(m):
    return m / DEG


def circle(lat, lon, r_m):
    c = Point(lon, lat).buffer(m2deg(r_m), 24)
    return affinity.scale(c, xfact=1 / max(0.2, math.cos(math.radians(lat))), yfact=1.0)


class Index:
    def __init__(self, path):
        with open(path, "rb") as f:
            d = pickle.load(f)
        self.d = d
        self.coords, self.off = d["coords"], d["offsets"]
        self.meta = d["way_meta"]
        self.by_name = d["by_name"]
        self.names = list(self.by_name)
        self.core = defaultdict(list)
        for n in self.names:
            self.core[road_core(n)].append(n)
        n = len(self.meta)
        lat, lon = self.coords[:, 0], self.coords[:, 1]
        starts = self.off[:-1]
        self.bb = np.stack([np.minimum.reduceat(lon, starts), np.minimum.reduceat(lat, starts),
                            np.maximum.reduceat(lon, starts), np.maximum.reduceat(lat, starts)], 1) if n else np.zeros((0, 4))
        self.way_by_osm = {m[0]: i for i, m in enumerate(self.meta)}
        self.places = d["places"]
        self.areas = d["areas"]
        self.place_keys = list(set(self.places) | set(self.areas))
        self._lines = {}
        cams = [(la, lo, k, t) for la, lo, k, t in d["cams"]]
        for r in d["rels"]:
            for role in ("device",):
                for la, lo in r.get(role, []):
                    cams.append((la, lo, {"red_light": "red_light"}.get(r["kind"], "speed"), r["tags"]))
        self.cams = cams
        self.cam_used = [False] * len(cams)

    # -------------------------------------------------- roads
    def line(self, i):
        if i not in self._lines:
            a, b = self.off[i], self.off[i + 1]
            xy = self.coords[a:b][:, ::-1]
            self._lines[i] = LineString(xy)
        return self._lines[i]

    def name_tiers(self, road):
        """Candidate OSM names for a road, best first: exact, repaired, same core / synonym, fuzzy."""
        n = norm_road(road)
        if not n:
            return []
        tiers = []
        if n in self.by_name:
            tiers.append(([n], 100))
        # one stray or missing letter ('beaudesaert bypass road')
        rep = set()
        for i in range(len(n)):
            c = n[:i] + n[i + 1:]
            if c in self.by_name and c != n:
                rep.add(c)
        if rep:
            tiers.append((sorted(rep), 97))
        # freeway / motorway / highway / expressway are used interchangeably
        syn = []
        for a in ("freeway", "motorway", "highway", "expressway", "tollway"):
            if n.endswith(" " + a):
                for b in ("freeway", "motorway", "highway", "expressway", "tollway"):
                    if b != a and n[: -len(a)] + b in self.by_name:
                        syn.append(n[: -len(a)] + b)
        c = road_core(n)
        if len(c) > 2 or re.match(r"^[amb]\d+$", c):
            syn += [x for x in self.core.get(c, []) if x != n]
        if syn:
            tiers.append((syn, 92))
        res = process.extract(n, self.names, scorer=fuzz.ratio, score_cutoff=85, limit=8)
        fz = [r[0] for r in res if r[0] != n]
        if fz:
            tiers.append((fz, int(res[0][1])))
        return tiers

    def in_region(self, ids, region):
        if region is None or not ids:
            return ids
        x0, y0, x1, y1 = region.bounds
        bb = self.bb[ids]
        keep = (bb[:, 0] <= x1) & (bb[:, 2] >= x0) & (bb[:, 1] <= y1) & (bb[:, 3] >= y0)
        return [i for i, k in zip(ids, keep) if k and self.line(i).intersects(region)]

    def ids_in_box(self, region):
        x0, y0, x1, y1 = region.bounds
        bb = self.bb
        return np.nonzero((bb[:, 0] <= x1) & (bb[:, 2] >= x0) & (bb[:, 1] <= y1) & (bb[:, 3] >= y0))[0].tolist()

    def ways_for(self, roads, region=None):
        """Ways named like any of `roads`, inside `region` if given. Falls back from the
        exact name to similar names only when the exact name has nothing in the region."""
        tiers_by_road = [self.name_tiers(r) for r in roads if r]
        for level in range(4):
            names, score = [], 0
            for tiers in tiers_by_road:
                if level < len(tiers):
                    names += tiers[level][0]
                    score = max(score, tiers[level][1])
            if not names:
                continue
            ids = self.in_region(sorted({i for nm in names for i in self.by_name.get(nm, [])}), region)
            if ids:
                return ids, score
            if region is None:
                break
        if region is not None:
            # every distinctive word of the listed name appears in the OSM name
            # ('Port Fairy Road' -> 'Hamilton-Port Fairy Road')
            want = [set(road_core(r).split()) - {"road", "street", "the", "old", "new"} for r in roads if r]
            want = [w for w in want if w]
            if want:
                ids = [i for i in self.ids_in_box(region)
                       if any(w <= set(nm.split()) for nm in self.meta[i][2] for w in want)]
                ids = self.in_region(ids, region)
                if ids:
                    return ids, 85
        return [], 0

    # -------------------------------------------------- places
    def place_geoms(self, name, _depth=0):
        """All candidate areas for a place name (polygons first, else circles)."""
        n = norm_place(name)
        if not n:
            return []
        al = self.areas.get(n, [])
        real = [x for x in al if x[1] != "park"]
        out = [g.buffer(m2deg(250)) for g, lvl, _ in (real or al)]
        if not out:
            out = [circle(la, lo, 2500 if t == "suburb" else {"city": 12000, "town": 5000}.get(t, 2500))
                   for la, lo, t, _ in self.places.get(n, [])]
        if not out:
            res = process.extractOne(n, self.place_keys, scorer=fuzz.ratio, score_cutoff=90)
            if res:
                return self.place_geoms(res[0], _depth + 1)
        if not out and _depth < 1:
            for i in range(len(n)):  # one stray letter ('reeddy creek')
                c = n[:i] + n[i + 1:]
                if c in self.places or c in self.areas:
                    return self.place_geoms(c, _depth + 1)
        if not out and _depth < 1:
            # 'Mildura South' -> 'Mildura', 'Upper Ferntree Gully' -> 'Ferntree Gully' (bigger area, still local)
            base = re.sub(r"^(north|south|east|west|upper|lower|central|new|old)\s+|\s+(north|south|east|west|central|heights|beach|park)$", "", n)
            if base and base != n:
                return [g.buffer(m2deg(1500)) for g in self.place_geoms(base, _depth + 1)]
        return out


# ---------------------------------------------------------------- Nominatim (last resort, cached)
NOM_CACHE = CACHE / "nominatim.json"
_nom = None
_nom_last = [0.0]
STATE_NAME = {"QLD": "Queensland", "NSW": "New South Wales", "VIC": "Victoria"}


def nominatim(q):
    """OpenStreetMap's place search. At most one request a second, every answer cached."""
    global _nom
    if _nom is None:
        _nom = read_json(NOM_CACHE, {}) or {}
    if q in _nom:
        return _nom[q]
    if os.environ.get("RW_NO_NOMINATIM"):
        return []
    wait = 1.1 - (time.time() - _nom_last[0])
    if wait > 0:
        time.sleep(wait)
    try:
        import requests
        r = requests.get("https://nominatim.openstreetmap.org/search",
                         params={"q": q, "format": "jsonv2", "limit": 3, "countrycodes": "au"},
                         headers={"User-Agent": os.environ.get("RW_USER_AGENT", UA)}, timeout=30)
        res = r.json() if r.status_code == 200 else []
    except Exception:
        res = None
    _nom_last[0] = time.time()
    if res is None:
        return []
    _nom[q] = [{"type": x.get("osm_type"), "id": int(x.get("osm_id", 0)), "cls": x.get("category"),
                "kind": x.get("type"), "lat": float(x["lat"]), "lon": float(x["lon"]), "name": x.get("name", "")} for x in res]
    write_json(NOM_CACHE, _nom, compact=False)
    return _nom[q]


OVERRIDES = read_json(ROOT / "pipeline" / "overrides.json", {}) or {}


def clean_places(places, road):
    """Drop the road name when it is repeated in the place text
    ('Hume Freeway Wallan East' -> 'Wallan East'), but keep 'Tarneit' for 'Tarneit Road'."""
    out = []
    rn = norm_road(road)
    for p in places:
        q = str(p).strip()
        np_ = norm_road(q)
        if rn and np_.startswith(rn + " "):
            q = " ".join(q.split()[len(rn.split()):])
        elif re.search(r"\b(freeway|highway|motorway|link)\b", np_) and len(np_.split()) > 2:
            # 'Western Ring Road Keilor Park' style: drop up to and including the road-type word
            words = q.split()
            for k, w in enumerate(words):
                if norm_road(w) in ("freeway", "highway", "motorway", "link", "road") and k < len(words) - 1:
                    q = " ".join(words[k + 1:])
                    break
        if q:
            out.append(q)
    return out


def region_for(ix, rec, roads):
    """Union of place areas that actually contain the road."""
    places = clean_places(rec.get("places") or [], rec.get("road") or "")
    geoms = []
    if rec.get("near"):  # set in overrides.json
        la, lo = rec["near"]
        return circle(la, lo, rec.get("radius", 5000))
    for p in places:
        cands = ix.place_geoms(p)
        if not cands and rec.get("state"):
            st = STATE_NAME.get(rec["state"], "")
            base = re.sub(r"^(north|south|east|west|upper|lower)\s+|\s+(north|south|east|west|upper|lower)$", "", p, flags=re.I)
            for q in dict.fromkeys([p, base]):
                allh = nominatim(f"{q}, {st}, Australia")
                # a real place first; otherwise anything of that name (siding, road, reserve) marks the spot
                # a hit only counts if the listed road really is nearby (another 'Fisher Park' won't do)
                near = [h for h in allh if ix.ways_for(roads, circle(h["lat"], h["lon"], 15000))[0]]
                hits = [h for h in near if h["cls"] in ("boundary", "place", "leisure")] or near
                real = [h for h in allh if h["cls"] in ("boundary", "place")]
                if not hits and real and "_area_hint" not in rec:
                    rec["_area_hint"] = (real[0]["lat"], real[0]["lon"])  # place exists, road not near it
                if hits:
                    cands = [circle(hits[0]["lat"], hits[0]["lon"], 5000)]
                    break
        if len(cands) > 1:  # same name twice in a state: keep the ones with the road in them
            good = [g for g in cands if ix.ways_for(roads, g)[0]]
            cands = good or cands[:1]
        geoms += cands
    if not geoms:
        return None
    return unary_union(geoms)


def clip_lines(ix, ids, region):
    parts = []
    for i in ids:
        g = ix.line(i)
        if region is not None:
            g = g.intersection(region)
        if g.is_empty:
            continue
        if g.geom_type == "LineString":
            parts.append(g)
        elif hasattr(g, "geoms"):
            parts += [x for x in g.geoms if x.geom_type == "LineString"]
    if not parts:
        return None
    u = unary_union(parts)
    if u.geom_type == "LineString":
        return u
    try:
        return linemerge(u)
    except ValueError:
        return u


def crossings(ix, a_ids, b_ids, tol_m=25):
    pts = []
    for i in a_ids:
        la = ix.line(i)
        for j in b_ids:
            if i == j:
                continue
            lb = ix.line(j)
            if not la.envelope.buffer(m2deg(tol_m)).intersects(lb.envelope):
                continue
            x = la.intersection(lb)
            if not x.is_empty:
                for g in (getattr(x, "geoms", None) or [x]):
                    if g.geom_type == "Point":
                        pts.append((g.y, g.x))
                    else:
                        c = g.centroid
                        pts.append((c.y, c.x))
            elif la.distance(lb) < m2deg(tol_m):
                p1, p2 = nearest_points(la, lb)
                pts.append(((p1.y + p2.y) / 2, (p1.x + p2.x) / 2))
    return pts


def cluster_pick(pts, near=None, r=90):
    """Group crossing points within r metres; return the centre of the best group."""
    if not pts:
        return None
    groups = []
    for p in pts:
        for g in groups:
            if haversine(p[0], p[1], g[0][0], g[0][1]) < r:
                g.append(p)
                break
        else:
            groups.append([p])
    if near is not None:
        groups.sort(key=lambda g: haversine(g[0][0], g[0][1], near[0], near[1]))
    else:
        groups.sort(key=len, reverse=True)
    g = groups[0]
    return (sum(p[0] for p in g) / len(g), sum(p[1] for p in g) / len(g))


def to_latlon_lines(geom, tol=0.00003):
    if geom is None or geom.is_empty:
        return []
    geom = geom.simplify(tol)
    gs = getattr(geom, "geoms", None) or [geom]
    out = []
    for g in gs:
        if g.geom_type == "LineString" and len(g.coords) >= 2:
            out.append([(round(y, 6), round(x, 6)) for x, y in g.coords])
    return out


def length_m(lines):
    t = 0
    for ln in lines:
        for a, b in zip(ln, ln[1:]):
            t += haversine(a[0], a[1], b[0], b[1])
    return t


def snap_osm(ix, lat, lon, family, r=120):
    """Nearest OSM camera node; one not yet claimed by another record wins over a closer claimed one
    (so the northbound and southbound cameras of one site get their own nodes)."""
    best, bd, used_best, ubd = None, r, None, r
    for k, (la, lo, kind, tags) in enumerate(ix.cams):
        if abs(la - lat) > 0.003 or abs(lo - lon) > 0.004:
            continue
        d = haversine(lat, lon, la, lo)
        if ix.cam_used[k]:
            if d < ubd:
                used_best, ubd = k, d
        elif d < bd:
            best, bd = k, d
    return best if best is not None else used_best


def osm_dir(tags):
    d = tags.get("direction") or tags.get("camera:direction")
    if d is None:
        return None
    try:
        return int(float(d)) % 360
    except ValueError:
        return {"N": 0, "NE": 45, "E": 90, "SE": 135, "S": 180, "SW": 225, "W": 270, "NW": 315}.get(str(d).upper())


def nominatim_road(ix, rec, roads, region, out):
    """Ask Nominatim for 'road, place, state'; use the OSM way it finds (and same-named ways near it)."""
    st = STATE_NAME.get(rec.get("state"), "")
    for road in roads:
        for place in (rec.get("places") or [""])[:2]:
            for h in nominatim(f"{road}, {place}, {st}, Australia"):
                if h["type"] != "way" or h["cls"] != "highway":
                    continue
                i = ix.way_by_osm.get(h["id"])
                if i is None:
                    continue
                area = region.union(circle(h["lat"], h["lon"], 2000))
                same = [k for nm in ix.meta[i][2] for k in ix.by_name.get(nm, [])]
                ids = ix.in_region(sorted(set(same) | {i}), area)
                if ids:
                    out["flags"].append("approx")
                    out["matched"] = ix.meta[i][3]
                    return ids, area
    return [], region


def closest_named_road(ix, rec, region, out):
    """Last resort: the road in the suburb whose name is most like the listed one (flagged approximate)."""
    want = norm_road(rec["road"])
    bigroad = bool(re.search(r"\b(highway|freeway|motorway|bypass)\b", want))
    best, bs = None, -1
    cand = ix.in_region(ix.ids_in_box(region), region)
    for i in cand:
        major = ix.meta[i][1] in MAJOR | {"secondary"}
        if bigroad and not major:
            continue  # a highway is never a side street
        for nm in ix.meta[i][2]:
            if re.fullmatch(r"[\d;\s]+|[amb]\d+", nm):
                continue  # bare route numbers
            cw, cn = road_core(want), road_core(nm)
            sc = fuzz.ratio(cw, cn)
            tw, tn = want.split()[-1], nm.split()[-1]
            if sc < 100 and tw in ROAD_TYPES and tn in ROAD_TYPES and tw != tn and not bigroad:
                sc = 0  # 'Charlton Esplanade' is not 'Carlton Street'
            # 'gillies' inside 'gillies range', 'gin gin' inside 'bundaberg gin gin'
            generic = {"west", "east", "north", "south", "old", "new", "upper", "lower", "main", "forrest", "beach", "park"}
            ctoks = set(cn.split())
            if cn and ctoks <= set(cw.split()) and len(cn) >= 4 and not ctoks <= generic:
                sc = max(sc, 90)
            if sc > bs:
                best, bs = nm, sc
    if best is None or bs < 82:
        return []  # nothing similar enough: better an area marker than the wrong road
    ids = ix.in_region(ix.by_name.get(best, []), region)
    if ids:
        out["flags"].append("approx")
        out["matched"] = next((ix.meta[i][3] for i in ids if ix.meta[i][3]), best)
    return ids


def place_centre(ix, name, roads):
    """Centre of a named place, as (lat, lon). Prefer a place node near the road."""
    n = norm_place(name)
    nodes = ix.places.get(n, [])
    if not nodes:
        res = process.extractOne(n, ix.place_keys, scorer=fuzz.ratio, score_cutoff=90) if n else None
        nodes = ix.places.get(res[0], []) if res else []
    rank = {"city": 0, "town": 1, "village": 2, "suburb": 3, "hamlet": 4, "locality": 5}
    near = [nd for nd in nodes if ix.ways_for(roads, circle(nd[0], nd[1], 10000))[0]]
    if near:
        la, lo = min(near, key=lambda nd: rank.get(nd[2], 9))[:2]
        return la, lo
    geoms = [g for g in ix.place_geoms(name) if ix.ways_for(roads, g)[0]]
    if geoms:
        c = unary_union(geoms).centroid
        return c.y, c.x
    return None


def section_corridor(ix, rec, roads, min_w=5000):
    """Area between the first and last listed place, with flat ends at the place centres.

    A section 'between A and B' then stops at A and B, even when the
    places are big rural localities. None if either end is unknown.
    """
    places = clean_places(rec.get("places") or [], rec.get("road") or "")
    if len(places) < 2 or rec.get("near"):
        return None, None
    a, b = place_centre(ix, places[0], roads), place_centre(ix, places[-1], roads)
    print(f"  section {rec['id']}: {places[0]} -> {a}, {places[-1]} -> {b}")
    if not a or not b or haversine(*a, *b) < 500:
        return None, None
    d = haversine(*a, *b)
    w = max(min_w, 0.35 * d)
    axis = LineString([(a[1], a[0]), (b[1], b[0])])
    want = (rec.get("length_km") or 0) * 1000
    if want > d * 1.25:
        # the listed ends are closer together than the section is long (NorthConnex):
        # stretch both ends evenly to the listed length
        f = (want - d) / 2 / d
        (x0, y0), (x1, y1) = axis.coords
        dx, dy = (x1 - x0) * f, (y1 - y0) * f
        axis = LineString([(x0 - dx, y0 - dy), (x1 + dx, y1 + dy)])
    return axis.buffer(m2deg(w), cap_style=2), axis


SYN = ("Highway", "Motorway", "Freeway")


def name_variants(roads):
    """'Pacific Highway' -> also 'Pacific Motorway', 'Pacific Freeway'."""
    out = []
    for r in roads:
        for a in SYN:
            if re.search(rf"\b{a}\b", r, re.I):
                out += [re.sub(rf"\b{a}\b", b, r, flags=re.I) for b in SYN if b != a]
    return [x for x in dict.fromkeys(out) if x not in roads]


def coverage(ix, ids, corr, axis):
    """Share of the section axis that the given ways cover, 0..1.

    Each road piece covers the stretch of the axis it runs beside. Overlapping
    stretches count once, so two short bits at the ends do not count as full cover.
    """
    if not ids or axis is None or axis.length == 0:
        return 0.0
    g = clip_lines(ix, ids, corr)
    if g is None or g.is_empty:
        return 0.0
    spans = []
    for ln in (getattr(g, "geoms", None) or [g]):
        ps = [axis.project(Point(c)) for c in ln.coords]
        spans.append((min(ps), max(ps)))
    spans.sort()
    total, (a, b) = 0.0, spans[0]
    for x, y in spans[1:]:
        if x > b:
            total += b - a
            a, b = x, y
        else:
            b = max(b, y)
    total += b - a
    return min(1.0, total / axis.length)


def geocode_record(ix, rec):
    roads = [rec["road"]] + list(rec.get("alt_roads") or [])
    kind, typ = rec["kind"], rec["type"]
    out = {"id": rec["id"], "type": typ, "flags": ["approx"] if rec.get("approx") else []}
    region = region_for(ix, rec, roads)
    if kind == "p2p" and rec.get("length_km") and len(clean_places(rec.get("places") or [], rec["road"])) == 1:
        # one place only ('Newell Highway, Tomingley'): the listed length around its centre
        c = place_centre(ix, rec["places"][0], roads)
        if c:
            region = circle(c[0], c[1], rec["length_km"] * 500 + 1000)

    if rec.get("pts"):  # coordinates given by the source
        pts = [tuple(p) for p in rec["pts"]]
        out["pts"] = pts
        if kind == "between":
            ids, _ = ix.ways_for(roads, region.buffer(m2deg(500)) if region is not None else circle(*pts[0], 1500))
            near = [i for i in ids if ix.line(i).distance(Point(pts[0][1], pts[0][0])) < m2deg(60)]
            if near:
                seg = clip_lines(ix, near, circle(pts[0][0], pts[0][1], 600))
                out["lines"] = to_latlon_lines(seg)
        return out

    major_only = False
    if region is None and kind != "tunnel":
        if rec.get("places"):
            # place unknown to OSM and Nominatim: try 'road, place' as a whole
            ids, area = nominatim_road(ix, rec, roads, circle(-30, 145, 1), out)
            if not ids:
                # a road name used in only one part of the state (all within ~40 km) is still unambiguous
                ids, _ = ix.ways_for(roads, None)
                if ids:
                    bb = ix.bb[ids]
                    if (bb[:, 2].max() - bb[:, 0].min()) < 0.4 and (bb[:, 3].max() - bb[:, 1].min()) < 0.4:
                        out["flags"].append("approx")
                        area = box(bb[:, 0].min(), bb[:, 1].min(), bb[:, 2].max(), bb[:, 3].max()).buffer(0.001)
                    else:
                        ids = []
            if not ids:
                if rec.get("_area_hint"):  # the place is real, the road isn't found near it: mark the area
                    la, lo = rec["_area_hint"]
                    return {**out, "pts": [(round(la, 6), round(lo, 6))], "area": 5000, "flags": out["flags"] + ["approx", "area"]}
                return None
            region = area
        elif kind != "road":
            return None
        else:
            # no suburb at all: accept motorways/highways of that name anywhere in the state
            major_only = True

    if kind == "tunnel":
        corr, _ = section_corridor(ix, rec, roads, min_w=1500)
        if corr is not None:  # tunnel section between two named places
            region = corr
        ids, _ = ix.ways_for(roads, region)
        tun = [i for i in ids if ix.meta[i][4]]
        if not tun:
            # 'WestConnex M4-M8 Link Tunnel', 'Rozelle Interchange': tunnels in the area sharing a word or route number
            area = (region if corr is not None else region.buffer(m2deg(3000))) if region is not None else None
            if area is not None:
                words = set(re.findall(r"\b[amb]\d+\b|[a-z]{4,}", norm_road(rec["road"]))) - {"tunnel", "link", "interchange", "westconnex", "between", "road"}
                cand = [i for i in ix.in_region(ix.ids_in_box(area), area) if ix.meta[i][4] and ix.meta[i][1] in MAJOR | {"secondary"}]
                tun = [i for i in cand if words & set(" ".join(ix.meta[i][2]).split())] or cand
                if tun and not (words & set(" ".join(n for i in tun for n in ix.meta[i][2]).split())):
                    out["flags"].append("approx")
        tun = tun or ids
        lines = to_latlon_lines(clip_lines(ix, tun, corr))
        return {**out, "lines": lines} if lines else None

    ids, score = ix.ways_for(roads, region)
    if major_only:
        ids = [i for i in ids if ix.meta[i][1] in MAJOR]
    if score and score < 95:
        out["flags"].append("fuzzy")
    if not ids and region is not None:
        # the road runs just outside the suburb outline: widen a little
        for grow in (1000, 3000):
            ids, score = ix.ways_for(roads, region.buffer(m2deg(grow)))
            if ids:
                region = region.buffer(m2deg(grow))
                out["flags"].append("approx")
                break
    if not ids and region is not None:
        ids, region = nominatim_road(ix, rec, roads, region, out)
    if not ids and region is not None and kind in ("road", "p2p", "intersection", "between"):
        ids = closest_named_road(ix, rec, region, out)
    if not ids and region is not None:
        # The place is known but the road can't be identified on the map: mark the area, not a guess.
        c = region.centroid
        x0, y0, x1, y1 = region.bounds
        r = min(8000, max(800, haversine(y0, x0, y1, x1) / 2))
        return {**out, "pts": [(round(c.y, 6), round(c.x, 6))], "area": int(r), "flags": out["flags"] + ["approx", "area"]}
    if not ids:
        return None

    if kind == "intersection":
        cross_ids, _ = ix.ways_for(rec.get("cross") or [], region.buffer(m2deg(400)) if region is not None else None)
        pts = crossings(ix, ids, cross_ids)
        if region is not None:
            pts = [p for p in pts if region.buffer(m2deg(400)).contains(Point(p[1], p[0]))] or pts
        c = cluster_pick(pts, None)
        if c:
            out["pts"] = [c]
            return out
        out["flags"].append("approx")
        kind = "road"

    if kind == "between":
        A, B = (rec.get("cross") or [None, None])[:2]
        reg2 = region.buffer(m2deg(800)) if region is not None else None
        pa = cluster_pick(crossings(ix, ids, ix.ways_for([A], reg2)[0])) if A else None
        pb = cluster_pick(crossings(ix, ids, ix.ways_for([B], reg2)[0])) if B else None
        merged = clip_lines(ix, ids, reg2)
        if pa and pb and merged is not None:
            lines = getattr(merged, "geoms", None) or [merged]
            best = min(lines, key=lambda g: g.distance(Point(pa[1], pa[0])) + g.distance(Point(pb[1], pb[0])))
            s, e = sorted([best.project(Point(pa[1], pa[0])), best.project(Point(pb[1], pb[0]))])
            seg = substring(best, s, e)
            if seg.length > 0:
                mid = seg.interpolate(0.5, normalized=True)
                out["pts"] = [(round(mid.y, 6), round(mid.x, 6))]
                out["lines"] = to_latlon_lines(seg)
                return out
        kind = "road"
        out["flags"].append("approx")

    if kind == "p2p" and region is not None:
        corr, axis = section_corridor(ix, rec, roads)
        if corr is not None:  # two known ends: the road between the two place centres
            ids2, _ = ix.ways_for(roads, corr)
            ids2 = [i for i in ids2 if not str(ix.meta[i][1]).endswith("_link")]
            cov = coverage(ix, ids2, corr, axis)
            if cov < 0.7:
                # wrong name on the map? ('Pacific Highway' listed, 'Pacific Motorway' mapped)
                for alt in name_variants(roads):
                    ids3, _ = ix.ways_for([alt], corr)
                    ids3 = [i for i in ids3 if not str(ix.meta[i][1]).endswith("_link")]
                    cov3 = coverage(ix, ids3, corr, axis)
                    if cov3 > cov + 0.15:
                        ids2, cov = ids3, cov3
                        out["matched"] = alt
            print(f"p2p {rec['id']}: corridor coverage {cov:.2f}" + (f" via {out['matched']}" if out.get("matched") else ""))
            if ids2 and cov >= 0.5:
                ids, region = ids2, corr
            else:  # the corridor found too little: fall back to the places' outlines
                out.pop("matched", None)
                region = region.convex_hull.buffer(m2deg(1500))
                ids, _ = ix.ways_for(roads, region)
        else:
            region = region.convex_hull.buffer(m2deg(1500))
            ids, _ = ix.ways_for(roads, region)

    geom = clip_lines(ix, ids, region)
    lines = to_latlon_lines(geom)
    if not lines:
        return None
    out["lines"] = lines
    if typ in POINT_TYPES:
        # A fixed camera described only by road + suburb: look for OSM camera nodes on that stretch.
        hits = []
        for k, (la, lo, kd, tags) in enumerate(ix.cams):
            if geom.distance(Point(lo, la)) < m2deg(40):
                hits.append(k)
        if hits:
            out["pts"] = [(ix.cams[k][0], ix.cams[k][1]) for k in hits]
            out["osm"] = hits
            out.pop("lines", None)
    return out


def zone_from_sites(ix, road, pts):
    """The named road from the first camera site to the last, as lat/lon lines."""
    pts = list(dict.fromkeys((round(la, 5), round(lo, 5)) for la, lo in pts))
    if len(pts) < 2:
        return None
    # order the sites along the road: project onto the line between the two farthest sites
    a, b = max(((p, q) for p in pts for q in pts), key=lambda pq: haversine(*pq[0], *pq[1]))
    axis = LineString([(a[1], a[0]), (b[1], b[0])])
    pts.sort(key=lambda p: axis.project(Point(p[1], p[0])))
    path = LineString([(lo, la) for la, lo in pts])
    # flat ends, so the zone stops at the first and last site
    corridor = path.buffer(m2deg(2500), cap_style=2)
    ids, _ = ix.ways_for([road], corridor)
    ids = [i for i in ids if ix.meta[i][1] in MAJOR]
    lines = to_latlon_lines(clip_lines(ix, ids, corridor))
    return lines or None


def run(state, records=None):
    ix = Index(BUILD / "osm" / f"{state}.pkl")
    records = records if records is not None else read_json(BUILD / "records.json", [])
    recs = [r for r in records if r["state"] == state and r.get("status") != "removed"]
    done, missing = [], []
    site_roads = {src: {norm_road(x): x for x in roads} for src, roads in AVG_FROM_SITES.get(state, {}).items()}
    sites = defaultdict(list)  # road name -> official camera points on it
    for r in recs:
        ov = OVERRIDES.get(r["id"]) or OVERRIDES.get(r["label"])
        if ov and not (ov.get("pts") or ov.get("lines")):
            r = {**r, **ov}  # corrected road / places / kind
        try:
            if ov and (ov.get("pts") or ov.get("lines")):
                g = {"id": r["id"], "type": r["type"], "flags": ["manual"], "pts": ov.get("pts"), "lines": ov.get("lines")}
            else:
                g = geocode_record(ix, r)
        except Exception as e:  # one bad record must not stop the build
            print("error", r["id"], e)
            g = None
        if not g or not (g.get("pts") or g.get("lines")):
            missing.append({"id": r["id"], "type": r["type"], "label": r["label"], "src": r["src"]})
            continue
        label = r["label"] + (f" [shown on {g['matched']}]" if g.get("matched") and norm_road(g["matched"]) != norm_road(r["road"]) else "")
        g.update(label=label, src=r["src"], school=r.get("school", False),
                 parked=r.get("status") == "parked", dir=r.get("dir"))
        # snap point cameras to OSM's exact camera node
        if g.get("pts") and r["type"] in POINT_TYPES and "osm" not in g:
            snapped = []
            for la, lo in g["pts"]:
                k = snap_osm(ix, la, lo, "red_light" if "red" in r["type"] else "speed")
                if k is not None:
                    ix.cam_used[k] = True
                    cla, clo, _, tags = ix.cams[k]
                    snapped.append((round(cla, 6), round(clo, 6)))
                    g.setdefault("bearing", osm_dir(tags))
                    if "osm" not in g["flags"]:
                        g["flags"].append("osm")
                else:
                    snapped.append((la, lo))
            g["pts"] = snapped
        for k in g.pop("osm", []) or []:
            ix.cam_used[k] = True
            if "osm" not in g["flags"]:
                g["flags"].append("osm")
        done.append(g)
        rn = site_roads.get(r["src"], {}).get(norm_road(r["road"]))
        if rn and r["type"] in POINT_TYPES and g.get("pts") and "area" not in g["flags"]:
            sites[rn] += g["pts"]

    for road, pts in sites.items():
        z = zone_from_sites(ix, road, pts)
        if z:
            done.append({"id": f"{state.lower()}:avg:{norm_road(road).replace(' ', '-')}", "type": "average_speed",
                         "lines": z, "label": f"{road} average speed zone (between official camera sites)",
                         "src": next(s_ for s_, m in site_roads.items() if norm_road(road) in m),
                         "flags": ["approx"]})

    # OpenStreetMap cameras that no official list covers
    extra = 0
    seen = set()
    for k, (la, lo, kind, tags) in enumerate(ix.cams):
        if ix.cam_used[k]:
            continue
        key = (round(la, 4), round(lo, 4))
        if key in seen:
            continue
        seen.add(key)
        enf = str(tags.get("enforcement", ""))
        typ = "red_light" if kind == "red_light" else "phone_seatbelt" if "phone" in enf else "fixed_speed"
        done.append({"id": f"osm:{state}:{k}", "type": typ, "pts": [(round(la, 6), round(lo, 6))],
                     "label": tags.get("name") or tags.get("description") or "Camera (OpenStreetMap)",
                     "src": "osm", "flags": ["osm", "osm_only"], "bearing": osm_dir(tags),
                     "maxspeed": tags.get("maxspeed")})
        extra += 1

    # average speed zones mapped in OSM as enforcement relations
    official = [LineString([(lo, la) for la, lo in ln]) for g in done if g["type"] == "average_speed"
                for ln in g.get("lines") or [] if len(ln) >= 2]
    official = unary_union(official) if official else None
    for rel in ix.d["rels"]:
        if rel["kind"] != "average" or not (rel.get("from") and rel.get("to")):
            continue
        a, b = rel["from"][0], rel["to"][0]
        # an official list already has this zone: skip the OSM copy
        if official is not None and all(official.distance(Point(p[1], p[0])) < m2deg(1500) for p in (a, b)):
            continue
        corridor = LineString([(a[1], a[0]), (b[1], b[0])]).buffer(m2deg(200))
        x0, y0, x1, y1 = corridor.bounds
        ids = [i for i in range(len(ix.meta)) if ix.meta[i][1] in MAJOR | {"secondary"}
               and ix.bb[i][0] <= x1 and ix.bb[i][2] >= x0 and ix.bb[i][1] <= y1 and ix.bb[i][3] >= y0]
        lines = to_latlon_lines(clip_lines(ix, ids, corridor)) or [[a, b]]
        done.append({"id": f"osm:{state}:rel{rel['id']}", "type": "average_speed", "lines": lines,
                     "label": rel["tags"].get("name") or "Average speed zone (OpenStreetMap)", "src": "osm",
                     "flags": ["osm", "osm_only"], "start": a, "end": b})

    print(f"{state}: {len(done) - extra} official located, {len(missing)} not found, {extra} extra OSM cameras")
    return done, missing


if __name__ == "__main__":
    st = sys.argv[1]
    d, m = run(st)
    write_json(BUILD / f"geo-{st}.json", d)
    write_json(BUILD / f"missing-{st}.json", m, compact=False)
