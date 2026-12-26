// Geometry helpers. All coordinates are [lat, lon] in degrees unless named otherwise.

export const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

export function dist(lat1, lon1, lat2, lon2) {
  const p1 = rad(lat1), p2 = rad(lat2);
  const a = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function bearing(lat1, lon1, lat2, lon2) {
  const p1 = rad(lat1), p2 = rad(lat2), dl = rad(lon2 - lon1);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

// Smallest difference between two headings, 0..180.
export function angleDiff(a, b) {
  const d = Math.abs(((a - b) % 360 + 540) % 360 - 180);
  return d;
}

// Signed turn from heading a to heading b, -180..180 (positive = right).
export function turnAngle(a, b) {
  return ((b - a + 540) % 360) - 180;
}

// Local flat projection around a latitude: metres per degree.
export function mPerDeg(lat) {
  return { y: 111320, x: 111320 * Math.cos(rad(lat)) };
}

// Distance from point P to segment AB (all [lat, lon]); returns {d, t, lat, lon}.
export function pointSeg(plat, plon, alat, alon, blat, blon) {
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

export function offsetPoint(lat, lon, brg, m) {
  const k = mPerDeg(lat);
  return [lat + (Math.cos(rad(brg)) * m) / k.y, lon + (Math.sin(rad(brg)) * m) / k.x];
}

// Google encoded polyline -> [[lat, lon], ...]
export function decodePolyline(str, precision = 5) {
  let index = 0, lat = 0, lng = 0;
  const out = [];
  const f = Math.pow(10, precision);
  while (index < str.length) {
    let b, shift = 0, result = 0;
    do { b = str.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;
    shift = 0; result = 0;
    do { b = str.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;
    out.push([lat / f, lng / f]);
  }
  return out;
}

// Simple grid index for points and line segments.
export class Grid {
  constructor(cellDeg = 0.01) {
    this.c = cellDeg;
    this.cells = new Map();
  }
  key(lat, lon) {
    return Math.floor(lat / this.c) * 100000 + Math.floor(lon / this.c);
  }
  add(lat, lon, item) {
    const k = this.key(lat, lon);
    let a = this.cells.get(k);
    if (!a) this.cells.set(k, (a = []));
    a.push(item);
  }
  addBox(s, w, n, e, item) {
    const y0 = Math.floor(s / this.c), y1 = Math.floor(n / this.c);
    const x0 = Math.floor(w / this.c), x1 = Math.floor(e / this.c);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const k = y * 100000 + x;
      let a = this.cells.get(k);
      if (!a) this.cells.set(k, (a = []));
      a.push(item);
    }
  }
  near(lat, lon, radiusM) {
    const k = mPerDeg(lat);
    const dy = radiusM / k.y, dx = radiusM / k.x;
    const y0 = Math.floor((lat - dy) / this.c), y1 = Math.floor((lat + dy) / this.c);
    const x0 = Math.floor((lon - dx) / this.c), x1 = Math.floor((lon + dx) / this.c);
    const out = new Set();
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const a = this.cells.get(y * 100000 + x);
      if (a) for (const it of a) out.add(it);
    }
    return out;
  }
}

export function fmtDist(m) {
  if (m >= 10000) return `${Math.round(m / 1000)} km`;
  if (m >= 1000) return `${(m / 1000).toFixed(1)} km`;
  if (m >= 100) return `${Math.round(m / 50) * 50} m`;
  return `${Math.max(10, Math.round(m / 10) * 10)} m`;
}

export function sayDist(m) {
  if (m >= 1000) {
    const km = m >= 10000 ? Math.round(m / 1000) : Math.round(m / 100) / 10;
    return `${km} kilometre${km === 1 ? "" : "s"}`;
  }
  const r = m >= 300 ? Math.round(m / 100) * 100 : Math.round(m / 50) * 50;
  return `${Math.max(50, r)} metres`;
}

export function fmtTime(s) {
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

// Bounding box around [lat, lon] points with a margin in metres. Returns [w, s, e, n].
export function bboxOf(pts, marginM = 0) {
  let s = 90, n = -90, w = 180, e = -180;
  for (const [la, lo] of pts) {
    if (la < s) s = la; if (la > n) n = la; if (lo < w) w = lo; if (lo > e) e = lo;
  }
  const k = mPerDeg((s + n) / 2);
  return [w - marginM / k.x, s - marginM / k.y, e + marginM / k.x, n + marginM / k.y];
}
