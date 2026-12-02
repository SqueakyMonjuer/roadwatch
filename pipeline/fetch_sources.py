"""Download every official camera source into build/raw.

Each source finds its newest file at run time (CKAN API or by scanning the
publishing page for the newest link), so new monthly files are picked up
without code changes. A source that fails is logged and skipped; the merge step
then reuses that source's last good records.
"""
import datetime as dt
import re
import sys
import traceback
from urllib.parse import urljoin

from common import RAW, ROOT, get, read_json, sha, write_json

# Files you download yourself in a browser go here (any file name that matches).
MANUAL = ROOT / "manual"
MANUAL_PATTERNS = {
    "nsw_fixed_pdf": r"crs_fixed_speed_cameras(?!.*school).*\.pdf$",
    "nsw_school_pdf": r"school.?zones?.*\.pdf$",
    "nsw_avg_pdf": r"crs_average_speed.*\.pdf$",
    "nsw_rlsc_pdf": r"crs_red_light_speed_cameras.*\.pdf$",
    "nsw_mobile_pdf": r"crs_mobile_speed_cameras.*\.pdf$",
    "qld_rti_pdf": r"rti.*\.pdf$",
    "qld_fixed_html": r"qld.*location.*\.html?$",
    "vic_mobile_xlsx": r"Mobile-Camera-Locations.*\.xlsx?$",
    "vic_dds_xlsx": r"DDS_camera_locations.*\.xlsx?$",
}


def manual_file(sid):
    """Newest file in manual/ for this source, or None."""
    pat = MANUAL_PATTERNS.get(sid)
    if not pat or not MANUAL.exists():
        return None
    hits = [p for p in MANUAL.iterdir() if re.search(pat, p.name, re.I)]
    return max(hits, key=lambda p: (p.stat().st_mtime, p.name)) if hits else None

QLD_CKAN = "https://www.data.qld.gov.au/api/3/action/package_show?id={}"
NSW_CKAN = "https://opendata.transport.nsw.gov.au/data/api/3/action/package_show?id={}"
VIC_CKAN = "https://discover.data.vic.gov.au/api/3/action/package_show?id={}"


def ckan(url_tpl, pkg):
    return get(url_tpl.format(pkg)).json()["result"]


def ckan_resource(url_tpl, pkg, match, newest=True):
    """Pick a resource from a CKAN package whose name or url matches the regex."""
    res = ckan(url_tpl, pkg)["resources"]
    hits = [r for r in res if re.search(match, (r.get("name") or "") + " " + r["url"], re.I)]
    if not hits:
        raise RuntimeError(f"no resource matching {match} in {pkg}")
    if newest:
        hits.sort(key=lambda r: r.get("last_modified") or r.get("created") or "", reverse=True)
    return hits[0]["url"]


def page_link(page, pattern):
    """Return the newest link on a web page matching pattern (by path date if present)."""
    html = get(page).text
    links = set(re.findall(r'href="([^"]+)"', html)) | set(re.findall(r'"(/sites/default/files/[^"]+)"', html))
    hits = [urljoin(page, l) for l in links if re.search(pattern, l, re.I)]
    if not hits:
        raise RuntimeError(f"no link matching {pattern} on {page}")

    def key(u):
        m = re.search(r"/(20\d\d)[-/](\d\d)/", u) or re.search(r"/(20\d\d)/", u)
        y = m.group(0) if m else ""
        n = re.findall(r"_(\d+)\.pdf", u)
        return (y, int(n[0]) if n else 0, u)

    return sorted(hits, key=key)[-1]


# id, state, file extension, function returning the URL
SOURCES = [
    # ---------------- Queensland
    ("qld_fixed_html", "QLD", "html",
     lambda: "https://www.qld.gov.au/transport/safety/fines/speed/location"),
    ("qld_mobile_csv", "QLD", "csv",
     lambda: ckan_resource(QLD_CKAN, "active-mobile-speed-camera-sites", r"Active mobile|MSCamera")),
    ("qld_trailer_csv", "QLD", "csv",
     lambda: ckan_resource(QLD_CKAN, "active-mobile-speed-camera-sites", r"Trailer|RSCT")),
    # RTI release (2025) with the full current site register. Override with RW_QLD_RTI_URL
    # when TMR publishes a newer release.
    ("qld_rti_pdf", "QLD", "pdf",
     lambda: __import__("os").environ.get(
         "RW_QLD_RTI_URL",
         "https://www.tmr.qld.gov.au/_/media/aboutus/rti/disclog/2025/rti-5795---released.pdf")),
    # ---------------- New South Wales
    ("nsw_fixed_csv", "NSW", "csv",
     lambda: ckan_resource(NSW_CKAN, "nsw-speed-cameras", r"Fixed Speed Cameras|fixed-speed")),
    ("nsw_rlsc_csv", "NSW", "csv",
     lambda: ckan_resource(NSW_CKAN, "nsw-speed-cameras", r"Red Light|red-light")),
    ("nsw_mobile_csv", "NSW", "csv",
     lambda: ckan_resource(NSW_CKAN, "nsw-speed-cameras", r"Mobile|mobile-speed")),
    ("nsw_fixed_pdf", "NSW", "pdf",
     lambda: page_link("https://www.transport.nsw.gov.au/roadsafety/topics-tips/speeding/enforcement-cameras",
                       r"crs_fixed_speed_cameras(?![^/]*school)[^/]*\.pdf$")),
    ("nsw_school_pdf", "NSW", "pdf",
     lambda: page_link("https://www.transport.nsw.gov.au/roadsafety/topics-tips/speeding/enforcement-cameras",
                       r"school[^/]*zone[^/]*\.pdf$")),
    ("nsw_avg_pdf", "NSW", "pdf",
     lambda: page_link("https://www.transport.nsw.gov.au/roadsafety/topics-tips/speeding/enforcement-cameras",
                       r"crs_average_speed[^/]*\.pdf$")),
    ("nsw_rlsc_pdf", "NSW", "pdf",
     lambda: page_link("https://www.transport.nsw.gov.au/roadsafety/topics-tips/speeding/enforcement-cameras",
                       r"crs_red_light_speed_cameras[^/]*\.pdf$")),
    ("nsw_mobile_pdf", "NSW", "pdf",
     lambda: page_link("https://www.transport.nsw.gov.au/news-and-events/reports-and-publications/mobile-speed-cameras",
                       r"crs_mobile_speed_cameras[^/]*\.pdf$")),
    # ---------------- Victoria
    ("vic_mobile_xlsx", "VIC", "xlsx",
     lambda: _first(lambda: page_link("https://www.vic.gov.au/approved-mobile-camera-locations",
                                      r"Mobile-Camera-Locations[^/]*\.xlsx?$"),
                    lambda: ckan_resource(VIC_CKAN, "road-safety-camera-network-mobile-camera-locations", r"\.xlsx?"))),
    ("vic_dds_xlsx", "VIC", "xlsx",
     lambda: _first(lambda: page_link("https://www.vic.gov.au/mobile-phone-and-seatbelt-detection-camera-locations",
                                      r"DDS_camera_locations[^/]*\.xlsx?$"),
                    lambda: ckan_resource(VIC_CKAN, "mobile-phone-and-seatbelt-detection-camera-locations", r"\.xlsx?"))),
    ("vic_fixed_xlsx", "VIC", "xlsx",
     lambda: ckan_resource(VIC_CKAN, "road-safety-camera-network-fixed-camera-locations", r"\.xlsx?$")),
]


def _first(*fns):
    err = None
    for f in fns:
        try:
            return f()
        except Exception as e:  # try the next way of finding the file
            err = e
    raise err


def main(only=None):
    RAW.mkdir(parents=True, exist_ok=True)
    meta_path = RAW / "sources.json"
    meta = read_json(meta_path, {})
    ok = 0
    for sid, state, ext, find in SOURCES:
        if only and sid not in only:
            continue
        try:
            url = find()
            r = get(url)
            data = r.content
            if ext == "pdf" and not data.startswith(b"%PDF"):
                raise RuntimeError("not a PDF (blocked or moved?)")
            (RAW / f"{sid}.{ext}").write_bytes(data)
            meta[sid] = {
                "state": state, "url": url, "sha": sha(data), "bytes": len(data),
                "fetched": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
                "last_modified": r.headers.get("Last-Modified"), "ok": True,
            }
            ok += 1
            print(f"[ok]   {sid:16s} {len(data):>9,d} B  {url}")
        except Exception as e:
            mf = manual_file(sid)
            if mf:
                data = mf.read_bytes()
                (RAW / f"{sid}.{ext}").write_bytes(data)
                meta[sid] = {"state": state, "url": f"manual/{mf.name}", "sha": sha(data), "bytes": len(data),
                             "fetched": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
                             "ok": True, "manual": True, "auto_error": str(e)[:200]}
                ok += 1
                print(f"[man]  {sid:16s} {len(data):>9,d} B  manual/{mf.name} (auto download failed: {e})")
                continue
            prev = meta.get(sid, {})
            meta[sid] = {**prev, "state": state, "ok": False, "error": str(e)[:300],
                         "failed": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")}
            print(f"[FAIL] {sid:16s} {e}")
    write_json(meta_path, meta, compact=False)
    print(f"{ok} sources downloaded")
    return meta


if __name__ == "__main__":
    main(sys.argv[1:] or None)
