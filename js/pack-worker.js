// Background downloads of offline packs straight into phone storage (OPFS).
// Downloads in 8 MB ranges so a dropped connection resumes where it stopped.

const CHUNK = 8 * 1024 * 1024;
let stop = false;

async function handleFor(folder, name) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(folder, { create: true });
  return dir.getFileHandle(name, { create: true });
}

async function openSync(fh) {
  if (fh.createSyncAccessHandle) return fh.createSyncAccessHandle();
  return null;
}

async function download({ url, folder, name, size, from = 0 }) {
  stop = false;
  const fh = await handleFor(folder, name);
  const sync = await openSync(fh);
  let writable = null;
  if (!sync) writable = await fh.createWritable({ keepExistingData: true });
  let pos = from;
  if (sync) pos = Math.min(from, sync.getSize());
  try {
    let fails = 0;
    while (pos < size) {
      if (stop) { postMessage({ paused: true, pos }); return; }
      const end = Math.min(size, pos + CHUNK) - 1;
      let res;
      try {
        res = await fetch(url, { headers: { Range: `bytes=${pos}-${end}` } });
        if (res.status !== 206 && res.status !== 200) throw new Error(`HTTP ${res.status}`);
      } catch (e) {
        if (++fails > 6) throw e;
        await new Promise((r) => setTimeout(r, 1500 * fails));
        continue;
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      // A server that ignores Range sends the whole file; take the part we need.
      const part = res.status === 200 ? buf.subarray(pos, end + 1) : buf;
      if (sync) { sync.write(part, { at: pos }); sync.flush(); }
      else { await writable.seek(pos); await writable.write(part); }
      pos += part.byteLength;
      fails = 0;
      postMessage({ progress: pos, size });
    }
    postMessage({ done: true, size: pos });
  } finally {
    if (sync) sync.close();
    if (writable) await writable.close();
  }
}

async function write({ folder, name, buf }) {
  const fh = await handleFor(folder, name);
  const sync = await openSync(fh);
  if (sync) { sync.truncate(0); sync.write(new Uint8Array(buf), { at: 0 }); sync.flush(); sync.close(); }
  else { const w = await fh.createWritable(); await w.write(buf); await w.close(); }
  postMessage({ done: true });
}

onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.cmd === "download") await download(m);
    else if (m.cmd === "write") await write(m);
    else if (m.cmd === "stop") stop = true;
  } catch (err) {
    postMessage({ error: String(err && err.message || err) });
  }
};
