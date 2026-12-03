// util.js - math helpers, seeded random, events, pools, DOM helpers, date keys. No imports.

export const TAU = Math.PI * 2;
export const DEG = Math.PI / 180;

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const invLerp = (a, b, v) => (a === b ? 0 : (v - a) / (b - a));
export const remap = (v, a, b, c, d) => lerp(c, d, clamp(invLerp(a, b, v), 0, 1));
/** Frame-rate independent smoothing: lambda ~ 1/seconds-to-settle. */
export const damp = (a, b, lambda, dt) => lerp(a, b, 1 - Math.exp(-lambda * dt));
export const smoothstep = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
export const approach = (v, target, step) => (v < target ? Math.min(v + step, target) : Math.max(v - step, target));
export const angleWrap = (a) => { a = (a + Math.PI) % TAU; if (a < 0) a += TAU; return a - Math.PI; };
export const angleDiff = (from, to) => angleWrap(to - from);
export const dampAngle = (a, b, lambda, dt) => a + angleDiff(a, b) * (1 - Math.exp(-lambda * dt));
export const sign = (v) => (v > 0 ? 1 : v < 0 ? -1 : 0);

// ------------------------------------------------------------------ random
export function hashString(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
/** mulberry32 - deterministic PRNG for missions, level variation. */
export function seededRandom(seed) {
  let a = (typeof seed === 'string' ? hashString(seed) : seed) >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const rand = Math.random;
export const randRange = (a, b, r = Math.random) => a + (b - a) * r();
export const randInt = (a, b, r = Math.random) => Math.floor(a + (b - a + 1) * r());
export const pick = (arr, r = Math.random) => arr[Math.floor(r() * arr.length)];
export function shuffle(arr, r = Math.random) {
  for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); const t = arr[i]; arr[i] = arr[j]; arr[j] = t; }
  return arr;
}
/** Gaussian-ish (sum of 3 uniforms), mean 0, range about -1..1. */
export const randSpread = (r = Math.random) => (r() + r() + r() - 1.5) / 1.5;

// ------------------------------------------------------------------ formatting / dates
export function formatTime(sec) {
  const s = Math.max(0, Math.ceil(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
export function formatClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`;
}
export const formatNumber = (n) => Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
export const pad2 = (n) => String(n).padStart(2, '0');
/** Local calendar day key, e.g. '2026-12-03' (daily rewards follow the player's own midnight). */
export function dayKey(d = new Date()) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
export function dayDiff(fromKey, toKey) {
  if (!fromKey || !toKey) return Infinity;
  const p = (k) => { const [y, m, d] = k.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((p(toKey) - p(fromKey)) / 86400000);
}
export function msUntilMidnight(now = new Date()) {
  const m = new Date(now); m.setHours(24, 0, 0, 0); return m - now;
}

// ------------------------------------------------------------------ objects
export function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
/** Fill missing keys of `target` from `defaults` recursively (arrays and wrong types replaced by the default). */
export function fillDefaults(target, defaults) {
  if (!isPlainObject(target)) return structuredCloneSafe(defaults);
  for (const k of Object.keys(defaults)) {
    const dv = defaults[k], tv = target[k];
    if (tv === undefined || tv === null || typeof tv !== typeof dv || Array.isArray(dv) !== Array.isArray(tv)) {
      target[k] = structuredCloneSafe(dv);
    } else if (isPlainObject(dv) && Object.keys(dv).length) {
      fillDefaults(tv, dv);
    }
  }
  return target;
}
export function structuredCloneSafe(v) {
  if (v === null || typeof v !== 'object') return v;
  return JSON.parse(JSON.stringify(v));
}

// ------------------------------------------------------------------ events
export class Emitter {
  constructor() { this._h = new Map(); }
  on(name, fn) {
    if (!this._h.has(name)) this._h.set(name, new Set());
    this._h.get(name).add(fn);
    return () => this.off(name, fn);
  }
  once(name, fn) { const off = this.on(name, (d) => { off(); fn(d); }); return off; }
  off(name, fn) { const s = this._h.get(name); if (s) s.delete(fn); }
  emit(name, data) {
    const s = this._h.get(name);
    if (!s || !s.size) return;
    for (const fn of Array.from(s)) {
      try { fn(data); } catch (e) { console.error(`[events] ${name}`, e); }
    }
  }
  clear() { this._h.clear(); }
}
/** Global game event bus (names listed in docs/MODULE_MAP.md). */
export const events = new Emitter();

// ------------------------------------------------------------------ pools
/** Object pool. create() makes a new item; reset(item) prepares a reused one. */
export class Pool {
  constructor(create, reset = null, prefill = 0) {
    this._create = create; this._reset = reset;
    this.free = []; this.active = new Set();
    for (let i = 0; i < prefill; i++) this.free.push(create());
  }
  get() {
    const o = this.free.length ? this.free.pop() : this._create();
    if (this._reset) this._reset(o);
    this.active.add(o);
    return o;
  }
  release(o) { if (this.active.delete(o)) this.free.push(o); }
  releaseAll() { for (const o of this.active) this.free.push(o); this.active.clear(); }
  forEach(fn) { for (const o of this.active) fn(o); }
  get size() { return this.active.size; }
}
/** Fixed-size ring: oldest item is recycled when full (decals, casings, tracers). */
export class Ring {
  constructor(size, create) { this.items = Array.from({ length: size }, (_, i) => create(i)); this.i = 0; }
  next() { const o = this.items[this.i]; this.i = (this.i + 1) % this.items.length; return o; }
}

// ------------------------------------------------------------------ DOM
export const $ = (id) => document.getElementById(id);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
/** Clone the first element of <template id>. */
export function tpl(id) {
  const t = document.getElementById(id);
  if (!t) throw new Error(`template #${id} missing`);
  return t.content.firstElementChild.cloneNode(true);
}
/** Point an <svg><use> at a sprite symbol. */
export function setIcon(svg, symbolId) {
  const use = svg && svg.querySelector('use');
  if (use) use.setAttribute('href', '#' + symbolId);
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
