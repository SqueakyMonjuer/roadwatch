// Runs the bundled iOS background engine in a bare JavaScript context (like JavaScriptCore:
// no window, no DOM, no fetch) and drives it along a Brisbane route.
// Usage: node test/engine.test.mjs <engine.js bundle> <cameras-QLD.json> <graph-QLD.bin>
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { Graph, routeBetween } from "../app/js/graph.js";

const [bundle, camsPath, graphPath] = process.argv.slice(2);
const said = [], notes = [];
const ctx = vm.createContext({
  RWNative: { say: (t, p) => said.push([p, t]), beep() {}, notify: (a, b) => notes.push(a + ": " + b), log() {} },
  Date, Math, JSON,
});
vm.runInContext(readFileSync(bundle, "utf8"), ctx);
const E = ctx.RWEngine;
let fails = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (!c) fails++; };

ok(E.setCameras("QLD", readFileSync(camsPath, "utf8")) === 1, "camera file loads in a bare context " + E.counts());

const buf = readFileSync(graphPath);
const g = new Graph(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const r = routeBetween(g, { lat: -27.4660, lon: 153.0190 }, { lat: -27.4880, lon: 153.0390 });
const route = { id: "t", coords: r.coords, cum: Array.from(r.cum), info: r.info ? Array.from(r.info) : null, steps: r.steps, distance: r.distance, duration: r.duration };
E.handoff(JSON.stringify({ cfg: {}, prefs: { voice: true }, dyn: [], route, nav: { idx: 0, along: 0, stepK: 1, spoken: [[1, 1]], arrived: false }, alerts: { cool: [], state: [], road: null }, last: null }));

// drive the route at 15 m/s, one fix a second
let t = Date.now(), s = 0, i = 0;
while (s < r.distance) {
  while (i < r.cum.length - 2 && r.cum[i + 1] < s) i++;
  const f = (s - r.cum[i]) / Math.max(1e-6, r.cum[i + 1] - r.cum[i]);
  const [a, b] = [r.coords[i], r.coords[i + 1]];
  E.fix({ lat: a[0] + (b[0] - a[0]) * f, lon: a[1] + (b[1] - a[1]) * f, acc: 5, speed: 15, heading: null, t });
  s += 15; t += 1000;
}
for (const [p, x] of said) console.log(`   [${p}] ${x}`);
ok(said.some(([p, x]) => /camera/i.test(x)), "camera warnings spoken in the background");
ok(said.some(([p, x]) => /turn|exit|ramp/i.test(x)), "directions spoken in the background");
ok(said.some(([p, x]) => /arrived/i.test(x)), "arrival spoken");
const st = JSON.parse(E.state());
ok(st.nav && st.nav.arrived && st.alerts.cool.length > 0, "state for the web view has progress and cooldowns");

// go off the route: the engine says so once and posts a notice
E.handoff(JSON.stringify({ cfg: {}, route, nav: { idx: 0, along: 0, stepK: 1, spoken: [[1, 1]], arrived: false }, alerts: { cool: [], state: [] } }));
for (let k = 0; k < 6; k++) E.fix({ lat: -27.40 + k * 0.0002, lon: 152.95, acc: 5, speed: 15, heading: 0, t: t + k * 1000 });
ok(notes.some((n) => /Off route/.test(n)), "off-route notice: " + notes.join(" | "));
process.exit(fails ? 1 : 0);
