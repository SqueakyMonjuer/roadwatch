// Globals the shared modules expect from a browser. JavaScriptCore (the iOS background engine) has none.
const g = globalThis;
if (!g.window) g.window = g;
if (!g.location) g.location = { href: "rwapp://engine/", origin: "rwapp://engine" };
if (!g.navigator) g.navigator = { onLine: false, userAgent: "RoadWatchEngine" };
if (!g.localStorage) {
  const m = new Map();
  g.localStorage = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}
if (!g.console) g.console = { log: (...a) => g.RWNative && g.RWNative.log(a.join(" ")), warn() {}, error() {} };
if (!g.setTimeout) { g.setTimeout = (f) => { if (g.RWNative && g.RWNative.later) g.RWNative.later(f); return 0; }; g.clearTimeout = () => {}; }
