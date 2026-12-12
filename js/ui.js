// Small DOM helpers, the bottom sheet, toasts and manoeuvre arrows.

export const $ = (s) => document.querySelector(s);

export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "html") el.innerHTML = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}

let sheetClose = null;
export function openSheet(title, body, onClose) {
  $("#sheet-title").textContent = title;
  const b = $("#sheet-body");
  b.replaceChildren(body);
  b.scrollTop = 0;
  $("#sheet").classList.remove("hidden");
  $("#sheet-bg").classList.remove("hidden");
  sheetClose = onClose || null;
}
export function closeSheet() {
  $("#sheet").classList.add("hidden");
  $("#sheet-bg").classList.add("hidden");
  if (sheetClose) { const f = sheetClose; sheetClose = null; f(); }
}
export function sheetOpen() { return !$("#sheet").classList.contains("hidden"); }
$("#sheet-close").addEventListener("click", closeSheet);
$("#sheet-bg").addEventListener("click", closeSheet);

let toastT = null;
export function toast(msg, ms = 3000) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.add("hidden"), ms);
}

export function mb(bytes) {
  if (!bytes) return "–";
  if (bytes > 1e9) return (bytes / 1e9).toFixed(2) + " GB";
  return Math.max(0.1, bytes / 1e6).toFixed(bytes > 1e7 ? 0 : 1) + " MB";
}

export function ago(ts) {
  if (!ts) return "never";
  const s = (Date.now() - ts) / 1000;
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400 * 2) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

// Manoeuvre arrow (white on the green card).
export function arrowSvg(step) {
  const path = (d, extra = "") => `<svg viewBox="0 0 64 64"><path d="${d}" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>${extra}</svg>`;
  const head = (x, y, rot) => `<path d="M0 -11 L10 3 L-10 3 Z" fill="#fff" transform="translate(${x} ${y}) rotate(${rot})"/>`;
  const t = step.type, m = step.modifier || "";
  if (t === "arrive") return `<svg viewBox="0 0 64 64"><circle cx="32" cy="26" r="13" fill="none" stroke="#fff" stroke-width="7"/><path d="M32 39 L32 58" stroke="#fff" stroke-width="7" stroke-linecap="round"/></svg>`;
  if (t === "roundabout") return `<svg viewBox="0 0 64 64"><circle cx="32" cy="30" r="12" fill="none" stroke="#fff" stroke-width="6"/><path d="M32 58 L32 42" stroke="#fff" stroke-width="7" stroke-linecap="round"/><text x="32" y="36" font-size="16" font-weight="800" fill="#fff" text-anchor="middle" font-family="system-ui">${step.exit || ""}</text></svg>`;
  const right = /right/.test(m) || (t === "exit" && step.side === "right");
  const s = right ? 1 : -1;
  if (t === "turn" && m === "uturn") return path("M40 58 L40 26 A12 12 0 0 0 16 26 L16 40", head(16, 44, 180));
  if (t === "turn" && /sharp/.test(m)) return path(`M32 58 L32 30 L${32 + s * 18} 46`, head(32 + s * 20, 48, s > 0 ? 135 : -135));
  if (t === "turn" && /slight/.test(m)) return path(`M32 58 L32 34 L${32 + s * 14} 16`, head(32 + s * 15, 14, s * 38));
  if (t === "turn") return path(`M28 58 L28 30 Q28 22 36 22 L${s > 0 ? 50 : 14} 22`.replace("36 22", `${28 + s * 8} 22`), head(s > 0 ? 52 : 12, 22, s * 90));
  if (t === "ramp" || t === "keep") return path(`M32 58 L32 34 L${32 + s * 14} 16`, head(32 + s * 15, 14, s * 38));
  if (t === "exit") return path(`M26 58 L26 14 M26 40 L${26 + s * 18} 20`, head(26 + s * 19, 18, s * 40));
  if (t === "merge") return path(`M18 58 Q18 36 32 26 L32 8 M46 58 Q46 36 32 26`, head(32, 8, 0));
  return path("M32 58 L32 12", head(32, 10, 0));
}
