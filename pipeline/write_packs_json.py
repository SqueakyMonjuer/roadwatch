"""Describe the uploaded release assets for the app (pipeline/packs.json)."""
import datetime as dt
import hashlib
import json
import os
import sys
from pathlib import Path

from common import BUILD, ROOT, STATES

repo = os.environ["GITHUB_REPOSITORY"]
tag = sys.argv[1]
packs = BUILD / "packs"
out = {"tag": tag, "repo": repo, "built": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
       "base": f"https://github.com/{repo}/releases/download/{tag}/", "states": {}}
for st in STATES:
    files = {}
    for kind, name in (("tiles", f"tiles-{st}.pmtiles"), ("graph", f"graph-{st}.bin"),
                       ("places", f"places-{st}.json")):
        p = packs / name
        if not p.exists():
            continue
        h = hashlib.sha256()
        with open(p, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 22), b""):
                h.update(chunk)
        files[kind] = {"file": name, "bytes": p.stat().st_size, "sha256": h.hexdigest()}
    if files:
        out["states"][st] = files
(ROOT / "pipeline" / "packs.json").write_text(json.dumps(out, indent=1))
print(json.dumps(out, indent=1))
