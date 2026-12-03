// fx.js - combat effects, all pooled (no per-shot allocation, constant light count):
// muzzle flashes (+2 shared flash lights), tracers, impact sparks/dust, bullet holes, shell
// casings, explosions (fireball, smoke column, shockwave, scorch). No blood: hits on soldiers
// show dust and dim armour sparks. Every texture is drawn on a canvas at start-up.
// Particle counts scale with engine.preset.particles; decal/casing budgets with the preset too.

import * as THREE from 'three';
import { engine } from './engine.js';
import { audio } from './audio.js';

const MAX = { flashes: 10, tracers: 48, sparks: 400, fire: 120, smoke: 180, decals: 200, scorch: 8, casings: 40, rings: 3 };
const FLASH_SIZE = { pistol: 0.26, smg: 0.3, ar: 0.42, rifle: 0.48, shotgun: 0.58, sniper: 0.62 };
const IMPACT = {
  metal: { sparks: 10, dust: 1, dustColor: [0.55, 0.55, 0.58], decal: [0.55, 0.55, 0.6] },
  concrete: { sparks: 4, dust: 3, dustColor: [0.62, 0.6, 0.56], decal: [0.25, 0.24, 0.22] },
  sand: { sparks: 0, dust: 4, dustColor: [0.62, 0.5, 0.35], decal: [0.3, 0.24, 0.16] },
  wood: { sparks: 1, dust: 3, dustColor: [0.5, 0.38, 0.24], decal: [0.22, 0.15, 0.08] },
  body: { sparks: 3, dust: 2, dustColor: [0.32, 0.3, 0.28], decal: null },
};

const Z = new THREE.Vector3(0, 0, 1);
const X_AXIS = new THREE.Vector3(1, 0, 0);
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _zero = new THREE.Matrix4().makeScale(0, 0, 0);

// ------------------------------------------------------------------ canvas textures
function canvasTex(size, draw, srgb = true) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  draw(c.getContext('2d'), size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  return t;
}
function radial(g, s, stops) {
  const gr = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  for (const [o, c] of stops) gr.addColorStop(o, c);
  g.fillStyle = gr;
  g.fillRect(0, 0, s, s);
}
function makeTextures() {
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  return {
    flash: canvasTex(128, (g, s) => {
      radial(g, s, [[0, 'rgba(255,255,240,1)'], [0.18, 'rgba(255,220,140,0.95)'], [0.45, 'rgba(255,150,40,0.35)'], [1, 'rgba(255,120,20,0)']]);
      g.globalCompositeOperation = 'lighter';
      g.translate(s / 2, s / 2);
      for (let i = 0; i < 7; i++) {
        g.rotate((Math.PI * 2) / 7 + rnd() * 0.3);
        const len = s * (0.32 + rnd() * 0.16);
        const gr = g.createLinearGradient(0, 0, len, 0);
        gr.addColorStop(0, 'rgba(255,230,160,0.9)'); gr.addColorStop(1, 'rgba(255,140,30,0)');
        g.fillStyle = gr;
        g.beginPath(); g.moveTo(0, -s * 0.03); g.lineTo(len, 0); g.lineTo(0, s * 0.03); g.fill();
      }
    }),
    dot: canvasTex(32, (g, s) => radial(g, s, [[0, 'rgba(255,255,255,1)'], [0.35, 'rgba(255,255,255,0.8)'], [1, 'rgba(255,255,255,0)']])),
    smoke: canvasTex(64, (g, s) => {
      for (let i = 0; i < 9; i++) {
        const x = s * (0.3 + rnd() * 0.4), y = s * (0.3 + rnd() * 0.4), r = s * (0.18 + rnd() * 0.18);
        const gr = g.createRadialGradient(x, y, 0, x, y, r);
        gr.addColorStop(0, 'rgba(255,255,255,0.35)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = gr; g.fillRect(0, 0, s, s);
      }
    }),
    hole: canvasTex(64, (g, s) => {
      radial(g, s, [[0, 'rgba(8,8,8,1)'], [0.22, 'rgba(15,15,15,0.95)'], [0.3, 'rgba(60,60,60,0.7)'], [0.48, 'rgba(90,90,90,0.25)'], [0.5, 'rgba(0,0,0,0)']]);
      g.strokeStyle = 'rgba(20,20,20,0.6)'; g.lineWidth = 1;
      for (let i = 0; i < 6; i++) {
        const a = rnd() * Math.PI * 2, l = s * (0.25 + rnd() * 0.2);
        g.beginPath(); g.moveTo(s / 2, s / 2); g.lineTo(s / 2 + Math.cos(a) * l, s / 2 + Math.sin(a) * l); g.stroke();
      }
    }),
    scorch: canvasTex(128, (g, s) => {
      radial(g, s, [[0, 'rgba(5,5,5,0.95)'], [0.45, 'rgba(15,12,10,0.8)'], [0.75, 'rgba(25,20,15,0.35)'], [1, 'rgba(0,0,0,0)']]);
      for (let i = 0; i < 40; i++) {
        const a = rnd() * Math.PI * 2, r = s * (0.3 + rnd() * 0.2);
        g.fillStyle = 'rgba(0,0,0,0.25)';
        g.beginPath(); g.arc(s / 2 + Math.cos(a) * r, s / 2 + Math.sin(a) * r, s * 0.04 * rnd(), 0, 7); g.fill();
      }
    }),
    ring: canvasTex(128, (g, s) => radial(g, s, [[0, 'rgba(255,255,255,0)'], [0.72, 'rgba(255,255,255,0)'], [0.86, 'rgba(255,240,210,0.9)'], [1, 'rgba(255,255,255,0)']])),
  };
}

// ------------------------------------------------------------------ particle system (CPU, one draw call)
const PARTICLE_VS = `
attribute float aSize; attribute float aAlpha; attribute vec3 aColor;
uniform float uScale;
varying float vA; varying vec3 vC;
void main() {
  vA = aAlpha; vC = aColor;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = aSize * uScale / max(0.1, -mv.z);
  gl_Position = projectionMatrix * mv;
}`;
const PARTICLE_FS = `
uniform sampler2D map;
varying float vA; varying vec3 vC;
void main() {
  vec4 t = texture2D(map, gl_PointCoord);
  gl_FragColor = vec4(vC * t.rgb, t.a * vA);
  if (gl_FragColor.a < 0.004) discard;
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

class Particles {
  constructor(max, map, additive, opts) {
    this.max = max;
    this.o = opts;      // {gravity, drag, grow, fadeIn, ground}
    this.pos = new Float32Array(max * 3);
    this.vel = new Float32Array(max * 3);
    this.col = new Float32Array(max * 3);
    this.size = new Float32Array(max);
    this.size0 = new Float32Array(max);
    this.alpha = new Float32Array(max);
    this.a0 = new Float32Array(max);
    this.life = new Float32Array(max);
    this.life0 = new Float32Array(max);
    this.i = 0;
    this.active = 0;
    const g = new THREE.BufferGeometry();
    this.aPos = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.aCol = new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage);
    this.aSize = new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage);
    this.aAlpha = new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.aPos);
    g.setAttribute('aColor', this.aCol);
    g.setAttribute('aSize', this.aSize);
    g.setAttribute('aAlpha', this.aAlpha);
    this.mat = new THREE.ShaderMaterial({
      uniforms: { map: { value: map }, uScale: { value: 500 } },
      vertexShader: PARTICLE_VS, fragmentShader: PARTICLE_FS,
      transparent: true, depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    this.points = new THREE.Points(g, this.mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = additive ? 12 : 10;
  }
  spawn(x, y, z, vx, vy, vz, size, life, r, gg, b, alpha = 1) {
    const i = this.i;
    this.i = (this.i + 1) % this.max;
    const k = i * 3;
    this.pos[k] = x; this.pos[k + 1] = y; this.pos[k + 2] = z;
    this.vel[k] = vx; this.vel[k + 1] = vy; this.vel[k + 2] = vz;
    this.col[k] = r; this.col[k + 1] = gg; this.col[k + 2] = b;
    this.size[i] = this.size0[i] = size;
    this.life[i] = this.life0[i] = life;
    this.a0[i] = alpha;
    this.alpha[i] = this.o.fadeIn ? 0 : alpha;
    this.active = this.max;
  }
  update(dt) {
    if (!this.active) return;
    const { gravity, drag, grow, fadeIn, ground } = this.o;
    const damp = Math.exp(-drag * dt);
    let alive = 0;
    for (let i = 0; i < this.max; i++) {
      if (this.life[i] <= 0) continue;
      this.life[i] -= dt;
      if (this.life[i] <= 0) { this.alpha[i] = 0; this.size[i] = 0; continue; }
      alive++;
      const k = i * 3;
      this.vel[k] *= damp; this.vel[k + 1] = this.vel[k + 1] * damp + gravity * dt; this.vel[k + 2] *= damp;
      this.pos[k] += this.vel[k] * dt; this.pos[k + 1] += this.vel[k + 1] * dt; this.pos[k + 2] += this.vel[k + 2] * dt;
      if (ground && this.pos[k + 1] < 0.02) { this.pos[k + 1] = 0.02; this.vel[k + 1] *= -0.3; this.vel[k] *= 0.6; this.vel[k + 2] *= 0.6; }
      const t = 1 - this.life[i] / this.life0[i];         // 0 -> 1
      this.size[i] = this.size0[i] * (1 + grow * t);
      const fade = fadeIn ? Math.min(1, t * 6) * (1 - t) : (1 - t) * (1 - t);
      this.alpha[i] = this.a0[i] * fade;
    }
    this.aPos.needsUpdate = true; this.aCol.needsUpdate = true; this.aSize.needsUpdate = true; this.aAlpha.needsUpdate = true;
    if (!alive) this.active = 0;
  }
  clear() { this.life.fill(0); this.alpha.fill(0); this.size.fill(0); this.active = 1; this.update(0); }
}

// ------------------------------------------------------------------ module
const S = {
  ready: false, tex: null, flashes: [], lights: [], tracers: null, tracerData: [], sparks: null, fire: null, smoke: null,
  decals: null, decalI: 0, scorch: null, scorchI: 0, casings: null, casingData: [], casingI: 0, rings: [],
};

function budget(n) { const p = engine.preset ? engine.preset.particles : 1; return Math.max(n > 0 ? 1 : 0, Math.round(n * p)); }
function rand(a, b) { return a + Math.random() * (b - a); }

export const fx = {
  /** Create pools and add them to the scene (call once after initEngine). */
  init(scene) {
    if (S.ready) return;
    S.tex = makeTextures();
    const root = new THREE.Group();
    root.name = 'fx';
    scene.add(root);
    S.root = root;

    // muzzle flash: two crossed planes along the barrel + a front disc
    const fg = new THREE.BufferGeometry();
    const P = [], U = [], I = [];
    const quad = (a, b, c, d) => { const o = P.length / 3; P.push(...a, ...b, ...c, ...d); U.push(0, 0, 1, 0, 1, 1, 0, 1); I.push(o, o + 1, o + 2, o, o + 2, o + 3); };
    quad([-0.5, 0, 0], [0.5, 0, 0], [0.5, 0, 1.6], [-0.5, 0, 1.6]);
    quad([0, -0.5, 0], [0, 0.5, 0], [0, 0.5, 1.6], [0, -0.5, 1.6]);
    quad([-0.5, -0.5, 0.05], [0.5, -0.5, 0.05], [0.5, 0.5, 0.05], [-0.5, 0.5, 0.05]);
    fg.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    fg.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
    fg.setIndex(I);
    const fm = new THREE.MeshBasicMaterial({ map: S.tex.flash, color: new THREE.Color(1.0, 0.82, 0.55).multiplyScalar(3.2),
      blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false });
    for (let i = 0; i < MAX.flashes; i++) {
      const m = new THREE.Mesh(fg, fm);
      m.visible = false; m.frustumCulled = false; m.renderOrder = 14;
      m.userData.life = 0;
      root.add(m);
      S.flashes.push(m);
    }
    // two flash lights, always in the scene (intensity 0 when idle) - light count never changes
    for (let i = 0; i < 2; i++) {
      const l = new THREE.PointLight(0xffa850, 0, 9, 2);
      l.userData.life = 0; l.userData.peak = 0; l.userData.dur = 0.06;
      root.add(l);
      S.lights.push(l);
    }

    // tracers: instanced crossed planes along +Z, length 1
    const tg = new THREE.BufferGeometry();
    tg.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5, 0, -0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5], 3));
    tg.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1], 2));
    tg.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
    const tm = new THREE.MeshBasicMaterial({ map: S.tex.dot, color: new THREE.Color(1, 0.8, 0.45).multiplyScalar(2.6),
      blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false });
    S.tracers = new THREE.InstancedMesh(tg, tm, MAX.tracers);
    S.tracers.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    S.tracers.frustumCulled = false; S.tracers.renderOrder = 13;
    for (let i = 0; i < MAX.tracers; i++) {
      S.tracers.setMatrixAt(i, _zero);
      S.tracerData.push({ on: false, from: new THREE.Vector3(), dir: new THREE.Vector3(), dist: 0, t: 0, speed: 300, len: 4 });
    }
    root.add(S.tracers);

    S.sparks = new Particles(MAX.sparks, S.tex.dot, true, { gravity: -9.8 * 0.7, drag: 2.0, grow: -0.4, fadeIn: false, ground: true });
    S.fire = new Particles(MAX.fire, S.tex.smoke, true, { gravity: 1.5, drag: 3.5, grow: 1.6, fadeIn: false, ground: false });
    S.smoke = new Particles(MAX.smoke, S.tex.smoke, false, { gravity: 0.35, drag: 1.2, grow: 2.2, fadeIn: true, ground: false });
    root.add(S.smoke.points, S.fire.points, S.sparks.points);

    // bullet holes + scorch marks (lit, alpha-blended, polygon offset against z-fighting)
    const dm = (map) => new THREE.MeshStandardMaterial({ map, transparent: true, depthWrite: false, roughness: 1, metalness: 0,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    const plane = new THREE.PlaneGeometry(1, 1);
    S.decals = new THREE.InstancedMesh(plane, dm(S.tex.hole), MAX.decals);
    S.decals.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    S.decals.frustumCulled = false; S.decals.renderOrder = 5; S.decals.receiveShadow = true;
    S.scorch = new THREE.InstancedMesh(plane, dm(S.tex.scorch), MAX.scorch);
    S.scorch.frustumCulled = false; S.scorch.renderOrder = 4;
    for (let i = 0; i < MAX.decals; i++) { S.decals.setMatrixAt(i, _zero); S.decals.setColorAt(i, new THREE.Color(0.3, 0.3, 0.3)); }
    for (let i = 0; i < MAX.scorch; i++) S.scorch.setMatrixAt(i, _zero);
    root.add(S.decals, S.scorch);

    // shell casings
    const cg = new THREE.CylinderGeometry(0.0055, 0.0055, 0.024, 6);
    cg.rotateZ(Math.PI / 2);
    const cm = new THREE.MeshStandardMaterial({ color: 0xc9a24a, metalness: 1, roughness: 0.32 });
    S.casings = new THREE.InstancedMesh(cg, cm, MAX.casings);
    S.casings.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    S.casings.frustumCulled = false; S.casings.castShadow = false;
    for (let i = 0; i < MAX.casings; i++) {
      S.casings.setMatrixAt(i, _zero);
      S.casingData.push({ on: false, p: new THREE.Vector3(), v: new THREE.Vector3(), q: new THREE.Quaternion(), w: new THREE.Vector3(), life: 0, bounces: 0 });
    }
    root.add(S.casings);

    // explosion shockwave rings (flat on the ground)
    const rg = new THREE.PlaneGeometry(1, 1);
    rg.rotateX(-Math.PI / 2);
    const rm = new THREE.MeshBasicMaterial({ map: S.tex.ring, color: new THREE.Color(1, 0.85, 0.6).multiplyScalar(2), blending: THREE.AdditiveBlending,
      transparent: true, depthWrite: false, fog: false });
    for (let i = 0; i < MAX.rings; i++) {
      const m = new THREE.Mesh(rg, rm.clone());
      m.visible = false; m.userData.t = 1; m.userData.r = 1; m.renderOrder = 11;
      root.add(m);
      S.rings.push(m);
    }
    S.ready = true;
  },

  /** Muzzle flash at pos pointing along dir (normalised). cls sizes it. */
  muzzle(pos, dir, cls = 'ar', isPlayer = false) {
    if (!S.ready) return;
    const f = S.flashes.find((m) => !m.visible) || S.flashes[0];
    const size = (FLASH_SIZE[cls] || 0.4) * rand(0.85, 1.2);
    f.position.copy(pos);
    _q.setFromUnitVectors(Z, dir);
    _q2.setFromAxisAngle(Z, Math.random() * Math.PI * 2);
    f.quaternion.copy(_q).multiply(_q2);
    f.scale.set(size, size, size * rand(0.8, 1.3));
    f.visible = true;
    f.userData.life = 0.05;
    // the light: player flashes always win a slot, others take a free one
    if (engine.preset && engine.preset.dynLights > 0) {
      let l = S.lights.find((x) => x.userData.life <= 0);
      if (!l && isPlayer) l = S.lights[0];
      if (l) {
        l.position.copy(pos).addScaledVector(dir, 0.15);
        l.userData.peak = cls === 'shotgun' || cls === 'sniper' ? 9 : 6;
        l.userData.life = l.userData.dur = 0.06;
        l.color.setHex(0xffa850);
        l.distance = 9;
      }
    }
    if (Math.random() < 0.6) {
      const n = budget(1);
      for (let i = 0; i < n; i++) S.smoke.spawn(pos.x, pos.y, pos.z, dir.x * 0.8, dir.y * 0.8 + 0.2, dir.z * 0.8, 0.25, 0.6, 0.75, 0.73, 0.7, 0.35);
    }
  },

  /** Visible bullet path from -> to (fast streak). */
  tracer(from, to) {
    if (!S.ready) return;
    const d = S.tracerData.find((x) => !x.on);
    if (!d) return;
    d.from.copy(from);
    d.dir.subVectors(to, from);
    d.dist = d.dir.length();
    if (d.dist < 1.5) return;
    d.dir.divideScalar(d.dist);
    d.t = 0; d.speed = 320; d.len = Math.min(5, d.dist * 0.35);
    d.on = true;
  },

  /** Bullet impact on the world: sparks/dust by surface, a bullet hole and the impact sound. */
  impact(pos, normal, surface = 'concrete', withDecal = true) {
    if (!S.ready) return;
    const cfg = IMPACT[surface] || IMPACT.concrete;
    const ns = budget(cfg.sparks);
    for (let i = 0; i < ns; i++) {
      const sp = rand(3, 9);
      _v.set(normal.x + rand(-0.7, 0.7), normal.y + rand(-0.3, 0.9), normal.z + rand(-0.7, 0.7)).normalize().multiplyScalar(sp);
      const hot = surface === 'metal' ? 1 : 0.7;
      S.sparks.spawn(pos.x, pos.y, pos.z, _v.x, _v.y, _v.z, rand(0.025, 0.05), rand(0.15, 0.4), 2.4 * hot, 1.6 * hot, 0.7 * hot, 1);
    }
    const nd = budget(cfg.dust);
    const [r, g, b] = cfg.dustColor;
    for (let i = 0; i < nd; i++) {
      S.smoke.spawn(pos.x + normal.x * 0.05, pos.y + normal.y * 0.05, pos.z + normal.z * 0.05,
        normal.x * rand(0.5, 1.4) + rand(-0.3, 0.3), normal.y * rand(0.5, 1.4) + rand(0, 0.5), normal.z * rand(0.5, 1.4) + rand(-0.3, 0.3),
        rand(0.18, 0.32), rand(0.6, 1.1), r, g, b, 0.55);
    }
    if (withDecal && cfg.decal) this.decal(pos, normal, surface);
    audio.play3D('impact_' + (surface === 'wood' ? 'concrete' : surface), pos, { range: 45, priority: 'low', volume: 0.8 });
  },

  /** A soldier was hit (no blood): dust puff + dim sparks + dull sound. */
  bodyHit(pos, dir) {
    if (!S.ready) return;
    _v2.copy(dir).multiplyScalar(-1);
    this.impact(pos, _v2, 'body', false);       // plays impact_body
  },

  /** Bullet hole on a static surface. */
  decal(pos, normal, surface = 'concrete') {
    if (!S.ready) return;
    const limit = Math.max(1, Math.min(MAX.decals, engine.preset ? engine.preset.decals : MAX.decals));
    const i = S.decalI % limit;
    S.decalI = (S.decalI + 1) % limit;
    _v.set(normal.x, normal.y, normal.z).normalize();
    _q.setFromUnitVectors(Z, _v);
    _q2.setFromAxisAngle(Z, Math.random() * Math.PI * 2);
    _q.multiply(_q2);
    const s = surface === 'metal' ? rand(0.05, 0.07) : rand(0.07, 0.11);
    _s.set(s, s, s);
    _v2.set(pos.x + _v.x * 0.012, pos.y + _v.y * 0.012, pos.z + _v.z * 0.012);
    _m.compose(_v2, _q, _s);
    S.decals.setMatrixAt(i, _m);
    const c = (IMPACT[surface] || IMPACT.concrete).decal || [0.3, 0.3, 0.3];
    S.decals.setColorAt(i, _tmpColor.setRGB(c[0] * 3, c[1] * 3, c[2] * 3));
    S.decals.instanceMatrix.needsUpdate = true;
    if (S.decals.instanceColor) S.decals.instanceColor.needsUpdate = true;
  },

  /** Eject a shell casing from pos toward `right` (world unit vector, weapon's right side). */
  casing(pos, right, up = null) {
    if (!S.ready) return;
    const limit = Math.min(MAX.casings, engine.preset ? engine.preset.casings : MAX.casings);
    if (limit <= 0) return;
    const d = S.casingData[S.casingI % limit];
    S.casingI = (S.casingI + 1) % limit;
    d.on = true; d.life = 3.5; d.bounces = 0;
    d.p.copy(pos);
    d.v.copy(right).multiplyScalar(rand(1.6, 2.6));
    if (up) d.v.addScaledVector(up, rand(1.2, 2)); else d.v.y += rand(1.2, 2);
    d.w.set(rand(-25, 25), rand(-25, 25), rand(-25, 25));
    d.q.identity();
  },

  /** Big explosion at pos (radius in m): fireball, sparks, smoke column, shockwave, scorch mark, flash. */
  explosion(pos, radius = 6) {
    if (!S.ready) return;
    const k = Math.max(0.6, radius / 6);
    const nf = budget(16);
    for (let i = 0; i < nf; i++) {
      _v.set(rand(-1, 1), rand(0.2, 1.2), rand(-1, 1)).normalize().multiplyScalar(rand(2, 6) * k);
      S.fire.spawn(pos.x, pos.y + 0.4, pos.z, _v.x, _v.y, _v.z, rand(1.4, 2.6) * k, rand(0.35, 0.7), 3.2, 1.6, 0.5, 1);
    }
    const ns = budget(46);
    for (let i = 0; i < ns; i++) {
      _v.set(rand(-1, 1), rand(0.1, 1.3), rand(-1, 1)).normalize().multiplyScalar(rand(8, 20));
      S.sparks.spawn(pos.x, pos.y + 0.3, pos.z, _v.x, _v.y, _v.z, rand(0.04, 0.09), rand(0.5, 1.4), 2.6, 1.5, 0.5, 1);
    }
    const nm = budget(20);
    for (let i = 0; i < nm; i++) {
      const g = rand(0.12, 0.22);
      S.smoke.spawn(pos.x + rand(-1, 1) * k, pos.y + rand(0.3, 1.5), pos.z + rand(-1, 1) * k, rand(-0.8, 0.8), rand(1, 2.6), rand(-0.8, 0.8),
        rand(1.8, 3.2) * k, rand(2.6, 4.2), g, g * 0.95, g * 0.9, 0.85);
    }
    const ring = S.rings.find((r) => r.userData.t >= 1) || S.rings[0];
    ring.position.set(pos.x, 0.06, pos.z);
    ring.userData.t = 0; ring.userData.r = radius * 1.8;
    ring.visible = true;
    // scorch on the ground
    const i = S.scorchI % MAX.scorch;
    S.scorchI++;
    _q.setFromAxisAngle(X_AXIS, -Math.PI / 2);
    _q2.setFromAxisAngle(Z, Math.random() * Math.PI * 2);
    _q.multiply(_q2);
    _s.set(radius * 0.7, radius * 0.7, 1);
    _v2.set(pos.x, 0.015, pos.z);
    _m.compose(_v2, _q, _s);
    S.scorch.setMatrixAt(i, _m);
    S.scorch.instanceMatrix.needsUpdate = true;
    // flash: take the first light, bright and wide
    const l = S.lights[0];
    l.position.set(pos.x, pos.y + 1.2, pos.z);
    l.userData.peak = 60; l.userData.life = l.userData.dur = 0.35;
    l.distance = radius * 4;
    l.color.setHex(0xff9a40);
  },

  /** Small dust puff (footstep on sand, landing grenade). */
  dust(pos, n = 2, color = [0.6, 0.55, 0.47]) {
    if (!S.ready) return;
    const c = budget(n);
    for (let i = 0; i < c; i++) S.smoke.spawn(pos.x, pos.y + 0.05, pos.z, rand(-0.4, 0.4), rand(0.2, 0.6), rand(-0.4, 0.4), rand(0.3, 0.5), rand(0.6, 1.0), color[0], color[1], color[2], 0.45);
  },

  /** Advance everything. Call once per frame. */
  update(dt) {
    if (!S.ready) return;
    const cam = engine.camera;
    const h = engine.renderer ? engine.renderer.domElement.height : 720;
    const scale = h / (2 * Math.tan((cam.fov * Math.PI) / 360));
    S.sparks.mat.uniforms.uScale.value = scale;
    S.fire.mat.uniforms.uScale.value = scale;
    S.smoke.mat.uniforms.uScale.value = scale;
    for (const f of S.flashes) {
      if (!f.visible) continue;
      f.userData.life -= dt;
      if (f.userData.life <= 0) f.visible = false;
    }
    for (const l of S.lights) {
      if (l.userData.life <= 0) { if (l.intensity !== 0) l.intensity = 0; continue; }
      l.userData.life -= dt;
      const t = Math.max(0, l.userData.life / l.userData.dur);
      l.intensity = l.userData.peak * t * t;
    }
    // tracers
    let anyT = false;
    for (let i = 0; i < S.tracerData.length; i++) {
      const d = S.tracerData[i];
      if (!d.on) continue;
      anyT = true;
      d.t += dt;
      const run = d.t * d.speed;                 // the streak keeps moving so its tail reaches the target too
      const tail = Math.max(0, run - d.len);
      if (tail >= d.dist - 0.01) { d.on = false; S.tracers.setMatrixAt(i, _zero); continue; }
      const head = Math.min(d.dist, run);
      const len = head - tail;
      _v.copy(d.from).addScaledVector(d.dir, (head + tail) / 2);
      _q.setFromUnitVectors(Z, d.dir);
      _s.set(0.03, 0.03, Math.max(0.01, len));
      _m.compose(_v, _q, _s);
      S.tracers.setMatrixAt(i, _m);
    }
    if (anyT || S._tracersDirty) { S.tracers.instanceMatrix.needsUpdate = true; S._tracersDirty = anyT; }
    S.sparks.update(dt); S.fire.update(dt); S.smoke.update(dt);
    // casings
    let anyC = false;
    for (let i = 0; i < S.casingData.length; i++) {
      const d = S.casingData[i];
      if (!d.on) continue;
      anyC = true;
      d.life -= dt;
      if (d.life <= 0) { d.on = false; S.casings.setMatrixAt(i, _zero); continue; }
      if (d.bounces < 3) {
        d.v.y -= 9.8 * dt;
        d.p.addScaledVector(d.v, dt);
        _q2.setFromEuler(_euler.set(d.w.x * dt, d.w.y * dt, d.w.z * dt));
        d.q.multiply(_q2);
        if (d.p.y < 0.012) {
          d.p.y = 0.012;
          d.v.y = -d.v.y * 0.35; d.v.x *= 0.5; d.v.z *= 0.5; d.w.multiplyScalar(0.5);
          if (d.bounces === 0) audio.play3D('casing', d.p, { range: 14, priority: 'low', volume: 0.7 });
          d.bounces++;
          if (d.bounces >= 3) { d.q.setFromEuler(_euler.set(0, Math.random() * 6, 0)); }
        }
      }
      _s.set(1, 1, 1);
      _m.compose(d.p, d.q, _s);
      S.casings.setMatrixAt(i, _m);
    }
    if (anyC || S._casingsDirty) { S.casings.instanceMatrix.needsUpdate = true; S._casingsDirty = anyC; }
    // shockwave rings
    for (const r of S.rings) {
      if (r.userData.t >= 1) continue;
      r.userData.t = Math.min(1, r.userData.t + dt / 0.4);
      const t = r.userData.t;
      const s = r.userData.r * (0.15 + 0.85 * Math.sqrt(t));
      r.scale.set(s, 1, s);
      r.material.opacity = 1 - t;
      if (t >= 1) r.visible = false;
    }
  },

  /** Remove every effect (level change). */
  clear() {
    if (!S.ready) return;
    for (const f of S.flashes) f.visible = false;
    for (const l of S.lights) { l.userData.life = 0; l.intensity = 0; }
    for (let i = 0; i < S.tracerData.length; i++) { S.tracerData[i].on = false; S.tracers.setMatrixAt(i, _zero); }
    for (let i = 0; i < S.casingData.length; i++) { S.casingData[i].on = false; S.casings.setMatrixAt(i, _zero); }
    for (let i = 0; i < MAX.decals; i++) S.decals.setMatrixAt(i, _zero);
    for (let i = 0; i < MAX.scorch; i++) S.scorch.setMatrixAt(i, _zero);
    S.tracers.instanceMatrix.needsUpdate = true; S.casings.instanceMatrix.needsUpdate = true;
    S.decals.instanceMatrix.needsUpdate = true; S.scorch.instanceMatrix.needsUpdate = true;
    S.decalI = 0; S.scorchI = 0; S.casingI = 0;
    for (const r of S.rings) { r.userData.t = 1; r.visible = false; }
    S.sparks.clear(); S.fire.clear(); S.smoke.clear();
  },

  /** For tests / debug overlays. */
  stats() {
    return {
      tracers: S.tracerData.filter((d) => d.on).length, casings: S.casingData.filter((d) => d.on).length,
      sparks: S.sparks ? S.sparks.life.filter((x) => x > 0).length : 0, smoke: S.smoke ? S.smoke.life.filter((x) => x > 0).length : 0,
      fire: S.fire ? S.fire.life.filter((x) => x > 0).length : 0, flashes: S.flashes.filter((f) => f.visible).length,
      lights: S.lights.length, litLights: S.lights.filter((l) => l.userData.life > 0).length,
    };
  },
};

const _tmpColor = new THREE.Color();
const _euler = new THREE.Euler();
