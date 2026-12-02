"""Shared helpers for the RoadWatch data pipeline."""
import hashlib
import json
import math
import os
import re
import time
import unicodedata
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent
BUILD = Path(os.environ.get("RW_BUILD", ROOT / "build"))
RAW = BUILD / "raw"
OUT = Path(os.environ.get("RW_OUT", ROOT / "site" / "data"))
CACHE = ROOT / "pipeline" / "cache"

# Honest bot identity. Sites that refuse bots are handled with the manual/ folder.
UA = os.environ.get("RW_USER_AGENT",
                    "RoadWatchDataBot/1.0 (personal road-safety map; +https://github.com/)")

STATES = {
    # west, south, east, north. Bbox for tiles and graph. Slight overlap at borders.
    "QLD": (137.99, -29.20, 153.56, -9.00),
    "NSW": (140.99, -37.52, 153.65, -28.15),
    "VIC": (140.96, -39.17, 149.98, -33.98),
}

_session = None


def session():
    global _session
    if _session is None:
        s = requests.Session()
        s.headers.update({"User-Agent": UA, "Accept": "*/*"})
        _session = s
    return _session


def get(url, tries=3, timeout=90, **kw):
    """GET with retries. Returns the response or raises."""
    err = None
    for i in range(tries):
        try:
            r = session().get(url, timeout=timeout, **kw)
            if r.status_code == 200:
                return r
            err = RuntimeError(f"HTTP {r.status_code} for {url}")
        except requests.RequestException as e:
            err = e
        time.sleep(2 * (i + 1))
    raise err


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:16]


def write_json(path, obj, compact=True):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        if compact:
            json.dump(obj, f, separators=(",", ":"), ensure_ascii=False)
        else:
            json.dump(obj, f, indent=1, ensure_ascii=False)


def read_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return default


# ---------------------------------------------------------------- text helpers

ABBREV = {
    "rd": "road", "st": "street", "hwy": "highway", "hway": "highway", "mwy": "motorway",
    "fwy": "freeway", "dr": "drive", "drv": "drive", "ave": "avenue", "av": "avenue",
    "cres": "crescent", "cr": "crescent", "cresc": "crescent", "pde": "parade",
    "tce": "terrace", "terr": "terrace", "pl": "place", "ct": "court", "crt": "court",
    "cl": "close", "bvd": "boulevard", "blvd": "boulevard", "bvde": "boulevard",
    "esp": "esplanade", "cct": "circuit", "gr": "grove", "gve": "grove", "hts": "heights",
    "mt": "mount", "nth": "north", "sth": "south", "pwy": "parkway", "pkwy": "parkway",
    "ln": "lane", "wy": "way", "sq": "square", "rdwy": "roadway", "tpk": "turnpike",
    "cnr": "corner", "crst": "crest", "gdns": "gardens", "pt": "point", "ck": "creek",
    "cswy": "causeway", "bypass": "bypass", "byp": "bypass", "arterial": "arterial",
    "art": "arterial", "lk": "link", "ent": "entrance", "rte": "route", "e": "east",
    "w": "west", "n": "north", "s": "south", "sts": "streets", "rds": "roads",
    "jnc": "junction", "jct": "junction", "rch": "reach", "vw": "view", "wk": "walk",
    "psge": "passage", "prom": "promenade", "res": "reserve", "rdg": "ridge",
}

ROAD_TYPES = {
    "road", "street", "highway", "motorway", "freeway", "drive", "avenue", "crescent",
    "parade", "terrace", "place", "court", "close", "boulevard", "esplanade", "circuit",
    "grove", "parkway", "lane", "way", "square", "bypass", "link", "arterial", "tunnel",
    "bridge", "track", "trail", "promenade", "row", "mall", "loop", "rise", "vista",
    "view", "walk", "ridge", "glen", "chase", "entrance", "causeway", "tollway", "expressway",
    "connector", "route", "junction", "outlook", "reach", "retreat", "gardens", "heights",
}


def strip_accents(s: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c))


def norm_text(s: str) -> str:
    s = strip_accents(str(s or "")).lower()
    s = s.replace("’", "'").replace("‘", "'").replace("–", "-").replace("—", "-")
    s = re.sub(r"[`']", "", s)
    s = re.sub(r"[^a-z0-9]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def norm_road(s: str) -> str:
    """Normalise a road name: 'Bruce Hwy' -> 'bruce highway'."""
    s = re.sub(r"\(.*?\)", " ", str(s or ""))
    words = norm_text(s).split()
    # A leading 'St' is Saint ('St James Road'), elsewhere it is Street.
    if len(words) > 2 and words[0] in ("st", "saint"):
        words = ["saint"] + words[1:]
    out = [ABBREV.get(w, w) if not (i == 0 and w == "saint") else w for i, w in enumerate(words)]
    # 'mt gravatt capalaba road' and 'mount gravatt-capalaba road' both normalise the same.
    return " ".join(out)


def road_core(s: str) -> str:
    """Road name without its type word: 'bruce highway' -> 'bruce'."""
    w = norm_road(s).split()
    while len(w) > 1 and w[-1] in ROAD_TYPES | {"north", "south", "east", "west"}:
        w = w[:-1]
    return " ".join(w)


def norm_place(s: str) -> str:
    s = norm_text(s)
    s = re.sub(r"\b(mt)\b", "mount", s)
    s = re.sub(r"\b(st)\b", "saint", s)
    s = re.sub(r"\b(pt)\b", "point", s)
    return s


def split_places(s: str):
    """'Cannon Hill/Carina', 'Aarons Pass, Apple Tree Flat' -> list of places."""
    s = str(s or "")
    s = re.sub(r"\[.*?\]|\(.*?\)", " ", s)
    parts = re.split(r"\s*(?:/|,|;|&|\band\b|\bto\b|–|-\s)\s*", s)
    return [p.strip() for p in parts if p and p.strip() and len(p.strip()) > 1]


# ---------------------------------------------------------------- geo helpers

R_EARTH = 6371008.8


def haversine(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R_EARTH * math.asin(min(1, math.sqrt(a)))


def bearing(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def state_of(lat, lon):
    """Best-guess state for a coordinate (bbox based, NSW/QLD border by latitude)."""
    hits = [k for k, (w, s, e, n) in STATES.items() if w <= lon <= e and s <= lat <= n]
    if len(hits) == 1:
        return hits[0]
    if "QLD" in hits and "NSW" in hits:
        return "QLD" if lat > -28.6 else "NSW"
    if "VIC" in hits and "NSW" in hits:
        # Murray river is roughly the border; approximate line.
        border = -36.0 - (lon - 141.0) * 0.12 if lon < 148 else -37.5 + (149.98 - lon) * 0.45
        return "VIC" if lat < border else "NSW"
    return hits[0] if hits else None


def round_coord(x, nd=6):
    return round(float(x), nd)
