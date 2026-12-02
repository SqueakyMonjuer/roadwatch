// Phone storage: Origin Private File System (OPFS) for big files, localStorage for small settings.

const LS = "rw:";

export const settings = {
  get(k, d = null) {
    try { const v = localStorage.getItem(LS + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; }
  },
  set(k, v) {
    try { localStorage.setItem(LS + k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ }
  },
  del(k) { try { localStorage.removeItem(LS + k); } catch (e) { /* ignore */ } },
};

let rootP = null;
export function opfsAvailable() {
  return !!(navigator.storage && navigator.storage.getDirectory);
}
async function root() {
  if (!rootP) rootP = navigator.storage.getDirectory();
  return rootP;
}
async function dir(name) {
  return (await root()).getDirectoryHandle(name, { create: true });
}

export async function fileHandle(folder, name, create = false) {
  try {
    return await (await dir(folder)).getFileHandle(name, { create });
  } catch (e) {
    return null;
  }
}

export async function readFile(folder, name) {
  const h = await fileHandle(folder, name);
  return h ? h.getFile() : null;
}

export async function readJSON(folder, name) {
  const f = await readFile(folder, name);
  if (!f) return null;
  try { return JSON.parse(await f.text()); } catch (e) { return null; }
}

export async function writeFile(folder, name, data) {
  const h = await fileHandle(folder, name, true);
  if (h.createWritable) {
    const w = await h.createWritable();
    await w.write(data);
    await w.close();
    return;
  }
  // Older Safari: write through a worker with a sync access handle.
  await workerWrite(folder, name, data);
}

export async function writeJSON(folder, name, obj) {
  return writeFile(folder, name, new Blob([JSON.stringify(obj)], { type: "application/json" }));
}

export async function removeFile(folder, name) {
  try { await (await dir(folder)).removeEntry(name); } catch (e) { /* not there */ }
}

export async function listFiles(folder) {
  const out = [];
  try {
    for await (const [name, h] of (await dir(folder)).entries()) {
      if (h.kind === "file") { const f = await h.getFile(); out.push({ name, size: f.size }); }
    }
  } catch (e) { /* no folder yet */ }
  return out;
}

function workerWrite(folder, name, data) {
  return new Promise(async (resolve, reject) => {
    const buf = data instanceof Blob ? await data.arrayBuffer() : data;
    const w = new Worker(new URL("./pack-worker.js", import.meta.url), { type: "module" });
    w.onmessage = (e) => { if (e.data.done) { w.terminate(); resolve(); } if (e.data.error) { w.terminate(); reject(new Error(e.data.error)); } };
    w.postMessage({ cmd: "write", folder, name, buf }, [buf]);
  });
}

export async function storageInfo() {
  const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : {};
  const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : false;
  return { usage: est.usage || 0, quota: est.quota || 0, persisted };
}

export async function askPersist() {
  try { return navigator.storage && navigator.storage.persist ? await navigator.storage.persist() : false; } catch (e) { return false; }
}
