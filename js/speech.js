// Voice and sounds. iOS only allows audio after a tap, so unlock() runs on the first tap.

import { settings } from "./store.js";
import { NATIVE, nativeBeep, nativeSay } from "./native.js";

let ctx = null;
let voice = null;
let unlocked = false;
const queue = [];
let speaking = false;
let lastSaid = { text: "", at: 0 };

function pickVoice() {
  const vs = (window.speechSynthesis && speechSynthesis.getVoices()) || [];
  const want = settings.get("voiceName", "");
  voice = (want && vs.find((v) => v.name === want)) ||
    vs.find((v) => v.lang === "en-AU" && /karen|lee|catherine|enhanced|premium/i.test(v.name)) ||
    vs.find((v) => v.lang === "en-AU") || vs.find((v) => /^en-(GB|NZ|IE)/.test(v.lang)) ||
    vs.find((v) => /^en/.test(v.lang)) || null;
  return voice;
}
if (window.speechSynthesis && !NATIVE) speechSynthesis.onvoiceschanged = pickVoice;

export function voices() {
  return ((window.speechSynthesis && speechSynthesis.getVoices()) || []).filter((v) => /^en/.test(v.lang));
}

export function unlock() {
  if (unlocked || NATIVE) return; // the iOS app speaks natively
  unlocked = true;
  try {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    ctx.resume();
  } catch (e) { /* no audio */ }
  try {
    const u = new SpeechSynthesisUtterance(" ");
    u.volume = 0;
    speechSynthesis.speak(u);
  } catch (e) { /* no speech */ }
  pickVoice();
}

export function beep(kind = "alert") {
  if (!settings.get("chime", true)) return;
  if (NATIVE) { nativeBeep(kind); return; }
  if (!ctx) return;
  const tones = { alert: [880, 1175], warn: [660, 660, 660], soft: [740], speed: [988, 784] }[kind] || [880];
  let t = ctx.currentTime + 0.02;
  for (const f of tones) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = "sine"; o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.35 * settings.get("volume", 1), t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    o.connect(g).connect(ctx.destination);
    o.start(t); o.stop(t + 0.25);
    t += 0.26;
  }
}

function next() {
  if (speaking || !queue.length) return;
  const { text, pri } = queue.shift();
  speaking = true;
  const u = new SpeechSynthesisUtterance(text);
  if (voice || pickVoice()) { u.voice = voice; u.lang = voice.lang; } else u.lang = "en-AU";
  u.rate = 1.02;
  u.volume = settings.get("volume", 1);
  const done = () => { speaking = false; setTimeout(next, 120); };
  u.onend = done; u.onerror = done;
  setTimeout(() => { if (speaking) done(); }, 12000); // iOS sometimes never fires onend
  speechSynthesis.speak(u);
}

// pri: 2 = safety alert (jumps the queue), 1 = direction, 0 = info
export function say(text, pri = 1) {
  if (!text) return;
  if (typeof CustomEvent !== "undefined" && window.dispatchEvent) window.dispatchEvent(new CustomEvent("rw-say", { detail: text }));
  if (!settings.get("voice", true)) return;
  const now = Date.now();
  if (text === lastSaid.text && now - lastSaid.at < 8000) return;
  lastSaid = { text, at: now };
  if (NATIVE) { nativeSay(text, pri); return; }
  if (!window.speechSynthesis) return;
  if (pri >= 2) {
    // drop queued directions that would be out of date anyway
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].pri < 2) queue.splice(i, 1);
    queue.unshift({ text, pri });
  } else queue.push({ text, pri });
  next();
}

export function stopSpeech() {
  queue.length = 0;
  if (NATIVE) { nativeSay("", -1); return; }
  try { speechSynthesis.cancel(); } catch (e) { /* ignore */ }
  speaking = false;
}
