// Routing thread: loads the downloaded state graphs and answers route / speed-limit questions.
import { Graph, routeBetween } from "./graph.js";

const graphs = new Map(); // state -> Graph

async function load(states) {
  const root = await navigator.storage.getDirectory();
  let dir;
  try { dir = await root.getDirectoryHandle("packs"); } catch (e) { return []; }
  for (const st of states) {
    if (graphs.has(st)) continue;
    try {
      const fh = await dir.getFileHandle(`graph-${st}.bin`);
      const buf = await (await fh.getFile()).arrayBuffer();
      graphs.set(st, new Graph(buf));
    } catch (e) {
      postMessage({ log: `graph ${st}: ${e.message}` });
    }
  }
  for (const st of [...graphs.keys()]) if (!states.includes(st)) graphs.delete(st);
  return [...graphs.keys()];
}

const inBox = (g, lat, lon) => {
  const [w, s, e, n] = g.h.bbox;
  return lon >= w - 0.05 && lon <= e + 0.05 && lat >= s - 0.05 && lat <= n + 0.05;
};

function pick(lat, lon) {
  for (const g of graphs.values()) if (inBox(g, lat, lon)) return g;
  return null;
}

onmessage = async (e) => {
  const { id, cmd } = e.data;
  try {
    let out;
    if (cmd === "load") out = await load(e.data.states);
    else if (cmd === "route") {
      const { from, to } = e.data;
      const cands = [...graphs.values()].filter((g) => inBox(g, from.lat, from.lon) && inBox(g, to.lat, to.lon));
      if (!cands.length) out = { error: graphs.size ? "offline directions need one downloaded state that covers both ends of the trip" : "no offline directions downloaded" };
      else {
        out = { error: "no route" };
        for (const g of cands) { const r = routeBetween(g, from, to); if (!r.error) { out = r; break; } out = r; }
      }
    } else if (cmd === "road") {
      const g = pick(e.data.lat, e.data.lon);
      out = g ? g.roadAt(e.data.lat, e.data.lon, e.data.heading, e.data.speed) : null;
    }
    postMessage({ id, ok: true, out });
  } catch (err) {
    postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};
