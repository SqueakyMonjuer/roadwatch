// Destination search: offline index of the downloaded states, plus online search (Photon/OSM).

import { STATES } from "./config.js";
import { dist } from "./geo.js";
import { readJSON } from "./store.js";

const indexes = new Map(); // state -> {items, keys}
const norm = (s) => (s || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
  .replace(/[’'`]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const ABBR = { st: "street", rd: "road", ave: "avenue", av: "avenue", hwy: "highway", dr: "drive", pde: "parade",
  tce: "terrace", cres: "crescent", mt: "mount", ct: "court", pl: "place", bvd: "boulevard", mwy: "motorway", fwy: "freeway" };
const expand = (s) => norm(s).split(" ").map((w) => ABBR[w] || w).join(" ");

async function load(state, packs) {
  if (indexes.has(state)) return indexes.get(state);
  if (!packs.has(state, "places")) return null;
  const file = (packs.local()[state] || {}).places;
  const d = await readJSON("packs", file.file);
  if (!d) return null;
  const idx = { items: d.items, keys: d.items.map((it) => expand(it[0])), ctx: d.items.map((it) => norm(it[4])) };
  indexes.set(state, idx);
  return idx;
}

const KIND_RANK = { city: 0, town: 1, suburb: 2, village: 3, airport: 3, hospital: 4, shopping: 4, road: 5 };

export async function searchOffline(q, packs, near) {
  const parts = q.split(",").map((s) => expand(s)).filter(Boolean);
  if (!parts.length || parts[0].length < 2) return [];
  const [main, ctx] = parts;
  const out = [];
  for (const st of Object.keys(STATES)) {
    const idx = await load(st, packs);
    if (!idx) continue;
    for (let i = 0; i < idx.items.length; i++) {
      const k = idx.keys[i];
      let score = 0;
      if (k === main) score = 100;
      else if (k.startsWith(main)) score = 80;
      else if (k.includes(" " + main)) score = 60;
      else if (main.length >= 4 && k.includes(main)) score = 40;
      else continue;
      if (ctx) { if (idx.ctx[i].startsWith(ctx)) score += 30; else if (idx.ctx[i].includes(ctx)) score += 15; else score -= 50; }
      const it = idx.items[i];
      score -= (KIND_RANK[it[1]] ?? 4) * 2;
      if (near) score -= Math.min(30, dist(near.lat, near.lon, it[2], it[3]) / 20000);
      out.push({ score, name: it[0], kind: it[1], lat: it[2], lon: it[3], ctx: it[4], state: st, src: "offline" });
    }
  }
  out.sort((a, b) => b.score - a.score);
  // drop near-duplicates (same name, within 300 m)
  const res = [];
  for (const r of out) {
    if (res.some((x) => x.name === r.name && dist(x.lat, x.lon, r.lat, r.lon) < 300)) continue;
    res.push(r);
    if (res.length >= 25) break;
  }
  return res;
}

export async function searchOnline(q, near, signal) {
  if (!navigator.onLine) return [];
  const u = new URL("https://photon.komoot.io/api/");
  u.searchParams.set("q", q);
  u.searchParams.set("limit", "10");
  u.searchParams.set("lang", "en");
  u.searchParams.set("bbox", "112,-44,154.5,-9");
  if (near) { u.searchParams.set("lat", near.lat); u.searchParams.set("lon", near.lon); }
  const r = await fetch(u, { signal });
  if (!r.ok) return [];
  const j = await r.json();
  return (j.features || []).map((f) => {
    const p = f.properties;
    const name = [p.housenumber, p.street].filter(Boolean).join(" ") || p.name;
    const title = p.name && p.street && p.name !== p.street ? p.name : name;
    return { name: title || "Place", kind: p.osm_value || p.type, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0],
      ctx: [p.street && title !== p.street ? p.street : "", p.city || p.district || p.locality, p.state].filter(Boolean).join(", "), src: "online" };
  });
}

export function parseCoords(q) {
  const m = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (!m) return null;
  let a = +m[1], b = +m[2];
  if (a > 0 && b < 0) [a, b] = [b, a];
  if (a < -45 || a > -9 || b < 110 || b > 156) return null;
  return { name: `${a.toFixed(5)}, ${b.toFixed(5)}`, kind: "point", lat: a, lon: b, ctx: "Coordinates", src: "coords" };
}
