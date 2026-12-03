// assets.js - runtime asset access. Reads assets/manifest.json (written by tools/prune_assets.py),
// loads only what a screen or level asks for, reports byte-accurate progress, and hands out
// clones. Missing optional files never stop the game: textures fall back to procedural ones,
// sounds to synthesis (audio.js), the sky to a gradient environment (engine.js).

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { VERSION } from './config.js';
import { audio } from './audio.js';

const BASE = 'assets/';
const DEFAULT_BYTES = { models: 250_000, hdri: 1_500_000, textures: 3 * 120_000, sfx: 60_000 };

const gltfLoader = new GLTFLoader();
gltfLoader.setMeshoptDecoder(MeshoptDecoder);
const rgbeLoader = new RGBELoader();
const texLoader = new THREE.TextureLoader();

const _box = new THREE.Box3();
const _v = new THREE.Vector3();

// ------------------------------------------------------------------ material tuning
/** Make the low-poly CC0 materials read better under HDRI light. Runs once per source material. */
function tuneMaterial(m, role, maxAniso) {
  if (!m || m.userData.tfoTuned) return;
  m.userData.tfoTuned = true;
  for (const k of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap']) {
    if (m[k]) m[k].anisotropy = Math.min(8, maxAniso);
  }
  if (!m.isMeshStandardMaterial) return;
  const name = (m.name || '').toLowerCase();
  const c = m.color;
  const lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  if (role === 'weapon') {
    const soft = /wood|stock|grip|handle|leather|cloth|strap|rubber|sling|tape/.test(name) || (c.r > c.b * 1.6 && lum > 0.06);
    if (soft) { m.metalness = Math.min(m.metalness, 0.1); m.roughness = THREE.MathUtils.clamp(m.roughness, 0.55, 0.8); }
    else { m.metalness = Math.max(m.metalness, 0.7); m.roughness = THREE.MathUtils.clamp(m.roughness, 0.28, 0.45); }
  } else if (role === 'character') {
    const hard = /metal|helmet|visor|goggle|gun|weapon|buckle/.test(name);
    m.metalness = hard ? Math.max(m.metalness, 0.4) : Math.min(m.metalness, 0.08);
    m.roughness = hard ? THREE.MathUtils.clamp(m.roughness, 0.35, 0.6) : THREE.MathUtils.clamp(m.roughness, 0.6, 0.92);
  } else {
    m.roughness = Math.max(m.roughness, 0.4);
    if (/metal|container|steel|iron|barrel/.test(name)) m.metalness = Math.max(m.metalness, 0.35);
  }
  m.needsUpdate = true;
}

function prepScene(scene, role, maxAniso) {
  let skinned = false;
  scene.traverse((o) => {
    if (!o.isMesh) return;
    o.castShadow = true;
    o.receiveShadow = role !== 'weapon';
    if (o.isSkinnedMesh) { skinned = true; o.frustumCulled = false; }
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) tuneMaterial(m, role, maxAniso);
  });
  return skinned;
}

// ------------------------------------------------------------------ procedural fallbacks
const PROC_HINTS = [
  [/sand|dirt|ground/, ['#a4865d', '#8d714c', 22]],
  [/asphalt|road|tar/, ['#3a3b3d', '#2b2c2e', 30]],
  [/metal|iron|plate|steel|corrugated/, ['#6b7580', '#535b64', 16]],
  [/wall|block|brick/, ['#8d8a84', '#77746f', 18]],
  [/./, ['#7f7d78', '#6a6863', 20]],
];
function proceduralTexture(setId, map) {
  const [, [a, b, grain]] = PROC_HINTS.find(([rx]) => rx.test(setId));
  const s = 128;
  const cv = document.createElement('canvas');
  cv.width = cv.height = s;
  const g = cv.getContext('2d');
  if (map === 'nor') { g.fillStyle = 'rgb(128,128,255)'; g.fillRect(0, 0, s, s); }
  else if (map === 'rough') { g.fillStyle = '#d8d8d8'; g.fillRect(0, 0, s, s); }
  else {
    g.fillStyle = a; g.fillRect(0, 0, s, s);
    const img = g.getImageData(0, 0, s, s);
    let seed = 1234;
    for (let i = 0; i < img.data.length; i += 4) {
      seed = (seed * 16807) % 2147483647;
      const n = ((seed / 2147483647) - 0.5) * grain;
      img.data[i] += n; img.data[i + 1] += n; img.data[i + 2] += n;
    }
    g.putImageData(img, 0, 0);
    g.fillStyle = b; g.globalAlpha = 0.25;
    for (let i = 0; i < 40; i++) g.fillRect((i * 53) % s, (i * 97) % s, 6 + (i % 5) * 3, 2 + (i % 3));
  }
  const t = new THREE.CanvasTexture(cv);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = map === 'diff' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.userData.procedural = true;
  return t;
}

// ------------------------------------------------------------------ network
async function fetchBuffer(url, onBytes) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const total = Number(res.headers.get('Content-Length')) || 0;
  if (!res.body || !res.body.getReader || !total) {
    const buf = await res.arrayBuffer();
    onBytes(buf.byteLength, buf.byteLength);
    return buf;
  }
  // Content-Length may be the compressed size: count what arrives, clamp the progress.
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onBytes(Math.min(got, total), total);
  }
  const out = new Uint8Array(got);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out.buffer;
}

// ------------------------------------------------------------------ public API
export const assets = {
  manifest: { models: {}, hdri: {}, textures: {}, sfx: {} },
  manifestError: null,
  credits: [],
  maxAnisotropy: 4,
  _gltf: new Map(),     // key -> {gltf, skinned, role, info}
  _hdr: new Map(),      // id -> DataTexture
  _tex: new Map(),      // `${set}/${map}` -> Texture
  _mat: new Map(),      // surface cache
  _inflight: new Map(), // `${kind}:${key}` -> Promise
  _done: new Set(),      // `${kind}:${key}` load attempts that finished (a sound that failed to decode is not fetched again)

  init({ maxAnisotropy = 4 } = {}) { this.maxAnisotropy = maxAnisotropy; },

  async loadManifest() {
    try {
      const res = await fetch(`${BASE}manifest.json?v=${VERSION}`, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`manifest ${res.status}`);
      const m = await res.json();
      this.manifest = { models: {}, hdri: {}, textures: {}, sfx: {}, ...m };
    } catch (e) {
      this.manifestError = String(e && e.message || e);
      console.error('[assets] manifest missing - run build.sh', e);
    }
    return this.manifest;
  },

  async loadCredits() {
    try {
      const res = await fetch(`${BASE}CREDITS.json?v=${VERSION}`);
      this.credits = res.ok ? await res.json() : [];
    } catch (e) { this.credits = []; }
    return this.credits;
  },

  has(kind, key) { return !!(this.manifest[kind] && this.manifest[kind][key]); },
  loaded(kind, key) {
    if (this._done.has(`${kind}:${key}`)) return true;
    if (kind === 'models') return this._gltf.has(key);
    if (kind === 'hdri') return this._hdr.has(key);
    if (kind === 'textures') return this._tex.has(`${key}/diff`) && !this._tex.get(`${key}/diff`).userData.procedural;
    if (kind === 'sfx') return audio.hasBuffer(key);
    return false;
  },
  keys(kind, role = null) {
    const all = Object.keys(this.manifest[kind] || {});
    return role ? all.filter((k) => this.manifest[kind][k].role === role) : all;
  },
  info(key) { const m = this.manifest.models[key]; return (m && m.info) || null; },

  /**
   * Load what is not loaded yet. req = {models:[], hdri:[], textures:[], sfx:[]} (unknown keys are skipped).
   * onProgress(fraction 0..1, label). Resolves {errors: [..]} - never rejects.
   */
  async preload(req, onProgress = () => {}) {
    const jobs = [];
    for (const kind of ['models', 'hdri', 'textures', 'sfx']) {
      for (const key of new Set(req[kind] || [])) {
        if (!this.has(kind, key)) { if (kind !== 'sfx') console.warn(`[assets] not in manifest: ${kind}/${key}`); continue; }
        if (this.loaded(kind, key)) continue;
        const entry = this.manifest[kind][key];
        const bytes = kind === 'textures' ? DEFAULT_BYTES.textures : (entry.bytes || DEFAULT_BYTES[kind]);
        jobs.push({ kind, key, bytes, done: 0 });
      }
    }
    const total = jobs.reduce((a, j) => a + j.bytes, 0) || 1;
    const errors = [];
    let last = -1;
    const report = (label) => {
      const p = Math.min(1, jobs.reduce((a, j) => a + j.done, 0) / total);
      if (p - last >= 0.005 || p === 1) { last = p; onProgress(p, label); }
    };
    report('');
    await Promise.all(jobs.map(async (j) => {
      const tick = (frac) => { j.done = j.bytes * Math.min(1, frac); report(j.key); };
      try {
        await this._load(j.kind, j.key, tick);
      } catch (e) {
        errors.push(`${j.kind}/${j.key}: ${e && e.message || e}`);
        console.warn('[assets] failed', j.kind, j.key, e);
      }
      tick(1);
    }));
    onProgress(1, '');
    return { errors };
  },

  _load(kind, key, tick) {
    const id = `${kind}:${key}`;
    if (this._inflight.has(id)) return this._inflight.get(id);
    const entry = this.manifest[kind][key];
    let p;
    if (kind === 'models') {
      p = new Promise((resolve, reject) => {
        gltfLoader.load(BASE + entry.path, (gltf) => {
          const role = entry.role || 'prop';
          const skinned = prepScene(gltf.scene, role, this.maxAnisotropy);
          this._gltf.set(key, { gltf, skinned, role, info: entry.info || null });
          resolve();
        }, (e) => { if (e && e.total) tick(e.loaded / e.total); }, reject);
      });
    } else if (kind === 'hdri') {
      p = new Promise((resolve, reject) => {
        rgbeLoader.load(BASE + entry.path, (tex) => {
          tex.mapping = THREE.EquirectangularReflectionMapping;
          this._hdr.set(key, tex);
          resolve();
        }, (e) => { if (e && e.total) tick(e.loaded / e.total); }, reject);
      });
    } else if (kind === 'textures') {
      const maps = Object.keys(entry);
      let n = 0;
      p = Promise.all(maps.map((map) => new Promise((resolve) => {
        texLoader.load(BASE + entry[map], (t) => {
          t.wrapS = t.wrapT = THREE.RepeatWrapping;
          t.colorSpace = map === 'diff' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
          t.anisotropy = Math.min(8, this.maxAnisotropy);
          this._tex.set(`${key}/${map}`, t);
          tick(++n / maps.length);
          resolve();
        }, undefined, () => {
          console.warn(`[assets] texture ${key}/${map} failed - procedural fallback`);
          this._tex.set(`${key}/${map}`, proceduralTexture(key, map));
          tick(++n / maps.length);
          resolve();
        });
      })));
    } else if (kind === 'sfx') {
      p = fetchBuffer(BASE + entry.path, (got, total) => tick(got / total)).then((buf) => audio.decode(key, buf));
    } else {
      p = Promise.reject(new Error('unknown kind ' + kind));
    }
    this._inflight.set(id, p);
    p.then(() => this._done.add(id), () => this._inflight.delete(id));
    return p;
  },

  /** Independent copy of a loaded model: {scene, animations, info, role, key} or null. */
  model(key) {
    const e = this._gltf.get(key);
    if (!e) return null;
    const scene = e.skinned ? SkeletonUtils.clone(e.gltf.scene) : e.gltf.scene.clone(true);
    return { scene, animations: e.gltf.animations, info: e.info, role: e.role, key };
  },
  clips(key) { const e = this._gltf.get(key); return e ? e.gltf.animations : []; },

  /** Equirect HDR texture (or null). */
  hdr(id) { return this._hdr.get(id) || null; },

  /** Base texture of a set (shared; do not change its repeat). Falls back to procedural. */
  texture(setId, map = 'diff') {
    const k = `${setId}/${map}`;
    if (!this._tex.has(k)) this._tex.set(k, proceduralTexture(setId, map));
    return this._tex.get(k);
  },

  /**
   * Cached PBR material for a texture set. opts: {repeat:[u,v], color, roughness, metalness, normalScale, side}
   * Textures are cloned per repeat value (GPU data is shared by three.js).
   */
  surface(setId, opts = {}) {
    const rep = opts.repeat || [1, 1];
    const key = `${setId}|${rep.join('x')}|${opts.color ?? ''}|${opts.roughness ?? ''}|${opts.metalness ?? ''}|${opts.normalScale ?? ''}|${opts.side ?? ''}`;
    if (this._mat.has(key)) return this._mat.get(key);
    const mk = (map) => {
      const t = this.texture(setId, map).clone();
      t.repeat.set(rep[0], rep[1]);
      t.needsUpdate = true;
      return t;
    };
    const m = new THREE.MeshStandardMaterial({
      name: `surface:${setId}`,
      map: mk('diff'), normalMap: mk('nor'), roughnessMap: mk('rough'),
      color: opts.color !== undefined ? new THREE.Color(opts.color) : new THREE.Color(0xffffff),
      roughness: opts.roughness ?? 1, metalness: opts.metalness ?? 0,
      side: opts.side ?? THREE.FrontSide,
    });
    const ns = opts.normalScale ?? 1;
    m.normalScale.set(ns, ns);
    m.userData.tfoTuned = true;
    this._mat.set(key, m);
    return m;
  },

  /** Bounding box helper: {box, size, center} of an object in world space. */
  measure(obj) {
    obj.updateMatrixWorld(true);
    // skinned meshes: bone matrices are only filled on render - update them, then recompute the posed box
    obj.traverse((o) => { if (o.isSkinnedMesh) { o.skeleton.update(); o.computeBoundingBox(); } });
    _box.setFromObject(obj);
    const size = _box.getSize(new THREE.Vector3());
    const center = _box.getCenter(new THREE.Vector3());
    return { box: _box.clone(), size, center };
  },

  /** Put a prop's lowest point on y=0 and its footprint centre on the origin (wraps it in a Group). */
  grounded(obj) {
    const { box, center } = this.measure(obj);
    const g = new THREE.Group();
    obj.position.sub(_v.set(center.x, box.min.y, center.z));
    g.add(obj);
    return g;
  },
};
