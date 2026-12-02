// Lists every app file for the service worker and stamps a version.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
const root = new URL("../app/", import.meta.url).pathname;
const skip = /(^|\/)(data\/|sw-files\.json$|package\.json$|\.DS_Store$)/;
const files = [];
(function walk(d) {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p);
    else { const r = relative(root, p).split("\\").join("/"); if (!skip.test(r)) files.push(r); }
  }
})(root);
files.sort();
const h = createHash("sha256");
for (const f of files) h.update(f).update(readFileSync(join(root, f)));
const version = h.digest("hex").slice(0, 12);
const out = { version, files: ["./", ...files.map((f) => encodeURI(f))] };
writeFileSync(join(root, "sw-files.json"), JSON.stringify(out, null, 1));
console.log(`sw-files.json: ${files.length} files, version ${version}`);
