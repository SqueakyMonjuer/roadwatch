// Pre-trip update. The full source check runs before a trip unless one ran in the last
// hour or there is no internet. Live incidents and reports refresh whenever online.

import { BASE, STATES } from "./config.js";
import { readJSON, settings, writeJSON } from "./store.js";

function timeout(ms) {
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}

export async function loadLocalCameras(store, opts) {
  for (const st of Object.keys(STATES)) {
    const d = await readJSON("data", `cameras-${st}.json`);
    if (d) store.setState(st, d, opts);
  }
  return store.versions;
}

export async function preTripSync({ store, packs, worker, force = false, opts = {} }) {
  const now = Date.now();
  const last = settings.get("lastSync", 0);
  const every = (settings.get("syncEveryMin", 60) || 60) * 60000;
  if (!navigator.onLine) return { skipped: "offline", last };
  if (!force && now - last < every && Object.keys(store.versions).length) return { skipped: "recent", last };
  let manifest = null, viaWorker = null;
  if (worker) {
    try {
      const r = await fetch(`${worker.replace(/\/$/, "")}/sync`, { signal: timeout(9000), cache: "no-store" });
      if (r.ok) { viaWorker = await r.json(); manifest = viaWorker.manifest; }
    } catch (e) { /* fall back to Pages */ }
  }
  if (!manifest) {
    const r = await fetch(`${BASE}data/manifest.json?t=${now}`, { signal: timeout(9000), cache: "no-store" });
    if (!r.ok) throw new Error("could not reach the data server");
    manifest = await r.json();
  }
  const updated = [];
  for (const [st, info] of Object.entries(manifest.states || {})) {
    if (store.versions[st] === info.v) continue;
    const r = await fetch(`${BASE}data/${info.file}?v=${info.v}`, { signal: timeout(30000) });
    if (!r.ok) continue;
    const d = await r.json();
    await writeJSON("data", info.file, d);
    store.setState(st, d, opts);
    updated.push(st);
  }
  if (manifest.packs) packs.setRemote(manifest.packs);
  settings.set("manifest", manifest);
  settings.set("lastSync", now);
  return { updated, manifest, worker: viaWorker, last: now };
}

export async function fetchLive({ worker, bbox }) {
  if (!worker || !navigator.onLine) return null;
  const w = worker.replace(/\/$/, "");
  const q = bbox.map((x) => x.toFixed(4)).join(",");
  const [inc, rep] = await Promise.all([
    fetch(`${w}/incidents?bbox=${q}`, { signal: timeout(10000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    fetch(`${w}/reports?bbox=${q}`, { signal: timeout(10000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  const out = { incidents: inc ? inc.items : null, reports: rep ? rep.items : null, status: inc && inc.status, at: Date.now() };
  if (out.incidents) settings.set("lastIncidents", { at: out.at, items: out.incidents.slice(0, 2000) });
  if (out.reports) settings.set("lastReports", { at: out.at, items: out.reports.slice(0, 1000) });
  return out;
}

// Live traffic cameras (pictures). Positions are kept so the icons still show offline.
export async function fetchWebcams({ worker, bbox }) {
  const keep = settings.get("webcams", { at: 0, items: [] });
  if (!worker || !navigator.onLine) return keep.items;
  const w = worker.replace(/\/$/, "");
  const r = await fetch(`${w}/webcams?bbox=${bbox.map((x) => x.toFixed(4)).join(",")}`, { signal: timeout(10000) })
    .then((x) => (x.ok ? x.json() : null)).catch(() => null);
  if (!r) return keep.items;
  const seen = new Map(keep.items.map((i) => [i.id, i]));
  for (const i of r.items) seen.set(i.id, i);
  const items = [...seen.values()].slice(-4000);
  settings.set("webcams", { at: Date.now(), items });
  return items;
}

// Own sightings are always kept on the phone; shared ones upload when there is signal.
export function myReports() {
  const week = Date.now() / 1000 - 7 * 86400;
  return settings.get("myReports", []).filter((r) => r.created > week);
}

export async function addReport(rep, { worker, share }) {
  const list = myReports();
  rep.id = "me-" + Math.random().toString(36).slice(2, 10);
  rep.created = Math.floor(Date.now() / 1000);
  rep.pending = !!share;
  list.unshift(rep);
  settings.set("myReports", list.slice(0, 300));
  if (share) await flushReports({ worker });
  return rep;
}

export async function flushReports({ worker }) {
  if (!worker || !navigator.onLine) return 0;
  const list = myReports();
  let n = 0;
  for (const r of list) {
    if (!r.pending) continue;
    try {
      const res = await fetch(`${worker.replace(/\/$/, "")}/reports`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: timeout(8000),
        body: JSON.stringify({ type: r.type, lat: r.lat, lon: r.lon, heading: r.heading, note: r.note || "" }),
      });
      if (res.ok) { r.pending = false; r.remoteId = (await res.json()).id; n++; }
    } catch (e) { break; }
  }
  settings.set("myReports", list);
  return n;
}

export async function voteReport({ worker, id, vote }) {
  if (!worker || !navigator.onLine) throw new Error("needs internet");
  const r = await fetch(`${worker.replace(/\/$/, "")}/reports/${encodeURIComponent(id)}/vote`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ vote }), signal: timeout(8000),
  });
  if (!r.ok) throw new Error("vote failed");
}
