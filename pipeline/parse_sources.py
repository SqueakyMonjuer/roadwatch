"""Turn the raw downloads into one list of normalised camera records.

A record describes where a camera is in words (and coordinates, if the source
gives them). geocode.py then turns every record into map geometry.

Record fields:
  id, state, type, src, label, road, cross (list), places (list), dir,
  kind: point | intersection | between | road | p2p | tunnel
  pts: [[lat, lon], ...] when the source has coordinates
  status: active | parked | removed, school: bool, note
"""
import csv
import io
import re
import sys

from common import ABBREV, BUILD, RAW, ROAD_TYPES, norm_place, norm_road, read_json, split_places, write_json

TYPES = {
    "fixed_speed": "Fixed speed camera",
    "red_light": "Red light camera",
    "red_light_speed": "Red light and speed camera",
    "average_speed": "Average speed (point-to-point) zone",
    "mobile_speed": "Mobile speed camera road",
    "trailer": "Speed camera trailer site",
    "school_trailer": "School zone camera site",
    "roadworks_camera": "Roadworks speed camera site",
    "tunnel_speed": "Tunnel speed camera",
    "phone_seatbelt": "Mobile phone and seatbelt camera",
    "phone_seatbelt_road": "Mobile phone and seatbelt camera road",
}

records = []


def add(**r):
    r.setdefault("cross", [])
    r.setdefault("places", [])
    r.setdefault("status", "active")
    r.setdefault("school", False)
    r["places"] = [p for p in r["places"] if p]
    records.append(r)


def clean(s):
    s = re.sub(r"\s+", " ", str(s or "")).strip()
    return s


def strip_watermark(s):
    """RTI PDFs have a vertical watermark that leaks single letters into the text.

    Letters stuck inside words ('Forest Laken') are left for fuzzy matching.
    """
    s = clean(s)
    s = re.sub(r"^[a-z](?=[A-Z])", "", s)            # 'lPacific Mwy' -> 'Pacific Mwy'
    s = re.sub(r"(\))[a-z]$", r"\1", s)               # '(WB)d' -> '(WB)'
    s = re.sub(r"\s\d{2}[A-Z]$", "", s)                # site grid codes '45E'
    for _ in range(3):
        s2 = re.sub(r"\s(?:[A-Za-z]|-)$", "", s)
        if s2 == s:
            break
        s = s2.rstrip()
    s = re.sub(r",\s*[a-z]\s+", ", ", s)          # 'Wood St,a Warwick'
    s = re.sub(r"\b([A-Za-z]+),[a-z]\b", r"\1,", s)  # 'Thuringowa Drive,d Kirwan'
    s = re.sub(r"\bl(?=[a-z]{3,})", "I", s)          # 'lnjune' -> 'Injune'

    def fix_type(m):
        w = m.group(1)
        if w.lower() in ABBREV or w.lower() in ROAD_TYPES:
            return m.group(0)
        for i in range(len(w)):  # one stray watermark letter: 'Sat' -> 'St', 'Avae' -> 'Ave'
            c = w[:i] + w[i + 1:]
            if c.lower() in ABBREV and len(c) >= 2:
                return m.group(0).replace(w, c)
        return m.group(0)
    s = re.sub(r"\b([A-Za-z]{2,5})(?=,|\s*$|\s*\()", fix_type, s)
    return s


DIRS = {"nb": "N", "sb": "S", "eb": "E", "wb": "W", "northbound": "N", "southbound": "S",
        "eastbound": "E", "westbound": "W"}


def find_dir(s):
    m = re.search(r"\b(NB|SB|EB|WB|northbound|southbound|eastbound|westbound)\b", s, re.I)
    return DIRS[m.group(1).lower()] if m else None


def parse_road_place(text):
    """'Wynnum Rd, Tingalpa' -> ('Wynnum Rd', ['Tingalpa'])"""
    t = re.sub(r"\[.*?\]", " ", text)
    t = re.sub(r"\((?:Bi-Directional|bi directional)\)", " ", t, flags=re.I)
    alt = re.findall(r"\(([^)]*)\)", t)
    t = re.sub(r"\(.*?\)", " ", t)
    if "," in t:
        road, rest = t.split(",", 1)
    else:
        # 'Elderslie Rd Yatala': no comma, split after the road type word
        m = re.match(r"(.+?\b(?:Rd|St|Hwy|Mwy|Dr|Ave?|Pde|Tce|Cres|Esp|Bvd|Road|Street|Highway|Drive|Avenue))\s+([A-Z].+)$", t.strip())
        road, rest = (m.group(1), m.group(2)) if m else (t, "")
    road = clean(road)
    places = split_places(rest)
    return road, places, alt


# ------------------------------------------------------------------ Queensland

def qld_fixed_html():
    import pandas as pd
    p = RAW / "qld_fixed_html.html"
    if not p.exists():
        return
    tables = pd.read_html(io.StringIO(p.read_text(encoding="utf-8", errors="ignore")))
    t = max(tables, key=len)
    t.columns = ["type", "road", "place"][: len(t.columns)]
    seen = set()
    for i, row in t.iterrows():
        ty, road, place = clean(row["type"]), clean(row["road"]), clean(row["place"])
        key = (ty, road, place)
        if key in seen:
            continue
        seen.add(key)
        rid = f"qld:web:{len(seen)}"
        low = ty.lower()
        if "point" in low:
            alt = [re.sub(r"\s+[AM]\d+$", "", a).strip() for p_ in re.findall(r"\(([^)]*)\)", road) for a in re.split(r"\s+and\s+", p_)]
            add(id=rid, state="QLD", type="average_speed", src="qld_fixed_html", label=f"{road}, {place}",
                road=re.sub(r"\(.*?\)", "", re.split(r",", road)[0]).strip(), alt_roads=alt,
                places=re.split(r"\s+to\s+", place), kind="p2p", dir=find_dir(road))
            continue
        typ = ("red_light_speed" if "combined" in low else "red_light" if "red light" in low
               else "fixed_speed")
        m = re.match(r"(.+?) at the intersection (?:with|of) (.+)", road, re.I)
        if m:
            cross = [re.sub(r"\(.*?\)", "", c).strip() for c in re.split(r"\s*/\s*|\s+and\s+", m.group(2))]
            add(id=rid, state="QLD", type=typ, src="qld_fixed_html", label=f"{road}, {place}",
                road=m.group(1), cross=cross, places=split_places(place), kind="intersection", dir=find_dir(road))
        elif re.search(r"tunnel|airport link|legacy way", road, re.I):
            add(id=rid, state="QLD", type="tunnel_speed", src="qld_fixed_html", label=f"{road}, {place}",
                road=road, places=[place], kind="tunnel")
        else:
            m2 = re.match(r"(.+?) at (.+?)(?:\((.*)\))?$", road)
            r0 = m2.group(1) if m2 else road
            pl = [place] + ([m2.group(2)] if m2 else [])
            add(id=rid, state="QLD", type=typ, src="qld_fixed_html", label=f"{road}, {place}",
                road=r0, places=[x for p_ in pl for x in split_places(p_)], kind="road",
                note=(m2.group(3) if m2 and m2.group(3) else None))


def qld_mobile_csv():
    p = RAW / "qld_mobile_csv.csv"
    if not p.exists():
        return
    for row in csv.DictReader(io.StringIO(p.read_text(encoding="utf-8-sig", errors="ignore"))):
        desc = clean(row.get("Primary Descriptor"))
        if not desc:
            continue
        road, places, alt = parse_road_place(desc)
        status = "parked" if "park" in (row.get("Site Status") or "").lower() else "active"
        add(id=f"qld:msc:{row.get('Site Number')}", state="QLD", type="mobile_speed", src="qld_mobile_csv",
            label=desc, road=road, places=places, kind="road", status=status,
            school=(row.get("Site Type") or "").lower() == "school", note=row.get("Site Type"))


def qld_trailer_csv():
    p = RAW / "qld_trailer_csv.csv"
    if not p.exists():
        return
    for row in csv.DictReader(io.StringIO(p.read_text(encoding="utf-8-sig", errors="ignore"))):
        desc = clean(row.get("Location Name"))
        road, places, _ = parse_road_place(desc)
        status = "parked" if "park" in (row.get("Status Description") or "").lower() else "active"
        add(id=f"qld:rsct:{row.get('Site Code')}", state="QLD", type="trailer", src="qld_trailer_csv",
            label=desc, road=road, places=places, kind="road", status=status, dir=find_dir(desc))


RTI_SECTIONS = {
    "road safety camera trailer": "trailer", "mobile speed camera": "mobile_speed", "transportable": "trailer", "point to point": "average_speed",
    "combined redlight": "red_light_speed", "fixed speed": "fixed_speed", "special purpose trailer": "trailer",
    "school zone trailer": "school_trailer", "tunnel": "tunnel_speed", "rbms roadworks": "roadworks_camera",
    "rbms school": "school_trailer",
}

TUNNELS = {"clem7": "Clem Jones Tunnel", "alt": "Airport Link", "airport link": "Airport Link",
           "legacy": "Legacy Way", "nlt": "Legacy Way"}


def qld_rti_pdf():
    import pdfplumber
    p = RAW / "qld_rti_pdf.pdf"
    if not p.exists():
        return
    sec = None
    tunnels = {}
    with pdfplumber.open(p) as pdf:
        for page in pdf.pages:
            for line in (page.extract_text() or "").split("\n"):
                line = line.strip()
                m = re.match(r"^(.*?Sites?)\s+\d+\s+of\s+\d+$", line)
                if m:
                    name = m.group(1).lower()
                    sec = next((v for k, v in RTI_SECTIONS.items() if k in name), None)
                    continue
                m = re.match(r"^(\d{6,10})\s+(.+)$", line)
                if not (m and sec):
                    continue
                code, desc = m.group(1), strip_watermark(m.group(2))
                rid = f"qld:rti:{code}"
                if sec == "average_speed":
                    m2 = re.match(r"(.+?),\s*(.+?)\s+(?:(NB|SB|EB|WB)\s+)?-\s+\d+", desc)
                    if not m2:
                        continue
                    road = m2.group(1)
                    places = re.split(r"\s*[-–]\s*", m2.group(2))
                    add(id=rid, state="QLD", type="average_speed", src="qld_rti_pdf", label=desc, road=road,
                        places=places, kind="p2p", dir=DIRS.get((m2.group(3) or "").lower()))
                elif sec == "red_light_speed":
                    m2 = re.match(r"(.+?),\s*(.+?),?\s+at i/s with\s+(.+?)(?:\s+[–-]\s+.*)?$", desc)
                    if m2:
                        add(id=rid, state="QLD", type=sec, src="qld_rti_pdf", label=desc, road=m2.group(1),
                            places=[m2.group(2)], cross=re.split(r"\s*/\s*", m2.group(3)), kind="intersection")
                elif sec == "tunnel_speed":
                    key = next((v for k, v in TUNNELS.items() if desc.lower().startswith(k)), None)
                    if key and key not in tunnels:
                        tunnels[key] = 1
                        add(id=f"qld:tunnel:{norm_road(key).replace(' ', '-')}", state="QLD", type=sec,
                            src="qld_rti_pdf", label=key, road=key, places=[], kind="tunnel")
                else:
                    status = "parked" if re.search(r"decom+is+ion", desc, re.I) else "active"
                    d0 = re.split(r"\s+-\s+", desc)[0]           # drop ' - METRO ENFORCEMENT BAY'
                    road, places, alt = parse_road_place(d0)
                    # 'Dawson Highway / Gladstone Road, Biloela'
                    roads = [x.strip() for x in road.split("/") if x.strip()]
                    add(id=rid, state="QLD", type=sec, src="qld_rti_pdf", label=d0, road=roads[0],
                        alt_roads=roads[1:] + alt, places=places, kind="road", dir=find_dir(desc),
                        school=sec == "school_trailer", status=status)


# ------------------------------------------------------------------ NSW

def _csv_rows(p):
    return list(csv.reader(io.StringIO(p.read_text(encoding="utf-8-sig", errors="ignore"))))


def nsw_coords_csv(name):
    """Return {(place, road): [[lat, lon], ...]} plus raw rows."""
    p = RAW / f"{name}.csv"
    out = []
    if not p.exists():
        return out
    rows = _csv_rows(p)
    head = [h.strip().lower() for h in rows[0]]
    for r in rows[1:]:
        if not any(r):
            continue
        d = dict(zip(head, r))
        pts = []
        for k in range(1, 5):
            la, lo = d.get(f"lat({k})"), d.get(f"long({k})")
            try:
                if la and lo:
                    pts.append([round(float(la), 6), round(float(lo), 6)])
            except ValueError:
                pass
        out.append({"place": clean(d.get("suburb/town")), "road": clean(d.get("road/s")),
                    "school": (d.get("sz?") or "").strip().upper() == "Y", "pts": pts})
    return out


def _pdf_rows(p):
    import pdfplumber
    rows = []
    with pdfplumber.open(p) as pdf:
        for page in pdf.pages:
            for tb in page.extract_tables():
                for r in tb:
                    cells = [clean(c) for c in r if c is not None and clean(c)]
                    if cells:
                        rows.append(cells)
    return rows


def _nsw_key(place, road):
    road = re.sub(r"\((?:school zone)\)", "", road, flags=re.I)
    return (norm_place(place.split("/")[0]), norm_road(road)[:40])


def nsw_fixed():
    csvrows = nsw_coords_csv("nsw_fixed_csv")
    byk = {_nsw_key(r["place"], r["road"]): r for r in csvrows}
    pdf = RAW / "nsw_fixed_pdf.pdf"
    items = []
    if pdf.exists():
        for cells in _pdf_rows(pdf):
            if cells[0].upper() in ("LOCATION", "SUBURB/TOWN") or len(cells) < 2:
                continue
            place, road = cells[0], cells[1]
            note = cells[2] if len(cells) > 2 else ""
            items.append((place, road, note))
    else:
        items = [(r["place"], r["road"], "") for r in csvrows]
    for i, (place, road, note) in enumerate(items):
        k = _nsw_key(place, road)
        c = byk.get(k) or next((v for kk, v in byk.items() if kk[1] == k[1] and kk[0][:6] == k[0][:6]), None)
        removed = bool(re.search(r"removed|decommission", note, re.I))
        m = re.match(r"(.+?),\s*between\s+(.+?)\s+and\s+(.+?)(?:\s*\(.*\))?$", road, re.I)
        school = "school zone" in (road + note).lower() or bool(c and c["school"])
        base = dict(id=f"nsw:fsc:{i}", state="NSW", type="fixed_speed", src="nsw_fixed_pdf" if pdf.exists() else "nsw_fixed_csv",
                    label=f"{road}, {place}", places=split_places(place), school=school,
                    status="removed" if removed else "active", note=note or None)
        if c and c["pts"]:
            base["pts"] = c["pts"]
        if re.search(r"tunnel|interchange", road, re.I):
            add(**base, road=re.split(r",", road)[0].strip(), kind="tunnel")
        elif m:
            add(**base, road=m.group(1), cross=[m.group(2), m.group(3)], kind="between")
        else:
            add(**base, road=re.sub(r"\(.*?\)", "", road).strip(), kind="road")


def nsw_rlsc():
    csvrows = nsw_coords_csv("nsw_rlsc_csv")
    byk = {_nsw_key(r["place"], r["road"]): r for r in csvrows}
    pdf = RAW / "nsw_rlsc_pdf.pdf"
    items = []
    if pdf.exists():
        for cells in _pdf_rows(pdf):
            if cells[0].upper() in ("SUBURB/TOWN", "LOCATION") or len(cells) < 2:
                continue
            items.append((cells[0], cells[1], cells[2] if len(cells) > 2 else ""))
    else:
        items = [(r["place"], r["road"], "") for r in csvrows]
    for i, (place, road, note) in enumerate(items):
        k = _nsw_key(place, road)
        c = byk.get(k)
        if not c:  # PDF wording sometimes differs; match on the road pair only
            rk = set(norm_road(x) for x in re.split(r"\s+and\s+|/", road))
            c = next((v for v in csvrows if set(norm_road(x) for x in re.split(r"\s+and\s+|/", v["road"])) == rk), None)
        parts = [x.strip() for x in re.split(r"\s+and\s+", re.sub(r"\(.*?\)", "", road)) if x.strip()]
        removed = bool(re.search(r"removed|decommission", note, re.I))
        rec = dict(id=f"nsw:rlsc:{i}", state="NSW", type="red_light_speed",
                   src="nsw_rlsc_pdf" if pdf.exists() else "nsw_rlsc_csv", label=f"{road}, {place}",
                   road=parts[0].split("/")[0].strip() if parts else road,
                   cross=[x.strip() for p in parts[1:] for x in p.split("/")],
                   places=split_places(place), kind="intersection",
                   school="school zone" in (road + note).lower() or bool(c and c["school"]),
                   status="removed" if removed else "active", note=note or None)
        if c and c["pts"]:
            rec["pts"] = c["pts"]
        add(**rec)


def nsw_school():
    """Fixed speed cameras in school zones. NSW lists these in their own PDF.

    Columns: LOCATION | ROAD ('X Road, between A and B') | SCHOOLS NEAR CAMERA / COMMENT.
    A site that is also in the main fixed list only gets the school flag.
    """
    pdf = RAW / "nsw_school_pdf.pdf"
    if not pdf.exists():
        return
    csvrows = nsw_coords_csv("nsw_fixed_csv")
    byk = {_nsw_key(r["place"], r["road"]): r for r in csvrows}
    # fixed list labels are 'road, place'
    fixed = {_nsw_key(r["label"].rsplit(",", 1)[-1].strip(), r["label"].rsplit(",", 1)[0]): r
             for r in records if r["state"] == "NSW" and r["type"] == "fixed_speed"}
    for i, cells in enumerate(_pdf_rows(pdf)):
        if cells[0].upper() == "LOCATION" or len(cells) < 2:
            continue
        place, road = cells[0], cells[1]
        note = cells[2] if len(cells) > 2 else ""
        removed = bool(re.search(r"removed|decommission", note, re.I))
        k = _nsw_key(place, road)
        old = fixed.get(k)
        if old:  # already listed as a fixed camera
            old["school"] = True
            continue
        c = byk.get(k) or next((v for kk, v in byk.items() if kk[1] == k[1] and kk[0][:6] == k[0][:6]), None)
        base = dict(id=f"nsw:sz:{i}", state="NSW", type="fixed_speed", src="nsw_school_pdf",
                    label=f"{road}, {place}", places=split_places(place), school=True,
                    status="removed" if removed else "active", note=note or None)
        if c and c["pts"]:
            base["pts"] = c["pts"]
        m = re.match(r"(.+?),\s*between\s+(.+?)\s+and\s+(.+?)$", road, re.I)
        if m:
            add(**base, road=m.group(1), cross=[m.group(2), m.group(3)], kind="between")
        else:
            add(**base, road=road, kind="road")


ROAD_WORD = r"\b(Highway|Motorway|Freeway|Road|Drive|Way|Tunnel|Link|Interchange|Connex|M\d+)\b"


def nsw_avg():
    """Average speed (point-to-point) sections. NSW lists them in one PDF table.

    Columns: number | road | section ('Between A and B', 'A to B', or one town) | length km | start date.
    Rows marked 'Planning stage' are not enforced yet and are skipped.
    """
    pdf = RAW / "nsw_avg_pdf.pdf"
    if not pdf.exists():
        return
    for cells in _pdf_rows(pdf):
        if len(cells) < 3 or not re.match(r"^\d+$", cells[0]):  # header and planning-stage rows have no number
            continue
        if "planning" in " ".join(cells).lower():
            continue
        num, road_txt, section = cells[0], cells[1], cells[2]
        # 'M1 (Pacific Motorway)', 'Blackwall Drive (formerly Pacific Highway) to Langs Way'
        inner = [re.sub(r"^formerly\s+", "", x, flags=re.I) for x in re.findall(r"\(([^)]*)\)", road_txt)]
        outer = [x.strip(" .") for x in re.split(r"\s+to\s+", re.sub(r"\(.*?\)", " ", road_txt)) if x.strip(" .")]
        names = [clean(x) for x in outer + inner if clean(x)]
        named = [x for x in names if re.search(ROAD_WORD, x, re.I) and not re.match(r"^M\d+$", x)]
        road = named[0] if named else names[0]
        alt = [x for x in names if x != road]
        sec = re.sub(r"^between\s+", "", section.strip(), flags=re.I)
        places = [p for p in re.split(r"\s+(?:and|to)\s+", sec) if p]
        places = [x for p in places for x in split_places(p)]
        tunnel = bool(re.search(r"tunnel|interchange|connex", road_txt, re.I))
        length = float(cells[3]) if len(cells) > 3 and re.match(r"^\d+(\.\d+)?$", cells[3]) else None
        # ends come from town names, not camera sites: shown as approximate
        add(id=f"nsw:avg:{num}", state="NSW", type="average_speed", src="nsw_avg_pdf",
            label=f"{clean(road_txt)}, {section.strip()}", road=road, alt_roads=alt, places=places,
            kind="tunnel" if tunnel else "p2p", length_km=length, approx=True)


def nsw_mobile():
    pdf = RAW / "nsw_mobile_pdf.pdf"
    items = []
    if pdf.exists():
        for cells in _pdf_rows(pdf):
            if cells[0].lower() == "suburb" or len(cells) < 2:
                continue
            items.append((cells[0], cells[1]))
    else:
        p = RAW / "nsw_mobile_csv.csv"
        if p.exists():
            rows = _csv_rows(p)
            items = [(r[0], r[1]) for r in rows[1:] if len(r) >= 2]
    for i, (place, roads) in enumerate(items):
        # 'Princes Highway, Vesper Street' = two roads in the same suburbs
        for j, road in enumerate([x.strip() for x in roads.split(",") if x.strip()]):
            add(id=f"nsw:msc:{i}:{j}", state="NSW", type="mobile_speed",
                src="nsw_mobile_pdf" if pdf.exists() else "nsw_mobile_csv",
                label=f"{road}, {place}", road=road, places=split_places(place), kind="road")


# ------------------------------------------------------------------ Victoria

def _xlsx_rows(p):
    import openpyxl
    wb = openpyxl.load_workbook(p, read_only=True, data_only=True)
    for ws in wb.worksheets:
        for r in ws.iter_rows(values_only=True):
            yield [clean(c) if c is not None else "" for c in r]


def _xlsx_table(p, want):
    """Yield dicts from the first row whose cells include all `want` headers."""
    head = None
    for r in _xlsx_rows(p):
        low = [c.lower() for c in r]
        if head is None:
            if all(any(w in c for c in low) for w in want):
                head = low
            continue
        if any(r):
            yield dict(zip(head, r))


def pick(d, word):
    return next((v for k, v in d.items() if word in k), "") or ""


def vic_mobile():
    p = RAW / "vic_mobile_xlsx.xlsx"
    if not p.exists():
        return
    for i, d in enumerate(_xlsx_table(p, ["location", "suburb"])):
        road = pick(d, "location")
        place = pick(d, "suburb")
        if not road or len(road) > 70 or re.match(r"^[A-Z]\s*-\s", road) or road.lower().startswith("reason") or road.lower() in ("road", "location"):
            continue
        add(id=f"vic:msc:{i}", state="VIC", type="mobile_speed", src="vic_mobile_xlsx",
            label=f"{road}, {place.title()}", road=road, places=split_places(place), kind="road",
            note=pick(d, "reason"))


def vic_dds():
    p = RAW / "vic_dds_xlsx.xlsx"
    if not p.exists():
        return
    for i, d in enumerate(_xlsx_table(p, ["road", "suburb"])):
        road, place = pick(d, "road"), pick(d, "suburb")
        if not road or len(road) > 70 or re.match(r"^[A-Z]\s*-\s", road) or road.lower().startswith("reason") or road.lower() in ("road", "location"):
            continue
        add(id=f"vic:dds:{i}", state="VIC", type="phone_seatbelt_road", src="vic_dds_xlsx",
            label=f"{road}, {place.title()}", road=road, places=split_places(place), kind="road")


VIC_DIR = r"(?:North|South|East|West)bound|(?:Geelong|Melbourne) Bound"


def vic_fixed_row(loc, place_col):
    """Interpret one line of the Victorian fixed camera list."""
    t = loc.strip()
    if t.lower().startswith("intersection-"):
        t = t.replace("-", " ")
    p2p = bool(re.search(r"point-to-point", t, re.I))
    t = re.sub(r"\s*-\s*Point-to-point\s*$", "", t, flags=re.I)
    t = re.sub(r"\binterse\w*\s+(?:of|fo|with)?", "intersection of ", t, flags=re.I)
    m = re.search(r"intersection of (.+?) and (.+?)(?:\s+(?:" + VIC_DIR + r"))?(?:,|$|\s+(?=[A-Z][a-z]+$))", t, re.I)
    dirn = find_dir(t)
    parts = [x.strip() for x in t.split(",") if x.strip()]
    # place = last part that isn't a direction or a distance note
    plain = [x for x in parts[1:] if not re.search(r"\d|approx|bound\b|" + VIC_DIR, x, re.I)]
    place = plain[-1] if plain else (place_col or (parts[-1] if len(parts) > 1 else ""))
    if m:
        return dict(kind="intersection", road=m.group(1).strip(), cross=[m.group(2).strip()], places=[place or place_col],
                    type="red_light_speed", dir=dirn)
    road = parts[0]
    rest = " ".join(x for x in parts[1:] if x != place)
    m2 = re.match(r"(.+?) and (.+?) Bridge\b", road)
    if m2:
        road, cross = m2.group(1), m2.group(2)
    else:
        cross = None
        txt = re.sub(VIC_DIR, " ", rest, flags=re.I)
        txt = re.sub(r"\b(North|South) Side Gantry|Off Ramp|approximately|\bat\b", " ", txt, flags=re.I)
        mt = re.search(r"([A-Z][\w' -]*?Tunnel)", rest)
        if mt:
            return dict(kind="tunnel", road=mt.group(1).strip(), cross=[], places=[place], type="tunnel_speed", dir=dirn)
        mb = re.search(r"([A-Z][\w' -]+?)\s+Bridge\b", txt)
        mo = re.search(r"\d+\s*m(?:etres)?\s+(?:north|south|east|west|prior to|after)\s+(?:of\s+)?([A-Z][\w' -]+)", txt, re.I) or \
            re.search(r"\bof\s+([A-Z][\w' -]+)", txt)
        if mb:
            cross = mb.group(1)
        elif mo:
            cross = mo.group(1)
        else:
            cand = re.sub(r"\s+", " ", txt).strip()
            if cand and re.search(r"\b(Road|Street|Drive|Highway|Freeway|Avenue|Parade)\b", cand):
                cross = cand
    road = re.sub(r"\s+(?:" + VIC_DIR + r")\s*$", "", road, flags=re.I).strip()
    road = road.replace("Peninsula Link Freeway", "Peninsula Link")
    if cross:
        cross = re.sub(r"\s+", " ", cross).strip()
        return dict(kind="intersection", road=road, cross=[cross], places=[place], type="fixed_speed", dir=dirn, p2p=p2p)
    return dict(kind="road", road=road, cross=[], places=[place], type="fixed_speed", dir=dirn, p2p=p2p)


def vic_fixed():
    p = RAW / "vic_fixed_xlsx.xlsx"
    if not p.exists():
        return
    seen = set()
    for i, d in enumerate(_xlsx_table(p, ["suburb", "location"])):
        loc, place = (d.get("location") or "").strip(), (d.get("suburb") or "").strip()
        if not loc:
            continue
        r = vic_fixed_row(loc, place)
        key = (r["kind"], norm_road(r["road"]), tuple(sorted(norm_road(c) for c in r["cross"])), r.get("dir"), norm_place(r["places"][0]))
        if key in seen:  # point-to-point duplicates and both-street listings of one intersection
            continue
        seen.add(key)
        note = "Intersection camera (red light, often speed too)" if r["type"] == "red_light_speed" else None
        add(id=f"vic:fixed:{i}", state="VIC", type=r["type"], src="vic_fixed_xlsx", label=loc, road=r["road"],
            cross=r["cross"], places=r["places"], kind=r["kind"], dir=r.get("dir"), note=note)


PARSERS = [qld_fixed_html, qld_mobile_csv, qld_trailer_csv, qld_rti_pdf,
           nsw_fixed, nsw_school, nsw_rlsc, nsw_avg, nsw_mobile, vic_mobile, vic_dds, vic_fixed]


def main():
    records.clear()
    counts = {}
    for f in PARSERS:
        n0 = len(records)
        try:
            f()
        except Exception as e:
            print(f"[FAIL] {f.__name__}: {e}")
            import traceback
            traceback.print_exc()
        counts[f.__name__] = len(records) - n0
        print(f"{f.__name__:16s} {counts[f.__name__]:>6d} records")
    # The 2025 RTI register supersedes the 2019 open-data list where both exist.
    srcs = {r["src"] for r in records}
    if "qld_rti_pdf" in srcs:
        rti_mobile = {(norm_road(r["road"]), tuple(map(norm_place, r["places"])))
                      for r in records if r["src"] == "qld_rti_pdf" and r["type"] == "mobile_speed"}
        if len(rti_mobile) > 1000:
            before = len(records)
            records[:] = [r for r in records if r["src"] != "qld_mobile_csv"]
            print(f"QLD: using RTI register; dropped {before - len(records)} older open-data mobile rows")
    write_json(BUILD / "records.json", records)
    print(f"total {len(records)} records -> {BUILD / 'records.json'}")
    return records


if __name__ == "__main__":
    main()
