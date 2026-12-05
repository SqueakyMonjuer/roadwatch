// Follows the driver along a route: progress, next manoeuvre, voice prompts, off-route.

import { dist, pointSeg, sayDist } from "./geo.js";
import { say } from "./speech.js";

export class Navigator {
  constructor({ onReroute, onArrive }) {
    this.onReroute = onReroute;
    this.onArrive = onArrive;
    this.route = null;
  }

  start(route, dest) {
    this.route = route;
    this.dest = dest;
    this.idx = 0;
    this.along = 0;
    this.off = 0;
    this.lastReroute = 0;
    this.spoken = new Map(); // step index -> stage spoken
    this.stepK = 1;
    this.arrived = false;
    const first = route.steps[1];
    const intro = route.steps[0].text;
    say(`${intro}.${first && first.type !== "arrive" ? ` Then, in ${sayDist(first.at)}, ${lower(first.text)}.` : ""}`, 1);
    if (first) this.spoken.set(1, (first.at < 400 ? 2 : 1));
  }

  stop() { this.route = null; }

  // Where on the route the driver is; idx = segment start index.
  project(lat, lon) {
    const c = this.route.coords, cum = this.route.cum;
    let best = { d: Infinity, i: this.idx, along: this.along };
    const from = Math.max(0, this.idx - 5);
    for (let i = from; i < c.length - 1; i++) {
      if (cum[i] - this.along > 600 && i > this.idx + 3) break;
      const r = pointSeg(lat, lon, c[i][0], c[i][1], c[i + 1][0], c[i + 1][1]);
      if (r.d < best.d) best = { d: r.d, i, along: cum[i] + r.t * (cum[i + 1] - cum[i]) };
    }
    return best;
  }

  // Route distance from the driver to a point that lies on the route ahead, else null.
  // skipMask: ignore route stretches whose info has these bits (1 tunnel, 2 motorway).
  aheadOnRoute(lat, lon, maxAhead, tol = 40, skipMask = 0) {
    if (!this.route) return null;
    const c = this.route.coords, cum = this.route.cum, info = this.route.info;
    for (let i = Math.max(0, this.idx - 1); i < c.length - 1; i++) {
      if (cum[i] - this.along > maxAhead) break;
      if (skipMask && info && (info[i] & skipMask)) continue;
      const r = pointSeg(lat, lon, c[i][0], c[i][1], c[i + 1][0], c[i + 1][1]);
      if (r.d <= tol) {
        const a = cum[i] + r.t * (cum[i + 1] - cum[i]) - this.along;
        if (a >= -15) { this.lastAheadIdx = i; return Math.max(0, a); }
      }
    }
    return null;
  }

  update(fix) {
    if (!this.route || this.arrived) return null;
    const r = this.route;
    const p = this.project(fix.lat, fix.lon);
    const offTol = Math.max(35, (fix.acc || 10) * 1.5);
    if (p.d > offTol) {
      this.off++;
      if (this.off >= 3 && (fix.speed || 0) > 1.5 && Date.now() - this.lastReroute > 8000) {
        this.lastReroute = Date.now();
        this.off = 0;
        this.onReroute && this.onReroute(fix);
      }
    } else {
      this.off = 0;
      if (p.along >= this.along - 30) { this.idx = p.i; this.along = p.along; }
    }
    const remaining = Math.max(0, r.distance - this.along);
    // next step after our position
    while (this.stepK < r.steps.length - 1 && r.steps[this.stepK].at <= this.along + 5) this.stepK++;
    const step = r.steps[this.stepK];
    const toStep = Math.max(0, step.at - this.along);
    const v = Math.max(fix.speed || 0, 8);
    const stage = this.spoken.get(this.stepK) || 0;
    const farAt = v > 22 ? Math.max(1500, v * 50) : v > 14 ? 700 : 400;
    const nearAt = Math.max(60, v * 7);
    if (step.type === "arrive") {
      if (remaining < 35) {
        this.arrived = true;
        say("You have arrived.", 1);
        this.onArrive && this.onArrive();
      } else if (stage < 1 && remaining < 400) { this.spoken.set(this.stepK, 1); say(`Your destination is in ${sayDist(remaining)}.`, 1); }
    } else if (stage < 2 && toStep <= nearAt) {
      this.spoken.set(this.stepK, 2);
      const nx = r.steps[this.stepK + 1];
      const then = nx && nx.at - step.at < 150 && nx.type !== "arrive" ? `, then ${lower(nx.text)}` : "";
      say(`${step.text}${then}.`, 1);
    } else if (stage < 1 && toStep <= farAt && toStep > nearAt + 80) {
      this.spoken.set(this.stepK, 1);
      say(`In ${sayDist(toStep)}, ${lower(step.text)}.`, 1);
    } else if (stage < 1 && toStep > 5000 && !this.spoken.get("cont" + this.stepK)) {
      this.spoken.set("cont" + this.stepK, 1);
      const prev = r.steps[this.stepK - 1];
      if (this.along - prev.at < 400 && prev.type !== "depart") say(`Continue for ${sayDist(toStep)}.`, 0);
    }
    const eta = r.duration * (remaining / Math.max(1, r.distance));
    return { step, toStep, remaining, eta, offBy: p.d, next: r.steps[this.stepK + 1] };
  }
}

function lower(t) { return t ? t[0].toLowerCase() + t.slice(1) : t; }

// Online fallback: OSRM demo server (used only when no offline directions cover the trip).
export async function onlineRoute(from, to, signal) {
  const url = `https://router.project-osrm.org/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}` +
    `?overview=full&geometries=geojson&steps=true${from.heading != null ? `&bearings=${Math.round(from.heading)},60;` : ""}`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error("online routing failed");
  const j = await res.json();
  const rt = j.routes && j.routes[0];
  if (!rt) throw new Error("no route found");
  const coords = rt.geometry.coordinates.map(([x, y]) => [y, x]);
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + dist(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]));
  const steps = [];
  for (const leg of rt.legs) for (const s of leg.steps) {
    const [x, y] = s.maneuver.location;
    // find the coord index nearest to the manoeuvre
    let bi = 0, bd = Infinity;
    for (let i = 0; i < coords.length; i++) { const d = dist(coords[i][0], coords[i][1], y, x); if (d < bd) { bd = d; bi = i; } }
    const m = s.maneuver;
    const type = m.type === "depart" ? "depart" : m.type === "arrive" ? "arrive" : m.type.includes("roundabout") || m.type === "rotary" ? "roundabout"
      : m.type === "off ramp" ? "exit" : m.type === "merge" || m.type === "on ramp" ? "merge" : m.type === "continue" || m.type === "new name" ? "continue" : "turn";
    const st = { i: bi, at: cum[bi], type, modifier: m.modifier || "straight", name: s.name || s.ref || "", exit: m.exit, side: (m.modifier || "").includes("left") ? "left" : "right" };
    if (type === "turn" && st.modifier === "straight") st.type = "continue";
    steps.push(st);
  }
  const { stepText } = await import("./graph.js");
  steps.forEach((s) => (s.text = stepText(s)));
  return { coords, cum, steps, distance: rt.distance, duration: rt.duration, online: true };
}
