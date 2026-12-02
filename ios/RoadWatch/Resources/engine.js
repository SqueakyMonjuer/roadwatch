(() => {
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __esm = (fn, res) => function __init() {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  };

  // app/js/geo.js
  function dist(lat1, lon1, lat2, lon2) {
    const p1 = rad(lat1), p2 = rad(lat2);
    const a = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  function bearing(lat1, lon1, lat2, lon2) {
    const p1 = rad(lat1), p2 = rad(lat2), dl = rad(lon2 - lon1);
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }
  function angleDiff(a, b) {
    const d = Math.abs(((a - b) % 360 + 540) % 360 - 180);
    return d;
  }
  function mPerDeg(lat) {
    return { y: 111320, x: 111320 * Math.cos(rad(lat)) };
  }
  function pointSeg(plat, plon, alat, alon, blat, blon) {
    const k = mPerDeg(plat);
    const ax = (alon - plon) * k.x, ay = (alat - plat) * k.y;
    const bx = (blon - plon) * k.x, by = (blat - plat) * k.y;
    const dx = bx - ax, dy = by - ay;
    const L2 = dx * dx + dy * dy;
    let t = L2 > 0 ? -(ax * dx + ay * dy) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    const x = ax + t * dx, y = ay + t * dy;
    return { d: Math.hypot(x, y), t, lat: alat + t * (blat - alat), lon: alon + t * (blon - alon) };
  }
  function decodePolyline(str, precision = 5) {
    let index = 0, lat = 0, lng = 0;
    const out = [];
    const f = Math.pow(10, precision);
    while (index < str.length) {
      let b, shift = 0, result = 0;
      do {
        b = str.charCodeAt(index++) - 63;
        result |= (b & 31) << shift;
        shift += 5;
      } while (b >= 32);
      lat += result & 1 ? ~(result >> 1) : result >> 1;
      shift = 0;
      result = 0;
      do {
        b = str.charCodeAt(index++) - 63;
        result |= (b & 31) << shift;
        shift += 5;
      } while (b >= 32);
      lng += result & 1 ? ~(result >> 1) : result >> 1;
      out.push([lat / f, lng / f]);
    }
    return out;
  }
  function fmtDist(m) {
    if (m >= 1e4) return `${Math.round(m / 1e3)} km`;
    if (m >= 1e3) return `${(m / 1e3).toFixed(1)} km`;
    if (m >= 100) return `${Math.round(m / 50) * 50} m`;
    return `${Math.max(10, Math.round(m / 10) * 10)} m`;
  }
  function sayDist(m) {
    if (m >= 1e3) {
      const km = m >= 1e4 ? Math.round(m / 1e3) : Math.round(m / 100) / 10;
      return `${km} kilometre${km === 1 ? "" : "s"}`;
    }
    const r = m >= 300 ? Math.round(m / 100) * 100 : Math.round(m / 50) * 50;
    return `${Math.max(50, r)} metres`;
  }
  var R, rad, deg, Grid;
  var init_geo = __esm({
    "app/js/geo.js"() {
      R = 63710088e-1;
      rad = (d) => d * Math.PI / 180;
      deg = (r) => r * 180 / Math.PI;
      Grid = class {
        constructor(cellDeg = 0.01) {
          this.c = cellDeg;
          this.cells = /* @__PURE__ */ new Map();
        }
        key(lat, lon) {
          return Math.floor(lat / this.c) * 1e5 + Math.floor(lon / this.c);
        }
        add(lat, lon, item) {
          const k = this.key(lat, lon);
          let a = this.cells.get(k);
          if (!a) this.cells.set(k, a = []);
          a.push(item);
        }
        addBox(s, w, n, e, item) {
          const y0 = Math.floor(s / this.c), y1 = Math.floor(n / this.c);
          const x0 = Math.floor(w / this.c), x1 = Math.floor(e / this.c);
          for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
            const k = y * 1e5 + x;
            let a = this.cells.get(k);
            if (!a) this.cells.set(k, a = []);
            a.push(item);
          }
        }
        near(lat, lon, radiusM) {
          const k = mPerDeg(lat);
          const dy = radiusM / k.y, dx = radiusM / k.x;
          const y0 = Math.floor((lat - dy) / this.c), y1 = Math.floor((lat + dy) / this.c);
          const x0 = Math.floor((lon - dx) / this.c), x1 = Math.floor((lon + dx) / this.c);
          const out = /* @__PURE__ */ new Set();
          for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
            const a = this.cells.get(y * 1e5 + x);
            if (a) for (const it of a) out.add(it);
          }
          return out;
        }
      };
    }
  });

  // app/js/engine-shim.js
  var g = globalThis;
  if (!g.window) g.window = g;
  if (!g.location) g.location = { href: "rwapp://engine/", origin: "rwapp://engine" };
  if (!g.navigator) g.navigator = { onLine: false, userAgent: "RoadWatchEngine" };
  if (!g.localStorage) {
    const m = /* @__PURE__ */ new Map();
    g.localStorage = { getItem: (k) => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  }
  if (!g.console) g.console = { log: (...a) => g.RWNative && g.RWNative.log(a.join(" ")), warn() {
  }, error() {
  } };
  if (!g.setTimeout) {
    g.setTimeout = (f) => {
      if (g.RWNative && g.RWNative.later) g.RWNative.later(f);
      return 0;
    };
    g.clearTimeout = () => {
    };
  }

  // app/js/cameras.js
  init_geo();
  var TYPE = {
    fixed_speed: { label: "Fixed speed camera", say: "Speed camera", color: "#2563eb", icon: "S", kind: "point" },
    red_light: { label: "Red light camera", say: "Red light camera", color: "#dc2626", icon: "R", kind: "point" },
    red_light_speed: { label: "Red light and speed camera", say: "Red light and speed camera", color: "#b91c1c", icon: "RS", kind: "point" },
    average_speed: { label: "Average speed zone", say: "Average speed camera zone", color: "#e11d48", icon: "\xD8", kind: "zone" },
    mobile_speed: { label: "Mobile speed camera road", say: "Mobile speed camera road", color: "#f97316", icon: "M", kind: "zone" },
    trailer: { label: "Speed camera trailer site", say: "Speed camera trailer site", color: "#f59e0b", icon: "T", kind: "zone" },
    school_trailer: { label: "School zone camera", say: "School zone camera site", color: "#eab308", icon: "Sc", kind: "zone" },
    roadworks_camera: { label: "Roadworks speed camera", say: "Roadworks speed camera site", color: "#ca8a04", icon: "W", kind: "zone" },
    tunnel_speed: { label: "Tunnel speed cameras", say: "Speed cameras in this tunnel", color: "#0d9488", icon: "Tu", kind: "zone" },
    phone_seatbelt: { label: "Phone and seatbelt camera", say: "Phone and seatbelt camera", color: "#7c3aed", icon: "P", kind: "point" },
    phone_seatbelt_road: { label: "Phone and seatbelt camera road", say: "Phone and seatbelt camera road", color: "#8b5cf6", icon: "P", kind: "zone" }
  };
  var CameraStore = class {
    constructor() {
      this.points = [];
      this.zones = [];
      this.dyn = [];
      this.areas = [];
      this.webcams = [];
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
          if (flags & 32) {
            pt.area = radius || 3e3;
            this.areas.push(pt);
          } else this.points.push(pt);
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
      return { type: "FeatureCollection", features: this.areas.map((a) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [a.lon, a.lat] },
        properties: { id: a.id, type: a.type, label: a.label, src: a.src, r: a.area, color: (TYPE[a.type] || {}).color || "#f97316", flags: a.flags, area: true }
      })) };
    }
    webcamsGeoJSON() {
      return { type: "FeatureCollection", features: this.webcams.map((w) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [w.lon, w.lat] },
        properties: { id: w.id, title: w.title }
      })) };
    }
    pointsNear(lat, lon, r) {
      return this.pg.near(lat, lon, r);
    }
    zoneSegsNear(lat, lon, r) {
      return this.zg.near(lat, lon, r);
    }
    dynNear(lat, lon, r) {
      return this.dg.near(lat, lon, r);
    }
    pointsGeoJSON() {
      return {
        type: "FeatureCollection",
        features: this.points.map((p) => ({
          type: "Feature",
          geometry: { type: "Point", coordinates: [p.lon, p.lat] },
          properties: {
            id: p.id,
            type: p.type,
            label: p.label,
            src: p.src,
            color: (TYPE[p.type] || {}).color || "#444",
            icon: (TYPE[p.type] || {}).icon || "?",
            bearing: p.bearing ?? -1,
            flags: p.flags
          }
        }))
      };
    }
    zonesGeoJSON() {
      const f = [];
      for (const z of this.zones) for (const ln of z.lines) {
        f.push({
          type: "Feature",
          geometry: { type: "LineString", coordinates: ln.map(([a, b]) => [b, a]) },
          properties: { id: z.id, type: z.type, label: z.label, src: z.src, color: (TYPE[z.type] || {}).color || "#f97316", flags: z.flags }
        });
      }
      return { type: "FeatureCollection", features: f };
    }
    dynGeoJSON() {
      const pts = [], lines = [];
      for (const d of this.dyn) {
        pts.push({
          type: "Feature",
          geometry: { type: "Point", coordinates: [d.lon, d.lat] },
          properties: { id: d.id, kind: d.kind, emoji: d.emoji, title: d.title, sub: d.sub || "", age: d.age || 0, mine: !!d.mine }
        });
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
  };

  // app/js/alerts.js
  init_geo();

  // app/js/store.js
  var LS = "rw:";
  var settings = {
    get(k, d = null) {
      try {
        const v = localStorage.getItem(LS + k);
        return v === null ? d : JSON.parse(v);
      } catch (e) {
        return d;
      }
    },
    set(k, v) {
      try {
        localStorage.setItem(LS + k, JSON.stringify(v));
      } catch (e) {
      }
    },
    del(k) {
      try {
        localStorage.removeItem(LS + k);
      } catch (e) {
      }
    }
  };

  // app/js/native.js
  function handler() {
    try {
      return window.webkit.messageHandlers.rw || null;
    } catch (e) {
      return null;
    }
  }
  var NATIVE = !!(globalThis.RWNative || handler());
  var IN_ENGINE = !!globalThis.RWNative;
  function post(msg) {
    const h = handler();
    if (!h) return false;
    try {
      h.postMessage(msg);
      return true;
    } catch (e) {
      return false;
    }
  }
  function nativeSay(text, pri) {
    if (globalThis.RWNative) {
      globalThis.RWNative.say(text, pri);
      return true;
    }
    return post({ op: "say", text, pri });
  }
  function nativeBeep(kind) {
    if (globalThis.RWNative) {
      globalThis.RWNative.beep(kind);
      return true;
    }
    return post({ op: "beep", kind });
  }

  // app/js/speech.js
  var ctx = null;
  var voice = null;
  var queue = [];
  var speaking = false;
  var lastSaid = { text: "", at: 0 };
  function pickVoice() {
    const vs = window.speechSynthesis && speechSynthesis.getVoices() || [];
    const want = settings.get("voiceName", "");
    voice = want && vs.find((v) => v.name === want) || vs.find((v) => v.lang === "en-AU" && /karen|lee|catherine|enhanced|premium/i.test(v.name)) || vs.find((v) => v.lang === "en-AU") || vs.find((v) => /^en-(GB|NZ|IE)/.test(v.lang)) || vs.find((v) => /^en/.test(v.lang)) || null;
    return voice;
  }
  if (window.speechSynthesis && !NATIVE) speechSynthesis.onvoiceschanged = pickVoice;
  function beep(kind = "alert") {
    if (!settings.get("chime", true)) return;
    if (NATIVE) {
      nativeBeep(kind);
      return;
    }
    if (!ctx) return;
    const tones = { alert: [880, 1175], warn: [660, 660, 660], soft: [740], speed: [988, 784] }[kind] || [880];
    let t = ctx.currentTime + 0.02;
    for (const f of tones) {
      const o = ctx.createOscillator(), g2 = ctx.createGain();
      o.type = "sine";
      o.frequency.value = f;
      g2.gain.setValueAtTime(1e-4, t);
      g2.gain.exponentialRampToValueAtTime(0.35 * settings.get("volume", 1), t + 0.02);
      g2.gain.exponentialRampToValueAtTime(1e-4, t + 0.22);
      o.connect(g2).connect(ctx.destination);
      o.start(t);
      o.stop(t + 0.25);
      t += 0.26;
    }
  }
  function next() {
    if (speaking || !queue.length) return;
    const { text, pri } = queue.shift();
    speaking = true;
    const u = new SpeechSynthesisUtterance(text);
    if (voice || pickVoice()) {
      u.voice = voice;
      u.lang = voice.lang;
    } else u.lang = "en-AU";
    u.rate = 1.02;
    u.volume = settings.get("volume", 1);
    const done = () => {
      speaking = false;
      setTimeout(next, 120);
    };
    u.onend = done;
    u.onerror = done;
    setTimeout(() => {
      if (speaking) done();
    }, 12e3);
    speechSynthesis.speak(u);
  }
  function say(text, pri = 1) {
    if (!text) return;
    if (typeof CustomEvent !== "undefined" && window.dispatchEvent) window.dispatchEvent(new CustomEvent("rw-say", { detail: text }));
    if (!settings.get("voice", true)) return;
    const now = Date.now();
    if (text === lastSaid.text && now - lastSaid.at < 8e3) return;
    lastSaid = { text, at: now };
    if (NATIVE) {
      nativeSay(text, pri);
      return;
    }
    if (!window.speechSynthesis) return;
    if (pri >= 2) {
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i].pri < 2) queue.splice(i, 1);
      queue.unshift({ text, pri });
    } else queue.push({ text, pri });
    next();
  }

  // app/js/alerts.js
  var clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  function roadOf(label) {
    const r = (label || "").split(",")[0].replace(/\[.*?\]|\(.*?\)/g, "").trim();
    return r.replace(/\bRd\b/, "Road").replace(/\bSt\b/, "Street").replace(/\bHwy\b/, "Highway").replace(/\bMwy\b/, "Motorway").replace(/\bDr\b/, "Drive").replace(/\bAve?\b/, "Avenue").replace(/\bPde\b/, "Parade").replace(/\bTce\b/, "Terrace").replace(/\bCres\b/, "Crescent").replace(/\bFwy\b/, "Freeway").replace(/\bBvd\b/, "Boulevard").replace(/ E$/, " East").replace(/ W$/, " West").replace(/ N$/, " North").replace(/ S$/, " South");
  }
  var AlertEngine = class {
    constructor(store2, getSettings) {
      this.store = store2;
      this.cfg = getSettings;
      this.state = /* @__PURE__ */ new Map();
      this.cool = /* @__PURE__ */ new Map();
      this.zoneHits = /* @__PURE__ */ new Map();
      this.inZones = /* @__PURE__ */ new Map();
      this.banner = null;
      this.road = null;
    }
    enabled(type) {
      const t = this.cfg().alertTypes || {};
      return t[type] !== false;
    }
    cooling(key, now) {
      const u = this.cool.get(key);
      return u && u > now;
    }
    update(fix, nav2) {
      const now = Date.now();
      const { lat, lon } = fix;
      const speed = fix.speed && fix.speed > 0 ? fix.speed : 0;
      const heading = speed > 1.5 && fix.heading !== null && !Number.isNaN(fix.heading) ? fix.heading : null;
      const R2 = clamp(speed * 30, 350, 1500);
      const seenNow = /* @__PURE__ */ new Set();
      const ahead = [];
      for (const p of this.store.pointsNear(lat, lon, R2 + 60)) {
        if (!this.enabled(p.type)) continue;
        const red = p.type === "red_light" || p.type === "red_light_speed";
        const d = this.aheadDist(fix, heading, p.lat, p.lon, R2, nav2, red ? 28 : 40, red ? 3 : 1);
        if (d === null) continue;
        if (red && !(nav2 && nav2.route) && this.road && (this.road.cls === "motorway" || this.road.tunnel)) continue;
        ahead.push({ key: "p:" + p.id, d, item: p, kind: "point", say: (TYPE[p.type] || {}).say || "Camera" });
      }
      ahead.sort((a, b) => a.d - b.d);
      for (const a of ahead) {
        if (this.cooling(a.key, now)) continue;
        seenNow.add(a.key);
        const st = this.state.get(a.key) || { stage: 0, minD: Infinity, first: now };
        if (st.stage === 0 && a.d <= R2) {
          st.stage = 1;
          const group = ahead.filter((b) => b !== a && Math.abs(b.d - a.d) < 70 && !this.cooling(b.key, now) && !((this.state.get(b.key) || {}).stage > 0));
          for (const b of group) this.state.set(b.key, { stage: 1, minD: b.d, first: now, d: b.d, seen: now });
          const types = new Set([a, ...group].map((x) => x.item.type));
          const red = types.has("red_light") || types.has("red_light_speed");
          const spd = types.has("fixed_speed") || types.has("red_light_speed");
          const phone = types.has("phone_seatbelt");
          const what = red && spd ? "Red light and speed camera" : red ? "Red light camera" : spd ? "Speed camera" : phone ? "Phone and seatbelt camera" : a.say;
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
        if (!seenNow.has(k) && now - st.seen > 15e3) {
          this.state.delete(k);
          if (st.stage > 0) this.cool.set(k, now + 5 * 6e4);
        }
      }
      const tol = clamp(15 + (fix.acc || 10) * 0.5, 20, 45);
      const onNow = /* @__PURE__ */ new Map();
      for (const { z, li, i } of this.store.zoneSegsNear(lat, lon, 60)) {
        if (!this.enabled(z.type)) continue;
        if (z.type === "tunnel_speed" && !(this.road && this.road.tunnel)) continue;
        const ln = z.lines[li];
        const a = ln[i], b = ln[i + 1];
        const r = pointSeg(lat, lon, a[0], a[1], b[0], b[1]);
        if (r.d > tol) continue;
        if (heading !== null) {
          const sb = bearing(a[0], a[1], b[0], b[1]);
          if (Math.min(angleDiff(heading, sb), angleDiff(heading, (sb + 180) % 360)) > 35) continue;
        }
        const prev2 = onNow.get(z.id);
        if (!prev2 || r.d < prev2.d) onNow.set(z.id, { z, d: r.d });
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
            this.cool.set("zr:" + roadOf(z.label) + z.type, now + 10 * 6e4);
          }
        }
      }
      for (const [id, iz] of this.inZones) {
        if (onNow.has(id)) {
          iz.miss = 0;
          continue;
        }
        if (++iz.miss >= 4) {
          this.inZones.delete(id);
          this.zoneHits.delete(id);
          this.cool.set("z:" + id, now + 10 * 6e4);
          if (iz.z.type === "average_speed") say("End of average speed zone.", 1);
        }
      }
      for (const id of [...this.zoneHits.keys()]) if (!onNow.has(id) && !this.inZones.has(id)) this.zoneHits.delete(id);
      let zoneAhead = null;
      if (nav2 && nav2.route) {
        zoneAhead = this.zoneAheadOnRoute(nav2, speed);
        if (zoneAhead && !this.inZones.has(zoneAhead.z.id)) {
          const key = "za:" + roadOf(zoneAhead.z.label) + zoneAhead.z.type;
          if (!this.cooling(key, now) && !this.cooling("zr:" + roadOf(zoneAhead.z.label) + zoneAhead.z.type, now)) {
            this.cool.set(key, now + 10 * 6e4);
            const t = TYPE[zoneAhead.z.type] || {};
            beep("soft");
            say(`${t.say || "Camera road"} ahead, ${sayDist(zoneAhead.d)}. ${roadOf(zoneAhead.z.label)}.`, 2);
          }
        }
      }
      let areaHere = null;
      for (const a of this.store.areasNear(lat, lon)) {
        if (!this.enabled(a.type)) continue;
        areaHere = a;
        const key = "a:" + a.id;
        if (this.cooling(key, now)) continue;
        this.cool.set(key, now + 30 * 6e4);
        beep("soft");
        say(`${(TYPE[a.type] || {}).say || "Camera"} site listed in this area, on ${roadOf(a.label)}.`, 1);
      }
      let dynAhead = null;
      const dR = nav2 && nav2.route ? 2500 : 1200;
      for (const d of this.store.dynNear(lat, lon, dR + 100)) {
        if (!this.enabled(d.kind === "incident" ? "incident" : "report")) continue;
        const dd = this.aheadDist(fix, heading, d.lat, d.lon, dR, nav2, d.lines ? 60 : 45);
        if (dd === null) continue;
        if (!dynAhead || dd < dynAhead.d) dynAhead = { d: dd, item: d };
        const key = "d:" + d.id;
        if (this.cooling(key, now)) continue;
        this.cool.set(key, now + 20 * 6e4);
        beep(d.kind === "incident" ? "soft" : "alert");
        say(`${d.say} ahead, ${sayDist(dd)}${d.road ? `, on ${d.road.split(",")[0]}` : ""}.`, 2);
      }
      const nearest = ahead.find((a) => !this.cooling(a.key, now));
      const inZ = [...this.inZones.values()][0];
      let banner = null;
      if (nearest && nearest.d < R2) {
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
    aheadDist(fix, heading, plat, plon, maxD, nav2, routeTol = 40, skipMask = 0) {
      const d = dist(fix.lat, fix.lon, plat, plon);
      if (d > maxD + 50) return null;
      if (nav2 && nav2.route) {
        const r = nav2.aheadOnRoute(plat, plon, maxD, routeTol, skipMask);
        if (r !== null) return r;
        const here = nav2.route.info ? nav2.route.info[nav2.idx] || 0 : 0;
        if (!(here & 3) && routeTol > 30 && heading !== null && d < 150 && angleDiff(heading, bearing(fix.lat, fix.lon, plat, plon)) < 25) {
          nav2.lastAheadIdx = nav2.idx;
          return d;
        }
        return null;
      }
      if (heading === null) return d < 250 ? d : null;
      const rel = angleDiff(heading, bearing(fix.lat, fix.lon, plat, plon));
      if (rel < 30 || d < 150 && rel < 60) return d;
      return null;
    }
    // First camera road the route drives along within the next ~700 m.
    zoneAheadOnRoute(nav2, speed) {
      const look = clamp(speed * 40, 500, 1200);
      const r = nav2.route;
      const c = r.coords, cum = r.cum;
      const start = nav2.along;
      let i = nav2.idx;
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
            if (z.type !== "tunnel_speed" && info !== null && info & 1) continue;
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
      this.state.clear();
      this.inZones.clear();
      this.zoneHits.clear();
      this.banner = null;
    }
  };

  // app/js/config.js
  var DEFAULTS = {
    voice: true,
    voiceName: "",
    // empty = best English (Australia) voice
    volume: 1,
    chime: true,
    alertTypes: {
      fixed_speed: true,
      red_light: true,
      red_light_speed: true,
      average_speed: true,
      mobile_speed: true,
      trailer: true,
      school_trailer: true,
      roadworks_camera: true,
      tunnel_speed: true,
      phone_seatbelt: true,
      phone_seatbelt_road: true,
      incident: true,
      report: true
    },
    includeParked: false,
    // Qld 'parked' (inactive) mobile sites
    overSpeed: true,
    overSpeedTol: 3,
    // km/h over the limit before the warning sound
    mapStyle: "auto",
    // auto | light | dark
    shareReports: true,
    background: true,
    // iOS app: keep warning while the screen is off or another app is open
    webcams: true,
    // show live traffic camera (picture) locations
    incidentsRadiusKm: 60,
    syncEveryMin: 60
    // the full source check runs at most this often
  };
  var BASE = location.href.replace(/[#?].*$/, "").replace(/[^/]*$/, "");

  // app/js/engine.js
  init_geo();

  // app/js/nav.js
  init_geo();
  var Navigator = class {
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
      this.spoken = /* @__PURE__ */ new Map();
      this.stepK = 1;
      this.arrived = false;
      const first = route.steps[1];
      const intro = route.steps[0].text;
      say(`${intro}.${first && first.type !== "arrive" ? ` Then, in ${sayDist(first.at)}, ${lower(first.text)}.` : ""}`, 1);
      if (first) this.spoken.set(1, first.at < 400 ? 2 : 1);
    }
    stop() {
      this.route = null;
    }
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
        if (skipMask && info && info[i] & skipMask) continue;
        const r = pointSeg(lat, lon, c[i][0], c[i][1], c[i + 1][0], c[i + 1][1]);
        if (r.d <= tol) {
          const a = cum[i] + r.t * (cum[i + 1] - cum[i]) - this.along;
          if (a >= -15) {
            this.lastAheadIdx = i;
            return Math.max(0, a);
          }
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
        if (this.off >= 3 && (fix.speed || 0) > 1.5 && Date.now() - this.lastReroute > 8e3) {
          this.lastReroute = Date.now();
          this.off = 0;
          this.onReroute && this.onReroute(fix);
        }
      } else {
        this.off = 0;
        if (p.along >= this.along - 30) {
          this.idx = p.i;
          this.along = p.along;
        }
      }
      const remaining = Math.max(0, r.distance - this.along);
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
        } else if (stage < 1 && remaining < 400) {
          this.spoken.set(this.stepK, 1);
          say(`Your destination is in ${sayDist(remaining)}.`, 1);
        }
      } else if (stage < 2 && toStep <= nearAt) {
        this.spoken.set(this.stepK, 2);
        const nx = r.steps[this.stepK + 1];
        const then = nx && nx.at - step.at < 150 && nx.type !== "arrive" ? `, then ${lower(nx.text)}` : "";
        say(`${step.text}${then}.`, 1);
      } else if (stage < 1 && toStep <= farAt && toStep > nearAt + 80) {
        this.spoken.set(this.stepK, 1);
        say(`In ${sayDist(toStep)}, ${lower(step.text)}.`, 1);
      } else if (stage < 1 && toStep > 5e3 && !this.spoken.get("cont" + this.stepK)) {
        this.spoken.set("cont" + this.stepK, 1);
        const prev2 = r.steps[this.stepK - 1];
        if (this.along - prev2.at < 400 && prev2.type !== "depart") say(`Continue for ${sayDist(toStep)}.`, 0);
      }
      const eta = r.duration * (remaining / Math.max(1, r.distance));
      return { step, toStep, remaining, eta, offBy: p.d, next: r.steps[this.stepK + 1] };
    }
  };
  function lower(t) {
    return t ? t[0].toLowerCase() + t.slice(1) : t;
  }

  // app/js/engine.js
  var N = globalThis.RWNative;
  var store = new CameraStore();
  var raw = /* @__PURE__ */ new Map();
  var cfg = { ...DEFAULTS };
  var parked = false;
  var prev = null;
  var lastOff = 0;
  var routeId = null;
  var roadAt = 0;
  var lastAt = 0;
  var alerts = new AlertEngine(store, () => cfg);
  var nav = new Navigator({
    onReroute() {
      if (Date.now() - lastOff < 9e4) return;
      lastOff = Date.now();
      N.say("You are off the route. Open RoadWatch for new directions.", 1);
      N.notify("Off route", "Open RoadWatch for new directions. Camera warnings continue.");
    },
    onArrive() {
      N.notify("You have arrived", "Trip finished.");
    }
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
      if (h.at && h.at < lastAt) return prefs;
      lastAt = h.at || lastAt;
      cfg = { ...DEFAULTS, ...h.cfg || {} };
      if (h.prefs) for (const [k, v] of Object.entries(h.prefs)) settings.set(k, v);
      if (!!cfg.includeParked !== parked) {
        parked = !!cfg.includeParked;
        for (const st of raw.keys()) apply(st);
      }
      store.setDynamic(h.dyn || []);
      alerts.cool = new Map(h.alerts ? h.alerts.cool : []);
      alerts.state = new Map(h.alerts ? h.alerts.state : []);
      alerts.road = h.alerts ? h.alerts.road : null;
      roadAt = Date.now();
      if (h.route) {
        nav.route = h.route;
        nav.dest = null;
        nav.idx = h.nav.idx;
        nav.along = h.nav.along;
        nav.stepK = h.nav.stepK;
        nav.spoken = new Map(h.nav.spoken);
        nav.arrived = h.nav.arrived;
        nav.off = 0;
        nav.lastReroute = 0;
        routeId = h.route.id;
      } else {
        nav.route = null;
        routeId = null;
      }
      prev = h.last || null;
      return prefs;
    },
    fix(f) {
      if (f.speed === null || f.speed === void 0 || f.speed < 0) {
        f.speed = prev ? dist(prev.lat, prev.lon, f.lat, f.lon) / Math.max(0.5, (f.t - prev.t) / 1e3) : 0;
      }
      if ((f.heading === null || f.heading === void 0 || f.heading < 0 || f.speed < 1) && prev) {
        const d = dist(prev.lat, prev.lon, f.lat, f.lon);
        f.heading = d > 6 ? bearing(prev.lat, prev.lon, f.lat, f.lon) : prev.heading ?? null;
      }
      prev = f;
      if (alerts.road && Date.now() - roadAt > 6e4) alerts.road = null;
      if (nav.route && !nav.arrived) nav.update(f);
      const b = alerts.update(f, nav.route ? nav : null);
      return b ? b.title || "" : "";
    },
    state() {
      return JSON.stringify({
        routeId,
        nav: nav.route ? { idx: nav.idx, along: nav.along, stepK: nav.stepK, spoken: [...nav.spoken], arrived: nav.arrived } : null,
        alerts: { cool: [...alerts.cool], state: [...alerts.state] },
        last: prev
      });
    },
    counts() {
      return JSON.stringify({ points: store.points.length, zones: store.zones.length, areas: store.areas.length, dyn: store.dyn.length });
    }
  };
})();
