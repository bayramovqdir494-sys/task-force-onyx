// audio.js - Web Audio: recorded samples where they shipped, code-synthesised sound for
// everything else (and as a fallback for any missing sample), positional 3D audio, voice
// limiting, menu music and ambience. No imports from three: positions are {x, y, z}, the
// listener reads camera.matrixWorld.elements.
//
// Buffers are decoded with an OfflineAudioContext before the first user gesture (no console
// warning); the real AudioContext is created by unlock() inside a gesture (input:gesture).

import { CONFIG, IS_TOUCH } from './config.js';
import { events, clamp } from './util.js';

const MAX_VOICES = 28;
const LOW_PRIORITY = new Set(['step', 'impact_concrete', 'impact_metal', 'impact_sand', 'impact_body', 'casing', 'whiz', 'bounce']);
const MIN_GAP = { hit: 0.03, step: 0.05, casing: 0.025, impact_concrete: 0.02, impact_metal: 0.02, impact_sand: 0.02, impact_body: 0.02, whiz: 0.08, hover: 0.05 };

// ------------------------------------------------------------------ synth helpers
const noiseCache = new WeakMap();
function noiseBuf(c) {
  let b = noiseCache.get(c);
  if (!b) {
    b = c.createBuffer(1, Math.floor(c.sampleRate * 1.5), c.sampleRate);
    const d = b.getChannelData(0);
    let s = 22222;
    for (let i = 0; i < d.length; i++) { s = (s * 16807) % 2147483647; d[i] = (s / 2147483647) * 2 - 1; }
    noiseCache.set(c, b);
  }
  return b;
}
function gainEnv(c, out, t, attack, decay, peak, curve = 'exp') {
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(peak, t + attack);
  if (curve === 'exp') g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  else g.gain.linearRampToValueAtTime(0.0001, t + attack + decay);
  g.connect(out);
  return g;
}
function noise(c, t, dur, rate = 1) {
  const s = c.createBufferSource();
  s.buffer = noiseBuf(c);
  s.loop = true;
  s.playbackRate.value = rate;
  s.start(t, Math.random() * 1.2);
  s.stop(t + dur + 0.05);
  return s;
}
function osc(c, type, f0, f1, t, dur) {
  const o = c.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(f0, t);
  if (f1 && f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + dur);
  o.start(t);
  o.stop(t + dur + 0.05);
  return o;
}
function filt(c, type, f, q = 0.7) {
  const b = c.createBiquadFilter();
  b.type = type;
  b.frequency.value = f;
  b.Q.value = q;
  return b;
}
function chain(...nodes) { for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]); return nodes[nodes.length - 1]; }
/** Noise burst: filter type/freq (optionally swept to f1), envelope. */
function burst(c, out, t, { type = 'lowpass', f = 2000, f1 = 0, q = 0.7, a = 0.002, d = 0.1, v = 0.5, rate = 1, curve = 'exp' }) {
  const fl = filt(c, type, f, q);
  if (f1) { fl.frequency.setValueAtTime(f, t); fl.frequency.exponentialRampToValueAtTime(f1, t + a + d); }
  chain(noise(c, t, a + d, rate), fl, gainEnv(c, out, t, a, d, v, curve));
}
function tone(c, out, t, { type = 'sine', f = 440, f1 = 0, a = 0.002, d = 0.1, v = 0.3 }) {
  chain(osc(c, type, f, f1 || f, t, a + d), gainEnv(c, out, t, a, d, v));
}

// ------------------------------------------------------------------ synth library
// Each entry: (ctx, destination, startTime, opts) -> duration in seconds.
const SHOT = {
  pistol:  { crack: 3200, body: 2600, end: 380, dur: 0.16, thump: 150, tail: 0.35, v: 0.9 },
  smg:     { crack: 3600, body: 3000, end: 450, dur: 0.12, thump: 170, tail: 0.28, v: 0.75 },
  ar:      { crack: 3000, body: 3400, end: 300, dur: 0.18, thump: 120, tail: 0.5, v: 1.0 },
  rifle:   { crack: 2600, body: 3000, end: 240, dur: 0.24, thump: 95, tail: 0.7, v: 1.05 },
  shotgun: { crack: 1800, body: 2200, end: 160, dur: 0.32, thump: 70, tail: 0.8, v: 1.1 },
  sniper:  { crack: 4200, body: 2800, end: 180, dur: 0.3, thump: 60, tail: 1.2, v: 1.15 },
};
export const SYNTH = {
  click: (c, o, t) => { tone(c, o, t, { type: 'square', f: 900, f1: 480, d: 0.03, v: 0.12 }); return 0.05; },
  hover: (c, o, t) => { tone(c, o, t, { f: 1500, d: 0.015, v: 0.05 }); return 0.03; },
  confirm: (c, o, t) => { tone(c, o, t, { type: 'triangle', f: 660, d: 0.09, v: 0.18 }); tone(c, o, t + 0.07, { type: 'triangle', f: 990, d: 0.16, v: 0.18 }); return 0.25; },
  deny: (c, o, t) => { tone(c, o, t, { type: 'square', f: 150, d: 0.14, v: 0.12 }); tone(c, o, t + 0.02, { type: 'square', f: 112, d: 0.14, v: 0.1 }); return 0.2; },
  coin: (c, o, t) => { tone(c, o, t, { f: 1319, d: 0.08, v: 0.16 }); tone(c, o, t + 0.06, { f: 1760, d: 0.22, v: 0.16 }); burst(c, o, t + 0.06, { type: 'highpass', f: 7000, d: 0.12, v: 0.05 }); return 0.3; },
  star: (c, o, t) => { [784, 988, 1175, 1568].forEach((f, i) => tone(c, o, t + i * 0.05, { type: 'triangle', f, d: 0.6, v: 0.12 })); return 0.9; },
  buy: (c, o, t) => { SYNTH.coin(c, o, t); SYNTH.confirm(c, o, t + 0.12); return 0.4; },
  whoosh: (c, o, t) => { burst(c, o, t, { type: 'bandpass', f: 400, f1: 2400, q: 1.2, a: 0.18, d: 0.25, v: 0.25, curve: 'lin' }); return 0.45; },
  logo: (c, o, t) => {
    tone(c, o, t, { f: 58, f1: 34, a: 0.01, d: 1.6, v: 0.6 });
    burst(c, o, t, { type: 'lowpass', f: 3000, f1: 120, a: 0.005, d: 1.3, v: 0.35 });
    [523, 784, 1047].forEach((f, i) => tone(c, o, t + 0.25 + i * 0.03, { type: 'triangle', f, d: 1.4, v: 0.06 }));
    return 1.8;
  },
  hit: (c, o, t) => { tone(c, o, t, { f: 1900, d: 0.05, v: 0.2 }); tone(c, o, t, { type: 'triangle', f: 3800, d: 0.03, v: 0.06 }); return 0.07; },
  headshot: (c, o, t) => { SYNTH.hit(c, o, t); tone(c, o, t + 0.02, { f: 2637, d: 0.3, v: 0.16 }); return 0.35; },
  kill: (c, o, t) => { tone(c, o, t, { f: 240, f1: 90, d: 0.14, v: 0.28 }); SYNTH.hit(c, o, t + 0.01); return 0.2; },
  hurt: (c, o, t) => { burst(c, o, t, { type: 'lowpass', f: 500, d: 0.12, v: 0.4 }); tone(c, o, t, { f: 110, f1: 70, d: 0.15, v: 0.3 }); return 0.2; },
  impact_concrete: (c, o, t) => { burst(c, o, t, { type: 'bandpass', f: 2600, q: 1.1, d: 0.05, v: 0.45 }); burst(c, o, t + 0.01, { type: 'lowpass', f: 900, d: 0.09, v: 0.2 }); return 0.12; },
  impact_metal: (c, o, t) => { tone(c, o, t, { f: 2800, d: 0.14, v: 0.12 }); tone(c, o, t, { f: 4130, d: 0.09, v: 0.08 }); burst(c, o, t, { type: 'highpass', f: 3000, d: 0.03, v: 0.3 }); return 0.16; },
  impact_sand: (c, o, t) => { burst(c, o, t, { type: 'lowpass', f: 1100, d: 0.08, v: 0.4 }); return 0.1; },
  impact_body: (c, o, t) => { burst(c, o, t, { type: 'lowpass', f: 420, d: 0.08, v: 0.6 }); tone(c, o, t, { f: 95, f1: 60, d: 0.08, v: 0.3 }); return 0.1; },
  whiz: (c, o, t) => { burst(c, o, t, { type: 'bandpass', f: 3400, f1: 1100, q: 6, a: 0.04, d: 0.14, v: 0.5 }); return 0.2; },
  step: (c, o, t, op = {}) => { burst(c, o, t, { type: 'lowpass', f: op.surface === 'metal' ? 1800 : op.surface === 'sand' ? 650 : 900, d: 0.06, v: 0.22 }); return 0.08; },
  casing: (c, o, t) => { tone(c, o, t, { f: 4800 + Math.random() * 800, d: 0.06, v: 0.05 }); tone(c, o, t + 0.09, { f: 5200, d: 0.04, v: 0.03 }); return 0.15; },
  empty: (c, o, t) => { burst(c, o, t, { type: 'highpass', f: 2500, d: 0.015, v: 0.35 }); tone(c, o, t, { type: 'square', f: 1200, d: 0.01, v: 0.05 }); return 0.04; },
  mag_out: (c, o, t) => { burst(c, o, t, { type: 'bandpass', f: 1700, q: 3, d: 0.05, v: 0.4 }); tone(c, o, t + 0.01, { type: 'triangle', f: 900, d: 0.06, v: 0.06 }); return 0.1; },
  mag_in: (c, o, t) => { burst(c, o, t, { type: 'bandpass', f: 2300, q: 2, d: 0.03, v: 0.5 }); tone(c, o, t + 0.005, { f: 1250, d: 0.08, v: 0.08 }); return 0.1; },
  bolt: (c, o, t) => { SYNTH.mag_out(c, o, t); SYNTH.mag_in(c, o, t + 0.14); return 0.26; },
  pin: (c, o, t) => { tone(c, o, t, { f: 3100, d: 0.12, v: 0.1 }); burst(c, o, t, { type: 'highpass', f: 4000, d: 0.02, v: 0.2 }); return 0.14; },
  bounce: (c, o, t) => { burst(c, o, t, { type: 'lowpass', f: 600, d: 0.06, v: 0.35 }); tone(c, o, t, { f: 1600, d: 0.05, v: 0.05 }); return 0.08; },
  explosion: (c, o, t) => {
    burst(c, o, t, { type: 'lowpass', f: 5200, f1: 140, a: 0.004, d: 1.9, v: 0.7 });
    tone(c, o, t, { f: 72, f1: 28, a: 0.004, d: 0.9, v: 0.6 });
    for (let i = 0; i < 9; i++) burst(c, o, t + 0.05 + i * 0.045 * (1 + Math.random()), { type: 'highpass', f: 2200, d: 0.03, v: 0.18 * (1 - i / 10) });
    burst(c, o, t + 0.15, { type: 'lowpass', f: 400, a: 0.2, d: 2.0, v: 0.25 });
    return 2.4;
  },
  // Phase 1 telegraphs + juice (all synthesised, no voice)
  tink: (c, o, t) => { tone(c, o, t, { f: 3150, d: 0.32, v: 0.14 }); tone(c, o, t, { f: 4720, d: 0.2, v: 0.08 }); tone(c, o, t, { type: 'triangle', f: 6900, d: 0.08, v: 0.04 });
    burst(c, o, t, { type: 'highpass', f: 5000, d: 0.02, v: 0.25 }); return 0.36; },
  armor_hit: (c, o, t) => { tone(c, o, t, { type: 'triangle', f: 1240, f1: 980, d: 0.11, v: 0.16 }); tone(c, o, t, { f: 2050, d: 0.07, v: 0.08 });
    burst(c, o, t, { type: 'bandpass', f: 2600, q: 2.5, d: 0.04, v: 0.4 }); return 0.14; },
  flashbang: (c, o, t) => { burst(c, o, t, { type: 'highpass', f: 1800, d: 0.09, v: 0.9 }); burst(c, o, t, { type: 'lowpass', f: 900, f1: 120, d: 0.5, v: 0.7 });
    tone(c, o, t, { f: 90, f1: 40, d: 0.3, v: 0.5 }); return 0.6; },
  ring: (c, o, t) => { tone(c, o, t, { f: 3950, a: 0.02, d: 2.6, v: 0.05 }); tone(c, o, t, { f: 4010, a: 0.02, d: 2.2, v: 0.03 }); return 2.7; },
  smoke_pop: (c, o, t) => { burst(c, o, t, { type: 'lowpass', f: 600, d: 0.12, v: 0.4 }); burst(c, o, t + 0.05, { type: 'bandpass', f: 3000, q: 0.8, a: 0.05, d: 1.6, v: 0.18, curve: 'lin' }); return 1.7; },
  gl_thump: (c, o, t) => { tone(c, o, t, { f: 150, f1: 55, d: 0.16, v: 0.7 }); burst(c, o, t, { type: 'lowpass', f: 1400, f1: 200, d: 0.2, v: 0.5 }); return 0.25; },
  pickup: (c, o, t) => { tone(c, o, t, { type: 'triangle', f: 520, d: 0.06, v: 0.14 }); burst(c, o, t, { type: 'bandpass', f: 1800, q: 1.5, d: 0.08, v: 0.3 });
    tone(c, o, t + 0.08, { type: 'triangle', f: 780, d: 0.1, v: 0.12 }); return 0.22; },
  rotor: (c, o, t) => { for (let i = 0; i < 7; i++) burst(c, o, t + i * 0.135, { type: 'lowpass', f: 260, d: 0.11, v: 0.32 }); tone(c, o, t, { f: 46, d: 0.95, v: 0.12 }); return 1.0; },
  nade_beep: (c, o, t) => { tone(c, o, t, { type: 'square', f: 2350, d: 0.05, v: 0.07 }); return 0.07; },
  bark: (c, o, t) => {       // radio squelch + rising two-tone whistle: a rusher is about to charge
    burst(c, o, t, { type: 'bandpass', f: 1800, q: 1.4, d: 0.07, v: 0.3 });
    tone(c, o, t + 0.06, { type: 'square', f: 880, f1: 1320, a: 0.01, d: 0.18, v: 0.07 });
    tone(c, o, t + 0.27, { type: 'square', f: 1320, f1: 1760, a: 0.01, d: 0.22, v: 0.07 });
    return 0.55;
  },
  heavy_step: (c, o, t) => { burst(c, o, t, { type: 'lowpass', f: 380, d: 0.14, v: 0.55 }); tone(c, o, t, { f: 70, f1: 42, d: 0.16, v: 0.4 });
    tone(c, o, t + 0.02, { type: 'triangle', f: 1450, d: 0.05, v: 0.04 }); return 0.2; },
  lock_on: (c, o, t) => { tone(c, o, t, { type: 'sine', f: 1900, f1: 2600, a: 0.005, d: 0.12, v: 0.09 }); tone(c, o, t + 0.14, { type: 'sine', f: 2600, d: 0.1, v: 0.08 }); return 0.26; },
  beep: (c, o, t) => { tone(c, o, t, { type: 'square', f: 1650, d: 0.07, v: 0.09 }); return 0.1; },
  plant: (c, o, t) => { [880, 1175, 1568].forEach((f, i) => tone(c, o, t + i * 0.12, { type: 'square', f, d: 0.08, v: 0.08 })); return 0.45; },
  defuse_tick: (c, o, t) => { burst(c, o, t, { type: 'bandpass', f: 3000, q: 4, d: 0.02, v: 0.25 }); return 0.03; },
  defused: (c, o, t) => { [523, 659, 784, 1047].forEach((f, i) => tone(c, o, t + i * 0.08, { type: 'triangle', f, d: 0.5, v: 0.14 })); return 0.9; },
  alarm: (c, o, t) => { for (let i = 0; i < 4; i++) tone(c, o, t + i * 0.2, { type: 'square', f: i % 2 ? 620 : 820, d: 0.17, v: 0.08, a: 0.01 }); return 0.85; },
  flag_take: (c, o, t) => { tone(c, o, t, { type: 'triangle', f: 400, f1: 900, a: 0.01, d: 0.3, v: 0.18 }); return 0.35; },
  flag_capture: (c, o, t) => { [523, 659, 784].forEach((f, i) => tone(c, o, t + i * 0.1, { type: 'triangle', f, d: 0.35, v: 0.15 })); tone(c, o, t + 0.3, { type: 'triangle', f: 1047, d: 0.7, v: 0.15 }); return 1.0; },
  flag_drop: (c, o, t) => { tone(c, o, t, { type: 'triangle', f: 700, f1: 260, a: 0.01, d: 0.35, v: 0.16 }); return 0.4; },
  shot: (c, o, t, op = {}) => {
    const p = SHOT[op.cls] || SHOT.ar;
    const v = p.v * (op.layer ? 0.55 : 1) * 0.7;   // headroom: peaks stay under 0 dBFS before the master compressor
    if (!op.layer) burst(c, o, t, { type: 'highpass', f: p.crack, a: 0.0008, d: 0.05, v: 0.6 * v });
    burst(c, o, t, { type: 'lowpass', f: p.body, f1: p.end, a: 0.001, d: p.dur, v: 0.9 * v });
    tone(c, o, t, { f: p.thump, f1: p.thump * 0.4, a: 0.001, d: p.dur * 0.9, v: 0.8 * v });
    burst(c, o, t + 0.02, { type: 'lowpass', f: 700, a: 0.03, d: p.tail, v: 0.18 * v });
    return p.dur + p.tail + 0.05;
  },
};

// ------------------------------------------------------------------ sample mapping
const SHOT_SAMPLE = {
  pistol: [['shot_pistol', 1.0]], smg: [['shot_pistol', 1.14]],
  ar: [['shot_ak', 1.0], ['shot_magnum', 0.96]], rifle: [['shot_magnum', 0.9], ['shot_ak', 0.9]],
  shotgun: [['shot_heavy', 0.86]], sniper: [['shot_heavy', 1.0], ['shot_magnum', 0.8]],
};
const RELOAD_SAMPLE = { pistol: 'reload_pistol', smg: 'reload_pistol', ar: 'reload_ar', rifle: 'reload_ar', shotgun: 'shotgun_cock', sniper: 'shotgun_cock' };

// ------------------------------------------------------------------ module state
let ctx = null;
let master, comp, sfxBus, musicBus, ambBus, muffleLp;
let musicNodes = null, ambNodes = null;
const buffers = new Map();
const lastPlayed = new Map();
let voices = 0;
let decoder = null;
const listener = { x: 0, y: 0, z: 0 };
let listenerCam = null;
const vol = { sfx: 0.8, music: 0.45 };
let muted = !!CONFIG.startMuted;
let hrtf = !IS_TOUCH;   // HRTF per voice is expensive on phones; equal-power panning there
let wantMusic = false;
let wantAmb = null;

function getDecoder() {
  if (!decoder) {
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    decoder = OAC ? new OAC(1, 1, 44100) : null;
  }
  return decoder;
}

function build() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  ctx = new AC({ latencyHint: 'interactive' });
  master = ctx.createGain();
  comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -12; comp.knee.value = 10; comp.ratio.value = 4; comp.attack.value = 0.003; comp.release.value = 0.18;
  sfxBus = ctx.createGain(); musicBus = ctx.createGain(); ambBus = ctx.createGain();
  sfxBus.connect(master); musicBus.connect(master); ambBus.connect(master);
  muffleLp = ctx.createBiquadFilter(); muffleLp.type = 'lowpass'; muffleLp.frequency.value = 20000; muffleLp.Q.value = 0.5;
  master.connect(muffleLp); muffleLp.connect(comp); comp.connect(ctx.destination);
  applyVolumes();
  return ctx;
}

function applyVolumes() {
  if (!ctx) return;
  const t = ctx.currentTime;
  master.gain.setTargetAtTime(muted ? 0 : 1, t, 0.05);
  sfxBus.gain.setTargetAtTime(vol.sfx, t, 0.05);
  musicBus.gain.setTargetAtTime(vol.music * 0.8, t, 0.2);
  ambBus.gain.setTargetAtTime(vol.sfx * 0.5, t, 0.2);
}

function canPlay(name, priority) {
  if (!ctx || ctx.state !== 'running') return false;
  const gap = MIN_GAP[name];
  if (gap) {
    const last = lastPlayed.get(name) || 0;
    if (ctx.currentTime - last < gap) return false;
    lastPlayed.set(name, ctx.currentTime);
  }
  if (voices >= MAX_VOICES && (priority === 'low' || LOW_PRIORITY.has(name))) return false;
  return voices < MAX_VOICES + 8;
}
function track(dur) { voices++; setTimeout(() => { voices = Math.max(0, voices - 1); }, Math.max(50, dur * 1000)); }

function makePanner(pos, o) {
  const p = ctx.createPanner();
  p.panningModel = hrtf ? 'HRTF' : 'equalpower';
  p.distanceModel = 'inverse';
  p.refDistance = o.ref || 4;
  p.maxDistance = 200;
  p.rolloffFactor = o.rolloff || 1.1;
  if (p.positionX) { p.positionX.value = pos.x; p.positionY.value = pos.y; p.positionZ.value = pos.z; }
  else p.setPosition(pos.x, pos.y, pos.z);
  return p;
}
function distToListener(pos) { return Math.hypot(pos.x - listener.x, pos.y - listener.y, pos.z - listener.z); }

/** Plays `name` (sample if loaded, else synth) into `dest`. Returns duration. */
function emit(name, dest, o = {}) {
  const t = ctx.currentTime + (o.delay || 0);
  const g = ctx.createGain();
  g.gain.value = o.volume ?? 1;
  g.connect(dest);
  const buf = buffers.get(name);
  if (buf && !o.forceSynth) {
    const s = ctx.createBufferSource();
    s.buffer = buf;
    s.playbackRate.value = (o.rate || 1) * (1 + (o.jitter ?? 0.03) * (Math.random() * 2 - 1));
    s.connect(g);
    s.start(t);
    return buf.duration / s.playbackRate.value;
  }
  const fn = SYNTH[name];
  if (!fn) return 0;
  return fn(ctx, g, t, o);
}

// ------------------------------------------------------------------ public API
export const audio = {
  get ready() { return !!ctx && ctx.state === 'running'; },
  get context() { return ctx; },

  /** Call from inside a user gesture (input emits input:gesture). Safe to call repeatedly. */
  unlock() {
    if (!ctx && !build()) return false;
    if (ctx.state !== 'running') {
      const r = ctx.resume();
      if (r && r.then) r.then(() => { if (ctx.state === 'running') this._onRunning(); }).catch(() => {});
      try { // iOS: a silent buffer inside the gesture
        const s = ctx.createBufferSource();
        s.buffer = ctx.createBuffer(1, 1, 22050);
        s.connect(ctx.destination);
        s.start(0);
      } catch (e) { /* ignore */ }
    }
    if (ctx.state === 'running') this._onRunning();
    return true;
  },
  _onRunning() {
    if (this._unlocked) return;
    this._unlocked = true;
    if (wantMusic) this.music(true);
    if (wantAmb) this.ambience(wantAmb);
    events.emit('audio:unlocked', {});
  },

  /** Decode a sample (works before unlock). */
  async decode(key, arrayBuffer) {
    const dc = getDecoder();
    if (!dc) return;
    try {
      const buf = await new Promise((res, rej) => {
        const p = dc.decodeAudioData(arrayBuffer, res, rej);
        if (p && p.then) p.then(res, rej);
      });
      buffers.set(key, buf);
    } catch (e) {
      console.warn(`[audio] could not decode ${key} - synth fallback`, e);
    }
  },
  hasBuffer(key) { return buffers.has(key); },

  /** 2D sound (UI, player's own actions). opts: {volume, rate, delay, jitter, ui} */
  play(name, opts = {}) {
    if (!canPlay(name, opts.priority)) return;
    track(emit(name, sfxBus, opts));
  },
  ui(name) { this.play(name, { jitter: 0 }); },

  /** Positional sound. opts: {volume, rate, range (m, culled beyond), ref, rolloff} */
  play3D(name, pos, opts = {}) {
    if (!canPlay(name, opts.priority)) return;
    const range = opts.range || 90;
    if (distToListener(pos) > range) return;
    const p = makePanner(pos, opts);
    p.connect(sfxBus);
    track(emit(name, p, opts));
  },

  /** Gunshot: recorded sample (if shipped) + synth punch layer; far shots get a delayed, darker tail. */
  shot(cls, pos, isPlayer) {
    if (!ctx || ctx.state !== 'running') return;
    const samples = SHOT_SAMPLE[cls] || SHOT_SAMPLE.ar;
    const pick = samples.find(([k]) => buffers.has(k));
    if (isPlayer) {
      if (voices > MAX_VOICES + 6) return;
      if (pick) emit(pick[0], sfxBus, { rate: pick[1], volume: 0.95, jitter: 0.04 });
      track(emit('shot', sfxBus, { cls, layer: !!pick, volume: pick ? 0.6 : 0.95 }));
      return;
    }
    const d = distToListener(pos);
    if (d > 160 || voices >= MAX_VOICES) return;
    const delay = Math.min(0.35, d / 343);
    const dest = makePanner(pos, { ref: 6, rolloff: 0.9 });
    let out = dest;
    if (d > 35) { const lp = filt(ctx, 'lowpass', clamp(9000 - d * 60, 1200, 9000)); lp.connect(dest); out = lp; }
    dest.connect(sfxBus);
    if (pick) emit(pick[0], out, { rate: pick[1] * 0.98, volume: 0.9, delay });
    track(emit('shot', out, { cls, layer: !!pick, volume: pick ? 0.55 : 0.9, delay }));
  },

  /** Reload sound for a weapon class (sample if shipped, else synthesised mag out/in). */
  reload(cls, duration = 1.8, pos = null) {
    if (!ctx || ctx.state !== 'running') return;
    const key = RELOAD_SAMPLE[cls];
    const dest = pos ? makePanner(pos, {}) : sfxBus;
    if (pos) dest.connect(sfxBus);
    if (key && buffers.has(key)) { track(emit(key, dest, { volume: 0.9, jitter: 0.02 })); return; }
    if (cls === 'shotgun' || cls === 'sniper') { track(emit('bolt', dest, { delay: duration * 0.55 })); return; }
    emit('mag_out', dest, { delay: duration * 0.12 });
    emit('mag_in', dest, { delay: duration * 0.62 });
    if (cls !== 'pistol') emit('bolt', dest, { delay: duration * 0.8, volume: 0.7 });
    track(duration);
  },

  /** Listener follows the camera (call once per frame). */
  setListener(camera) { listenerCam = camera; },
  update() {
    if (!ctx || !listenerCam) return;
    const e = listenerCam.matrixWorld.elements;
    listener.x = e[12]; listener.y = e[13]; listener.z = e[14];
    const L = ctx.listener;
    const fx = -e[8], fy = -e[9], fz = -e[10], ux = e[4], uy = e[5], uz = e[6];
    if (L.positionX) {
      const t = ctx.currentTime;
      L.positionX.setValueAtTime(listener.x, t); L.positionY.setValueAtTime(listener.y, t); L.positionZ.setValueAtTime(listener.z, t);
      L.forwardX.setValueAtTime(fx, t); L.forwardY.setValueAtTime(fy, t); L.forwardZ.setValueAtTime(fz, t);
      L.upX.setValueAtTime(ux, t); L.upY.setValueAtTime(uy, t); L.upZ.setValueAtTime(uz, t);
    } else {
      L.setPosition(listener.x, listener.y, listener.z);
      L.setOrientation(fx, fy, fz, ux, uy, uz);
    }
  },

  setVolumes({ sfx, music } = {}) {
    if (sfx !== undefined) vol.sfx = clamp(sfx, 0, 1);
    if (music !== undefined) vol.music = clamp(music, 0, 1);
    applyVolumes();
  },
  setMuted(m) { muted = !!m; applyVolumes(); },
  /** Muffled "slow-motion" hearing (final kill). */
  muffle(on) {
    if (!ctx || !muffleLp) return;
    const t = ctx.currentTime;
    muffleLp.frequency.cancelScheduledValues(t);
    muffleLp.frequency.setTargetAtTime(on ? 650 : 20000, t, on ? 0.06 : 0.25);
  },
  /** Cheaper panning for low quality / many voices. */
  setHrtf(on) { hrtf = !!on; },

  /** Menu music: slow dark synth pad (procedural). */
  music(on) {
    wantMusic = !!on;
    if (!ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    if (on && !musicNodes) {
      const out = ctx.createGain();
      out.gain.setValueAtTime(0.0001, t);
      out.gain.exponentialRampToValueAtTime(0.22, t + 2.5);
      const lp = filt(ctx, 'lowpass', 420, 5);
      const lfo = ctx.createOscillator(); lfo.frequency.value = 0.07;
      const lfoAmt = ctx.createGain(); lfoAmt.gain.value = 240;
      lfo.connect(lfoAmt); lfoAmt.connect(lp.frequency);
      const oscs = [[55, 'sawtooth', 0.35], [55.35, 'sawtooth', 0.35], [110.2, 'triangle', 0.25], [82.4, 'sine', 0.3]].map(([f, type, g]) => {
        const o = ctx.createOscillator(); o.type = type; o.frequency.value = f;
        const gg = ctx.createGain(); gg.gain.value = g; o.connect(gg); gg.connect(lp); o.start(t); return o;
      });
      const pulse = ctx.createOscillator(); pulse.frequency.value = 0.45;
      const pulseAmt = ctx.createGain(); pulseAmt.gain.value = 0.35;
      const pulseGain = ctx.createGain(); pulseGain.gain.value = 0.65;
      pulse.connect(pulseAmt); pulseAmt.connect(pulseGain.gain);
      lp.connect(pulseGain); pulseGain.connect(out); out.connect(musicBus);
      lfo.start(t); pulse.start(t);
      musicNodes = { out, stop: [...oscs, lfo, pulse] };
    } else if (!on && musicNodes) {
      const m = musicNodes; musicNodes = null;
      m.out.gain.cancelScheduledValues(t);
      m.out.gain.setValueAtTime(Math.max(0.0001, m.out.gain.value), t);
      m.out.gain.exponentialRampToValueAtTime(0.0001, t + 1.2);
      for (const o of m.stop) o.stop(t + 1.3);
    }
  },

  /** In-game ambience: 'wind' | 'night' | null. */
  ambience(kind) {
    wantAmb = kind;
    if (!ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    if (ambNodes) {
      const a = ambNodes; ambNodes = null;
      a.out.gain.setTargetAtTime(0.0001, t, 0.4);
      for (const o of a.stop) o.stop(t + 2);
    }
    if (!kind) return;
    const out = ctx.createGain();
    out.gain.setValueAtTime(0.0001, t);
    out.gain.setTargetAtTime(kind === 'night' ? 0.12 : 0.18, t, 1.0);
    const src = ctx.createBufferSource(); src.buffer = noiseBuf(ctx); src.loop = true; src.playbackRate.value = 0.5;
    const bp = filt(ctx, 'bandpass', kind === 'night' ? 260 : 420, 0.6);
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.11;
    const amt = ctx.createGain(); amt.gain.value = 0.06;
    const g = ctx.createGain(); g.gain.value = 0.12;
    lfo.connect(amt); amt.connect(g.gain);
    src.connect(bp); bp.connect(g); g.connect(out); out.connect(ambBus);
    src.start(t); lfo.start(t);
    const stop = [src, lfo];
    if (kind === 'night') { // faint insects
      const c = ctx.createOscillator(); c.frequency.value = 4300;
      const cg = ctx.createGain(); cg.gain.value = 0.004;
      const am = ctx.createOscillator(); am.frequency.value = 23;
      const amg = ctx.createGain(); amg.gain.value = 0.004;
      am.connect(amg); amg.connect(cg.gain); c.connect(cg); cg.connect(out); c.start(t); am.start(t);
      stop.push(c, am);
    }
    ambNodes = { out, stop };
  },

  /** Test helper: render a synth sound offline, returns the AudioBuffer. */
  async renderOffline(name, seconds = 1, opts = {}) {
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const oc = new OAC(1, Math.ceil(44100 * seconds), 44100);
    SYNTH[name](oc, oc.destination, 0, opts);
    return oc.startRendering();
  },
};

events.on('input:gesture', () => audio.unlock());
document.addEventListener('visibilitychange', () => {
  if (!ctx) return;
  if (document.hidden) { if (ctx.state === 'running') ctx.suspend(); }
  else if (audio._unlocked) ctx.resume();
});
