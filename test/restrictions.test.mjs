// Random routes must never contain a banned turn sequence.
import { readFileSync } from "node:fs";
import { Graph, routeBetween } from "../app/js/graph.js";
const buf = readFileSync(process.argv[2]);
const g = new Graph(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const [w, s, e, n] = g.h.bbox; if (process.env.OFF) { g.noByLast = new Map(); g.onlyByPrev = new Map(); }
console.log(`${g.R} restrictions loaded`);
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
let bad = 0, ok = 0, ms = 0;
const N = +(process.argv[3] || 300);
for (let k = 0; k < N; k++) {
  // random road nodes, so every pair snaps (random points in the box are often in the bush or the sea)
  const i = Math.floor(rnd() * g.N), j = Math.floor(rnd() * g.N);
  const A = { lat: g.lat(i), lon: g.lon(i) }, B = { lat: g.lat(j), lon: g.lon(j) };
  const a = g.snap(A.lat, A.lon), b = g.snap(B.lat, B.lon);
  if (!a || !b) continue;
  const t = performance.now();
  const r = g.route(a, b);
  ms += performance.now() - t;
  if (!r || r.direct) continue;
  const edges = [r.firstEdge, ...r.edges];
  const segs = edges.map((x) => g.edgeSeg[x] >>> 1);
  const endSeg = b.seg;
  const all = [...segs, endSeg];
  const heads = edges.map((x) => g.edgeTo[x]);
  for (let rr = 0; rr < g.R; rr++) {
    const q = Array.from(g.restrSeq.subarray(g.restrSeqOff[rr], g.restrSeqOff[rr + 1]));
    const via = g.restrVia[rr];
    for (let i = 0; i + q.length - 1 < all.length; i++) {
      let pre = true;
      for (let j = 0; j < q.length - 1; j++) if (all[i + j] !== q[j]) { pre = false; break; }
      if (!pre) continue;
      if (via !== 0xffffffff && heads[i] !== via) continue;
      const last = all[i + q.length - 1];
      const violated = g.restrKind[rr] === 0 ? last === q[q.length - 1] : last !== q[q.length - 1];
      if (violated) { bad++; if (bad < 4) console.log("violation", rr, g.restrKind[rr] ? "only" : "no", q, "at", i); }
    }
  }
  ok++;
}
console.log(`${ok} routes checked, ${bad} banned-turn violations, avg ${(ms / Math.max(1, ok)).toFixed(1)} ms/route`);
process.exit(bad ? 1 : 0);
