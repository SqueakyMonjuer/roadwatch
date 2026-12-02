"""Build a compact road graph for offline turn-by-turn routing in the browser.

Output graph-<STATE>.bin, read by app/js/graph.js:
  "RWG2" | u32 header length | header JSON | arrays (4-byte aligned, little endian)
Arrays (name: dtype[length]):
  nodeLat i32[N], nodeLon i32[N]          micro-degrees
  firstOut u32[N+1], edgeTo u32[E]        outgoing edges (CSR)
  edgeSeg u32[E]                          segment index << 1 | reversed
  edgeCost u32[E]                         travel time, deciseconds
  segLen f32[S], segName u32[S], segClass u8[S], segFlags u8[S], segSpeed u8[S]
  segGeomOff u32[S+1], geom i32[2*G]      intermediate points of each segment
  restrSeqOff u32[R+1], restrSeq u32[..]  banned turns as segment sequences (from, via..., to)
  restrVia u32[R], restrKind u8[R]        via node (or 0xFFFFFFFF), 0 = no_*, 1 = only_*
Header also carries the road-name table.
"""
import json
import math
import struct
import sys
from array import array

import numpy as np
import osmium
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

from common import BUILD

CLASSES = ["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential",
           "service", "living_street", "motorway_link", "trunk_link", "primary_link", "secondary_link",
           "tertiary_link", "road", "busway"]
CLS = {c: i for i, c in enumerate(CLASSES)}
DEFAULT_LIMIT = {"motorway": 100, "trunk": 100, "primary": 80, "secondary": 60, "tertiary": 60,
                 "unclassified": 50, "residential": 50, "service": 20, "living_street": 10, "road": 50,
                 "motorway_link": 60, "trunk_link": 60, "primary_link": 50, "secondary_link": 50,
                 "tertiary_link": 50, "busway": 0}
# Typical share of the limit actually driven (traffic, lights, corners).
FACTOR = {"motorway": 0.95, "trunk": 0.9, "primary": 0.8, "secondary": 0.75, "tertiary": 0.72,
          "unclassified": 0.7, "residential": 0.6, "service": 0.5, "living_street": 0.5, "road": 0.6,
          "motorway_link": 0.8, "trunk_link": 0.75, "primary_link": 0.7, "secondary_link": 0.7,
          "tertiary_link": 0.7, "busway": 0.5}
NO_ACCESS = {"no", "private", "agricultural", "forestry", "delivery", "destination_only_never"}
SKIP_SERVICE = {"parking_aisle", "driveway", "drive-through", "emergency_access", "bus"}
F_ROUNDABOUT, F_TUNNEL, F_BRIDGE, F_TOLL, F_UNPAVED = 1, 2, 4, 8, 16


def parse_speed(v):
    if not v:
        return None
    v = v.strip().lower()
    if v in ("au:urban",):
        return 50
    if v in ("au:rural",):
        return 100
    if v.endswith("mph"):
        try:
            return int(float(v[:-3]) * 1.609)
        except ValueError:
            return None
    try:
        return int(float(v.split(";")[0]))
    except ValueError:
        return None


class Ways(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.refs = array("q")
        self.lat = array("d")
        self.lon = array("d")
        self.off = array("q", [0])
        self.info = []   # (class, flags, limit, oneway, name)
        self.names = {"": 0}
        self.wids = array("q")   # OSM way id per kept way
        self.restr = []          # (from way, via node, to way, kind 0=no 1=only)
        self.restr_viaway = []    # (from way, [via ways], to way, kind)

    def way(self, w):
        t = w.tags
        hw = t.get("highway")
        if hw not in CLS or hw == "busway":
            return
        if hw == "service" and (t.get("service") in SKIP_SERVICE or t.get("access") in NO_ACCESS):
            return
        if t.get("access") in NO_ACCESS and t.get("motor_vehicle") not in ("yes", "designated", "permissive"):
            return
        if t.get("motor_vehicle") in ("no", "private") or t.get("motorcar") in ("no", "private"):
            return
        if t.get("area") == "yes":
            return
        nodes = w.nodes
        if len(nodes) < 2:
            return
        try:
            locs = [(n.ref, n.lat, n.lon) for n in nodes]
        except osmium.InvalidLocationError:
            return
        flags = 0
        jn = t.get("junction")
        if jn in ("roundabout", "circular"):
            flags |= F_ROUNDABOUT
        if t.get("tunnel") in ("yes", "building_passage"):
            flags |= F_TUNNEL
        if t.get("bridge") == "yes":
            flags |= F_BRIDGE
        if t.get("toll") == "yes":
            flags |= F_TOLL
        if t.get("surface") in ("unpaved", "gravel", "dirt", "ground", "compacted", "fine_gravel", "sand"):
            flags |= F_UNPAVED
        ow = t.get("oneway")
        if ow in ("yes", "1", "true"):
            oneway = 1
        elif ow in ("-1", "reverse"):
            oneway = -1
        elif ow == "no":
            oneway = 0
        else:
            oneway = 1 if (flags & F_ROUNDABOUT or hw in ("motorway",)) else 0
        limit = parse_speed(t.get("maxspeed")) or 0
        nm = t.get("name") or ""
        ref = (t.get("ref") or "").split(";")[0].strip()
        label = nm if nm else ref
        if nm and ref and hw in ("motorway", "trunk", "primary"):
            label = f"{nm} ({ref})"
        if label not in self.names:
            self.names[label] = len(self.names)
        for ref_id, la, lo in locs:
            self.refs.append(ref_id)
            self.lat.append(la)
            self.lon.append(lo)
        self.off.append(len(self.refs))
        self.info.append((CLS[hw], flags, limit, oneway, self.names[label]))
        self.wids.append(w.id)

    def relation(self, r):
        t = r.tags
        if t.get("type") not in ("restriction", "restriction:motorcar"):
            return
        val = t.get("restriction:motorcar") or t.get("restriction")
        if not val or "motorcar" in (t.get("except") or "") or "motor_vehicle" in (t.get("except") or ""):
            return
        kind = 1 if val.startswith("only_") else 0 if val.startswith("no_") else None
        if kind is None:
            return
        frm = [m.ref for m in r.members if m.role == "from" and m.type == "w"]
        to = [m.ref for m in r.members if m.role == "to" and m.type == "w"]
        via = [m for m in r.members if m.role == "via"]
        if len(frm) != 1 or len(to) != 1 or not via:
            return
        if via[0].type == "n" and len(via) == 1:
            self.restr.append((frm[0], via[0].ref, to[0], kind))
        elif all(m.type == "w" for m in via):
            self.restr_viaway.append((frm[0], [m.ref for m in via], to[0], kind))


def hav_np(la1, lo1, la2, lo2):
    p1, p2 = np.radians(la1), np.radians(la2)
    dp = p2 - p1
    dl = np.radians(lo2 - lo1)
    a = np.sin(dp / 2) ** 2 + np.cos(p1) * np.cos(p2) * np.sin(dl / 2) ** 2
    return 2 * 6371008.8 * np.arcsin(np.minimum(1, np.sqrt(a)))


def build(state, pbf, out=None, min_component=60):
    h = Ways()
    h.apply_file(pbf, locations=True, idx="flex_mem")
    refs = np.frombuffer(h.refs, dtype=np.int64)
    lat = np.frombuffer(h.lat, dtype=np.float64)
    lon = np.frombuffer(h.lon, dtype=np.float64)
    off = np.frombuffer(h.off, dtype=np.int64)
    nways = len(h.info)
    print(f"{state}: {nways:,} drivable ways, {len(refs):,} node refs")

    # graph nodes = way ends + nodes shared by 2+ ways (or repeated within one way)
    uniq, inv, counts = np.unique(refs, return_inverse=True, return_counts=True)
    is_node = counts[inv] >= 2
    is_node[off[:-1]] = True
    is_node[off[1:] - 1] = True
    node_refs = np.unique(refs[is_node])
    node_id_of_ref = np.full(len(uniq), -1, dtype=np.int64)
    node_id_of_ref[np.searchsorted(uniq, node_refs)] = np.arange(len(node_refs))
    gid = node_id_of_ref[inv]          # graph node id per ref position (-1 if not a node)
    N = len(node_refs)
    nlat = np.zeros(N)
    nlon = np.zeros(N)
    nlat[gid[is_node]] = lat[is_node]
    nlon[gid[is_node]] = lon[is_node]

    seg_len = hav_np(lat[:-1], lon[:-1], lat[1:], lon[1:])   # per consecutive ref pair (crosses ways at boundaries)

    S_u, S_v, S_len, S_cls, S_flag, S_lim, S_name, S_ow, S_way = [], [], [], [], [], [], [], [], []
    geom_off = [0]
    geom = array("i")
    node_pos = np.nonzero(is_node)[0]
    for w in range(nways):
        a, b = int(off[w]), int(off[w + 1])
        cls, flags, limit, oneway, name = h.info[w]
        pos = node_pos[np.searchsorted(node_pos, a): np.searchsorted(node_pos, b)]
        for s, e in zip(pos[:-1], pos[1:]):
            s, e = int(s), int(e)
            u, v = int(gid[s]), int(gid[e])
            if u == v and e - s < 2:
                continue
            L = float(seg_len[s:e].sum())
            S_way.append(w)
            S_u.append(u); S_v.append(v); S_len.append(L); S_cls.append(cls); S_flag.append(flags)
            S_lim.append(limit); S_name.append(name); S_ow.append(oneway)
            for k in range(s + 1, e):
                geom.append(int(round(lat[k] * 1e6)))
                geom.append(int(round(lon[k] * 1e6)))
            geom_off.append(len(geom) // 2)
    S = len(S_u)
    S_u = np.array(S_u, dtype=np.int64); S_v = np.array(S_v, dtype=np.int64)
    S_ow = np.array(S_ow, dtype=np.int8)

    # keep connected components big enough to be real road networks
    m = coo_matrix((np.ones(S), (S_u, S_v)), shape=(N, N))
    ncomp, labels = connected_components(m, directed=False)
    sizes = np.bincount(labels)
    keep_node = sizes[labels] >= min_component
    keep_seg = keep_node[S_u] & keep_node[S_v]
    print(f"{state}: {N:,} nodes, {S:,} segments, {ncomp:,} components; keeping {keep_node.sum():,} nodes")

    new_id = np.full(N, -1, dtype=np.int64)
    new_id[keep_node] = np.arange(int(keep_node.sum()))
    seg_keep_idx = np.nonzero(keep_seg)[0]
    seg_new = np.full(S, -1, dtype=np.int64)
    seg_new[seg_keep_idx] = np.arange(len(seg_keep_idx))

    # rebuild geometry offsets for kept segments
    geom_np = np.frombuffer(geom, dtype=np.int32)
    goff = np.array(geom_off, dtype=np.int64)
    new_geom_parts, new_goff = [], [0]
    for si in seg_keep_idx:
        part = geom_np[goff[si] * 2: goff[si + 1] * 2]
        new_geom_parts.append(part)
        new_goff.append(new_goff[-1] + len(part) // 2)
    geom_out = np.concatenate(new_geom_parts).astype(np.int32) if new_geom_parts else np.zeros(0, np.int32)

    lens = np.array(S_len)[seg_keep_idx].astype(np.float32)
    cls = np.array(S_cls, dtype=np.uint8)[seg_keep_idx]
    fl = np.array(S_flag, dtype=np.uint8)[seg_keep_idx]
    lim = np.array(S_lim, dtype=np.int64)[seg_keep_idx]
    lim_eff = np.array([l if l > 0 else DEFAULT_LIMIT[CLASSES[c]] for l, c in zip(lim, cls)], dtype=np.float64)
    factor = np.array([FACTOR[CLASSES[c]] for c in cls])
    speed_ms = np.maximum(lim_eff * factor, 5) / 3.6
    penalty = np.where(fl & F_UNPAVED, 1.6, 1.0)
    cost = np.maximum(1, np.round(lens / speed_ms * 10 * penalty)).astype(np.uint32)
    names = np.array(S_name, dtype=np.uint32)[seg_keep_idx]
    u = new_id[S_u[seg_keep_idx]]
    v = new_id[S_v[seg_keep_idx]]
    ow = S_ow[seg_keep_idx]
    sidx = np.arange(len(seg_keep_idx), dtype=np.uint32)

    fwd = ow >= 0
    bwd = ow <= 0
    e_from = np.concatenate([u[fwd], v[bwd]])
    e_to = np.concatenate([v[fwd], u[bwd]])
    e_seg = np.concatenate([(sidx[fwd] << 1), (sidx[bwd] << 1) | 1]).astype(np.uint32)
    e_cost = np.concatenate([cost[fwd], cost[bwd]])
    order = np.argsort(e_from, kind="stable")
    e_from, e_to, e_seg, e_cost = e_from[order], e_to[order], e_seg[order], e_cost[order]
    Nk = int(keep_node.sum())
    first = np.zeros(Nk + 1, dtype=np.uint32)
    np.add.at(first, e_from + 1, 1)
    first = np.cumsum(first).astype(np.uint32)

    # ---- turn restrictions as segment sequences: from, [via segments...], to
    # restrVia is the via node for simple restrictions, 0xFFFFFFFF for via-way ones.
    wid = np.frombuffer(h.wids, dtype=np.int64)
    way_of_seg = np.array(S_way, dtype=np.int64)[seg_keep_idx]
    osm_way_of_seg = wid[way_of_seg]
    segs_of_way = {}
    for k, ow_id in enumerate(osm_way_of_seg.tolist()):
        segs_of_way.setdefault(ow_id, []).append(k)
    ul, vl = u.tolist(), v.tolist()
    ends = lambda k: (ul[k], vl[k])

    def graph_node(ref):
        i = np.searchsorted(uniq, ref)
        if i >= len(uniq) or uniq[i] != ref:
            return -1
        g_old = node_id_of_ref[i]
        return int(new_id[g_old]) if g_old >= 0 and keep_node[g_old] else -1

    seq_off, seq, R_via, R_kind = [0], [], [], []

    def add_seq(segs, via, kind):
        seq.extend(segs); seq_off.append(len(seq)); R_via.append(via); R_kind.append(kind)

    for fw, vref, tw, kind in h.restr:
        via = graph_node(vref)
        if via < 0:
            continue
        for fs in [k for k in segs_of_way.get(fw, []) if via in ends(k)]:
            for ts in [k for k in segs_of_way.get(tw, []) if via in ends(k)]:
                add_seq([fs, ts], via, kind)
    n_vw = 0
    for fw, vws, tw, kind in h.restr_viaway:
        vsegs = [k for vw in vws for k in segs_of_way.get(vw, [])]
        fsegs, tsegs = segs_of_way.get(fw, []), segs_of_way.get(tw, [])
        if not (vsegs and fsegs and tsegs):
            continue
        vnodes = {n for k in vsegs for n in ends(k)}
        done = False
        for fs in fsegs:
            for a in set(ends(fs)) & vnodes:
                # walk the via segments from node a until a to-way segment touches the current node
                path, node, used = [], a, set()
                while not done:
                    hit = [ts for ts in tsegs if node in ends(ts) and node != a or (node in ends(ts) and path)]
                    if hit and path:
                        add_seq([fs] + path + [hit[0]], 0xFFFFFFFF, kind)
                        n_vw += 1
                        done = True
                        break
                    nxt = [k for k in vsegs if k not in used and node in ends(k)]
                    if not nxt:
                        break
                    k = nxt[0]
                    used.add(k)
                    path.append(k)
                    node = vl[k] if ul[k] == node else ul[k]
                if done:
                    break
            if done:
                break
    print(f"{state}: {len(R_kind):,} turn restrictions ({len(h.restr):,} via-node, "
          f"{n_vw}/{len(h.restr_viaway)} via-road relations used)")

    name_list = [None] * len(h.names)
    for k, i in h.names.items():
        name_list[i] = k
    arrays = [
        ("nodeLat", np.round(nlat[keep_node] * 1e6).astype(np.int32)),
        ("nodeLon", np.round(nlon[keep_node] * 1e6).astype(np.int32)),
        ("firstOut", first),
        ("edgeTo", e_to.astype(np.uint32)),
        ("edgeSeg", e_seg),
        ("edgeCost", e_cost.astype(np.uint32)),
        ("segLen", lens),
        ("segName", names),
        ("segClass", cls),
        ("segFlags", fl),
        ("segSpeed", np.minimum(lim, 255).astype(np.uint8)),
        ("segGeomOff", np.array(new_goff, dtype=np.uint32)),
        ("geom", geom_out),
        ("restrSeqOff", np.array(seq_off, dtype=np.uint32)),
        ("restrSeq", np.array(seq, dtype=np.uint32)),
        ("restrVia", np.array(R_via, dtype=np.uint32)),
        ("restrKind", np.array(R_kind, dtype=np.uint8)),
    ]
    header = {"format": "RWG2", "state": state, "nodes": Nk, "edges": int(len(e_to)), "segments": int(len(sidx)),
              "classes": CLASSES, "flags": {"roundabout": 1, "tunnel": 2, "bridge": 4, "toll": 8, "unpaved": 16},
              "bbox": [float(nlon[keep_node].min()), float(nlat[keep_node].min()),
                       float(nlon[keep_node].max()), float(nlat[keep_node].max())],
              "names": name_list, "arrays": []}
    offset = 0
    blobs = []
    for nm, arr in arrays:
        b = arr.tobytes()
        pad = (-len(b)) % 4
        header["arrays"].append({"name": nm, "dtype": str(arr.dtype), "offset": offset, "length": int(arr.size)})
        blobs.append(b + b"\0" * pad)
        offset += len(b) + pad
    hj = json.dumps(header, separators=(",", ":"), ensure_ascii=False).encode()
    hj += b" " * ((-(len(hj) + 8)) % 4)
    out = out or (BUILD / "packs" / f"graph-{state}.bin")
    out.parent.mkdir(parents=True, exist_ok=True)
    with open(out, "wb") as f:
        f.write(b"RWG2")
        f.write(struct.pack("<I", len(hj)))
        f.write(hj)
        for b in blobs:
            f.write(b)
    print(f"{state}: graph {Nk:,} nodes, {len(e_to):,} edges, {len(name_list):,} names -> {out} "
          f"({out.stat().st_size / 1e6:.1f} MB)")
    return out


if __name__ == "__main__":
    build(sys.argv[1], sys.argv[2], *( [__import__('pathlib').Path(sys.argv[3])] if len(sys.argv) > 3 else []))
