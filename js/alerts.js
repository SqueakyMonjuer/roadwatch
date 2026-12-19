// Decides what to warn about on each GPS fix.
//
// Fixed cameras: spoken warning when the camera is ahead (on the route, or in front of you
// when there is no route), a second chime when close, then quiet once passed.
// Camera roads (mobile sites, trailers, phone cameras, average speed zones): a warning
// before you turn onto one (with a route) and when you drive onto it; the banner stays
// up while you are on it.
// Live incidents and reports: one warning when they are ahead.

import { REPORT, INCIDENT, TYPE } from "./cameras.js";
import { angleDiff, bearing, dist, pointSeg, sayDist, fmtDist } from "./geo.js";
import { beep, say } from "./speech.js";

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

function roadOf(label) {
  // "Wynnum Rd, Tingalpa" -> "Wynnum Road"
  const r = (label || "").split(",")[0].replace(/\[.*?\]|\(.*?\)/g, "").trim();
  return r.replace(/\bRd\b/, "Road").replace(/\bSt\b/, "Street").replace(/\bHwy\b/, "Highway").replace(/\bMwy\b/, "Motorway")
    .replace(/\bDr\b/, "Drive").replace(/\bAve?\b/, "Avenue").replace(/\bPde\b/, "Parade").replace(/\bTce\b/, "Terrace")
    .replace(/\bCres\b/, "Crescent").replace(/\bFwy\b/, "Freeway").replace(/\bBvd\b/, "Boulevard")
    .replace(/ E$/, " East").replace(/ W$/, " West").replace(/ N$/, " North").replace(/ S$/, " South");
}

export class AlertEngine {
  constructor(store, getSettings) {
    this.store = store;
    this.cfg = getSettings;
    this.state = new Map();     // key -> {stage, seen, minD}
    this.cool = new Map();      // key -> until (ms)
    this.zoneHits = new Map();  // zone id -> consecutive fixes on it
    this.inZones = new Map();   // zone id -> {z, since, miss}
    this.banner = null;
    this.road = null;           // road under the car, from the offline graph (limit, class, tunnel)
  }

  enabled(type) {
    const t = this.cfg().alertTypes || {};
    return t[type] !== false;
  }

  cooling(key, now) {
    const u = this.cool.get(key);
    return u && u > now;
  }

  update(fix, nav) {
    const now = Date.now();
    const { lat, lon } = fix;
    const speed = fix.speed && fix.speed > 0 ? fix.speed : 0;
    const heading = speed > 1.5 && fix.heading !== null && !Number.isNaN(fix.heading) ? fix.heading : null;
    const R = clamp(speed * 30, 350, 1500);
    const seenNow = new Set();
    const ahead = [];

    // ---- point cameras
    for (const p of this.store.pointsNear(lat, lon, R + 60)) {
      if (!this.enabled(p.type)) continue;
      const red = p.type === "red_light" || p.type === "red_light_speed";
      // red light cameras sit at traffic lights, so route stretches on motorways or in tunnels
      // (which pass over or under them) are ignored when matching them
      const d = this.aheadDist(fix, heading, p.lat, p.lon, R, nav, red ? 28 : 40, red ? 3 : 1);
      if (d === null) continue;
      if (red && !(nav && nav.route) && this.road && (this.road.cls === "motorway" || this.road.tunnel)) continue;
      ahead.push({ key: "p:" + p.id, d, item: p, kind: "point", say: (TYPE[p.type] || {}).say || "Camera" });
    }
    // merge cameras of one intersection (several points within 60 m)
    ahead.sort((a, b) => a.d - b.d);

    for (const a of ahead) {
      if (this.cooling(a.key, now)) continue;
      seenNow.add(a.key);
      const st = this.state.get(a.key) || { stage: 0, minD: Infinity, first: now };
      if (st.stage === 0 && a.d <= R) {
        st.stage = 1;
        // one voice line for cameras at the same spot (e.g. red light + speed at one intersection)
        const group = ahead.filter((b) => b !== a && Math.abs(b.d - a.d) < 70 && !this.cooling(b.key, now) &&
          !((this.state.get(b.key) || {}).stage > 0));
        for (const b of group) this.state.set(b.key, { stage: 1, minD: b.d, first: now, d: b.d, seen: now });
        const types = new Set([a, ...group].map((x) => x.item.type));
        const red = types.has("red_light") || types.has("red_light_speed");
        const spd = types.has("fixed_speed") || types.has("red_light_speed");
        const phone = types.has("phone_seatbelt");
        const what = red && spd ? "Red light and speed camera" : red ? "Red light camera" : spd ? "Speed camera"
          : phone ? "Phone and seatbelt camera" : a.say;
        beep("alert");
        say(`${what} ahead, ${sayDist(a.d)}`, 2);
      } else if (st.stage === 1 && a.d <= Math.max(120, speed * 6)) {
        st.stage = 2;
        beep("warn");
      }
      st.d = a.d;
      st.minD = Math.min(st.minD, a.d);
      st.seen = now;
      this.state.set(a.key, st);
    }
    for (const [k, st] of this.state) {
      if (!seenNow.has(k) && now - st.seen > 15000) {
        this.state.delete(k);
        if (st.stage > 0) this.cool.set(k, now + 5 * 60000);
      }
    }

    // ---- camera roads you are on
    const tol = clamp(15 + (fix.acc || 10) * 0.5, 20, 45);
    const onNow = new Map();
    for (const { z, li, i } of this.store.zoneSegsNear(lat, lon, 60)) {
      if (!this.enabled(z.type)) continue;
      if (z.type === "tunnel_speed" && !(this.road && this.road.tunnel)) continue; // streets above a tunnel
      const ln = z.lines[li];
      const a = ln[i], b = ln[i + 1];
      const r = pointSeg(lat, lon, a[0], a[1], b[0], b[1]);
      if (r.d > tol) continue;
      if (heading !== null) {
        const sb = bearing(a[0], a[1], b[0], b[1]);
        if (Math.min(angleDiff(heading, sb), angleDiff(heading, (sb + 180) % 360)) > 35) continue; // crossing it, not driving along it
      }
      const prev = onNow.get(z.id);
      if (!prev || r.d < prev.d) onNow.set(z.id, { z, d: r.d });
    }
    for (const [id, { z }] of onNow) {
      const hits = (this.zoneHits.get(id) || 0) + 1;
      this.zoneHits.set(id, hits);
      if (hits >= 2 && !this.inZones.has(id)) {
        this.inZones.set(id, { z, since: now, miss: 0 });
        if (!this.cooling("z:" + id, now) && !this.cooling("zr:" + roadOf(z.label) + z.type, now)) {
          const t = TYPE[z.type] || {};
          beep("alert");
          if (z.type === "average_speed") say(`Entering average speed zone${z.len > 900 ? `, about ${sayDist(z.len)}` : ""}. Keep to the limit.`, 2);
          else say(`${t.say || "Camera road"}. ${roadOf(z.label)}.`, 2);
          this.cool.set("zr:" + roadOf(z.label) + z.type, now + 10 * 60000);
        }
      }
    }
    for (const [id, iz] of this.inZones) {
      if (onNow.has(id)) { iz.miss = 0; continue; }
      if (++iz.miss >= 4) {
        this.inZones.delete(id);
        this.zoneHits.delete(id);
        this.cool.set("z:" + id, now + 10 * 60000);
        if (iz.z.type === "average_speed") say("End of average speed zone.", 1);
      }
    }
    for (const id of [...this.zoneHits.keys()]) if (!onNow.has(id) && !this.inZones.has(id)) this.zoneHits.delete(id);

    // ---- camera roads ahead on the route
    let zoneAhead = null;
    if (nav && nav.route) {
      zoneAhead = this.zoneAheadOnRoute(nav, speed);
      if (zoneAhead && !this.inZones.has(zoneAhead.z.id)) {
        const key = "za:" + roadOf(zoneAhead.z.label) + zoneAhead.z.type;
        if (!this.cooling(key, now) && !this.cooling("zr:" + roadOf(zoneAhead.z.label) + zoneAhead.z.type, now)) {
          this.cool.set(key, now + 10 * 60000);
          const t = TYPE[zoneAhead.z.type] || {};
          beep("soft");
          say(`${t.say || "Camera road"} ahead, ${sayDist(zoneAhead.d)}. ${roadOf(zoneAhead.z.label)}.`, 2);
        }
      }
    }

    // ---- camera sites known only to their suburb: one gentle notice when you enter the area
    let areaHere = null;
    for (const a of this.store.areasNear(lat, lon)) {
      if (!this.enabled(a.type)) continue;
      areaHere = a;
      const key = "a:" + a.id;
      if (this.cooling(key, now)) continue;
      this.cool.set(key, now + 30 * 60000);
      beep("soft");
      say(`${(TYPE[a.type] || {}).say || "Camera"} site listed in this area, on ${roadOf(a.label)}.`, 1);
    }

    // ---- live incidents and reports
    let dynAhead = null;
    const dR = nav && nav.route ? 2500 : 1200;
    for (const d of this.store.dynNear(lat, lon, dR + 100)) {
      if (!this.enabled(d.kind === "incident" ? "incident" : "report")) continue;
      const dd = this.aheadDist(fix, heading, d.lat, d.lon, dR, nav, d.lines ? 60 : 45);
      if (dd === null) continue;
      if (!dynAhead || dd < dynAhead.d) dynAhead = { d: dd, item: d };
      const key = "d:" + d.id;
      if (this.cooling(key, now)) continue;
      this.cool.set(key, now + 20 * 60000);
      beep(d.kind === "incident" ? "soft" : "alert");
      say(`${d.say} ahead, ${sayDist(dd)}${d.road ? `, on ${d.road.split(",")[0]}` : ""}.`, 2);
    }

    // ---- banner: most urgent thing
    const nearest = ahead.find((a) => !this.cooling(a.key, now));
    const inZ = [...this.inZones.values()][0];
    let banner = null;
    if (nearest && nearest.d < R) {
      const t = TYPE[nearest.item.type] || {};
      banner = { kind: "point", color: t.color, icon: t.icon, title: t.label, sub: nearest.item.label, dist: fmtDist(nearest.d), d: nearest.d, src: nearest.item.src };
    } else if (inZ) {
      const t = TYPE[inZ.z.type] || {};
      banner = { kind: "zone", color: t.color, icon: t.icon, title: `On ${t.label.toLowerCase()}`, sub: inZ.z.label, dist: "", src: inZ.z.src };
    } else if (zoneAhead) {
      const t = TYPE[zoneAhead.z.type] || {};
      banner = { kind: "zone-ahead", color: t.color, icon: t.icon, title: `${t.label} ahead`, sub: zoneAhead.z.label, dist: fmtDist(zoneAhead.d), d: zoneAhead.d, src: zoneAhead.z.src };
    } else if (areaHere && !dynAhead) {
      const t = TYPE[areaHere.type] || {};
      banner = { kind: "area", color: t.color, icon: t.icon, title: `${t.label} somewhere near here`, sub: areaHere.label, dist: "", src: areaHere.src };
    } else if (dynAhead) {
      const it = dynAhead.item;
      banner = { kind: it.kind, color: it.kind === "incident" ? "#475569" : "#0f766e", emoji: it.emoji, title: it.title, sub: it.sub || it.road || "", dist: fmtDist(dynAhead.d), d: dynAhead.d, src: it.src };
    }
    this.banner = banner;
    return banner;
  }

  // Distance to a point if it is ahead of the driver, else null.
  aheadDist(fix, heading, plat, plon, maxD, nav, routeTol = 40, skipMask = 0) {
    const d = dist(fix.lat, fix.lon, plat, plon);
    if (d > maxD + 50) return null;
    if (nav && nav.route) {
      const r = nav.aheadOnRoute(plat, plon, maxD, routeTol, skipMask);
      if (r !== null) return r;
      // Not on the route: still warn if it's right in front of us and close, unless we're on a
      // motorway or in a tunnel (then it is on a road above or below us).
      const here = nav.route.info ? nav.route.info[nav.idx] || 0 : 0;
      if (!(here & 3) && routeTol > 30 && heading !== null && d < 150 && angleDiff(heading, bearing(fix.lat, fix.lon, plat, plon)) < 25) {
        nav.lastAheadIdx = nav.idx;
        return d;
      }
      return null;
    }
    if (heading === null) return d < 250 ? d : null;
    const rel = angleDiff(heading, bearing(fix.lat, fix.lon, plat, plon));
    if (rel < 30 || (d < 150 && rel < 60)) return d;
    return null;
  }

  // First camera road the route drives along within the next ~700 m.
  zoneAheadOnRoute(nav, speed) {
    const look = clamp(speed * 40, 500, 1200);
    const r = nav.route;
    const c = r.coords, cum = r.cum;
    const start = nav.along;
    let i = nav.idx;
    let nextSample = start + 30;
    while (i < c.length - 1 && cum[i] - start < look) {
      if (cum[i + 1] >= nextSample) {
        const t = (nextSample - cum[i]) / Math.max(0.01, cum[i + 1] - cum[i]);
        const la = c[i][0] + t * (c[i + 1][0] - c[i][0]), lo = c[i][1] + t * (c[i + 1][1] - c[i][1]);
        const rb = bearing(c[i][0], c[i][1], c[i + 1][0], c[i + 1][1]);
        const info = r.info ? r.info[i] || 0 : null;
        for (const { z, li, i: si } of this.store.zoneSegsNear(la, lo, 30)) {
          if (!this.enabled(z.type)) continue;
          if (z.type === "tunnel_speed" && !(info !== null && info & 1)) continue;
          if (z.type !== "tunnel_speed" && info !== null && info & 1) continue; // route is in a tunnel under this road
          const a = z.lines[li][si], b = z.lines[li][si + 1];
          const pr = pointSeg(la, lo, a[0], a[1], b[0], b[1]);
          if (pr.d > 18) continue;
          const sb = bearing(a[0], a[1], b[0], b[1]);
          if (Math.min(angleDiff(rb, sb), angleDiff(rb, (sb + 180) % 360)) > 30) continue;
          return { z, d: nextSample - start };
        }
        nextSample += 30;
        continue;
      }
      i++;
    }
    return null;
  }

  reset() {
    this.state.clear(); this.inZones.clear(); this.zoneHits.clear(); this.banner = null;
  }
}

// Turn live incidents / reports from the Worker into store items.
export function incidentItems(list) {
  return (list || []).map((x) => ({
    id: x.id, kind: "incident", lat: x.lat, lon: x.lon, lines: x.lines, emoji: (INCIDENT[x.cat] || INCIDENT.hazard).emoji,
    say: (INCIDENT[x.cat] || INCIDENT.hazard).say, title: x.title || "Incident", sub: x.road, road: x.road, desc: x.desc, src: x.src, url: x.url,
  }));
}

export function reportItems(list, mine = false) {
  const now = Date.now() / 1000;
  return (list || []).map((x) => ({
    id: x.id, kind: "report", lat: x.lat, lon: x.lon, emoji: (REPORT[x.type] || REPORT.other).emoji,
    say: (REPORT[x.type] || REPORT.other).say, title: (REPORT[x.type] || REPORT.other).label,
    sub: `${mine ? "Your sighting" : "Reported"} ${Math.max(1, Math.round((now - x.created) / 60))} min ago${x.up ? ` · ${x.up} confirmed` : ""}`,
    src: mine ? "you" : "drivers", mine, type: x.type, age: now - x.created,
  }));
}
