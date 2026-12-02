import { readFileSync } from "node:fs";
import { Graph, routeBetween } from "../app/js/graph.js";
const buf = readFileSync(process.argv[2]);
let t = performance.now();
const g = new Graph(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
console.log(`load+index ${(performance.now() - t).toFixed(0)} ms, ${g.N} nodes, heap ${(process.memoryUsage().heapUsed / 1e6).toFixed(0)} MB, arrays ${(process.memoryUsage().arrayBuffers / 1e6).toFixed(0)} MB`);
const C = {
  "Melbourne CBD": { lat: -37.8136, lon: 144.9631 }, "Geelong": { lat: -38.1499, lon: 144.3617 },
  "Ballarat": { lat: -37.5622, lon: 143.8503 }, "Mildura": { lat: -34.2068, lon: 142.1367 },
  "Wodonga": { lat: -36.1218, lon: 146.8881 }, "Frankston": { lat: -38.1433, lon: 145.1250 },
  "Lakes Entrance": { lat: -37.8811, lon: 147.9811 }, "Dandenong": { lat: -37.9875, lon: 145.2149 },
};
for (const [a, b] of [["Melbourne CBD", "Geelong"], ["Melbourne CBD", "Mildura"], ["Frankston", "Wodonga"], ["Ballarat", "Lakes Entrance"], ["Dandenong", "Melbourne CBD"]]) {
  t = performance.now();
  const r = routeBetween(g, C[a], C[b]);
  const ms = performance.now() - t;
  if (r.error) { console.log(a, "->", b, "ERROR", r.error); continue; }
  console.log(`${a} -> ${b}: ${(r.distance / 1000).toFixed(0)} km, ${(r.duration / 3600).toFixed(2)} h, ${r.steps.length} steps, settled ${r.settled}, ${ms.toFixed(0)} ms`);
  if (a === "Melbourne CBD" && b === "Geelong") r.steps.forEach((s) => console.log(`     ${(s.at / 1000).toFixed(1).padStart(5)} km  ${s.text}`));
}
t = performance.now();
let n = 0;
for (let i = 0; i < 200; i++) { const r = g.roadAt(-37.8 + Math.random() * 0.2, 144.9 + Math.random() * 0.3, Math.random() * 360, 15); if (r) n++; }
console.log(`200 speed-limit lookups: ${(performance.now() - t).toFixed(0)} ms (${n} found)`);
