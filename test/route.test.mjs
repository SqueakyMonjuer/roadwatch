import { readFileSync } from "node:fs";
import { Graph, routeBetween } from "../app/js/graph.js";
const path = process.argv[2] || "/home/claude/rwbuild/packs/graph-QLD.bin";
const buf = readFileSync(path);
const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
let t = performance.now();
const g = new Graph(ab);
console.log("load", (performance.now() - t).toFixed(0), "ms", g.N, "nodes");
const cases = [
  ["Roma St -> Kangaroo Point", { lat: -27.4660, lon: 153.0190 }, { lat: -27.4800, lon: 153.0350 }],
  ["West End -> Fortitude Valley", { lat: -27.4820, lon: 153.0100 }, { lat: -27.4570, lon: 153.0350 }],
  ["Spring Hill -> Woolloongabba", { lat: -27.4600, lon: 153.0240 }, { lat: -27.4900, lon: 153.0380 }],
];
for (const [name, a, b] of cases) {
  t = performance.now();
  const r = routeBetween(g, a, b);
  const ms = (performance.now() - t).toFixed(0);
  if (r.error) { console.log(name, "ERROR", r.error); continue; }
  console.log(`\n${name}: ${(r.distance / 1000).toFixed(2)} km, ${(r.duration / 60).toFixed(1)} min, ${r.coords.length} pts, settled ${r.settled}, ${ms} ms`);
  for (const s of r.steps) console.log(`  ${(s.at).toFixed(0).padStart(5)} m  ${s.text}`);
}
