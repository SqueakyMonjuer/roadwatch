// The map: offline vector basemap, camera layers, route, live items, and the car marker.

import { BASE } from "./config.js";

const DARK_BG = "#0b1220";

export function makeStyle(flavorName) {
  const flavor = basemaps.namedFlavor(flavorName);
  const layers = basemaps.layers("protomaps", flavor, { lang: "en" });
  return {
    version: 8,
    glyphs: BASE + "assets/fonts/{fontstack}/{range}.pbf",
    sprite: BASE + "assets/sprites/" + (flavorName === "dark" ? "dark" : "light"),
    sources: {
      protomaps: {
        type: "vector", tiles: ["rw://tiles/{z}/{x}/{y}"], maxzoom: 15,
        attribution: '© <a href="https://openstreetmap.org/copyright">OpenStreetMap</a> · <a href="https://protomaps.com">Protomaps</a>',
      },
    },
    layers,
  };
}

function iconImage(text, color, size = 44) {
  const c = document.createElement("canvas");
  const r = window.devicePixelRatio > 1 ? 2 : 1;
  c.width = c.height = size * r;
  const g = c.getContext("2d");
  g.scale(r, r);
  g.fillStyle = "#fff";
  g.beginPath(); g.roundRect(2, 2, size - 4, size - 4, 10); g.fill();
  g.fillStyle = color;
  g.beginPath(); g.roundRect(5, 5, size - 10, size - 10, 8); g.fill();
  g.fillStyle = "#fff";
  g.font = `700 ${text.length > 1 ? 15 : 19}px -apple-system, system-ui, sans-serif`;
  g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText(text, size / 2, size / 2 + 1);
  return { width: size * r, height: size * r, data: g.getImageData(0, 0, size * r, size * r).data, pixelRatio: r };
}

function emojiImage(emoji, size = 40, ring = "#fff") {
  const c = document.createElement("canvas");
  const r = window.devicePixelRatio > 1 ? 2 : 1;
  c.width = c.height = size * r;
  const g = c.getContext("2d");
  g.scale(r, r);
  g.fillStyle = ring;
  g.beginPath(); g.arc(size / 2, size / 2, size / 2 - 1, 0, Math.PI * 2); g.fill();
  g.font = `${size * 0.6}px "Apple Color Emoji", "Segoe UI Emoji", sans-serif`;
  g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText(emoji, size / 2, size / 2 + 2);
  return { width: size * r, height: size * r, data: g.getImageData(0, 0, size * r, size * r).data, pixelRatio: r };
}

export class MapView {
  constructor(el, { dark, types, onPick, onLongPress }) {
    this.dark = dark;
    this.types = types;
    this.follow = true;
    this.map = new maplibregl.Map({
      container: el, style: makeStyle(dark ? "dark" : "light"), center: [153.025, -27.47], zoom: 12,
      attributionControl: { compact: true }, pitchWithRotate: true, maxPitch: 60, fadeDuration: 100,
    });
    this.map.on("styleimagemissing", (e) => this.missingImage(e.id));
    this.ready = new Promise((res) => this.map.on("load", () => { this.addLayers(); res(); }));
    this.map.on("dragstart", () => this.setFollow(false));
    this.map.on("click", (e) => {
      const f = this.map.queryRenderedFeatures([[e.point.x - 14, e.point.y - 14], [e.point.x + 14, e.point.y + 14]],
        { layers: ["rw-points", "rw-dyn", "rw-webcams", "rw-zones-hit", "rw-areas"].filter((l) => this.map.getLayer(l)) });
      if (f.length && onPick) onPick(f[0], e.lngLat);
    });
    let t = null;
    const clear = () => { clearTimeout(t); t = null; };
    this.map.on("touchstart", (e) => { if (e.originalEvent.touches.length === 1) t = setTimeout(() => onLongPress && onLongPress(e.lngLat), 650); });
    this.map.on("touchend", clear); this.map.on("touchmove", clear); this.map.on("dragstart", clear);
    this.map.on("contextmenu", (e) => onLongPress && onLongPress(e.lngLat));
    this.marker = null;
  }

  missingImage(id) {
    if (this.map.hasImage(id)) return;
    if (id.startsWith("cam-")) {
      const [, type] = id.split("cam-");
      const t = this.types[type] || { icon: "?", color: "#444" };
      this.map.addImage(id, iconImage(t.icon, t.color));
    } else if (id.startsWith("emo-")) {
      this.map.addImage(id, emojiImage(id.slice(4)));
    }
  }

  setStyle(dark) {
    this.dark = dark;
    this.map.setStyle(makeStyle(dark ? "dark" : "light"));
    this.map.once("styledata", () => { this.addLayers(); this.refresh && this.refresh(); });
  }

  addLayers() {
    const m = this.map;
    const empty = { type: "FeatureCollection", features: [] };
    for (const id of ["rw-zones", "rw-points", "rw-route", "rw-dyn", "rw-dynlines", "rw-areas", "rw-webcams"]) {
      if (!m.getSource(id)) m.addSource(id, { type: "geojson", data: empty });
    }
    // camera sites known only to a suburb: soft ring of about the right size
    m.addLayer({ id: "rw-areas", type: "circle", source: "rw-areas", minzoom: 7,
      paint: { "circle-color": ["get", "color"], "circle-opacity": 0.08, "circle-stroke-color": ["get", "color"], "circle-stroke-width": 2,
        "circle-stroke-opacity": 0.6, "circle-radius": ["interpolate", ["exponential", 2], ["zoom"], 0, 0, 20, ["*", ["get", "r"], 15]] } });
    m.addLayer({ id: "rw-route-casing", type: "line", source: "rw-route", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": this.dark ? "#0c4a6e" : "#1e3a8a", "line-width": ["interpolate", ["linear"], ["zoom"], 8, 6, 16, 16] } });
    m.addLayer({ id: "rw-route", type: "line", source: "rw-route", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": "#38bdf8", "line-width": ["interpolate", ["linear"], ["zoom"], 8, 3.5, 16, 10] } });
    // camera roads light up: soft glow + bright core
    m.addLayer({ id: "rw-zones-glow", type: "line", source: "rw-zones", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": ["get", "color"], "line-opacity": 0.35, "line-blur": 6,
        "line-width": ["interpolate", ["linear"], ["zoom"], 8, 6, 15, 22] } });
    m.addLayer({ id: "rw-zones", type: "line", source: "rw-zones", layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": ["get", "color"], "line-opacity": 0.95,
        "line-width": ["interpolate", ["linear"], ["zoom"], 8, 1.5, 15, 5],
        "line-dasharray": ["case", ["==", ["get", "type"], "average_speed"], ["literal", [2, 1]], ["literal", [1, 0]]] } });
    m.addLayer({ id: "rw-zones-hit", type: "line", source: "rw-zones", paint: { "line-color": "#000", "line-opacity": 0, "line-width": 24 } });
    m.addLayer({ id: "rw-dynlines", type: "line", source: "rw-dynlines", paint: { "line-color": "#ef4444", "line-width": 4, "line-dasharray": [1, 1], "line-opacity": 0.8 } });
    m.addLayer({ id: "rw-points", type: "symbol", source: "rw-points", minzoom: 8,
      layout: { "icon-image": ["concat", "cam-", ["get", "type"]], "icon-size": ["interpolate", ["linear"], ["zoom"], 8, 0.4, 14, 0.65, 17, 0.9],
        "icon-allow-overlap": true, "symbol-sort-key": ["case", ["==", ["get", "type"], "red_light_speed"], 0, 1] } });
    m.addLayer({ id: "rw-webcams", type: "symbol", source: "rw-webcams", minzoom: 9,
      layout: { "icon-image": "emo-🎥", "icon-size": ["interpolate", ["linear"], ["zoom"], 9, 0.45, 15, 0.75], "icon-allow-overlap": false } });
    m.addLayer({ id: "rw-dyn", type: "symbol", source: "rw-dyn",
      layout: { "icon-image": ["concat", "emo-", ["get", "emoji"]], "icon-size": ["interpolate", ["linear"], ["zoom"], 8, 0.55, 15, 0.95],
        "icon-allow-overlap": true },
      paint: { "icon-opacity": ["case", ["get", "mine"], 0.75, 1] } });
  }

  // Tiles the map already asked for are cached, even empty ones. Call this when a
  // download finishes or the connection comes back so those areas are fetched again.
  reloadTiles() {
    const src = this.map.getSource("protomaps");
    if (!src || !src.setTiles) return;
    this.tv = (this.tv || 0) + 1;
    src.setTiles([`rw://tiles/{z}/{x}/{y}?v=${this.tv}`]);
  }

  setData(id, data) {
    const s = this.map.getSource(id);
    if (s) s.setData(data);
  }

  setRoute(coords) {
    this.setData("rw-route", coords ? { type: "Feature", geometry: { type: "LineString", coordinates: coords.map(([a, b]) => [b, a]) } } : { type: "FeatureCollection", features: [] });
  }

  setCar(lat, lon, heading) {
    if (!this.marker) {
      const el = document.createElement("div");
      el.className = "car";
      el.innerHTML = '<svg viewBox="0 0 40 40" width="40" height="40"><circle cx="20" cy="20" r="17" fill="#2563eb" stroke="#fff" stroke-width="3"/><path d="M20 8 L29 28 L20 23 L11 28 Z" fill="#fff"/></svg>';
      this.carEl = el;
      this.marker = new maplibregl.Marker({ element: el, rotationAlignment: "map", pitchAlignment: "map" }).setLngLat([lon, lat]).addTo(this.map);
    }
    this.marker.setLngLat([lon, lat]);
    if (heading !== null && heading !== undefined && !Number.isNaN(heading)) this.marker.setRotation(heading);
  }

  setFollow(on) {
    this.follow = on;
    document.body.classList.toggle("not-following", !on);
  }

  followTo(fix, navigating) {
    if (!this.follow) return;
    const speed = fix.speed || 0;
    const zoom = navigating ? (speed > 25 ? 14.5 : speed > 15 ? 15.5 : 16.5) : (speed > 20 ? 14 : 15.5);
    const opts = { center: [fix.lon, fix.lat], zoom, duration: 900, essential: true };
    if (navigating && fix.heading !== null && speed > 2) { opts.bearing = fix.heading; opts.pitch = 50; }
    if (!navigating) { opts.pitch = 0; }
    // keep the car low on screen when driving heading-up
    opts.padding = navigating ? { top: 220, bottom: 40, left: 0, right: 0 } : { top: 0, bottom: 0, left: 0, right: 0 };
    this.map.easeTo(opts);
  }

  fit(coords) {
    let s = 90, n = -90, w = 180, e = -180;
    for (const [a, b] of coords) { s = Math.min(s, a); n = Math.max(n, a); w = Math.min(w, b); e = Math.max(e, b); }
    this.setFollow(false);
    this.map.fitBounds([[w, s], [e, n]], { padding: { top: 120, bottom: 260, left: 40, right: 40 }, duration: 800, bearing: 0, pitch: 0 });
  }
}
