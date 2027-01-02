// Offline packs per state: map tiles (.pmtiles), directions graph (.bin), search index (.json).
// Downloaded from the GitHub release through the Worker (adds CORS + resumable ranges).

import { STATES } from "./config.js";
import { fileHandle, readFile, removeFile, settings } from "./store.js";

export const KINDS = { tiles: "Map", graph: "Directions", places: "Search" };

export class Packs {
  constructor(getWorker) {
    this.getWorker = getWorker;
    this.info = settings.get("packsRemote", null); // from data manifest
    this.jobs = new Map();
    this.listeners = new Set();
    this.tiles = new Map();   // state -> PMTiles (local file)
    this.remote = new Map();  // state -> PMTiles (streamed while online)
  }

  setRemote(info) {
    if (info && info.states) { this.info = info; settings.set("packsRemote", info); }
  }

  local() { return settings.get("packsLocal", {}); }
  saveLocal(v) { settings.set("packsLocal", v); this.emit(); }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const f of this.listeners) f(); }

  url(file) {
    const w = this.getWorker();
    if (w && this.info) return `${w.replace(/\/$/, "")}/pack/${file}?tag=${encodeURIComponent(this.info.tag)}`;
    if (this.info) return this.info.base + file; // works only if the host allows cross-origin reads
    return null;
  }

  status(state) {
    const loc = this.local()[state] || {};
    const rem = (this.info && this.info.states && this.info.states[state]) || {};
    const out = {};
    for (const k of Object.keys(KINDS)) {
      const l = loc[k], r = rem[k];
      out[k] = {
        remote: r || null,
        done: !!(l && l.done),
        pos: l ? l.pos || 0 : 0,
        bytes: (r && r.bytes) || (l && l.bytes) || 0,
        tag: l && l.tag,
        update: !!(l && l.done && r && this.info && l.tag !== this.info.tag),
        running: this.jobs.has(state + ":" + k),
      };
    }
    return out;
  }

  has(state, kind) { const l = (this.local()[state] || {})[kind]; return !!(l && l.done); }
  readyStates(kind) { return Object.keys(STATES).filter((s) => this.has(s, kind)); }

  async download(state, kinds = Object.keys(KINDS)) {
    for (const k of kinds) {
      const rem = this.info && this.info.states && this.info.states[state] && this.info.states[state][k];
      if (!rem) continue;
      const st = this.status(state)[k];
      if (st.done && !st.update) continue;
      await this.downloadOne(state, k, rem, st.update ? 0 : st.pos);
    }
  }

  downloadOne(state, kind, rem, from) {
    const key = state + ":" + kind;
    if (this.jobs.has(key)) return this.jobs.get(key).p;
    const url = this.url(rem.file);
    const w = new Worker(new URL("./pack-worker.js", import.meta.url), { type: "module" });
    const loc = this.local();
    loc[state] = loc[state] || {};
    loc[state][kind] = { file: rem.file, bytes: rem.bytes, tag: this.info.tag, pos: from, done: false };
    this.saveLocal(loc);
    const job = { w };
    job.p = new Promise((resolve, reject) => {
      w.onmessage = (e) => {
        const m = e.data;
        const L = this.local();
        if (m.progress !== undefined) { L[state][kind].pos = m.progress; settings.set("packsLocal", L); this.emit(); }
        if (m.done) {
          this.jobs.delete(key); w.terminate();
          L[state][kind].done = true; L[state][kind].pos = m.size; this.saveLocal(L);
          if (kind === "tiles") this.tiles.delete(state);
          resolve();
        }
        if (m.paused) { this.jobs.delete(key); w.terminate(); this.emit(); resolve(); }
        if (m.error) { this.jobs.delete(key); w.terminate(); this.emit(); reject(new Error(m.error)); }
      };
    });
    this.jobs.set(key, job);
    w.postMessage({ cmd: "download", url, folder: "packs", name: rem.file, size: rem.bytes, from });
    this.emit();
    return job.p;
  }

  pause(state) {
    for (const [k, j] of this.jobs) if (k.startsWith(state + ":")) j.w.postMessage({ cmd: "stop" });
  }

  async remove(state) {
    this.pause(state);
    const loc = this.local();
    for (const k of Object.keys(KINDS)) {
      const l = loc[state] && loc[state][k];
      if (l) await removeFile("packs", l.file);
    }
    delete loc[state];
    this.tiles.delete(state);
    this.saveLocal(loc);
  }

  // ---- map tiles
  async tileArchive(state) {
    if (this.tiles.has(state)) return this.tiles.get(state);
    if (!this.has(state, "tiles")) return null;
    const l = this.local()[state].tiles;
    const file = await readFile("packs", l.file);
    if (!file) return null;
    const p = new pmtiles.PMTiles(new FileSource(file, `local-${state}`));
    this.tiles.set(state, p);
    return p;
  }

  remoteArchive(state) {
    if (!navigator.onLine || !this.info || !this.info.states[state] || !this.info.states[state].tiles) return null;
    if (!this.getWorker()) return null;
    if (!this.remote.has(state)) this.remote.set(state, new pmtiles.PMTiles(this.url(this.info.states[state].tiles.file)));
    return this.remote.get(state);
  }
}

class FileSource {
  constructor(file, key) { this.file = file; this.key = key; }
  getKey() { return this.key; }
  async getBytes(offset, length) {
    const data = await this.file.slice(offset, offset + length).arrayBuffer();
    return { data };
  }
}

// Tile x/y -> lon/lat box
function tileBox(z, x, y) {
  const n = 2 ** z;
  const lon = (v) => (v / n) * 360 - 180;
  const lat = (v) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * v) / n))) * 180) / Math.PI;
  return [lon(x), lat(y + 1), lon(x + 1), lat(y)];
}

const boxHit = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

// MapLibre protocol "rw://tiles/{z}/{x}/{y}": downloaded state files first, then streaming.
export function installTileProtocol(packs) {
  maplibregl.addProtocol("rw", async (params, abort) => {
    const m = params.url.match(/(\d+)\/(\d+)\/(\d+)/);
    const [z, x, y] = m.slice(1).map(Number);
    const box = tileBox(z, x, y);
    const states = Object.keys(STATES).filter((s) => boxHit(STATES[s].bbox, box));
    const all = Object.keys(STATES);
    const order = [...states, ...all.filter((s) => !states.includes(s))];
    for (const pass of ["local", "remote"]) {
      for (const st of order) {
        const a = pass === "local" ? await packs.tileArchive(st) : packs.remoteArchive(st);
        if (!a) continue;
        try {
          const r = await a.getZxy(z, x, y, abort && abort.signal);
          if (r && r.data) return { data: r.data };
        } catch (e) { /* try the next archive */ }
      }
    }
    return { data: new Uint8Array(0) };
  });
}
