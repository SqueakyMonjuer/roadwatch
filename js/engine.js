// Background engine for the iOS app. Bundled by esbuild into one file and run in JavaScriptCore
// while the web view sleeps (screen off or another app in front). It reuses the web app's
// warning and direction code, so alerts sound the same in front and behind.
//
// Native side calls:   RWEngine.setCameras(state, json)   RWEngine.handoff(json)
//                      RWEngine.fix({lat, lon, acc, speed, heading, t})   RWEngine.state() -> json
// Engine calls native: RWNative.say(text, pri)  RWNative.beep(kind)  RWNative.notify(title, body)

import "./engine-shim.js";
import { AlertEngine } from "./alerts.js";
import { CameraStore } from "./cameras.js";
import { DEFAULTS } from "./config.js";
import { bearing, dist } from "./geo.js";
import { Navigator } from "./nav.js";
import { settings } from "./store.js";

const N = globalThis.RWNative;
const store = new CameraStore();
const raw = new Map(); // state -> parsed camera file (kept to re-apply when 'parked' setting changes)
let cfg = { ...DEFAULTS };
let parked = false;
let prev = null;
let lastOff = 0;
let routeId = null;
let roadAt = 0;
let lastAt = 0;

const alerts = new AlertEngine(store, () => cfg);
const nav = new Navigator({
  onReroute() {
    if (Date.now() - lastOff < 90000) return;
    lastOff = Date.now();
    N.say("You are off the route. Open RoadWatch for new directions.", 1);
    N.notify("Off route", "Open RoadWatch for new directions. Camera warnings continue.");
  },
  onArrive() { N.notify("You have arrived", "Trip finished."); },
});

function apply(state) {
  store.setState(state, raw.get(state), { includeParked: parked });
}

globalThis.RWEngine = {
  setCameras(state, json) {
    raw.set(state, JSON.parse(json));
    apply(state);
    return Object.keys(store.versions).length;
  },

  // Returns the voice settings for the native speaker as JSON.
  handoff(json) {
    const h = JSON.parse(json);
    const prefs = JSON.stringify(h.prefs || {});
    if (h.at && h.at < lastAt) return prefs; // an older copy arrived late
    lastAt = h.at || lastAt;
    cfg = { ...DEFAULTS, ...(h.cfg || {}) };
    if (h.prefs) for (const [k, v] of Object.entries(h.prefs)) settings.set(k, v);
    if (!!cfg.includeParked !== parked) { parked = !!cfg.includeParked; for (const st of raw.keys()) apply(st); }
    store.setDynamic(h.dyn || []);
    alerts.cool = new Map(h.alerts ? h.alerts.cool : []);
    alerts.state = new Map(h.alerts ? h.alerts.state : []);
    alerts.road = h.alerts ? h.alerts.road : null;
    roadAt = Date.now();
    if (h.route) {
      nav.route = h.route;
      nav.dest = null;
      nav.idx = h.nav.idx; nav.along = h.nav.along; nav.stepK = h.nav.stepK;
      nav.spoken = new Map(h.nav.spoken); nav.arrived = h.nav.arrived;
      nav.off = 0; nav.lastReroute = 0;
      routeId = h.route.id;
    } else { nav.route = null; routeId = null; }
    prev = h.last || null;
    return prefs;
  },

  fix(f) {
    if (f.speed === null || f.speed === undefined || f.speed < 0) {
      f.speed = prev ? dist(prev.lat, prev.lon, f.lat, f.lon) / Math.max(0.5, (f.t - prev.t) / 1000) : 0;
    }
    if ((f.heading === null || f.heading === undefined || f.heading < 0 || f.speed < 1) && prev) {
      const d = dist(prev.lat, prev.lon, f.lat, f.lon);
      f.heading = d > 6 ? bearing(prev.lat, prev.lon, f.lat, f.lon) : (prev.heading ?? null);
    }
    prev = f;
    // The road under the car comes from the offline graph, which only the web view has.
    // Forget it after a minute so a stale "tunnel" or "motorway" does not hide warnings.
    if (alerts.road && Date.now() - roadAt > 60000) alerts.road = null;
    if (nav.route && !nav.arrived) nav.update(f);
    const b = alerts.update(f, nav.route ? nav : null);
    return b ? b.title || "" : "";
  },

  state() {
    return JSON.stringify({
      routeId,
      nav: nav.route ? { idx: nav.idx, along: nav.along, stepK: nav.stepK, spoken: [...nav.spoken], arrived: nav.arrived } : null,
      alerts: { cool: [...alerts.cool], state: [...alerts.state] },
      last: prev,
    });
  },

  counts() { return JSON.stringify({ points: store.points.length, zones: store.zones.length, areas: store.areas.length, dyn: store.dyn.length }); },
};
