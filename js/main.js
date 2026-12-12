import { AlertEngine, incidentItems, reportItems } from "./alerts.js";
import { CameraStore, REPORT, TYPE } from "./cameras.js";
import { BASE, DEFAULTS, STATES, WORKER_URL } from "./config.js";
import { angleDiff, bearing, bboxOf, dist, fmtDist, fmtTime, pointSeg } from "./geo.js";
import { MapView } from "./map.js";
import { NATIVE, post } from "./native.js";
import { Navigator, onlineRoute } from "./nav.js";
import { KINDS, Packs, installTileProtocol } from "./packs.js";
import { parseCoords, searchOffline, searchOnline } from "./search.js";
import { beep, say, stopSpeech, unlock, voices } from "./speech.js";
import { askPersist, listFiles, opfsAvailable, readJSON, settings, storageInfo } from "./store.js";
import { addReport, fetchLive, fetchWebcams, flushReports, loadLocalCameras, myReports, preTripSync, voteReport } from "./sync.js";
import { $, ago, arrowSvg, closeSheet, h, mb, openSheet, sheetOpen, toast } from "./ui.js";

// ------------------------------------------------------------------ state
const cfg = () => ({ ...DEFAULTS, ...settings.get("cfg", {}), alertTypes: { ...DEFAULTS.alertTypes, ...(settings.get("cfg", {}).alertTypes || {}) } });
const setCfg = (patch) => { settings.set("cfg", { ...settings.get("cfg", {}), ...patch }); };
const workerUrl = () => (settings.get("workerUrl", "") || WORKER_URL || "").trim().replace(/\/$/, "");
const params = new URLSearchParams(location.search);

const store = new CameraStore();
const packs = new Packs(workerUrl);
const alerts = new AlertEngine(store, cfg);
const nav = new Navigator({ onReroute: reroute, onArrive: arrived });
let mapView = null;
let fix = null, prevFix = null;
let dest = null, preview = null;
let liveAt = 0, liveTimer = null;
let live = { incidents: settings.get("lastIncidents", { items: [] }).items || [], reports: settings.get("lastReports", { items: [] }).items || [] };
let limitAt = 0, limit = null, overSince = 0;
let wakeLock = null;
let simTimer = null;
let started = false;

// ------------------------------------------------------------------ routing thread
const router = new Worker(new URL("./router-worker.js", import.meta.url), { type: "module" });
let rpcId = 0;
const pending = new Map();
router.onmessage = (e) => {
  if (e.data.log) { console.log("[router]", e.data.log); return; }
  const p = pending.get(e.data.id);
  if (!p) return;
  pending.delete(e.data.id);
  e.data.ok ? p.res(e.data.out) : p.rej(new Error(e.data.error));
};
const rpc = (cmd, args = {}) => new Promise((res, rej) => { const id = ++rpcId; pending.set(id, { res, rej }); router.postMessage({ id, cmd, ...args }); });
const loadGraphs = () => rpc("load", { states: packs.readyStates("graph") }).catch(() => []);

// ------------------------------------------------------------------ boot
async function boot() {
  if ("serviceWorker" in navigator && !params.has("nosw")) navigator.serviceWorker.register("sw.js").catch(() => {});
  applyTheme();
  const m = settings.get("manifest", null);
  if (m && m.packs) packs.setRemote(m.packs);
  if (opfsAvailable()) await loadLocalCameras(store, { includeParked: cfg().includeParked }).catch(() => {});
  pushCamerasToNative();
  installTileProtocol(packs);
  mapView = new MapView($("#map"), { dark: isDark(), types: TYPE, onPick: pick, onLongPress: longPress });
  mapView.refresh = refreshLayers;
  await mapView.ready;
  const last = settings.get("lastPos", null);
  if (last) mapView.map.jumpTo({ center: [last.lon, last.lat], zoom: 13 });
  refreshLayers();
  loadGraphs();
  let readyTiles = packs.readyStates("tiles").join();
  packs.on(() => {
    if (sheetOpen() && $("#sheet-title").textContent === "Offline packs") renderPacks();
    const now = packs.readyStates("tiles").join();
    if (now !== readyTiles) { readyTiles = now; mapView.reloadTiles(); }
  });
  updateOnline();
  const n = Object.keys(store.versions).length;
  $("#start-status").textContent = n ? `Camera data ready for ${Object.keys(store.versions).join(", ")}.` : "First start: camera data downloads when you tap Start (needs internet).";
  if (params.has("autostart")) start();
}

async function start() {
  if (started) return;
  started = true;
  unlock();
  $("#start").classList.add("hidden");
  askPersist();
  startGps();
  keepAwake();
  await syncNow(false);
  // long drives: re-check every 10 minutes (does nothing unless the hour is up or a rebuild finished)
  setInterval(() => syncNow(false), 10 * 60000);
  if (!packs.readyStates("tiles").length && !settings.get("packsHintShown")) {
    settings.set("packsHintShown", true);
    setTimeout(() => toast("Tip: Menu → Offline packs to download maps and directions for no-signal areas.", 6000), 2500);
  }
}

$("#btn-start").addEventListener("click", start);

// ------------------------------------------------------------------ sync + live data
async function syncNow(force) {
  try {
    const hadPacks = !!packs.info;
    const r = await preTripSync({ store, packs, worker: workerUrl(), force, opts: { includeParked: cfg().includeParked } });
    if (!hadPacks && packs.info && mapView) mapView.reloadTiles(); // map can now stream tiles while online
    if (r.updated && r.updated.length) { refreshLayers(); pushCamerasToNative(); toast(`Camera data updated: ${r.updated.join(", ")}`); }
    else if (r.skipped === "offline" && !Object.keys(store.versions).length) toast("No internet and no saved camera data yet.", 5000);
    if (r.worker && r.worker.rebuild && r.worker.rebuild.ok) toast("A source changed. Fresh camera data is being built and will load in about 15 minutes.", 5000);
    // a rebuild is running: look again in ~15 minutes instead of waiting the full hour
    if (r.worker && r.worker.rebuildRunning) settings.set("lastSync", Date.now() - 45 * 60000);
  } catch (e) {
    toast("Could not update camera data: " + e.message, 4000);
  }
  await refreshLive(true);
  flushReports({ worker: workerUrl() }).catch(() => {});
}

async function refreshLive(force = false) {
  const now = Date.now();
  if (!force && now - liveAt < 180000) return;
  liveAt = now;
  const c = fix || settings.get("lastPos", null);
  if (!c) { mergeDynamic(); return; }
  const km = cfg().incidentsRadiusKm;
  let box = bboxOf([[c.lat, c.lon]], km * 1000);
  if (nav.route) box = bboxOf(nav.route.coords.filter((_, i) => i % 20 === 0), 3000);
  const r = await fetchLive({ worker: workerUrl(), bbox: box }).catch(() => null);
  if (cfg().webcams) {
    store.webcams = await fetchWebcams({ worker: workerUrl(), bbox: box }).catch(() => store.webcams);
    if (mapView) mapView.setData("rw-webcams", store.webcamsGeoJSON());
  }
  if (r) {
    if (r.incidents) live.incidents = r.incidents;
    if (r.reports) live.reports = r.reports;
  }
  mergeDynamic();
}

function mergeDynamic() {
  const items = [...incidentItems(live.incidents), ...reportItems(live.reports)];
  const mineRemote = new Set(myReports().map((r) => r.remoteId).filter(Boolean));
  for (const it of reportItems(myReports().filter((r) => r.created > Date.now() / 1000 - 4 * 3600), true)) {
    if (!mineRemote.has(it.id)) items.push(it);
  }
  store.setDynamic(items.filter((it) => !mineRemote.has(it.id) || !it.mine));
  if (mapView) { const g = store.dynGeoJSON(); mapView.setData("rw-dyn", g.pts); mapView.setData("rw-dynlines", g.lines); }
}

function refreshLayers() {
  if (!mapView) return;
  mapView.setData("rw-points", store.pointsGeoJSON());
  mapView.setData("rw-zones", store.zonesGeoJSON());
  mapView.setData("rw-areas", store.areasGeoJSON());
  if (!store.webcams.length && cfg().webcams) store.webcams = settings.get("webcams", { items: [] }).items;
  mapView.setData("rw-webcams", cfg().webcams ? store.webcamsGeoJSON() : { type: "FeatureCollection", features: [] });
  const g = store.dynGeoJSON();
  mapView.setData("rw-dyn", g.pts);
  mapView.setData("rw-dynlines", g.lines);
  if (nav.route) mapView.setRoute(nav.route.coords);
  else if (preview) mapView.setRoute(preview.coords);
}

window.addEventListener("online", () => { updateOnline(); refreshLive(true); flushReports({ worker: workerUrl() }); if (mapView) mapView.reloadTiles(); });
window.addEventListener("offline", updateOnline);
function updateOnline() { $("#status-dot").classList.toggle("offline", !navigator.onLine); }

// ------------------------------------------------------------------ GPS
function startGps() {
  if (params.has("sim")) return; // simulated drive only
  if (NATIVE) { post({ op: "location", on: true, background: cfg().background !== false }); return; } // the iOS app sends fixes to RW.nativeFix
  if (!navigator.geolocation) { toast("This browser has no GPS access."); return; }
  navigator.geolocation.watchPosition(onPos, (e) => {
    if (e.code === 1) toast("Location is off. Settings → Privacy → Location Services → Safari Websites → While Using.", 7000);
  }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
}

function onPos(p) {
  const c = p.coords;
  onFix({ lat: c.latitude, lon: c.longitude, acc: c.accuracy, speed: c.speed, heading: c.heading, t: p.timestamp });
}

function onFix(f) {
  if (f.speed === null || f.speed === undefined || Number.isNaN(f.speed)) {
    f.speed = prevFix ? dist(prevFix.lat, prevFix.lon, f.lat, f.lon) / Math.max(0.5, (f.t - prevFix.t) / 1000) : 0;
  }
  if ((f.heading === null || f.heading === undefined || Number.isNaN(f.heading) || f.speed < 1) && prevFix) {
    const d = dist(prevFix.lat, prevFix.lon, f.lat, f.lon);
    f.heading = d > 6 ? bearing(prevFix.lat, prevFix.lon, f.lat, f.lon) : (fix && fix.heading) ?? null;
  }
  prevFix = f;
  fix = f;
  if (!settings.get("lastPosAt") || Date.now() - settings.get("lastPosAt") > 30000) { settings.set("lastPos", { lat: f.lat, lon: f.lon }); settings.set("lastPosAt", Date.now()); }
  mapView.setCar(f.lat, f.lon, f.heading);
  mapView.followTo(f, !!nav.route);
  // directions
  const ns = nav.route ? nav.update(f) : null;
  showNav(ns);
  // warnings
  showAlert(alerts.update(f, nav.route ? nav : null));
  // speed + limit
  const kmh = Math.round((f.speed || 0) * 3.6);
  $("#speed-n").textContent = f.speed > 0.8 ? kmh : 0;
  if (Date.now() - limitAt > 2500) {
    limitAt = Date.now();
    rpc("road", { lat: f.lat, lon: f.lon, heading: f.heading, speed: f.speed }).then((r) => { alerts.road = r; limit = r && r.limit ? r.limit : null; showLimit(); }).catch(() => {});
  }
  overSpeed(kmh);
  refreshLive(false);
}

function showLimit() {
  $("#limit").classList.toggle("hidden", !limit);
  if (limit) $("#limit-n").textContent = limit;
}

function overSpeed(kmh) {
  const c = cfg();
  const over = limit && kmh > limit + c.overSpeedTol;
  $("#speed").classList.toggle("over", !!over);
  if (!over) { overSince = 0; return; }
  if (!overSince) overSince = Date.now();
  if (c.overSpeed && Date.now() - overSince > 4000 && Date.now() - (overSpeed.last || 0) > 30000) {
    overSpeed.last = Date.now();
    beep("speed");
  }
}

// ------------------------------------------------------------------ alert + nav UI
let lastBannerKey = "";
function showAlert(b) {
  const el = $("#alert");
  if (!b) { el.classList.add("hidden"); lastBannerKey = ""; return; }
  el.classList.remove("hidden");
  el.style.borderLeftColor = b.color || "#f97316";
  const badge = $("#al-badge");
  badge.style.background = b.color || "#f97316";
  badge.textContent = b.emoji || b.icon || "!";
  $("#al-title").textContent = b.title;
  $("#al-sub").textContent = b.sub || "";
  $("#al-dist").textContent = b.dist || "";
  const key = b.title + b.sub;
  if (key !== lastBannerKey) { el.classList.remove("pulse"); void el.offsetWidth; el.classList.add("pulse"); lastBannerKey = key; }
}

function showNav(ns) {
  const mv = $("#maneuver");
  document.body.classList.toggle("navigating", !!nav.route);
  $("#trip").classList.toggle("hidden", !nav.route);
  if (!nav.route || !ns) { mv.classList.add("hidden"); return; }
  mv.classList.remove("hidden");
  $("#mv-icon").innerHTML = arrowSvg(ns.step);
  $("#mv-dist").textContent = ns.step.type === "arrive" ? fmtDist(ns.remaining) : fmtDist(ns.toStep);
  $("#mv-name").textContent = ns.step.type === "arrive" ? (dest && dest.name) || "Destination" : (ns.step.name || ns.step.text);
  const then = ns.next && ns.next.at - ns.step.at < 400 ? ns.next : null;
  $("#mv-then").classList.toggle("hidden", !then);
  if (then) $("#mv-then").textContent = "Then " + then.text[0].toLowerCase() + then.text.slice(1);
  const eta = new Date(Date.now() + ns.eta * 1000);
  $("#trip-eta").textContent = eta.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  $("#trip-rem").textContent = `${fmtDist(ns.remaining)} · ${fmtTime(ns.eta)}${nav.route.online ? " · online route" : ""}`;
}

// ------------------------------------------------------------------ routing
async function computeRoute(from, to) {
  let r = null, err = null;
  try { r = await rpc("route", { from, to }); if (r && r.error) { err = r.error; r = null; } } catch (e) { err = e.message; }
  if (!r && navigator.onLine) {
    try { r = await onlineRoute(from, to); } catch (e) { err = err || e.message; }
  }
  if (!r) throw new Error(err || "no route");
  return r;
}

function camerasOnRoute(r) {
  const seenP = new Set(), seenZ = new Set();
  for (let i = 0; i < r.coords.length - 1; i += 1) {
    const a = r.coords[i], b = r.coords[i + 1];
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    for (const p of store.pointsNear(mid[0], mid[1], 80)) {
      if (!seenP.has(p.id) && pointSeg(p.lat, p.lon, a[0], a[1], b[0], b[1]).d < 35) seenP.add(p.id);
    }
    const rb = bearing(a[0], a[1], b[0], b[1]);
    for (const { z, li, i: si } of store.zoneSegsNear(mid[0], mid[1], 40)) {
      if (seenZ.has(z.id)) continue;
      const p1 = z.lines[li][si], p2 = z.lines[li][si + 1];
      if (pointSeg(mid[0], mid[1], p1[0], p1[1], p2[0], p2[1]).d > 15) continue;
      const sb = bearing(p1[0], p1[1], p2[0], p2[1]);
      if (Math.min(angleDiff(rb, sb), angleDiff(rb, (sb + 180) % 360)) < 30) seenZ.add(z.id);
    }
  }
  const pts = [...seenP].map((id) => store.points.find((p) => p.id === id));
  const zs = [...seenZ].map((id) => store.zones.find((z) => z.id === id));
  return { pts, zs };
}

async function planTo(d) {
  dest = d;
  const from = fix || settings.get("lastPos", null);
  if (!from) { toast("Waiting for your location…"); return; }
  closeSheet();
  toast("Finding a route…", 8000);
  try {
    preview = await computeRoute({ ...from, heading: fix ? fix.heading : null, speed: fix ? fix.speed : 0 }, d);
  } catch (e) { toast("No route: " + e.message, 5000); return; }
  $("#toast").classList.add("hidden");
  mapView.setRoute(preview.coords);
  mapView.fit(preview.coords);
  const on = camerasOnRoute(preview);
  const counts = {};
  for (const p of on.pts) counts[p.type] = (counts[p.type] || 0) + 1;
  for (const z of on.zs) counts[z.type] = (counts[z.type] || 0) + 1;
  const body = h("div", {},
    h("div", { class: "row" }, h("div", { class: "grow" },
      h("div", { class: "t", style: "font-size:22px" }, `${fmtTime(preview.duration)} · ${fmtDist(preview.distance)}`),
      h("div", { class: "s" }, d.name + (d.ctx ? ", " + d.ctx : "")),
      h("div", { class: "s" }, preview.online ? "Online route (no offline directions for this trip)" : "Offline route"))),
    h("h3", {}, "Cameras on this route"),
    Object.keys(counts).length ? h("div", {}, Object.entries(counts).map(([t, n]) => h("div", { class: "row" },
      h("div", { class: "legend-dot", style: `background:${TYPE[t].color}` }, TYPE[t].icon), h("div", { class: "grow" }, TYPE[t].label), h("b", {}, n))))
      : h("p", { class: "muted" }, "None known on this route."),
    h("div", { class: "btns" },
      h("button", { class: "btn primary", style: "flex:1;font-size:18px;padding:14px", onclick: () => startNav() }, "Start"),
      h("button", { class: "btn", onclick: () => handoff("google") }, "Google Maps"),
      h("button", { class: "btn", onclick: () => handoff("waze") }, "Waze"),
      h("button", { class: "btn", onclick: () => handoff("apple") }, "Apple Maps")),
    h("p", { class: "small muted" }, "Google Maps, Waze and Apple Maps open with this destination. RoadWatch keeps warning while it stays on screen; switching apps pauses it."));
  openSheet("Route", body, () => { if (!nav.route && !starting) { preview = null; mapView.setRoute(null); } });
}

let starting = false;
async function startNav() {
  const r = preview;
  if (!r) return;
  starting = true;
  closeSheet();
  unlock();
  // pre-trip check (skipped if done within the hour or offline)
  await syncNow(false);
  starting = false;
  nav.start(r, dest);
  alerts.reset();
  preview = null;
  mapView.setRoute(nav.route.coords);
  mapView.setFollow(true);
  keepAwake();
  refreshLive(true);
  if (fix) onFix({ ...fix });
  if (params.has("sim")) simulate();
}

async function reroute(f) {
  if (!dest) return;
  say("Rerouting.", 1);
  try {
    const r = await computeRoute({ lat: f.lat, lon: f.lon, heading: f.heading, speed: f.speed }, dest);
    nav.start(r, dest);
    mapView.setRoute(r.coords);
  } catch (e) { toast("Could not reroute: " + e.message); }
}

function arrived() {
  setTimeout(() => endNav(), 4000);
}

function endNav() {
  nav.stop();
  dest = null;
  stopSim();
  mapView.setRoute(null);
  showNav(null);
  document.body.classList.remove("navigating");
}

function handoff(app) {
  const d = dest;
  if (!d) return;
  const url = app === "google" ? `https://www.google.com/maps/dir/?api=1&destination=${d.lat},${d.lon}&travelmode=driving`
    : app === "waze" ? `https://waze.com/ul?ll=${d.lat},${d.lon}&navigate=yes`
      : `https://maps.apple.com/?daddr=${d.lat},${d.lon}&dirflg=d`;
  window.open(url, "_blank");
}

$("#btn-end").addEventListener("click", () => { endNav(); say("Navigation ended.", 0); });
$("#btn-route-info").addEventListener("click", () => {
  if (!nav.route) return;
  const r = nav.route;
  const list = h("div", {}, r.steps.map((s) => h("div", { class: "row" },
    h("div", { style: "width:34px;height:34px;background:#14532d;border-radius:8px;padding:3px", html: arrowSvg(s) }),
    h("div", { class: "grow" }, h("div", { class: "t" }, s.text), h("div", { class: "s" }, fmtDist(s.at))))));
  openSheet("Directions", list);
});

// ------------------------------------------------------------------ search
$("#btn-search").addEventListener("click", openSearch);
function openSearch() {
  const input = h("input", { type: "search", placeholder: "Address, place, suburb, or lat, lon", autocomplete: "off", enterkeyhint: "search" });
  const results = h("div", {});
  let ctrl = null, t = null;
  const fav = settings.get("favs", []);
  const recent = settings.get("recent", []);
  const show = (items, note) => {
    results.replaceChildren(...items.map((r) => h("div", { class: "row", onclick: () => choose(r) },
      h("div", { class: "grow" }, h("div", { class: "t" }, r.name), h("div", { class: "s" }, [r.ctx, r.kind && r.kind !== "road" ? r.kind : "", r.src === "online" ? "online" : ""].filter(Boolean).join(" · "))),
      r.d !== undefined ? h("span", { class: "muted small" }, fmtDist(r.d)) : null)), note ? h("p", { class: "small muted" }, note) : "");
  };
  const near = fix || settings.get("lastPos", null);
  const addD = (arr) => arr.map((r) => ({ ...r, d: near ? dist(near.lat, near.lon, r.lat, r.lon) : undefined }));
  const run = async () => {
    const q = input.value.trim();
    if (!q) { show(addD([...fav.map((f) => ({ ...f, ctx: "★ saved" })), ...recent]), recent.length ? "" : "Long-press the map to pick a spot."); return; }
    const c = parseCoords(q);
    if (c) { show([c]); return; }
    const off = await searchOffline(q, packs, near);
    show(addD(off), packs.readyStates("places").length ? "" : "Offline search needs a downloaded state pack.");
    if (navigator.onLine && q.length >= 3) {
      ctrl && ctrl.abort();
      ctrl = new AbortController();
      try {
        const on = await searchOnline(q, near, ctrl.signal);
        show(addD([...off.slice(0, 8), ...on]));
      } catch (e) { /* offline or aborted */ }
    }
  };
  input.addEventListener("input", () => { clearTimeout(t); t = setTimeout(run, 250); });
  const choose = (r) => {
    const rec = [r, ...recent.filter((x) => x.name !== r.name)].slice(0, 8).map(({ d, score, ...x }) => x);
    settings.set("recent", rec);
    planTo(r);
  };
  openSheet("Where to?", h("div", {}, input, results));
  run();
  setTimeout(() => input.focus(), 50);
}

// ------------------------------------------------------------------ map taps
function pick(f) {
  const p = f.properties;
  if (f.layer.id === "rw-dyn") {
    const it = store.dyn.find((d) => d.id === p.id);
    if (!it) return;
    const kids = [h("div", { class: "row" }, h("div", { style: "font-size:30px" }, it.emoji), h("div", { class: "grow" },
      h("div", { class: "t" }, it.title), h("div", { class: "s" }, [it.sub, it.desc].filter(Boolean).join(" · ")), h("div", { class: "s" }, "Source: " + it.src)))];
    if (it.kind === "report" && !it.mine) kids.push(h("div", { class: "btns" },
      h("button", { class: "btn", onclick: () => vote(it, "up") }, "👍 Still there"), h("button", { class: "btn", onclick: () => vote(it, "down") }, "👎 Gone")));
    if (it.url) kids.push(h("p", {}, h("a", { href: it.url, target: "_blank" }, "More information")));
    openSheet(it.kind === "incident" ? "Incident" : "Report", h("div", {}, kids));
    return;
  }
  if (f.layer.id === "rw-webcams") {
    const w = store.webcams.find((x) => x.id === p.id);
    if (!w) return;
    const img = navigator.onLine && w.img ? h("img", { src: w.img + (w.img.includes("?") ? "&" : "?") + "t=" + Math.floor(Date.now() / 60000),
      alt: w.title, style: "width:100%;border-radius:10px;margin-top:8px;background:#0002;min-height:120px" }) :
      h("p", { class: "small muted" }, "The picture loads when you have internet.");
    openSheet("Traffic camera", h("div", {},
      h("div", { class: "t" }, w.title), h("div", { class: "s" }, [w.dir, w.area].filter(Boolean).join(" · ")),
      img, h("p", { class: "small muted" }, "Source: " + w.src + ". These cameras show traffic. They do not issue fines.")));
    return;
  }
  const t = TYPE[p.type] || {};
  const man = settings.get("manifest", {}) || {};
  const srcName = (man.source_names || {})[p.src] || p.src;
  const notes = [];
  if (p.flags & 4) notes.push("position matched to OpenStreetMap");
  if (p.flags & 8) notes.push("position approximate");
  if (p.flags & 1) notes.push("school zone");
  if (p.flags & 2) notes.push("site listed as parked");
  if (p.area) notes.push(`only the suburb is known: somewhere within about ${(p.r / 1000).toFixed(0)} km`);
  openSheet(t.label || "Camera", h("div", {},
    h("div", { class: "row" }, h("div", { class: "legend-dot", style: `background:${t.color};width:40px;height:40px;font-size:15px` }, t.icon),
      h("div", { class: "grow" }, h("div", { class: "t" }, p.label), h("div", { class: "s" }, "Source: " + srcName), notes.length ? h("div", { class: "s" }, notes.join(" · ")) : null)),
    t.kind === "zone" ? h("p", { class: "small muted" }, "The whole road inside the listed suburb lights up, because the official list gives only the road and suburb, not the exact spot.") : null));
}

async function vote(it, v) {
  try { await voteReport({ worker: workerUrl(), id: it.id, vote: v }); toast("Thanks!"); closeSheet(); refreshLive(true); }
  catch (e) { toast(e.message); }
}

function longPress(ll) {
  const d = { name: "Dropped pin", ctx: `${ll.lat.toFixed(5)}, ${ll.lng.toFixed(5)}`, lat: ll.lat, lon: ll.lng, kind: "point" };
  openSheet("This spot", h("div", {},
    h("p", { class: "muted" }, d.ctx),
    h("div", { class: "btns" },
      h("button", { class: "btn primary", onclick: () => planTo(d) }, "Directions here"),
      h("button", { class: "btn", onclick: () => { const f = settings.get("favs", []); f.unshift({ ...d, name: prompt("Name for this place", "Saved place") || "Saved place" }); settings.set("favs", f.slice(0, 30)); toast("Saved"); closeSheet(); } }, "★ Save"),
      h("button", { class: "btn", onclick: () => openReport({ lat: d.lat, lon: d.lon, heading: null }) }, "Report here"))));
}

// ------------------------------------------------------------------ reports
$("#btn-report").addEventListener("click", () => openReport(null));
function openReport(at) {
  const share = cfg().shareReports && !!workerUrl();
  const grid = h("div", { class: "grid" }, Object.entries(REPORT).map(([type, r]) => h("button", { class: "tile", onclick: () => doReport(type, at) },
    h("span", { class: "e" }, r.emoji), r.label)));
  openSheet("Report", h("div", {}, grid,
    h("p", { class: "small muted" }, share ? "Shared with other RoadWatch drivers for a few hours (fixed cameras for 30 days). Also saved on this phone." :
      workerUrl() ? "Sharing is off (Settings). Saved on this phone only." : "Saved on this phone. Sharing needs the Worker address in Settings.")));
}

async function doReport(type, at) {
  const p = at || fix;
  if (!p) { toast("Waiting for your location…"); return; }
  closeSheet();
  const share = cfg().shareReports && !!workerUrl();
  await addReport({ type, lat: p.lat, lon: p.lon, heading: at ? null : p.heading }, { worker: workerUrl(), share });
  beep("soft");
  toast(`${REPORT[type].label} reported${share ? (navigator.onLine ? " and shared" : "; it will be shared when you have signal") : ""}.`);
  mergeDynamic();
}

// ------------------------------------------------------------------ buttons
$("#btn-center").addEventListener("click", () => { mapView.setFollow(true); if (fix) mapView.followTo(fix, !!nav.route); });
$("#btn-mute").addEventListener("click", () => {
  const on = !cfg().voice;
  setCfg({ voice: on });
  settings.set("voice", on);
  $("#btn-mute").textContent = on ? "🔊" : "🔇";
  if (!on) stopSpeech();
  toast(on ? "Voice on" : "Voice off (sounds still play)");
});
$("#btn-mute").textContent = cfg().voice ? "🔊" : "🔇";
$("#btn-menu").addEventListener("click", openMenu);

// ------------------------------------------------------------------ menu
function openMenu() {
  const m = settings.get("manifest", null);
  const item = (icon, t, s, fn) => h("div", { class: "row", onclick: fn }, h("div", { style: "font-size:24px;width:32px;text-align:center" }, icon),
    h("div", { class: "grow" }, h("div", { class: "t" }, t), s ? h("div", { class: "s" }, s) : null), h("span", { class: "muted" }, "›"));
  openSheet("Menu", h("div", {},
    item("🗺️", "Offline packs", `${packs.readyStates("tiles").join(", ") || "none"} downloaded`, renderPacks),
    item("🔄", "Update camera data now", `Last check ${ago(settings.get("lastSync", 0))}`, async () => { closeSheet(); toast("Checking all sources…"); await syncNow(true); }),
    item("📊", "Data and sources", m ? `Built ${ago(Date.parse(m.generated))}` : "not downloaded yet", renderData),
    item("🎨", "Map legend", "What the colours mean", renderLegend),
    item("📝", "My reports", `${myReports().length} saved on this phone`, renderMine),
    item("⚙️", "Settings", "Voice, warnings, map, Worker address", renderSettings),
    item("🧪", "Test drive", "Simulate driving the current route", () => { closeSheet(); if (!nav.route && !preview) toast("Plan a route first, then pick Test drive."); else { if (!nav.route) startNav(); simulate(); } }),
    item("ℹ️", "About", "Licences and limits", renderAbout)));
}

function renderPacks() {
  const body = h("div", {});
  const info = packs.info;
  if (!info) body.append(h("p", { class: "muted" }, "Pack list not downloaded yet. Connect to the internet and tap Update camera data."));
  if (!workerUrl()) body.append(h("p", { class: "small muted" }, "Downloads need the Worker address (Settings)."));
  for (const st of Object.keys(STATES)) {
    const s = packs.status(st);
    const total = Object.values(s).reduce((a, k) => a + (k.bytes || 0), 0);
    const done = Object.values(s).filter((k) => k.remote).every((k) => k.done && !k.update);
    const running = Object.values(s).some((k) => k.running);
    const got = Object.values(s).reduce((a, k) => a + (k.done ? k.bytes : k.pos || 0), 0);
    const any = Object.values(s).some((k) => k.done || k.pos);
    const card = h("div", { class: "row", style: "display:block" },
      h("div", { style: "display:flex;align-items:center;gap:8px" },
        h("div", { class: "grow" }, h("div", { class: "t" }, STATES[st].name), h("div", { class: "s" },
          Object.entries(KINDS).map(([k, label]) => `${label} ${mb(s[k].bytes)}${s[k].done ? (s[k].update ? " (update)" : " ✓") : ""}`).join(" · "))),
        running ? h("button", { class: "btn small", onclick: () => packs.pause(st) }, "Pause")
          : !done && info && info.states[st] ? h("button", { class: "btn small primary", onclick: () => dl(st) }, any ? "Resume" : `Get ${mb(total)}`) : null,
        any && !running ? h("button", { class: "btn small", onclick: async () => { if (confirm(`Delete ${STATES[st].name} offline pack?`)) { await packs.remove(st); loadGraphs(); renderPacks(); } } }, "Delete") : null),
      any && !done ? h("div", { class: "bar" }, h("i", { style: `width:${Math.min(100, (got / Math.max(1, total)) * 100).toFixed(1)}%` })) : null);
    body.append(card);
  }
  storageInfo().then((si) => body.append(h("p", { class: "small muted" },
    `Storage used ${mb(si.usage)} of ${mb(si.quota)} available. ${si.persisted ? "Protected from automatic clean-up." : "Add the app to your Home Screen so iOS keeps the files."}`)));
  body.append(h("p", { class: "small muted" }, "Camera warnings for all three states always work offline after the first update. Packs add the offline map, directions and search."));
  if (info) body.append(h("p", { class: "small muted" }, `Packs built ${ago(Date.parse(info.built))}.`));
  openSheet("Offline packs", body);
}

async function dl(st) {
  try {
    await packs.download(st);
    toast(`${STATES[st].name} ready offline.`);
    loadGraphs();
    if (mapView) mapView.map.triggerRepaint();
  } catch (e) { toast("Download stopped: " + e.message + ". Tap Resume to continue.", 6000); }
}

function renderData() {
  const m = settings.get("manifest", null);
  const body = h("div", {});
  if (!m) { body.append(h("p", {}, "No data yet.")); openSheet("Data and sources", body); return; }
  body.append(h("p", { class: "small muted" }, `Data built ${new Date(m.generated).toLocaleString()} · last checked ${ago(settings.get("lastSync", 0))}`));
  for (const [st, s] of Object.entries(m.states || {})) {
    body.append(h("div", { class: "row" }, h("div", { class: "grow" }, h("div", { class: "t" }, STATES[st] ? STATES[st].name : st),
      h("div", { class: "s" }, `${s.points} cameras, ${s.zones} camera roads · ${s.missing} listed sites could not be placed`)),
      h("span", { class: "tag " + (store.versions[st] === s.v ? "ok" : "warn") }, store.versions[st] === s.v ? "on phone" : "not loaded")));
  }
  const c = store.counts();
  body.append(h("h3", {}, "Loaded on this phone"), h("div", {}, Object.entries(c).map(([t, n]) => h("div", { class: "row" },
    h("div", { class: "legend-dot", style: `background:${(TYPE[t] || {}).color}` }, (TYPE[t] || {}).icon), h("div", { class: "grow" }, (TYPE[t] || {}).label || t), h("b", {}, n)))));
  body.append(h("h3", {}, "Sources"));
  for (const [id, s] of Object.entries(m.sources || {})) {
    const name = (m.source_names || {})[id] || id;
    body.append(h("div", { class: "row" }, h("div", { class: "grow" }, h("div", { class: "t" }, name),
      h("div", { class: "s" }, s.ok ? `Read ${ago(Date.parse(s.fetched))}${s.manual ? " (manual file)" : ""}` : `Not read last run: ${s.error || "error"} — using the last good copy`),
      s.url && !s.manual ? h("a", { class: "s", href: s.url, target: "_blank" }, "Open source") : null),
      h("span", { class: "tag " + (s.ok ? "ok" : "bad") }, s.ok ? "OK" : "old")));
  }
  body.append(h("p", { class: "small muted" }, "OpenStreetMap camera positions fill gaps and make official positions exact where they match. Live incidents: QLDTraffic, Live Traffic NSW, VicTraffic."));
  openSheet("Data and sources", body);
}

function renderLegend() {
  openSheet("Map legend", h("div", {},
    Object.entries(TYPE).map(([t, v]) => h("div", { class: "row" }, h("div", { class: "legend-dot", style: `background:${v.color}` }, v.icon),
      h("div", { class: "grow" }, h("div", { class: "t" }, v.label), h("div", { class: "s" }, v.kind === "zone" ? "Lit-up road: the camera can be anywhere on it" : "Exact spot"))))
    , h("div", { class: "row" }, h("div", { style: "font-size:22px" }, "💥 🚧 🌊"), h("div", { class: "grow" }, h("div", { class: "t" }, "Live incidents"), h("div", { class: "s" }, "From the state traffic services"))),
    h("div", { class: "row" }, h("div", { style: "font-size:22px" }, "🚓 📸"), h("div", { class: "grow" }, h("div", { class: "t" }, "Driver reports"), h("div", { class: "s" }, "Shared by other drivers; tap to confirm or clear")))));
}

function renderMine() {
  const list = myReports();
  openSheet("My reports", h("div", {}, list.length ? list.map((r) => h("div", { class: "row" },
    h("div", { style: "font-size:24px" }, (REPORT[r.type] || REPORT.other).emoji),
    h("div", { class: "grow" }, h("div", { class: "t" }, (REPORT[r.type] || REPORT.other).label), h("div", { class: "s" },
      `${new Date(r.created * 1000).toLocaleString()} · ${r.pending ? "waiting to share" : r.remoteId ? "shared" : "on this phone"}`)))) : h("p", { class: "muted" }, "Nothing yet. Tap ＋ while driving to report.")));
}

function renderSettings() {
  const c = cfg();
  const sw = (label, key, sub) => {
    const inp = h("input", { type: "checkbox" });
    inp.checked = !!c[key];
    inp.addEventListener("change", () => { setCfg({ [key]: inp.checked }); settings.set(key, inp.checked); if (key === "includeParked") reloadCameras(); if (key === "webcams") refreshLayers(); if (key === "background") startGps(); });
    return h("label", { class: "switch" }, h("div", {}, h("div", {}, label), sub ? h("div", { class: "small muted" }, sub) : null), inp);
  };
  const typeSw = (t, label) => {
    const inp = h("input", { type: "checkbox" });
    inp.checked = c.alertTypes[t] !== false;
    inp.addEventListener("change", () => { const at = { ...cfg().alertTypes, [t]: inp.checked }; setCfg({ alertTypes: at }); });
    return h("label", { class: "switch" }, h("div", {}, label), inp);
  };
  const vsel = h("select", {}, h("option", { value: "" }, "Automatic (English – Australia)"), voices().map((v) => h("option", { value: v.name }, `${v.name} (${v.lang})`)));
  vsel.value = settings.get("voiceName", "");
  vsel.addEventListener("change", () => { settings.set("voiceName", vsel.value); say("This is the new voice.", 1); });
  const style = h("select", {}, ["auto", "dark", "light"].map((v) => h("option", { value: v }, v)));
  style.value = c.mapStyle;
  style.addEventListener("change", () => { setCfg({ mapStyle: style.value }); applyTheme(); mapView.setStyle(isDark()); });
  const tol = h("select", {}, [0, 3, 5, 10].map((v) => h("option", { value: v }, `${v} km/h over`)));
  tol.value = String(c.overSpeedTol);
  tol.addEventListener("change", () => setCfg({ overSpeedTol: Number(tol.value) }));
  const wurl = h("input", { type: "url", placeholder: "https://roadwatch.<you>.workers.dev", value: settings.get("workerUrl", "") || WORKER_URL });
  wurl.addEventListener("change", () => { settings.set("workerUrl", wurl.value.trim()); toast("Saved"); });
  openSheet("Settings", h("div", {},
    h("h3", {}, "Voice and sound"),
    sw("Spoken warnings and directions", "voice"), sw("Warning sounds", "chime"),
    h("div", { style: "padding:8px 0" }, vsel),
    h("button", { class: "btn small", onclick: () => { unlock(); say("Speed camera ahead, 400 metres.", 2); } }, "Test voice"),
    h("h3", {}, "Warn me about"),
    Object.entries(TYPE).map(([t, v]) => typeSw(t, v.label)),
    typeSw("incident", "Live incidents (crashes, closures, floods)"), typeSw("report", "Driver reports (police, mobile cameras…)"),
    sw("Include 'parked' Queensland mobile sites", "includeParked", "Listed but not in current use"),
    sw("Show traffic cameras (live pictures)", "webcams", "QLD and NSW. Victoria does not publish its camera feed."),
    NATIVE ? sw("Keep warning in the background", "background", "Warnings and directions continue with the screen off or in another app. Uses more battery.") : null,
    h("h3", {}, "Speed"),
    sw("Sound when over the speed limit", "overSpeed", "Limit from OpenStreetMap; shown only where known"),
    h("div", { style: "padding:8px 0" }, tol),
    h("h3", {}, "Map"), style,
    h("h3", {}, "Sharing"),
    sw("Share my reports with other drivers", "shareReports"),
    h("div", { class: "small muted", style: "margin:8px 0 4px" }, "Worker address (from your Cloudflare deploy)"), wurl,
    h("h3", {}, "Reset"),
    h("button", { class: "btn danger small", onclick: () => { if (confirm("Clear settings? Downloaded packs stay.")) { settings.del("cfg"); location.reload(); } } }, "Reset settings")));
}

function renderAbout() {
  openSheet("About", h("div", { class: "small" },
    h("p", {}, "RoadWatch combines official camera lists from the Queensland, NSW and Victorian governments with OpenStreetMap, live traffic incident feeds and reports from drivers. Lists can be out of date and mobile cameras move, so obey the limit everywhere."),
    h("p", {}, "Camera roads light up the whole listed road inside the suburb, because the lists give only road and suburb for mobile, trailer and phone-camera sites."),
    h("p", {}, "Use only with the phone in a fixed cradle and set your trip before driving. Learner and P1 drivers may not touch or use a phone at all while driving — check your state's rules."),
    h("p", {}, "Data: © State of Queensland (CC BY 4.0), © Transport for NSW / Revenue NSW (CC BY), © State of Victoria (CC BY 4.0), © OpenStreetMap contributors (ODbL), map tiles © Protomaps. Search: Photon (komoot). Online directions fallback: OSRM."),
    h("p", { class: "muted" }, `App folder ${BASE}`)));
}

async function reloadCameras() {
  await loadLocalCameras(store, { includeParked: cfg().includeParked });
  refreshLayers();
}

// ------------------------------------------------------------------ theme + screen
function isDark() {
  const s = cfg().mapStyle;
  if (s === "auto") { const hr = new Date().getHours(); return hr < 7 || hr >= 18; }
  return s === "dark";
}
function applyTheme() { document.body.classList.toggle("light", !isDark()); }

// ------------------------------------------------------------------ iOS app (AltStore build)
// The app's own engine keeps warning and guiding while the screen is off or another app is open.
// Before the web view sleeps it gets the route, progress and settings; on return it hands back progress.
const nativeSent = {};
async function pushCamerasToNative() {
  if (!NATIVE) return;
  for (const st of Object.keys(STATES)) {
    const v = store.versions[st];
    if (!v || nativeSent[st] === v) continue;
    const d = await readJSON("data", `cameras-${st}.json`).catch(() => null);
    if (d && post({ op: "cameras", state: st, v, json: JSON.stringify(d) })) nativeSent[st] = v;
  }
}

function handoffState() {
  const r = nav.route;
  return {
    at: Date.now(),
    cfg: cfg(),
    prefs: { voice: settings.get("voice", true), chime: settings.get("chime", true), volume: settings.get("volume", 1), voiceName: settings.get("voiceName", "") },
    dyn: store.dyn.slice(0, 3000),
    route: r ? { id: r.distance.toFixed(1) + ":" + r.coords.length, coords: r.coords, cum: Array.from(r.cum), info: r.info ? Array.from(r.info) : null,
      steps: r.steps, distance: r.distance, duration: r.duration } : null,
    nav: r ? { idx: nav.idx, along: nav.along, stepK: nav.stepK, spoken: [...nav.spoken], arrived: nav.arrived } : null,
    alerts: { cool: [...alerts.cool], state: [...alerts.state], road: alerts.road },
    last: fix,
  };
}

function sendHandoff() {
  if (NATIVE) post({ op: "handoff", json: JSON.stringify(handoffState()) });
}

// Called by the app when it comes back to the front, with what happened meanwhile.
function resume(s) {
  if (!s) return;
  if (s.alerts) {
    for (const [k, u] of s.alerts.cool || []) if (!(alerts.cool.get(k) >= u)) alerts.cool.set(k, u);
    for (const [k, v] of s.alerts.state || []) alerts.state.set(k, v);
  }
  const r = nav.route;
  if (r && s.nav && s.routeId === r.distance.toFixed(1) + ":" + r.coords.length) {
    nav.idx = s.nav.idx; nav.along = s.nav.along; nav.stepK = s.nav.stepK; nav.spoken = new Map(s.nav.spoken);
    if (s.nav.arrived && !nav.arrived) { nav.arrived = true; arrived(); }
  }
  if (s.last) onFix(s.last);
}

async function keepAwake() {
  if (NATIVE) post({ op: "awake", on: true });
  try { if ("wakeLock" in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener("release", () => (wakeLock = null)); } } catch (e) { /* not allowed */ }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") { keepAwake(); refreshLive(false); syncNow(false); }
  else sendHandoff();
});

// ------------------------------------------------------------------ simulated drive (test at home)
function simulate() {
  stopSim();
  if (!nav.route) return;
  const r = nav.route;
  let s = 0;
  const speed = Number(params.get("simspeed") || 16);
  const step = Number(params.get("simstep") || 1000);
  let i = 0;
  toast("Test drive running. Tap End to stop.");
  simTimer = setInterval(() => {
    s += speed * (step / 1000);
    while (i < r.cum.length - 2 && r.cum[i + 1] < s) i++;
    if (s >= r.distance) { stopSim(); return; }
    const t = (s - r.cum[i]) / Math.max(0.01, r.cum[i + 1] - r.cum[i]);
    const a = r.coords[i], b = r.coords[i + 1];
    onFix({ lat: a[0] + t * (b[0] - a[0]), lon: a[1] + t * (b[1] - a[1]), acc: 5, speed, heading: bearing(a[0], a[1], b[0], b[1]), t: Date.now() });
  }, step);
}
function stopSim() { if (simTimer) { clearInterval(simTimer); simTimer = null; } }

// test hooks
window.RW = { store, packs, nav, alerts, onFix, nativeFix: (f) => onFix(f), handoff: () => JSON.stringify(handoffState()), resume, planTo, startNav, simulate, syncNow, refreshLive, rpc, settings, loadGraphs, start, get map() { return mapView; } };

boot().catch((e) => { console.error(e); $("#start-status").textContent = "Start-up problem: " + e.message; });
