// Bridge to the RoadWatch iOS app (the AltStore build). In Safari none of this is present.
// Two hosts use it:
//   - the web view inside the app: messages go to window.webkit.messageHandlers.rw
//   - the background engine (JavaScriptCore): calls go to globalThis.RWNative

function handler() {
  try { return window.webkit.messageHandlers.rw || null; } catch (e) { return null; }
}

export const NATIVE = !!(globalThis.RWNative || handler());
export const IN_ENGINE = !!globalThis.RWNative;

export function post(msg) {
  const h = handler();
  if (!h) return false;
  try { h.postMessage(msg); return true; } catch (e) { return false; }
}

export function nativeSay(text, pri) {
  if (globalThis.RWNative) { globalThis.RWNative.say(text, pri); return true; }
  return post({ op: "say", text, pri });
}

export function nativeBeep(kind) {
  if (globalThis.RWNative) { globalThis.RWNative.beep(kind); return true; }
  return post({ op: "beep", kind });
}
