// engine.js - renderer, scene, camera, lighting, environment, post-processing, quality
// auto-scaler, camera shake, resize and the frame loop.
//
// Rules other modules must follow (keeps 60 fps and avoids shader recompiles mid-game):
//  - Never add/remove lights or toggle light.visible during play: set intensity to 0 instead.
//    (light count is part of every shader; changing it recompiles all materials).
//  - Put level content under engine.levelRoot; engine.clearLevel() removes it.
//  - Call engine.setShadowFocus(position) each frame (usually the player) so sun shadows follow.

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { QUALITY, QUALITY_LADDER, QUALITY_START, AUTO_QUALITY, TUNING, IS_TOUCH, DEBUG } from './config.js';
import { events } from './util.js';
import { assets } from './assets.js';

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _preShake = new THREE.Quaternion();
const _e = new THREE.Euler();
const _size = new THREE.Vector2();
const UP = new THREE.Vector3(0, 1, 0);

const DEFAULT_ENV = {
  hdri: null, exposure: 1.0, envIntensity: 1.0, bgIntensity: 1.0, bgBlur: 0.0, rotation: 0,
  fog: { color: 0x9aa7b4, density: 0.012 },
  sun: { color: 0xfff1dc, intensity: 2.6, dir: [0.45, 0.8, 0.35] },
  hemi: { sky: 0xbcd2ff, ground: 0x4a3f33, intensity: 0.55 },
  rim: { color: 0xbfd3ff, intensity: 0.7 },
  bloom: { strength: 0.32, radius: 0.45, threshold: 1.0 },   // linear HDR: only muzzle flashes, sparks, lamps glow
};

export const engine = {
  renderer: null, scene: null, camera: null, canvas: null,
  composer: null, bloomPass: null,
  sun: null, sunDir: new THREE.Vector3(0.45, 0.8, 0.35).normalize(), hemi: null, rim: null,
  levelRoot: null, spots: [],
  quality: QUALITY_START, preset: QUALITY[QUALITY_START], qualityChoice: 'auto',
  env: { ...DEFAULT_ENV }, envMap: null, pmrem: null, _envRT: null,
  stats: { fps: 60, ms: 16.7, calls: 0, tris: 0, quality: QUALITY_START, capped30: false },
  width: 1, height: 1, contextLost: false,
  onDemand: false, paused: false, shakeEnabled: true, shakeScale: 1,
  _needsRender: true, _focus: new THREE.Vector3(), _trauma: 0, _time: 0, _raf: 0, _last: 0, _update: null,
  _antialias: true, _skyScene: null,

  /** Mark one frame to be drawn while onDemand is true (pause menus etc.). */
  requestRender() { this._needsRender = true; },
  setShadowFocus(p) { this._focus.copy(p); },
  /** Add camera shake (0..1, accumulates, decays). */
  shake(amount) { if (this.shakeEnabled && this.shakeScale > 0) this._trauma = Math.min(1, this._trauma + amount * this.shakeScale); },

  /** World position -> CSS pixels. Returns false when behind the camera. */
  worldToScreen(pos, out) {
    _v1.copy(pos).project(this.camera);
    out.x = (_v1.x * 0.5 + 0.5) * this.width;
    out.y = (-_v1.y * 0.5 + 0.5) * this.height;
    out.z = _v1.z;
    return _v1.z > -1 && _v1.z < 1;
  },

  /** Floodlight / lamp for a level. Respects the quality's light budget (extra lights get intensity 0, not removed). */
  addSpot({ position, target, color = 0xfff0d0, intensity = 30, distance = 40, angle = 0.6, penumbra = 0.5, decay = 1.6, priority = 0, shadow = false }) {
    const l = new THREE.SpotLight(color, intensity, distance, angle, penumbra, decay);
    l.position.fromArray(position);
    l.target.position.fromArray(target);
    l.userData.baseIntensity = intensity;
    l.userData.priority = priority;
    l.userData.wantsShadow = shadow;
    l.castShadow = false;
    l.shadow.mapSize.set(512, 512);
    l.shadow.bias = -0.0008;
    this.levelRoot.add(l, l.target);
    this.spots.push(l);
    this.spots.sort((a, b) => b.userData.priority - a.userData.priority);
    applySpotBudget();
    return l;
  },

  /** Remove level content (geometry/materials created by levels are disposed by their owners). */
  clearLevel() {
    for (const s of this.spots) { if (s.shadow && s.shadow.map) s.shadow.map.dispose(); }
    this.spots.length = 0;
    this.scene.remove(this.levelRoot);
    this.levelRoot = new THREE.Group();
    this.levelRoot.name = 'level';
    this.scene.add(this.levelRoot);
    this._trauma = 0;
  },

  /** Compile shaders for everything in the scene before play starts (avoids first-shot hitches). */
  async precompile() {
    try {
      if (this.renderer.compileAsync) await this.renderer.compileAsync(this.scene, this.camera);
      else this.renderer.compile(this.scene, this.camera);
    } catch (e) { console.warn('[engine] precompile', e); }
  },
};

// ------------------------------------------------------------------ init
export function initEngine(canvas) {
  engine.canvas = canvas;
  engine._antialias = !(IS_TOUCH && (window.devicePixelRatio || 1) >= 2);
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas, antialias: engine._antialias, powerPreference: 'high-performance',
      alpha: false, stencil: false, depth: true, preserveDrawingBuffer: false,
    });
  } catch (e) {
    const err = new Error('webgl');
    err.cause = e;
    throw err;
  }
  engine.renderer = renderer;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.setClearColor(0x07080a, 1);
  renderer.info.autoReset = false;   // reset once per frame so stats count every post-processing pass

  const scene = new THREE.Scene();
  engine.scene = scene;
  const c = TUNING.camera;
  engine.camera = new THREE.PerspectiveCamera(c.fov, 1, c.near, c.far);
  engine.camera.position.set(0, 1.7, 4);
  scene.add(engine.camera);

  engine.hemi = new THREE.HemisphereLight(DEFAULT_ENV.hemi.sky, DEFAULT_ENV.hemi.ground, DEFAULT_ENV.hemi.intensity);
  scene.add(engine.hemi);

  const sun = new THREE.DirectionalLight(DEFAULT_ENV.sun.color, DEFAULT_ENV.sun.intensity);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 220;
  scene.add(sun, sun.target);
  engine.sun = sun;

  engine.rim = new THREE.DirectionalLight(DEFAULT_ENV.rim.color, DEFAULT_ENV.rim.intensity);
  scene.add(engine.rim, engine.rim.target);

  engine.levelRoot = new THREE.Group();
  engine.levelRoot.name = 'level';
  scene.add(engine.levelRoot);

  engine.pmrem = new THREE.PMREMGenerator(renderer);
  engine.pmrem.compileEquirectangularShader();
  assets.init({ maxAnisotropy: renderer.capabilities.getMaxAnisotropy() });

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    engine.contextLost = true;
    events.emit('gl:lost', {});
  }, false);
  canvas.addEventListener('webglcontextrestored', () => {
    engine.contextLost = false;
    markMaterialsDirty();
    events.emit('gl:restored', {});
  }, false);

  const onResize = () => resize();
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', () => setTimeout(onResize, 250));
  if (window.visualViewport) window.visualViewport.addEventListener('resize', onResize);
  document.addEventListener('visibilitychange', () => { engine._last = 0; autoQ.reset(); });

  applyPreset(engine.quality);
  resize();
  setEnvironmentSync(DEFAULT_ENV, null);
  return engine;
}

// ------------------------------------------------------------------ size
export function resize() {
  const w = Math.max(1, engine.canvas.clientWidth || window.innerWidth);
  const h = Math.max(1, engine.canvas.clientHeight || window.innerHeight);
  engine.width = w;
  engine.height = h;
  const p = engine.preset;
  engine.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, p.maxPixelRatio) * p.renderScale);
  engine.renderer.setSize(w, h, false);
  engine.camera.aspect = w / h;
  engine.camera.updateProjectionMatrix();
  if (engine.composer) {
    engine.composer.setPixelRatio(engine.renderer.getPixelRatio());
    engine.composer.setSize(w, h);
  }
  engine._needsRender = true;
}

// ------------------------------------------------------------------ quality
function markMaterialsDirty() {
  engine.scene.traverse((o) => {
    if (!o.material) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) m.needsUpdate = true;
  });
}

function applySpotBudget() {
  const p = engine.preset;
  let shadowsLeft = p.shadows >= 2 ? 1 : 0;
  engine.spots.forEach((l, i) => {
    const on = i < Math.max(0, p.dynLights);
    l.intensity = on ? l.userData.baseIntensity : 0;
    const sh = on && l.userData.wantsShadow && shadowsLeft > 0;
    if (sh) shadowsLeft--;
    if (l.castShadow !== sh) l.castShadow = sh;
  });
}

function disposeComposer() {
  if (!engine.composer) return;
  engine.composer.renderTarget1.dispose();
  engine.composer.renderTarget2.dispose();
  for (const pass of engine.composer.passes) if (pass.dispose) pass.dispose();
  engine.composer = null;
  engine.bloomPass = null;
}

function ensureComposer() {
  const p = engine.preset;
  const caps = engine.renderer.capabilities;
  const samples = caps.isWebGL2 === false ? 0 : Math.min(p.msaa || 0, caps.maxSamples || 4);
  if (engine.composer && engine.composer.userData_samples === samples) return;
  disposeComposer();
  engine.renderer.getDrawingBufferSize(_size);
  const rt = new THREE.WebGLRenderTarget(Math.max(1, _size.x), Math.max(1, _size.y), { type: THREE.HalfFloatType, samples });
  const composer = new EffectComposer(engine.renderer, rt);
  composer.userData_samples = samples;
  composer.addPass(new RenderPass(engine.scene, engine.camera));
  const b = engine.env.bloom || DEFAULT_ENV.bloom;
  engine.bloomPass = new UnrealBloomPass(new THREE.Vector2(_size.x / 2, _size.y / 2), b.strength, b.radius, b.threshold);
  composer.addPass(engine.bloomPass);
  composer.addPass(new OutputPass());
  engine.composer = composer;
  composer.setPixelRatio(engine.renderer.getPixelRatio());
  composer.setSize(engine.width, engine.height);
}

function applyPreset(name, auto = false) {
  const prev = engine.preset;
  const p = QUALITY[name];
  if (!p) return;
  engine.quality = name;
  engine.preset = p;
  engine.stats.quality = name;
  const r = engine.renderer;
  const shadowTypeChanged = (p.shadows > 0) !== r.shadowMap.enabled
    || (p.shadows >= 2 ? THREE.PCFSoftShadowMap : THREE.PCFShadowMap) !== r.shadowMap.type;
  r.shadowMap.enabled = p.shadows > 0;
  r.shadowMap.type = p.shadows >= 2 ? THREE.PCFSoftShadowMap : THREE.PCFShadowMap;
  engine.sun.castShadow = p.shadows > 0;
  if (p.shadows > 0 && engine.sun.shadow.mapSize.x !== p.shadowSize) {
    engine.sun.shadow.mapSize.set(p.shadowSize, p.shadowSize);
    if (engine.sun.shadow.map) { engine.sun.shadow.map.dispose(); engine.sun.shadow.map = null; }
  }
  const d = p.shadowDist || 40;
  const sc = engine.sun.shadow.camera;
  sc.left = -d; sc.right = d; sc.top = d; sc.bottom = -d;
  sc.updateProjectionMatrix();
  if (p.bloom) ensureComposer(); else disposeComposer();
  applySpotBudget();
  applyBackground();
  if (shadowTypeChanged && prev) markMaterialsDirty();
  if (engine.width > 1) resize();
  events.emit('quality:changed', { name, label: p.label, auto, choice: engine.qualityChoice });
}

/** choice: 'auto' | 'low' | 'medium' | 'high' | 'ultra' (the settings screen values). */
export function setQuality(choice) {
  engine.qualityChoice = choice;
  autoQ.enabled = choice === 'auto';
  autoQ.reset();
  autoQ.lockedUp = false;
  applyPreset(choice === 'auto' ? QUALITY_START : choice);
}

/** Frame-time based auto quality. Steps down when the average drops under AUTO_QUALITY.lowFps. */
const autoQ = {
  enabled: true, t: 0, frames: 0, warm: 0, good: 0, sinceUp: 1e9, lockedUp: false, sum: 0, sumSq: 0,
  reset() { this.t = 0; this.frames = 0; this.warm = 0; this.good = 0; this.sum = 0; this.sumSq = 0; },
  tick(rawDt) {
    if (!this.enabled || engine.paused || document.hidden || engine.contextLost) return;
    this.warm += rawDt;
    this.sinceUp += rawDt;
    if (this.warm < AUTO_QUALITY.warmupSec) return;
    this.t += rawDt; this.frames++;
    this.sum += rawDt; this.sumSq += rawDt * rawDt;
    if (this.t < AUTO_QUALITY.sampleSec) return;
    const fps = this.frames / this.t;
    const mean = this.sum / this.frames;
    const sd = Math.sqrt(Math.max(0, this.sumSq / this.frames - mean * mean));
    // a steady ~30 fps with tiny jitter is a display/power-saving cap, not GPU overload
    const capped30 = fps > 27 && fps < 32.5 && sd < 0.004;
    engine.stats.capped30 = capped30;
    const lowFps = capped30 ? 26 : AUTO_QUALITY.lowFps;
    const i = QUALITY_LADDER.indexOf(engine.quality);
    // auto never goes below 'low': the two last steps lower the screen resolution, and the game keeps
    // full resolution (shadows, bloom, lights and particles are what auto mode trades for speed)
    const floor = QUALITY_LADDER.indexOf('low');
    if (fps < lowFps && i < floor) {
      if (this.sinceUp < 20) this.lockedUp = true;      // went up and immediately down: stop upgrading
      applyPreset(QUALITY_LADDER[i + 1], true);
      this.good = 0; this.warm = 0;
      if (DEBUG) console.info(`[quality] ${fps.toFixed(1)} fps -> ${engine.quality}`);
    } else if (fps >= AUTO_QUALITY.upgradeFps && !capped30) {
      this.good += this.t;
      const top = QUALITY_LADDER.indexOf(QUALITY_START);
      if (!this.lockedUp && this.good >= AUTO_QUALITY.upgradeAfterSec && i > top) {
        applyPreset(QUALITY_LADDER[i - 1], true);
        this.good = 0; this.warm = 0; this.sinceUp = 0;
      }
    } else {
      this.good = 0;
    }
    this.t = 0; this.frames = 0; this.sum = 0; this.sumSq = 0;
  },
};
export const autoQuality = autoQ;

// ------------------------------------------------------------------ environment
function gradientSky(top, bottom) {
  if (!engine._skyScene) {
    const geo = new THREE.SphereGeometry(50, 32, 16);
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false,
      uniforms: { top: { value: new THREE.Color() }, bottom: { value: new THREE.Color() } },
      vertexShader: 'varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader: 'uniform vec3 top; uniform vec3 bottom; varying vec3 vP; void main(){ float h = clamp(vP.y*0.5+0.5,0.0,1.0); gl_FragColor = vec4(mix(bottom, top, smoothstep(0.35,0.75,h)), 1.0); }',
    });
    engine._skyScene = new THREE.Scene();
    engine._skyScene.add(new THREE.Mesh(geo, mat));
  }
  const mat = engine._skyScene.children[0].material;
  mat.uniforms.top.value.set(top);
  mat.uniforms.bottom.value.set(bottom);
  return engine.pmrem.fromScene(engine._skyScene, 0.02);
}

function applyBackground() {
  const s = engine.scene;
  const tex = engine.env._hdrTex;
  const fogColor = new THREE.Color(engine.env.fog ? engine.env.fog.color : 0x10131a);
  if (tex && engine.preset.envBackground) {
    s.background = tex;
    s.backgroundBlurriness = engine.env.bgBlur || 0;
    s.backgroundIntensity = engine.env.bgIntensity ?? 1;
  } else if (engine.envMap && engine.preset.envBackground) {
    s.background = engine.envMap;
    s.backgroundBlurriness = 0.4;
    s.backgroundIntensity = engine.env.bgIntensity ?? 1;
  } else {
    s.background = fogColor;
  }
}

function setEnvironmentSync(envDef, hdrTex) {
  const env = { ...DEFAULT_ENV, ...envDef,
    sun: { ...DEFAULT_ENV.sun, ...(envDef.sun || {}) }, hemi: { ...DEFAULT_ENV.hemi, ...(envDef.hemi || {}) },
    rim: { ...DEFAULT_ENV.rim, ...(envDef.rim || {}) }, bloom: { ...DEFAULT_ENV.bloom, ...(envDef.bloom || {}) } };
  if (envDef.fog === null) env.fog = null;
  env._hdrTex = hdrTex;
  const oldRT = engine._envRT;
  engine._envRT = hdrTex ? engine.pmrem.fromEquirectangular(hdrTex)
    : gradientSky(env.sky ? env.sky[0] : 0x8fa8c4, env.sky ? env.sky[1] : 0x3a3530);
  engine.envMap = engine._envRT.texture;
  if (oldRT && oldRT !== engine._envRT) oldRT.dispose();
  engine.env = env;
  const s = engine.scene;
  s.environment = engine.envMap;
  s.environmentIntensity = env.envIntensity;
  const rot = env.rotation || 0;
  if (s.backgroundRotation) s.backgroundRotation.set(0, rot, 0);
  if (s.environmentRotation) s.environmentRotation.set(0, rot, 0);
  s.fog = env.fog ? new THREE.FogExp2(env.fog.color, env.fog.density) : null;
  engine.renderer.toneMappingExposure = env.exposure;
  engine.sunDir.fromArray(env.sun.dir).normalize();
  engine.sun.color.set(env.sun.color);
  engine.sun.intensity = env.sun.intensity;
  engine.hemi.color.set(env.hemi.sky);
  engine.hemi.groundColor.set(env.hemi.ground);
  engine.hemi.intensity = env.hemi.intensity;
  engine.rim.color.set(env.rim.color);
  engine.rim.intensity = env.rim.intensity;
  if (engine.bloomPass) {
    engine.bloomPass.strength = env.bloom.strength;
    engine.bloomPass.radius = env.bloom.radius;
    engine.bloomPass.threshold = env.bloom.threshold;
  }
  applyBackground();
  engine._needsRender = true;
}

/**
 * Light the scene for a map. envDef: {hdri, exposure, envIntensity, bgIntensity, bgBlur, rotation,
 * fog:{color,density}|null, sun:{color,intensity,dir:[x,y,z]}, hemi:{sky,ground,intensity},
 * rim:{color,intensity}, bloom:{strength,radius,threshold}, sky:[top,bottom] (fallback colours)}.
 * The HDRI must be preloaded (assets.preload({hdri:[id]})); if it is missing a gradient sky is used.
 */
export async function setEnvironment(envDef = {}) {
  const tex = envDef.hdri ? assets.hdr(envDef.hdri) : null;
  if (envDef.hdri && !tex) console.warn(`[engine] HDRI ${envDef.hdri} not loaded - gradient sky fallback`);
  setEnvironmentSync(envDef, tex);
}

// ------------------------------------------------------------------ per-frame lighting + shake
function updateSun() {
  const sun = engine.sun;
  const dir = engine.sunDir;
  const f = engine._focus;
  if (!sun.castShadow) {
    sun.target.position.copy(f);
    sun.position.copy(f).addScaledVector(dir, 100);
    return;
  }
  const d = engine.preset.shadowDist || 40;
  const texel = (2 * d) / sun.shadow.mapSize.x;
  // stable shadows: snap the focus to whole shadow-map texels in light space
  const right = _v1.crossVectors(UP, dir);
  if (right.lengthSq() < 1e-6) right.set(1, 0, 0); else right.normalize();
  const up = _v2.crossVectors(dir, right).normalize();
  const x = Math.round(f.dot(right) / texel) * texel;
  const y = Math.round(f.dot(up) / texel) * texel;
  const z = f.dot(dir);
  _v3.set(0, 0, 0).addScaledVector(right, x).addScaledVector(up, y).addScaledVector(dir, z);
  sun.target.position.copy(_v3);
  sun.position.copy(_v3).addScaledVector(dir, 100);
  sun.shadow.normalBias = Math.max(0.02, texel * 0.6);
}

function updateRim() {
  const cam = engine.camera;
  cam.getWorldDirection(_v1);
  cam.getWorldPosition(_v2);
  engine.rim.target.position.copy(_v2);
  engine.rim.position.copy(_v2).addScaledVector(_v1, 60);
  engine.rim.position.y += 25;
}

function applyShake(dt) {
  const tr = engine._trauma;
  if (tr <= 0.0001) return false;
  engine._trauma = Math.max(0, tr - TUNING.camera.shakeDecay * 0.1 * dt * (1 + tr * 2));
  const a = tr * tr;
  const t = engine._time * 38;
  const n = (k) => Math.sin(t * k) * 0.6 + Math.sin(t * k * 2.31 + 1.7) * 0.4;
  _e.set(n(1.0) * 0.045 * a, n(1.37) * 0.045 * a, n(0.83) * 0.03 * a);
  _q.setFromEuler(_e);
  _preShake.copy(engine.camera.quaternion);
  engine.camera.quaternion.multiply(_q);
  return true;
}

export function renderFrame(dt = 0) {
  if (engine.contextLost) return;
  updateRim();
  updateSun();
  const shaken = applyShake(dt);
  engine.renderer.info.reset();
  if (engine.composer) engine.composer.render(dt);
  else engine.renderer.render(engine.scene, engine.camera);
  if (shaken) engine.camera.quaternion.copy(_preShake);
  const info = engine.renderer.info.render;
  engine.stats.calls = info.calls;
  engine.stats.tris = info.triangles;
}

// ------------------------------------------------------------------ loop
/** update(dt, time) runs every frame before rendering; dt is clamped to 50 ms. */
export function startLoop(update) {
  engine._update = update;
  if (engine._raf) return;
  engine._last = 0;
  const frame = (now) => {
    engine._raf = requestAnimationFrame(frame);
    if (!engine._last) { engine._last = now; return; }
    const raw = (now - engine._last) / 1000;
    engine._last = now;
    if (raw <= 0) return;
    const dt = Math.min(raw, 0.05);
    engine._time += dt;
    engine.stats.ms = engine.stats.ms * 0.92 + raw * 1000 * 0.08;
    engine.stats.fps = 1000 / engine.stats.ms;
    autoQ.tick(raw);
    if (engine._update) {
      try { engine._update(dt, engine._time); } catch (e) { console.error('[engine] update', e); }
    }
    if (!engine.onDemand || engine._needsRender || engine._trauma > 0) {
      engine._needsRender = false;
      renderFrame(dt);
    }
  };
  engine._raf = requestAnimationFrame(frame);
}

export function stopLoop() {
  if (engine._raf) cancelAnimationFrame(engine._raf);
  engine._raf = 0;
}

/** Paused: auto-quality stops sampling and only requested frames are drawn. */
export function setPaused(p) {
  engine.paused = !!p;
  engine.onDemand = !!p;
  engine._needsRender = true;
  autoQ.reset();
}

