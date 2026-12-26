// Camera data in memory: points (fixed cameras) and zones (roads to light up),
// plus live incidents and user reports. Indexed on a grid for fast "what's near me".

import { Grid, decodePolyline, dist } from "./geo.js";

export const TYPE = {
  fixed_speed: { label: "Fixed speed camera", say: "Speed camera", color: "#2563eb", icon: "S", kind: "point" },
  red_light: { label: "Red light camera", say: "Red light camera", color: "#dc2626", icon: "R", kind: "point" },
  red_light_speed: { label: "Red light and speed camera", say: "Red light and speed camera", color: "#b91c1c", icon: "RS", kind: "point" },
  average_speed: { label: "Average speed zone", say: "Average speed camera zone", color: "#e11d48", icon: "Ø", kind: "zone" },
  mobile_speed: { label: "Mobile speed camera road", say: "Mobile speed camera road", color: "#f97316", icon: "M", kind: "zone" },
  trailer: { label: "Speed camera trailer site", say: "Speed camera trailer site", color: "#f59e0b", icon: "T", kind: "zone" },
  school_trailer: { label: "School zone camera", say: "School zone camera site", color: "#eab308", icon: "Sc", kind: "zone" },
  roadworks_camera: { label: "Roadworks speed camera", say: "Roadworks speed camera site", color: "#ca8a04", icon: "W", kind: "zone" },
  tunnel_speed: { label: "Tunnel speed cameras", say: "Speed cameras in this tunnel", color: "#0d9488", icon: "Tu", kind: "zone" },
  phone_seatbelt: { label: "Phone and seatbelt camera", say: "Phone and seatbelt camera", color: "#7c3aed", icon: "P", kind: "point" },
  phone_seatbelt_road: { label: "Phone and seatbelt camera road", say: "Phone and seatbelt camera road", color: "#8b5cf6", icon: "P", kind: "zone" },
};

export const REPORT = {
  police: { label: "Police", say: "Police reported", emoji: "🚓" },
  mobile_camera: { label: "Mobile speed camera", say: "Mobile speed camera reported", emoji: "📸" },
  phone_camera: { label: "Phone / seatbelt camera", say: "Phone camera reported", emoji: "📵" },
  speed_camera: { label: "Fixed speed camera", say: "Speed camera reported", emoji: "📷" },
  red_light: { label: "Red light camera", say: "Red light camera reported", emoji: "🚦" },
  crash: { label: "Crash", say: "Crash reported", emoji: "💥" },
  hazard: { label: "Hazard", say: "Hazard reported", emoji: "⚠️" },
  roadworks: { label: "Roadworks", say: "Roadworks reported", emoji: "🚧" },
  traffic: { label: "Heavy traffic", say: "Heavy traffic reported", emoji: "🐢" },
  other: { label: "Other", say: "Something reported", emoji: "❗" },
};

export const INCIDENT = {
  crash: { say: "Crash", emoji: "💥" }, flood: { say: "Flooding", emoji: "🌊" }, fire: { say: "Fire", emoji: "🔥" },
  roadworks: { say: "Roadworks", emoji: "🚧" }, closure: { say: "Road closure", emoji: "⛔" },
  event: { say: "Event", emoji: "🎪" }, traffic: { say: "Heavy traffic", emoji: "🐢" }, hazard: { say: "Hazard", emoji: "⚠️" },
};

export class CameraStore {
  constructor() {
    this.points = [];
    this.zones = [];
    this.dyn = [];        // incidents + reports (+ my own sightings)
    this.areas = [];      // camera sites known only to a suburb (no road on the map)
    this.webcams = [];    // live traffic cameras (pictures)
    this.pg = new Grid(0.01);
    this.zg = new Grid(0.01);
    this.dg = new Grid(0.02);
    this.versions = {};
  }

  setState(state, data, opts = {}) {
    this.points = this.points.filter((p) => p.state !== state);
    this.zones = this.zones.filter((z) => z.state !== state);
    this.areas = this.areas.filter((a) => a.state !== state);
    if (data) {
      const L = data.labels, S = data.srcs;
      for (const [id, type, lat, lon, b, flags, li, si, radius] of data.points) {
        if (flags & 2 && !opts.includeParked) continue;
        const pt = { id, type, lat, lon, bearing: b < 0 ? null : b, flags, label: L[li], src: S[si], state };
        if (flags & 32) { pt.area = radius || 3000; this.areas.push(pt); } // site known only to its suburb
        else this.points.push(pt);
      }
      for (const z of data.zones) {
        const [id, type, flags, li, si, enc, dir] = z;
        if (flags & 2 && !opts.includeParked) continue;
        const lines = enc.map((e) => decodePolyline(e));
        let len = 0;
        for (const ln of lines) for (let i = 1; i < ln.length; i++) len += dist(ln[i - 1][0], ln[i - 1][1], ln[i][0], ln[i][1]);
        this.zones.push({ id, type, flags, label: L[li], src: S[si], dir: dir || null, lines, len, state });
      }
      this.versions[state] = data.v;
    } else delete this.versions[state];
    this.reindex();
  }

  reindex() {
    this.pg = new Grid(0.01);
    this.zg = new Grid(0.01);
    for (const p of this.points) this.pg.add(p.lat, p.lon, p);
    for (const z of this.zones) {
      z.lines.forEach((ln, li) => {
        for (let i = 0; i < ln.length - 1; i++) {
          const a = ln[i], b = ln[i + 1];
          this.zg.addBox(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1]), { z, li, i });
        }
      });
    }
  }

  setDynamic(items) {
    this.dyn = items;
    this.dg = new Grid(0.02);
    for (const d of items) this.dg.add(d.lat, d.lon, d);
  }

  areasNear(lat, lon) {
    return this.areas.filter((a) => Math.abs(a.lat - lat) < 0.1 && Math.abs(a.lon - lon) < 0.12 && dist(lat, lon, a.lat, a.lon) < a.area);
  }

  areasGeoJSON() {
    return { type: "FeatureCollection", features: this.areas.map((a) => ({ type: "Feature", geometry: { type: "Point", coordinates: [a.lon, a.lat] },
      properties: { id: a.id, type: a.type, label: a.label, src: a.src, r: a.area, color: (TYPE[a.type] || {}).color || "#f97316", flags: a.flags, area: true } })) };
  }

  webcamsGeoJSON() {
    return { type: "FeatureCollection", features: this.webcams.map((w) => ({ type: "Feature", geometry: { type: "Point", coordinates: [w.lon, w.lat] },
      properties: { id: w.id, title: w.title } })) };
  }

  pointsNear(lat, lon, r) { return this.pg.near(lat, lon, r); }
  zoneSegsNear(lat, lon, r) { return this.zg.near(lat, lon, r); }
  dynNear(lat, lon, r) { return this.dg.near(lat, lon, r); }

  pointsGeoJSON() {
    return {
      type: "FeatureCollection",
      features: this.points.map((p) => ({
        type: "Feature", geometry: { type: "Point", coordinates: [p.lon, p.lat] },
        properties: { id: p.id, type: p.type, label: p.label, src: p.src, color: (TYPE[p.type] || {}).color || "#444",
          icon: (TYPE[p.type] || {}).icon || "?", bearing: p.bearing ?? -1, flags: p.flags },
      })),
    };
  }

  zonesGeoJSON() {
    const f = [];
    for (const z of this.zones) for (const ln of z.lines) {
      f.push({ type: "Feature", geometry: { type: "LineString", coordinates: ln.map(([a, b]) => [b, a]) },
        properties: { id: z.id, type: z.type, label: z.label, src: z.src, color: (TYPE[z.type] || {}).color || "#f97316", flags: z.flags } });
    }
    return { type: "FeatureCollection", features: f };
  }

  dynGeoJSON() {
    const pts = [], lines = [];
    for (const d of this.dyn) {
      pts.push({ type: "Feature", geometry: { type: "Point", coordinates: [d.lon, d.lat] },
        properties: { id: d.id, kind: d.kind, emoji: d.emoji, title: d.title, sub: d.sub || "", age: d.age || 0, mine: !!d.mine } });
      for (const ln of d.lines || []) if (ln.length > 1) {
        lines.push({ type: "Feature", geometry: { type: "LineString", coordinates: ln.map(([a, b]) => [b, a]) }, properties: { id: d.id } });
      }
    }
    return { pts: { type: "FeatureCollection", features: pts }, lines: { type: "FeatureCollection", features: lines } };
  }

  counts() {
    const c = {};
    for (const p of this.points) c[p.type] = (c[p.type] || 0) + 1;
    for (const p of this.areas) c[p.type] = (c[p.type] || 0) + 1;
    for (const z of this.zones) c[z.type] = (c[z.type] || 0) + 1;
    return c;
  }
}
