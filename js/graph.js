// Offline road graph (RWG1/RWG2 format, built by pipeline/build_graph.py) and A* routing.
// Routing is edge-based (the search knows which road you arrived on), so banned turns
// from OpenStreetMap are obeyed and turning across traffic costs a little time.
// Runs inside router-worker.js, and in Node for tests.

import { angleDiff, bearing, dist, pointSeg, turnAngle } from "./geo.js";

const DT = { int32: Int32Array, uint32: Uint32Array, float32: Float32Array, uint8: Uint8Array };
const F_ROUNDABOUT = 1;
const MAX_SPEED = 31; // m/s, keeps the A* estimate a lower bound (about 112 km/h)

export class Graph {
  constructor(buf) {
    const dv = new DataView(buf);
    const magic = String.fromCharCode(...new Uint8Array(buf, 0, 4));
    if (magic !== "RWG1" && magic !== "RWG2") throw new Error("not a RoadWatch graph");
    const hlen = dv.getUint32(4, true);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hlen)));
    this.h = header;
    const base = 8 + hlen;
    for (const a of header.arrays) {
      const T = DT[a.dtype];
      this[a.name] = new T(buf, base + a.offset, a.length);
    }
    this.names = header.names;
    this.N = header.nodes;
    this.S = header.segments;
    this.buildReverse();
    this.buildGrid();
    this.buildTurns();
    const E = this.edgeTo.length;
    this.g = new Float64Array(E).fill(Infinity);
    this.prevE = new Int32Array(E).fill(-1);
    this.closed = new Uint8Array(E);
    this.touched = [];
  }

  // Bearings at both ends of every edge, road count per node, and the restriction index.
  buildTurns() {
    const E = this.edgeTo.length;
    this.outB = new Uint16Array(E); // bearing leaving the edge's start
    this.inB = new Uint16Array(E);  // bearing arriving at the edge's end
    this.deg = new Uint8Array(this.N);
    const bear = (la1, lo1, la2, lo2) => Math.round(bearing(la1 / 1e6, lo1 / 1e6, la2 / 1e6, lo2 / 1e6)) % 360;
    for (let s = 0; s < this.S; s++) {
      const [u, v] = this.segEnds(s);
      if (this.deg[u] < 255) this.deg[u]++;
      if (this.deg[v] < 255) this.deg[v]++;
      const g0 = this.segGeomOff[s], g1 = this.segGeomOff[s + 1];
      const aLa = this.nodeLat[u], aLo = this.nodeLon[u], bLa = this.nodeLat[v], bLo = this.nodeLon[v];
      const n1La = g1 > g0 ? this.geom[2 * g0] : bLa, n1Lo = g1 > g0 ? this.geom[2 * g0 + 1] : bLo;
      const p1La = g1 > g0 ? this.geom[2 * (g1 - 1)] : aLa, p1Lo = g1 > g0 ? this.geom[2 * (g1 - 1) + 1] : aLo;
      const startB = bear(aLa, aLo, n1La, n1Lo), endB = bear(p1La, p1Lo, bLa, bLo);
      const f = this.segFwd[s], b = this.segBwd[s];
      if (f >= 0) { this.outB[f] = startB; this.inB[f] = endB; }
      if (b >= 0) { this.outB[b] = (endB + 180) % 360; this.inB[b] = (startB + 180) % 360; }
    }
    // restrictions: 'no' indexed by last segment, 'only' by the segment before last
    this.noByLast = new Map();
    this.onlyByPrev = new Map();
    this.R = this.restrKind ? this.restrKind.length : 0;
    for (let r = 0; r < this.R; r++) {
      const a = this.restrSeqOff[r], b = this.restrSeqOff[r + 1];
      if (b - a < 2) continue;
      const map = this.restrKind[r] === 1 ? this.onlyByPrev : this.noByLast;
      const key = this.restrKind[r] === 1 ? this.restrSeq[b - 2] : this.restrSeq[b - 1];
      let l = map.get(key);
      if (!l) map.set(key, (l = []));
      l.push(r);
    }
  }

  // Does the path that ends with edge e match restriction r up to (not including) its last segment?
  pathMatches(r, e) {
    const a = this.restrSeqOff[r], b = this.restrSeqOff[r + 1];
    const via = this.restrVia[r];
    if (via !== 0xffffffff && this.edgeTo[e] !== via) return false;
    let cur = e;
    for (let k = b - 2; k >= a; k--) {
      if (cur < 0 || (this.edgeSeg[cur] >>> 1) !== this.restrSeq[k]) return false;
      if (k > a) cur = this.prevE[cur];
    }
    return true;
  }

  // Is turning from edge e onto edge f allowed?
  turnAllowed(e, f) {
    const fs = this.edgeSeg[f] >>> 1;
    const no = this.noByLast.get(fs);
    if (no) for (const r of no) if (this.pathMatches(r, e)) return false;
    const only = this.onlyByPrev.get(this.edgeSeg[e] >>> 1);
    if (only) for (const r of only) {
      if (this.pathMatches(r, e) && this.restrSeq[this.restrSeqOff[r + 1] - 1] !== fs) return false;
    }
    return true;
  }

  // Extra deciseconds for the turn from e onto f (Australia drives on the left).
  turnCost(e, f) {
    if ((this.edgeSeg[e] >>> 1) === (this.edgeSeg[f] >>> 1)) return 600; // straight back the way you came
    const n = this.edgeTo[e];
    const ang = ((this.outB[f] - this.inB[e] + 540) % 360) - 180;
    const a = Math.abs(ang);
    if (a > 165) return 300;               // U-turn at a junction
    if (this.deg[n] <= 2 || a < 30) return 0; // bend in the road
    return ang > 0 ? (a > 120 ? 120 : 70) : (a > 120 ? 60 : 25); // right turns cross traffic
  }

  lat(n) { return this.nodeLat[n] / 1e6; }
  lon(n) { return this.nodeLon[n] / 1e6; }

  // edge index -> from node (needed to walk back the path)
  buildReverse() {
    const E = this.edgeTo.length;
    this.edgeFrom = new Uint32Array(E);
    for (let n = 0; n < this.N; n++) {
      for (let e = this.firstOut[n]; e < this.firstOut[n + 1]; e++) this.edgeFrom[e] = n;
    }
    // segment -> its edges (forward, backward), -1 if none
    this.segFwd = new Int32Array(this.S).fill(-1);
    this.segBwd = new Int32Array(this.S).fill(-1);
    for (let e = 0; e < E; e++) {
      const s = this.edgeSeg[e] >>> 1;
      if (this.edgeSeg[e] & 1) this.segBwd[s] = e; else this.segFwd[s] = e;
    }
  }

  // Segment endpoints in geometry order (u -> v of its forward direction).
  segEnds(s) {
    const e = this.segFwd[s] >= 0 ? this.segFwd[s] : this.segBwd[s];
    const a = this.edgeFrom[e], b = this.edgeTo[e];
    return this.segFwd[s] >= 0 ? [a, b] : [b, a];
  }

  // Full polyline of a segment in its forward geometry order: [[lat, lon], ...]
  segCoords(s) {
    const [u, v] = this.segEnds(s);
    const out = [[this.lat(u), this.lon(u)]];
    for (let i = this.segGeomOff[s]; i < this.segGeomOff[s + 1]; i++) {
      out.push([this.geom[2 * i] / 1e6, this.geom[2 * i + 1] / 1e6]);
    }
    out.push([this.lat(v), this.lon(v)]);
    return out;
  }

  buildGrid() {
    // CSR grid of segments, cell 0.005 deg (~500 m)
    const C = (this.cell = 0.005);
    const keys = new Map();
    const tmp = [];
    for (let s = 0; s < this.S; s++) {
      const [u, v] = this.segEnds(s);
      let s0 = Math.min(this.nodeLat[u], this.nodeLat[v]), n0 = Math.max(this.nodeLat[u], this.nodeLat[v]);
      let w0 = Math.min(this.nodeLon[u], this.nodeLon[v]), e0 = Math.max(this.nodeLon[u], this.nodeLon[v]);
      for (let i = this.segGeomOff[s]; i < this.segGeomOff[s + 1]; i++) {
        const la = this.geom[2 * i], lo = this.geom[2 * i + 1];
        if (la < s0) s0 = la; if (la > n0) n0 = la; if (lo < w0) w0 = lo; if (lo > e0) e0 = lo;
      }
      const y0 = Math.floor(s0 / 1e6 / C), y1 = Math.floor(n0 / 1e6 / C);
      const x0 = Math.floor(w0 / 1e6 / C), x1 = Math.floor(e0 / 1e6 / C);
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const k = y * 100000 + x;
        let idx = keys.get(k);
        if (idx === undefined) { idx = tmp.length; keys.set(k, idx); tmp.push([]); }
        tmp[idx].push(s);
      }
    }
    this.gridKeys = keys;
    this.gridCells = tmp.map((a) => Uint32Array.from(a));
  }

  // Nearest road to a point. heading (deg) and speed (m/s) help pick the right carriageway.
  snap(lat, lon, heading = null, speed = 0, maxM = 300) {
    const C = this.cell;
    let best = null;
    for (let ring = 0; ring <= 3 && !best; ring++) {
      const cy = Math.floor(lat / C), cx = Math.floor(lon / C);
      const seen = new Set();
      for (let y = cy - 1 - ring; y <= cy + 1 + ring; y++) for (let x = cx - 1 - ring; x <= cx + 1 + ring; x++) {
        const idx = this.gridKeys.get(y * 100000 + x);
        if (idx === undefined) continue;
        for (const s of this.gridCells[idx]) {
          if (seen.has(s)) continue;
          seen.add(s);
          const pts = this.segCoords(s);
          for (let i = 0; i < pts.length - 1; i++) {
            const r = pointSeg(lat, lon, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
            let score = r.d;
            let dirOk = { fwd: this.segFwd[s] >= 0, bwd: this.segBwd[s] >= 0 };
            if (heading !== null && speed > 2) {
              const b = bearing(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
              const df = dirOk.fwd ? angleDiff(heading, b) : 999;
              const db = dirOk.bwd ? angleDiff(heading, (b + 180) % 360) : 999;
              score += Math.min(df, db) > 60 ? 40 : Math.min(df, db) * 0.3;
            }
            if (!best || score < best.score) best = { s, i, t: r.t, d: r.d, lat: r.lat, lon: r.lon, score, pts };
          }
        }
      }
    }
    if (!best || best.d > maxM) return null;
    // distance along the segment from its start to the snapped point
    let along = 0;
    for (let i = 0; i < best.i; i++) along += dist(best.pts[i][0], best.pts[i][1], best.pts[i + 1][0], best.pts[i + 1][1]);
    along += best.t * dist(best.pts[best.i][0], best.pts[best.i][1], best.pts[best.i + 1][0], best.pts[best.i + 1][1]);
    const len = this.segLen[best.s] || 1;
    const frac = Math.min(1, Math.max(0, along / len));
    const [u, v] = this.segEnds(best.s);
    const b = bearing(best.pts[best.i][0], best.pts[best.i][1], best.pts[best.i + 1][0], best.pts[best.i + 1][1]);
    return { seg: best.s, frac, lat: best.lat, lon: best.lon, d: best.d, u, v, bearing: b, pts: best.pts, i: best.i, t: best.t };
  }

  // Speed limit (km/h) and road name where the driver is.
  roadAt(lat, lon, heading, speed) {
    const sn = this.snap(lat, lon, heading, speed, 60);
    if (!sn) return null;
    return { limit: this.segSpeed[sn.seg] || null, name: this.names[this.segName[sn.seg]] || "", cls: this.h.classes[this.segClass[sn.seg]],
      tunnel: !!(this.segFlags[sn.seg] & 2), d: sn.d };
  }

  reset() {
    for (const e of this.touched) { this.g[e] = Infinity; this.prevE[e] = -1; this.closed[e] = 0; }
    this.touched.length = 0;
  }

  // Edge-based A* from snapped start a to snapped end b.
  // Returns {firstEdge, edges, endNode, cost} or {direct, cost} or null.
  route(a, b, { maxSettled = 8e6 } = {}) {
    this.reset();
    const heap = new Heap();
    const tlat = b.lat, tlon = b.lon;
    const hcost = (e) => { const n = this.edgeTo[e]; return (dist(this.lat(n), this.lon(n), tlat, tlon) / MAX_SPEED) * 10; };
    const setG = (e, c, pe) => { if (this.g[e] === Infinity) this.touched.push(e); this.g[e] = c; this.prevE[e] = pe; heap.push(e, c + hcost(e)); };
    let best = Infinity, bestEdge = -1, bestEnd = -1, direct = null;
    if (a.seg === b.seg) {
      const s = a.seg;
      const segCost = this.edgeCost[this.segFwd[s] >= 0 ? this.segFwd[s] : this.segBwd[s]];
      if (b.frac >= a.frac && this.segFwd[s] >= 0) { best = (b.frac - a.frac) * segCost; direct = { seg: s, rev: false }; }
      if (b.frac <= a.frac && this.segBwd[s] >= 0) { best = (a.frac - b.frac) * segCost; direct = { seg: s, rev: true }; }
    }
    const sFwd = this.segFwd[a.seg], sBwd = this.segBwd[a.seg];
    if (sFwd >= 0) setG(sFwd, (1 - a.frac) * this.edgeCost[sFwd], -1);
    if (sBwd >= 0) setG(sBwd, a.frac * this.edgeCost[sBwd], -1);
    const eFwd = this.segFwd[b.seg], eBwd = this.segBwd[b.seg];
    let settled = 0;
    while (heap.size) {
      const [e, f] = heap.pop();
      if (this.closed[e]) continue;
      if (f >= best) break;
      this.closed[e] = 1;
      if (++settled > maxSettled) break;
      const ge = this.g[e];
      const n = this.edgeTo[e];
      // finish onto the destination road
      if (n === b.u && eFwd >= 0 && this.turnAllowed(e, eFwd)) {
        const c = ge + this.turnCost(e, eFwd) + b.frac * this.edgeCost[eFwd];
        if (c < best) { best = c; bestEdge = e; bestEnd = b.u; direct = null; }
      }
      if (n === b.v && eBwd >= 0 && this.turnAllowed(e, eBwd)) {
        const c = ge + this.turnCost(e, eBwd) + (1 - b.frac) * this.edgeCost[eBwd];
        if (c < best) { best = c; bestEdge = e; bestEnd = b.v; direct = null; }
      }
      for (let x = this.firstOut[n]; x < this.firstOut[n + 1]; x++) {
        if (this.closed[x]) continue;
        const c = ge + this.edgeCost[x] + this.turnCost(e, x);
        if (c < this.g[x] && this.turnAllowed(e, x)) setG(x, c, e);
      }
    }
    if (best === Infinity) return null;
    if (direct) return { direct, cost: best, settled };
    const edges = [];
    let e = bestEdge;
    while (this.prevE[e] >= 0) { edges.push(e); e = this.prevE[e]; }
    edges.reverse();
    return { firstEdge: e, edges, endNode: bestEnd, cost: best, settled };
  }

  // Turn a route into coordinates + spoken steps.
  directions(a, b, r) {
    const coords = [];
    const segOf = []; // per coord index: segment id (for names) of the stretch that starts there
    const push = (pts, s) => {
      for (const p of pts) {
        const last = coords[coords.length - 1];
        if (last && last[0] === p[0] && last[1] === p[1]) continue;
        coords.push(p); segOf.push(s);
      }
    };
    const part = (s, from, to) => { // fraction from..to along segment geometry (to may be < from)
      const pts = this.segCoords(s);
      const len = this.segLen[s] || 1;
      const cut = (frac) => {
        let target = frac * len, acc = 0;
        for (let i = 0; i < pts.length - 1; i++) {
          const d = dist(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
          if (acc + d >= target) { const t = d ? (target - acc) / d : 0; return { i, p: [pts[i][0] + t * (pts[i + 1][0] - pts[i][0]), pts[i][1] + t * (pts[i + 1][1] - pts[i][1])] }; }
          acc += d;
        }
        return { i: pts.length - 2, p: pts[pts.length - 1] };
      };
      const A = cut(Math.min(from, to)), B = cut(Math.max(from, to));
      let out = [A.p, ...pts.slice(A.i + 1, B.i + 1), B.p];
      if (to < from) out.reverse();
      return out;
    };
    const edgePts = (e) => {
      const s = this.edgeSeg[e] >>> 1;
      const pts = this.segCoords(s);
      return this.edgeSeg[e] & 1 ? pts.reverse() : pts;
    };
    const segList = []; // [segment, reversed]
    if (r.direct) {
      push(part(r.direct.seg, a.frac, b.frac), r.direct.seg);
      segList.push([r.direct.seg, r.direct.rev]);
    } else {
      const fe = r.firstEdge;
      const fs = this.edgeSeg[fe] >>> 1;
      const frev = this.edgeSeg[fe] & 1;
      push(part(fs, a.frac, frev ? 0 : 1), fs);
      segList.push([fs, !!frev]);
      for (const e of r.edges) {
        const s = this.edgeSeg[e] >>> 1;
        push(edgePts(e), s);
        segList.push([s, !!(this.edgeSeg[e] & 1)]);
      }
      const endFromU = r.endNode === b.u;
      push(part(b.seg, endFromU ? 0 : 1, b.frac), b.seg);
      segList.push([b.seg, !endFromU]);
    }
    // cumulative distance
    const cum = new Float64Array(coords.length);
    for (let i = 1; i < coords.length; i++) cum[i] = cum[i - 1] + dist(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
    const steps = this.makeSteps(coords, segOf, cum, segList);
    const fast = new Set(["motorway", "trunk", "motorway_link", "trunk_link"]);
    const info = segOf.map((s) => ((this.segFlags[s] & 2) ? 1 : 0) | (fast.has(this.h.classes[this.segClass[s]]) ? 2 : 0));
    return { coords, cum: Array.from(cum), steps, info, distance: cum[cum.length - 1] || 0, duration: r.cost / 10 };
  }

  nameOf(s) { return this.names[this.segName[s]] || ""; }

  makeSteps(coords, segOf, cum, segList) {
    const steps = [];
    const cls = (s) => this.h.classes[this.segClass[s]];
    const isRb = (s) => (this.segFlags[s] & F_ROUNDABOUT) !== 0;
    const headAt = (i, dir, m = 25) => { // bearing leaving (dir=1) or arriving (dir=-1) at coord i
      let j = i;
      if (dir > 0) { while (j < coords.length - 1 && cum[j] - cum[i] < m) j++; return j > i ? bearing(coords[i][0], coords[i][1], coords[j][0], coords[j][1]) : null; }
      while (j > 0 && cum[i] - cum[j] < m) j--;
      return j < i ? bearing(coords[j][0], coords[j][1], coords[i][0], coords[i][1]) : null;
    };
    steps.push({ i: 0, type: "depart", name: this.nameOf(segOf[0]), dir: headAt(0, 1) });
    let curName = this.nameOf(segOf[0]);
    let i = 1;
    let rbEntry = -1, rbExits = 0;
    while (i < coords.length - 1) {
      const sPrev = segOf[i - 1], s = segOf[i];
      if (s !== sPrev) {
        const isLink = /_link$/.test(cls(s));
        const name = isLink ? "" : this.nameOf(s);
        const hin = headAt(i, -1), hout = headAt(i, 1);
        const ang = hin !== null && hout !== null ? turnAngle(hin, hout) : 0;
        if (isRb(s) && !isRb(sPrev)) { rbEntry = i; rbExits = 0; }
        else if (isRb(s) && isRb(sPrev)) {
          // count exits passed: other roads leaving this roundabout node
          rbExits += this.exitsAt(coords[i]);
        } else if (!isRb(s) && isRb(sPrev) && rbEntry >= 0) {
          steps.push({ i: rbEntry, type: "roundabout", exit: rbExits + 1, name, dir: hout });
          rbEntry = -1; curName = name;
        } else {
          const a = Math.abs(ang);
          const changed = name && !sameRoad(name, curName);
          const link = /_link$/.test(cls(s)) && !/_link$/.test(cls(sPrev));
          const merge = !/_link$/.test(cls(s)) && /_link$/.test(cls(sPrev));
          if (link && (cls(sPrev) === "motorway" || cls(sPrev) === "trunk")) {
            steps.push({ i, type: "exit", side: ang > 0 ? "right" : "left", name: this.destNameAfter(segOf, i), dir: hout });
          } else if (link) {
            steps.push({ i, type: "ramp", side: ang > 0 ? "right" : "left", name: this.destNameAfter(segOf, i), dir: hout });
          } else if (isLink) {
            // ramp to ramp: say nothing unless it's a real fork
            if (a > 50) steps.push({ i, type: "keep", side: ang > 0 ? "right" : "left", name: this.destNameAfter(segOf, i), dir: hout });
          } else if (merge && (cls(s) === "motorway" || cls(s) === "trunk")) {
            steps.push({ i, type: "merge", name, dir: hout });
            curName = name;
          } else if (a > 30 && (changed || a > 55) && this.isJunction(coords[i])) {
            steps.push({ i, type: "turn", modifier: modifierOf(ang), name, dir: hout });
            curName = name;
          } else if (changed && a <= 30) {
            steps.push({ i, type: "continue", name, dir: hout });
            curName = name;
          } else if (changed) {
            steps.push({ i, type: "turn", modifier: modifierOf(ang), name, dir: hout });
            curName = name;
          }
        }
      }
      i++;
    }
    steps.push({ i: coords.length - 1, type: "arrive", name: "" });
    for (const st of steps) { st.at = cum[st.i]; st.hin = st.i > 0 ? headAt(st.i, -1) : null; }
    return tidySteps(steps, headAt);
  }

  // Number of roads meeting at a coordinate that is a graph node (exact match).
  nodeAt(p) {
    const sn = this.snap(p[0], p[1], null, 0, 2);
    if (!sn) return -1;
    const lat = Math.round(p[0] * 1e6), lon = Math.round(p[1] * 1e6);
    for (const n of [sn.u, sn.v]) if (this.nodeLat[n] === lat && this.nodeLon[n] === lon) return n;
    return -1;
  }
  isJunction(p) {
    const n = this.nodeAt(p);
    if (n < 0) return true;
    const segs = new Set();
    for (let e = this.firstOut[n]; e < this.firstOut[n + 1]; e++) segs.add(this.edgeSeg[e] >>> 1);
    // incoming-only roads (one-way into this node) also count
    return segs.size >= 2 || true;
  }
  exitsAt(p) {
    const n = this.nodeAt(p);
    if (n < 0) return 0;
    let k = 0;
    for (let e = this.firstOut[n]; e < this.firstOut[n + 1]; e++) {
      const s = this.edgeSeg[e] >>> 1;
      if (!(this.segFlags[s] & F_ROUNDABOUT)) k++;
    }
    return k;
  }
  destNameAfter(segOf, i) {
    for (let j = i; j < segOf.length; j++) {
      const s = segOf[j];
      if (!/_link$/.test(this.h.classes[this.segClass[s]]) && this.nameOf(s)) return this.nameOf(s);
    }
    return "";
  }
}

const baseName = (n) => (n || "").replace(/\s*\([^)]*\)\s*/g, " ").trim().toLowerCase();
const refOf = (n) => ((n || "").match(/\(([^)]+)\)/) || [])[1] || "";
function sameRoad(a, b) {
  if (!a || !b) return false;
  if (baseName(a) && baseName(a) === baseName(b)) return true;
  const ra = refOf(a) || (/^[AMB]\d+$/.test(a) ? a : ""), rb = refOf(b) || (/^[AMB]\d+$/.test(b) ? b : "");
  return !!ra && ra === rb;
}

// Clean up steps: join turns that happen within a few metres (complex junctions,
// short unnamed connectors) and drop 'continue' steps that only rename the road.
function tidySteps(steps, headAt) {
  const out = [];
  for (const st of steps) {
    const prev = out[out.length - 1];
    if (prev && prev.type !== "depart" && st.type !== "arrive" && st.at - prev.at < 45 &&
        ["turn", "continue"].includes(prev.type) && ["turn", "continue"].includes(st.type)) {
      // one manoeuvre: angle from before the first to after the last
      const hout = headAt(st.i, 1);
      const ang = prev.hin !== null && hout !== null ? turnAngle(prev.hin, hout) : 0;
      prev.type = Math.abs(ang) > 30 ? "turn" : "continue";
      prev.modifier = modifierOf(ang);
      prev.name = st.name || prev.name;
      prev.dir = hout;
      continue;
    }
    if (prev && st.type === "continue" && sameRoad(st.name, prev.name)) continue;
    if (prev && st.type === "turn" && !st.name && prev.type !== "depart") {
      // unnamed connector: keep it only if nothing follows soon
      out.push(st);
      continue;
    }
    out.push(st);
  }
  // an unnamed turn directly followed (within 120 m) by a named manoeuvre is folded into it
  const res = [];
  for (let k = 0; k < out.length; k++) {
    const st = out[k], nx = out[k + 1];
    if (st.type === "turn" && !st.name && nx && nx.type === "turn" && nx.at - st.at < 120) {
      const hout = headAt(nx.i, 1);
      const ang = st.hin !== null && hout !== null ? turnAngle(st.hin, hout) : 0;
      if (Math.abs(ang) > 30) { nx.i = st.i; nx.at = st.at; nx.hin = st.hin; nx.modifier = modifierOf(ang); }
      else { nx.type = "continue"; }
      continue;
    }
    if (st.type === "continue" && res.length && sameRoad(st.name, res[res.length - 1].name)) continue;
    res.push(st);
  }
  return res;
}

function modifierOf(ang) {
  const a = Math.abs(ang);
  const side = ang > 0 ? "right" : "left";
  if (a > 160) return "uturn";
  if (a > 120) return "sharp " + side;
  if (a < 45) return "slight " + side;
  return side;
}

// Text for a step, for the screen and for the voice.
export function stepText(st, units = "metric") {
  const onto = st.name ? ` onto ${st.name}` : "";
  switch (st.type) {
    case "depart": return st.name ? `Head along ${st.name}` : "Start driving";
    case "turn": return st.modifier === "uturn" ? `Make a U-turn${onto}` : `Turn ${st.modifier}${onto}`;
    case "continue": return `Continue${onto}`;
    case "exit": return `Take the exit on the ${st.side}${st.name ? ` towards ${st.name}` : ""}`;
    case "merge": return `Merge${onto}`;
    case "ramp": return `Take the ramp on the ${st.side}${st.name ? ` towards ${st.name}` : ""}`;
    case "keep": return `Keep ${st.side}${st.name ? ` towards ${st.name}` : ""}`;
    case "roundabout": return `At the roundabout, take the ${ordinal(st.exit)} exit${onto}`;
    case "arrive": return "You have arrived";
    default: return st.name || "";
  }
}

function ordinal(n) {
  return ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"][n - 1] || `${n}th`;
}

// Binary min-heap of (node, priority) with lazy deletion.
class Heap {
  constructor() { this.n = []; this.p = []; }
  get size() { return this.n.length; }
  push(node, pri) {
    const n = this.n, p = this.p;
    let i = n.length;
    n.push(node); p.push(pri);
    while (i > 0) {
      const j = (i - 1) >> 1;
      if (p[j] <= pri) break;
      n[i] = n[j]; p[i] = p[j]; i = j;
    }
    n[i] = node; p[i] = pri;
  }
  pop() {
    const n = this.n, p = this.p;
    const top = [n[0], p[0]];
    const ln = n.pop(), lp = p.pop();
    if (n.length) {
      let i = 0;
      const L = n.length;
      while (true) {
        let l = 2 * i + 1, r = l + 1, m = i;
        let mp = lp;
        if (l < L && p[l] < mp) { m = l; mp = p[l]; }
        if (r < L && p[r] < mp) { m = r; mp = p[r]; }
        if (m === i) break;
        n[i] = n[m]; p[i] = p[m]; i = m;
      }
      n[i] = ln; p[i] = lp;
    }
    return top;
  }
}

// Convenience: full route between two coordinates.
export function routeBetween(g, from, to) {
  const a = g.snap(from.lat, from.lon, from.heading ?? null, from.speed ?? 0, 2000);
  const b = g.snap(to.lat, to.lon, null, 0, 3000);
  if (!a || !b) return { error: !a ? "start is not near a road in the downloaded area" : "destination is not near a road in the downloaded area" };
  const r = g.route(a, b);
  if (!r) return { error: "no road connection found (ferry or closed area?)" };
  const d = g.directions(a, b, r);
  d.steps.forEach((s) => (s.text = stepText(s)));
  d.settled = r.settled;
  return d;
}
