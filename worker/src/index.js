// RoadWatch Worker (Cloudflare).
//
//   GET  /sync                 pre-trip check: newest data manifest, live source check,
//                              starts a GitHub rebuild when an official list changed (max hourly)
//   GET  /incidents?bbox=w,s,e,n   live incidents: QLDTraffic, Live Traffic NSW, VIC disruptions
//   GET  /reports?bbox=w,s,e,n     shared user reports (police, cameras, hazards)
//   POST /reports              add a report {type, lat, lon, heading?, note?}
//   POST /reports/:id/vote     {vote: "up" | "down"}
//   GET  /webcams?bbox=w,s,e,n     live traffic cameras (QLDTraffic, Live Traffic NSW) with image links
//   GET  /pack/<file>          offline pack download from the GitHub release (CORS + Range)
//   GET  /health
//
// Bindings (wrangler.toml): DB (D1). Vars: GITHUB_REPO, PAGES_URL, ALLOW_ORIGIN.
// Secrets (optional): GH_TOKEN, QLD_API_KEY, NSW_API_KEY, VIC_API_KEY.
// VIC_API_KEY: Transport Victoria Open Data Portal key (opendata-signup.transport.vic.gov.au,
// then My Account -> Profile -> API tokens). Keys from the old Data Exchange Platform stopped working in Sept 2025.

const QLD_PUBLIC_KEY = "3e83add325cbb69ac4d8e5bf433d770b"; // published in the QLDTraffic API spec
const UA = "RoadWatchWorker/1.0 (personal road-safety map)";

const REPORT_TYPES = {
  police: { ttl: 2 * 3600, label: "Police" },
  mobile_camera: { ttl: 3 * 3600, label: "Mobile speed camera" },
  phone_camera: { ttl: 6 * 3600, label: "Phone / seatbelt camera" },
  speed_camera: { ttl: 30 * 86400, label: "Fixed speed camera" },
  red_light: { ttl: 30 * 86400, label: "Red light camera" },
  crash: { ttl: 2 * 3600, label: "Crash" },
  hazard: { ttl: 3 * 3600, label: "Hazard" },
  roadworks: { ttl: 24 * 3600, label: "Roadworks" },
  traffic: { ttl: 3600, label: "Heavy traffic" },
  other: { ttl: 2 * 3600, label: "Other" },
};

// ---------------------------------------------------------------- helpers

function cors(env, req) {
  const allow = env.ALLOW_ORIGIN || "*";
  const origin = req.headers.get("Origin") || "";
  const ok = allow === "*" || allow.split(",").map((s) => s.trim()).includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? (allow === "*" ? "*" : origin) : "null",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Range",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, ETag",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(env, req, body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors(env, req), ...extra },
  });
}

function parseBbox(s) {
  if (!s) return null;
  const v = s.split(",").map(Number);
  if (v.length !== 4 || v.some((x) => !Number.isFinite(x))) return null;
  const [w, so, e, n] = v;
  if (e - w > 25 || n - so > 25) return null; // keep queries reasonable
  return { w, s: so, e, n };
}

const inBbox = (b, lat, lon) => !b || (lat >= b.s && lat <= b.n && lon >= b.w && lon <= b.e);

// Cache upstream responses per Cloudflare location.
async function cachedFetch(ctx, key, ttl, fn) {
  const cache = caches.default;
  const ck = new Request("https://cache.roadwatch/" + encodeURIComponent(key));
  const hit = await cache.match(ck);
  if (hit) return hit.json();
  const data = await fn();
  ctx.waitUntil(
    cache.put(ck, new Response(JSON.stringify(data), { headers: { "Cache-Control": `max-age=${ttl}` } })),
  );
  return data;
}

async function kvGet(env, k) {
  if (!env.DB) return null;
  const r = await env.DB.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first();
  return r ? JSON.parse(r.v) : null;
}
async function kvSet(env, k, v) {
  if (!env.DB) return;
  await env.DB.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .bind(k, JSON.stringify(v)).run();
}

async function sha(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- /sync

// Cheap checks that tell us whether an official list changed since the last build.
const SOURCE_CHECKS = [
  { id: "qld_mobile", url: "https://www.data.qld.gov.au/api/3/action/package_show?id=active-mobile-speed-camera-sites", pick: (j) => j.result.metadata_modified },
  { id: "nsw_cameras", url: "https://opendata.transport.nsw.gov.au/data/api/3/action/package_show?id=nsw-speed-cameras", pick: (j) => j.result.metadata_modified },
  { id: "vic_mobile_ckan", url: "https://discover.data.vic.gov.au/api/3/action/package_show?id=road-safety-camera-network-mobile-camera-locations", pick: (j) => j.result.metadata_modified },
  { id: "vic_dds_ckan", url: "https://discover.data.vic.gov.au/api/3/action/package_show?id=mobile-phone-and-seatbelt-detection-camera-locations", pick: (j) => j.result.metadata_modified },
  { id: "vic_mobile_page", url: "https://www.vic.gov.au/approved-mobile-camera-locations", text: true, pick: (t) => (t.match(/Mobile-Camera-Locations[^"']*\.xlsx?/gi) || []).sort().pop() },
  { id: "vic_dds_page", url: "https://www.vic.gov.au/mobile-phone-and-seatbelt-detection-camera-locations", text: true, pick: (t) => (t.match(/DDS_camera_locations[^"']*\.xlsx?/gi) || []).sort().pop() },
  { id: "qld_fixed_page", url: "https://www.qld.gov.au/transport/safety/fines/speed/location", text: true, pick: async (t) => sha((t.match(/<table[\s\S]*?<\/table>/i) || [""])[0]) },
];

async function checkSources() {
  const out = {};
  await Promise.all(SOURCE_CHECKS.map(async (c) => {
    try {
      const r = await fetch(c.url, { headers: { "User-Agent": UA }, cf: { cacheTtl: 600 } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const body = c.text ? await r.text() : await r.json();
      out[c.id] = await c.pick(body);
    } catch (e) {
      out[c.id] = null;
    }
  }));
  return out;
}

async function triggerRebuild(env, reason) {
  if (!env.GH_TOKEN || !env.GITHUB_REPO) return { ok: false, why: "no GH_TOKEN/GITHUB_REPO" };
  const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json",
      "User-Agent": UA, "Content-Type": "application/json",
    },
    body: JSON.stringify({ event_type: "refresh", client_payload: { reason } }),
  });
  return { ok: r.status === 204, status: r.status };
}

async function sync(req, env, ctx) {
  const now = Date.now();
  const pages = (env.PAGES_URL || "").replace(/\/$/, "");
  let manifest = null;
  if (pages) {
    try {
      const r = await fetch(pages + "/data/manifest.json?t=" + Math.floor(now / 60000), { cf: { cacheTtl: 60 } });
      if (r.ok) manifest = await r.json();
    } catch (e) { /* app falls back to Pages directly */ }
  }
  // Live source check: at most once an hour across all users.
  const state = (await kvGet(env, "sources")) || { checked: 0, values: {}, triggered: 0 };
  let changed = [];
  let rebuild = null;
  if (now - state.checked > 3600 * 1000) {
    const values = await checkSources();
    for (const [k, v] of Object.entries(values)) {
      if (v && state.values[k] && state.values[k] !== v) changed.push(k);
      if (v) state.values[k] = v;
    }
    state.checked = now;
    if (changed.length && now - state.triggered > 3600 * 1000) {
      rebuild = await triggerRebuild(env, "source change: " + changed.join(", "));
      if (rebuild.ok) state.triggered = now;
    }
    ctx.waitUntil(kvSet(env, "sources", state));
  }
  return json(env, req, {
    now: new Date(now).toISOString(), manifest,
    sourcesCheckedAt: new Date(state.checked).toISOString(), changed, rebuild,
    rebuildRunning: now - state.triggered < 40 * 60 * 1000,
  }, 200, { "Cache-Control": "no-store" });
}

// ---------------------------------------------------------------- /incidents

function geomPoint(g) {
  if (!g) return null;
  if (g.type === "Point") return [g.coordinates[1], g.coordinates[0]];
  if (g.type === "LineString") { const c = g.coordinates[Math.floor(g.coordinates.length / 2)]; return [c[1], c[0]]; }
  if (g.type === "MultiPoint") return [g.coordinates[0][1], g.coordinates[0][0]];
  if (g.type === "MultiLineString") return geomPoint({ type: "LineString", coordinates: g.coordinates[0] });
  if (g.type === "GeometryCollection") return geomPoint(g.geometries[0]);
  return null;
}

function geomLines(g) {
  if (!g) return [];
  if (g.type === "LineString") return [g.coordinates];
  if (g.type === "MultiLineString") return g.coordinates;
  if (g.type === "GeometryCollection") return g.geometries.flatMap(geomLines);
  return [];
}

const slim = (lines) => lines.slice(0, 6).map((l) => l.filter((_, i) => i % Math.max(1, Math.floor(l.length / 60)) === 0 || i === l.length - 1).map(([x, y]) => [+y.toFixed(5), +x.toFixed(5)]));

function category(s) {
  s = (s || "").toLowerCase();
  if (/crash|collision|accident/.test(s)) return "crash";
  if (/flood|water over/.test(s)) return "flood";
  if (/fire|smoke/.test(s)) return "fire";
  if (/roadwork|road work|works/.test(s)) return "roadworks";
  if (/closed|closure/.test(s)) return "closure";
  if (/event/.test(s)) return "event";
  if (/congestion|traffic/.test(s)) return "traffic";
  return "hazard";
}

async function qldIncidents(env) {
  const key = env.QLD_API_KEY || QLD_PUBLIC_KEY;
  const r = await fetch(`https://api.qldtraffic.qld.gov.au/v2/events?apikey=${key}`, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error("QLDTraffic HTTP " + r.status);
  const j = await r.json();
  return (j.features || []).map((f) => {
    const p = f.properties || {};
    const pt = geomPoint(f.geometry);
    if (!pt) return null;
    const rs = p.road_summary || {};
    return {
      id: "qld:" + p.id, src: "QLDTraffic", cat: category(p.event_type + " " + p.event_subtype),
      title: [p.event_type, p.event_subtype && p.event_subtype !== "N/A" ? p.event_subtype : ""].filter(Boolean).join(" – "),
      road: [rs.road_name, rs.locality].filter(Boolean).join(", "),
      desc: [p.description, p.impact && p.impact.impact_subtype, p.advice].filter(Boolean).join(". "),
      lat: pt[0], lon: pt[1], lines: slim(geomLines(f.geometry)),
      priority: p.event_priority, updated: p.last_updated, url: p.web_link || null,
    };
  }).filter(Boolean);
}

async function nswIncidents(env) {
  // No key: report it, so the status does not look like "ok, nothing there".
  if (!env.NSW_API_KEY) throw new Error("NSW_API_KEY not set");
  const kinds = ["incident", "roadwork", "fire", "flood", "majorevent", "alpine"];
  const all = await Promise.all(kinds.map(async (k) => {
    const r = await fetch(`https://api.transport.nsw.gov.au/v1/live/hazards/${k}/open`, {
      headers: { Authorization: `apikey ${env.NSW_API_KEY}`, Accept: "application/json", "User-Agent": UA },
    });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.features || []).map((f) => {
      const p = f.properties || {};
      const pt = geomPoint(f.geometry);
      if (!pt) return null;
      const road = (p.roads || [])[0] || {};
      return {
        id: "nsw:" + (f.id || p.id), src: "Live Traffic NSW",
        cat: k === "incident" ? category(p.mainCategory || p.displayName) : category(k),
        title: p.displayName || p.mainCategory || k, road: [road.mainStreet, road.suburb].filter(Boolean).join(", "),
        desc: (p.headline || "").replace(/<[^>]+>/g, ""), lat: pt[0], lon: pt[1], lines: slim(geomLines(f.geometry)),
        priority: p.isMajor ? "High" : "Normal", updated: p.lastUpdated ? new Date(p.lastUpdated).toISOString() : null,
        url: "https://www.livetraffic.com/",
      };
    }).filter(Boolean);
  }));
  return all.flat();
}

async function vicIncidents(env) {
  // No key: report it, so the status does not look like "ok, nothing there".
  if (!env.VIC_API_KEY) throw new Error("VIC_API_KEY not set");
  const out = [];
  for (let page = 1; page <= 5; page++) {
    const r = await fetch(`https://api.opendata.transport.vic.gov.au/api/opendata/roads/disruptions/unplanned/v3?page=${page}&limit=500`, {
      headers: { KeyID: env.VIC_API_KEY, Accept: "application/json", "User-Agent": UA },
    });
    // Page 1 fails: report it. A bad key must not look like "no incidents".
    if (!r.ok) {
      if (page === 1) throw new Error(`VIC HTTP ${r.status}`);
      break;
    }
    const j = await r.json();
    const feats = (j.data && j.data.features) || j.features;
    // Unknown response shape: report its top-level keys, so the parser can be fixed.
    if (!Array.isArray(feats)) {
      if (page === 1) throw new Error("VIC unexpected response, keys: " + Object.keys(j || {}).join(","));
      break;
    }
    for (const f of feats) {
      const p = f.properties || {};
      const pt = geomPoint(f.geometry);
      if (!pt) continue;
      const ref = p.reference || {};
      out.push({
        id: "vic:" + (p.id || p.eventId + ":" + p.impactId), src: "VicTraffic",
        cat: category((p.eventType || "") + " " + (p.eventSubType || "")),
        title: [p.eventType, p.eventSubType].filter(Boolean).join(" – "),
        road: [p.closedRoadName || ref.localRoadName, ref.startIntersectionLocality].filter(Boolean).join(", "),
        desc: p.description || "", lat: pt[0], lon: pt[1], lines: slim(geomLines(f.geometry)),
        priority: p.numberLanesImpacted ? "High" : "Normal", updated: p.lastUpdated || null,
        url: "https://traffic.vicroads.vic.gov.au/",
      });
    }
    const meta = j.meta || {};
    if (!meta.total_pages || page >= meta.total_pages) break;
  }
  return out;
}

async function incidents(req, env, ctx) {
  const url = new URL(req.url);
  const bbox = parseBbox(url.searchParams.get("bbox"));
  const feeds = { qld: qldIncidents, nsw: nswIncidents, vic: vicIncidents };
  const status = {};
  const lists = await Promise.all(Object.entries(feeds).map(async ([k, fn]) => {
    try {
      const v = await cachedFetch(ctx, "inc:" + k, 180, () => fn(env));
      status[k] = { ok: true, count: v.length };
      return v;
    } catch (e) {
      status[k] = { ok: false, error: String(e.message || e).slice(0, 200) };
      return [];
    }
  }));
  const items = lists.flat().filter((i) => inBbox(bbox, i.lat, i.lon));
  return json(env, req, { at: new Date().toISOString(), status, items }, 200, { "Cache-Control": "max-age=60" });
}

// ---------------------------------------------------------------- /webcams

async function qldWebcams(env) {
  const key = env.QLD_API_KEY || QLD_PUBLIC_KEY;
  const r = await fetch(`https://api.qldtraffic.qld.gov.au/v1/webcams?apikey=${key}`, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error("QLDTraffic webcams HTTP " + r.status);
  const j = await r.json();
  return (j.features || []).map((f) => {
    const p = f.properties || {};
    const c = f.geometry && f.geometry.coordinates;
    if (!c) return null;
    // Field names follow the QLDTraffic API spec; the fallbacks cover older spec versions.
    const img = p.image_url || p.imageUrl || p.image || p.url || "";
    return { id: "qld:" + (p.id ?? f.id), src: "QLDTraffic", title: p.description || p.name || p.title || "Traffic camera",
      dir: p.direction || p.direction_facing || "", area: [p.locality, p.district].filter(Boolean).join(", "),
      lat: c[1], lon: c[0], img: String(img).replace(/^http:/, "https:") };
  }).filter(Boolean);
}

async function nswWebcams(env) {
  // No key: report it, so the status does not look like "ok, nothing there".
  if (!env.NSW_API_KEY) throw new Error("NSW_API_KEY not set");
  const r = await fetch("https://api.transport.nsw.gov.au/v1/live/cameras", {
    headers: { Authorization: `apikey ${env.NSW_API_KEY}`, Accept: "application/json", "User-Agent": UA },
  });
  if (!r.ok) throw new Error("Live Traffic cameras HTTP " + r.status);
  const j = await r.json();
  return (j.features || []).map((f) => {
    const p = f.properties || {};
    const c = f.geometry && f.geometry.coordinates;
    if (!c) return null;
    return { id: "nsw:" + (f.id || p.title), src: "Live Traffic NSW", title: p.title || p.view || "Traffic camera",
      dir: p.direction || p.view || "", area: p.region || "", lat: c[1], lon: c[0], img: String(p.href || p.image_url || "").replace(/^http:/, "https:") };
  }).filter(Boolean);
}

async function webcams(req, env, ctx) {
  const url = new URL(req.url);
  const bbox = parseBbox(url.searchParams.get("bbox"));
  const status = {};
  const lists = await Promise.all(Object.entries({ qld: qldWebcams, nsw: nswWebcams }).map(async ([k, fn]) => {
    try {
      const v = await cachedFetch(ctx, "cam:" + k, 900, () => fn(env));
      status[k] = { ok: true, count: v.length };
      return v;
    } catch (e) {
      status[k] = { ok: false, error: String(e.message || e).slice(0, 200) };
      return [];
    }
  }));
  // Victoria does not publish its traffic camera images.
  status.vic = { ok: false, error: "not published by the Victorian Government" };
  const items = lists.flat().filter((i) => inBbox(bbox, i.lat, i.lon));
  return json(env, req, { at: new Date().toISOString(), status, items }, 200, { "Cache-Control": "max-age=300" });
}

// ---------------------------------------------------------------- /reports

async function listReports(req, env) {
  const url = new URL(req.url);
  const b = parseBbox(url.searchParams.get("bbox"));
  if (!b) return json(env, req, { error: "bbox required (w,s,e,n)" }, 400);
  const now = Math.floor(Date.now() / 1000);
  const r = await env.DB.prepare(
    "SELECT id, type, lat, lon, heading, note, created, expires, up, down FROM reports " +
    "WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? AND expires > ? ORDER BY created DESC LIMIT 500",
  ).bind(b.s, b.n, b.w, b.e, now).all();
  return json(env, req, { at: new Date().toISOString(), items: r.results || [] }, 200, { "Cache-Control": "no-store" });
}

async function addReport(req, env) {
  let body;
  try { body = await req.json(); } catch (e) { return json(env, req, { error: "bad json" }, 400); }
  const t = REPORT_TYPES[body.type];
  const lat = Number(body.lat), lon = Number(body.lon);
  if (!t) return json(env, req, { error: "unknown type" }, 400);
  if (!(lat > -45 && lat < -9 && lon > 112 && lon < 155)) return json(env, req, { error: "outside Australia" }, 400);
  const ip = req.headers.get("CF-Connecting-IP") || "0";
  const iphash = await sha(ip + (env.SALT || "roadwatch"));
  const now = Math.floor(Date.now() / 1000);
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM reports WHERE iphash = ? AND created > ?")
    .bind(iphash, now - 3600).first();
  if (recent && recent.n >= 30) return json(env, req, { error: "too many reports, try later" }, 429);
  // Same thing already reported within 150 m? Count it as a confirmation instead.
  const d = 0.0014;
  const dup = await env.DB.prepare(
    "SELECT id FROM reports WHERE type = ? AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? AND expires > ? LIMIT 1",
  ).bind(body.type, lat - d, lat + d, lon - d, lon + d, now).first();
  if (dup) {
    await env.DB.prepare("UPDATE reports SET up = up + 1, expires = MAX(expires, ?) WHERE id = ?")
      .bind(now + t.ttl, dup.id).run();
    return json(env, req, { ok: true, id: dup.id, merged: true });
  }
  const id = crypto.randomUUID().slice(0, 13);
  const heading = Number.isFinite(Number(body.heading)) ? Math.round(Number(body.heading)) % 360 : null;
  const note = String(body.note || "").replace(/[<>]/g, "").slice(0, 140);
  await env.DB.prepare(
    "INSERT INTO reports (id, type, lat, lon, heading, note, created, expires, up, down, iphash) VALUES (?,?,?,?,?,?,?,?,0,0,?)",
  ).bind(id, body.type, +lat.toFixed(6), +lon.toFixed(6), heading, note, now, now + t.ttl, iphash).run();
  return json(env, req, { ok: true, id });
}

async function voteReport(req, env, id) {
  let body = {};
  try { body = await req.json(); } catch (e) { /* empty */ }
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare("SELECT type, up, down FROM reports WHERE id = ?").bind(id).first();
  if (!row) return json(env, req, { error: "not found" }, 404);
  const ttl = (REPORT_TYPES[row.type] || REPORT_TYPES.other).ttl;
  if (body.vote === "up") {
    await env.DB.prepare("UPDATE reports SET up = up + 1, expires = MAX(expires, ?) WHERE id = ?").bind(now + ttl, id).run();
  } else if (body.vote === "down") {
    // Two more "gone" than "still there" votes removes it.
    if (row.down + 1 - row.up >= 2) await env.DB.prepare("DELETE FROM reports WHERE id = ?").bind(id).run();
    else await env.DB.prepare("UPDATE reports SET down = down + 1 WHERE id = ?").bind(id).run();
  } else return json(env, req, { error: "vote must be up or down" }, 400);
  return json(env, req, { ok: true });
}

// ---------------------------------------------------------------- /pack

async function pack(req, env, file) {
  if (!/^[A-Za-z0-9._-]+$/.test(file)) return json(env, req, { error: "bad file" }, 400);
  const url = new URL(req.url);
  const tag = url.searchParams.get("tag");
  const tagRe = new RegExp(env.TAG_PATTERN || "^packs-[0-9-]+$");
  if (!tag || !tagRe.test(tag) || !env.GITHUB_REPO) return json(env, req, { error: "bad tag" }, 400);
  const src = `https://github.com/${env.GITHUB_REPO}/releases/download/${tag}/${file}`;
  const headers = { "User-Agent": UA };
  const range = req.headers.get("Range");
  if (range) headers.Range = range;
  const r = await fetch(src, { headers, redirect: "follow", cf: { cacheTtl: 86400, cacheEverything: true } });
  const h = new Headers(cors(env, req));
  for (const k of ["Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"]) {
    const v = r.headers.get(k);
    if (v) h.set(k, v);
  }
  h.set("Content-Type", file.endsWith(".json") ? "application/json" : "application/octet-stream");
  h.set("Cache-Control", "public, max-age=86400");
  return new Response(r.body, { status: r.status, headers: h });
}

// ---------------------------------------------------------------- router

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(env, req) });
    try {
      const p = url.pathname.replace(/\/+$/, "") || "/";
      if (p === "/health") return json(env, req, { ok: true, db: !!env.DB, repo: env.GITHUB_REPO || null });
      if (p === "/sync") return sync(req, env, ctx);
      if (p === "/incidents") return incidents(req, env, ctx);
      if (p === "/webcams") return webcams(req, env, ctx);
      if (p === "/reports" && req.method === "GET") return listReports(req, env);
      if (p === "/reports" && req.method === "POST") return addReport(req, env);
      let m = p.match(/^\/reports\/([A-Za-z0-9-]+)\/vote$/);
      if (m && req.method === "POST") return voteReport(req, env, m[1]);
      m = p.match(/^\/pack\/([^/]+)$/);
      if (m && (req.method === "GET" || req.method === "HEAD")) return pack(req, env, m[1]);
      return json(env, req, { error: "not found" }, 404);
    } catch (e) {
      return json(env, req, { error: String(e.message || e) }, 500);
    }
  },

  // Optional cron: purge expired reports.
  async scheduled(event, env) {
    if (env.DB) await env.DB.prepare("DELETE FROM reports WHERE expires < ?").bind(Math.floor(Date.now() / 1000)).run();
  },
};
