// world.js - the static level: axis-aligned colliders, raycasts, character movement with wall
// sliding, a navigation grid with A* paths, cover points for the AI, map builders (ground,
// walls, props sized to real-world dimensions) and static batching (one draw call per material).
//
// Characters stand on y = 0 (no jumping); colliders are obstacles and cover. Hot paths
// (raycast, moveCircle, walkable tests) use plain numbers and allocate nothing.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { assets } from './assets.js';
import { engine } from './engine.js';

export const NAV_CELL = 0.5;
export const AGENT_RADIUS = 0.38;
const COVER_SPACING = 1.6;
const FULL_COVER_H = 1.45;
const LOW_COVER_H = 0.75;
const MAX_EXPANSIONS = 9000;
const SURFACES = [[/container|barrel|tank|metal|iron|plate|corrugated/, 'metal'], [/sandbag|sand|dirt/, 'sand'],
  [/crate|wood|pallet/, 'wood'], [/./, 'concrete']];

/** Impact surface name for a prop key or texture set. */
export function surfaceFor(key) { return SURFACES.find(([rx]) => rx.test(key))[1]; }

// ------------------------------------------------------------------ geometry helpers
/** BoxGeometry whose UVs are in world metres / tile, so one material tiles evenly on any size. */
export function worldBoxGeometry(w, h, d, tile = 2) {
  const g = new THREE.BoxGeometry(w, h, d);
  const uv = g.attributes.uv;
  // face order: +x, -x, +y, -y, +z, -z (4 vertices each); each face spans (u, v) dims below
  const dims = [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]];
  for (let f = 0; f < 6; f++) {
    for (let i = 0; i < 4; i++) {
      const k = f * 4 + i;
      uv.setXY(k, uv.getX(k) * dims[f][0] / tile, uv.getY(k) * dims[f][1] / tile);
    }
  }
  uv.needsUpdate = true;
  return g;
}

// ------------------------------------------------------------------ binary heap (indices by f-score)
class Heap {
  constructor(n) { this.a = new Int32Array(n); this.f = new Float32Array(n); this.n = 0; }
  clear() { this.n = 0; }
  push(i, f) {
    let k = this.n++;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (this.f[p] <= f) break;
      this.a[k] = this.a[p]; this.f[k] = this.f[p]; k = p;
    }
    this.a[k] = i; this.f[k] = f;
  }
  pop() {
    const top = this.a[0];
    const n = --this.n;
    if (n > 0) {
      const i = this.a[n], f = this.f[n];
      let k = 0;
      for (;;) {
        let c = 2 * k + 1;
        if (c >= n) break;
        if (c + 1 < n && this.f[c + 1] < this.f[c]) c++;
        if (this.f[c] >= f) break;
        this.a[k] = this.a[c]; this.f[k] = this.f[c]; k = c;
      }
      this.a[k] = i; this.f[k] = f;
    }
    return top;
  }
}

// ------------------------------------------------------------------ world
let nextId = 1;

export const world = {
  colliders: [],
  bounds: { minX: -40, minZ: -40, maxX: 40, maxZ: 40 },
  groundSurface: 'concrete',
  root: null, staticRoot: null, dynamicRoot: null,
  points: {},            // filled by levels: spawns, patrol routes, objective positions
  cover: [],
  mixers: [],
  _owned: [],            // geometries created here (disposed on reset)
  nav: null,

  /** Start a new level. Call after engine.clearLevel(). */
  reset(bounds = { minX: -40, minZ: -40, maxX: 40, maxZ: 40 }, groundSurface = 'concrete') {
    for (const g of this._owned) g.dispose();
    this._owned = [];
    this.colliders = [];
    this.cover = [];
    this.points = {};
    this.mixers = [];
    this.nav = null;
    this.bounds = { ...bounds };
    this.groundSurface = groundSurface;
    this.root = new THREE.Group(); this.root.name = 'world';
    this.staticRoot = new THREE.Group(); this.staticRoot.name = 'static';
    this.dynamicRoot = new THREE.Group(); this.dynamicRoot.name = 'dynamic';
    this.root.add(this.staticRoot, this.dynamicRoot);
    if (engine.levelRoot) engine.levelRoot.add(this.root);
  },

  // ---------------------------------------------------------------- colliders
  /** min/max: [x,y,z]. opts: {surface, cover (default true), nav (blocks paths, default true), object, tag} */
  addBox(min, max, opts = {}) {
    const c = {
      id: nextId++,
      minX: Math.min(min[0], max[0]), minY: Math.min(min[1], max[1]), minZ: Math.min(min[2], max[2]),
      maxX: Math.max(min[0], max[0]), maxY: Math.max(min[1], max[1]), maxZ: Math.max(min[2], max[2]),
      surface: opts.surface || 'concrete', cover: opts.cover !== false, nav: opts.nav !== false,
      enabled: true, object: opts.object || null, tag: opts.tag || '',
    };
    this.colliders.push(c);
    return c;
  },

  /** Disable a collider (destroyed barrel, opened gate) and free its navigation cells. */
  removeCollider(c) {
    if (!c || !c.enabled) return;
    c.enabled = false;
    for (const cp of this.cover) if (cp.collider === c) cp.dead = true;
    if (this.nav) this._remarkNav(c.minX - AGENT_RADIUS, c.minZ - AGENT_RADIUS, c.maxX + AGENT_RADIUS, c.maxZ + AGENT_RADIUS);
  },

  /**
   * Ray against colliders and the ground plane. origin/dir: {x,y,z} (dir normalised).
   * Returns out ({dist, x, y, z, nx, ny, nz, surface, collider}) or null.
   */
  raycast(origin, dir, maxDist, out = {}, ignoreGround = false) {
    const ox = origin.x, oy = origin.y, oz = origin.z, dx = dir.x, dy = dir.y, dz = dir.z;
    let best = maxDist, hit = null, nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < this.colliders.length; i++) {
      const c = this.colliders[i];
      if (!c.enabled) continue;
      let tmin = -Infinity, tmax = Infinity, axis = -1, sgn = 0;
      // x slab
      if (dx !== 0) {
        const inv = 1 / dx;
        let t1 = (c.minX - ox) * inv, t2 = (c.maxX - ox) * inv, s = -1;
        if (t1 > t2) { const t = t1; t1 = t2; t2 = t; s = 1; }
        if (t1 > tmin) { tmin = t1; axis = 0; sgn = s; }
        if (t2 < tmax) tmax = t2;
      } else if (ox < c.minX || ox > c.maxX) continue;
      // y slab
      if (dy !== 0) {
        const inv = 1 / dy;
        let t1 = (c.minY - oy) * inv, t2 = (c.maxY - oy) * inv, s = -1;
        if (t1 > t2) { const t = t1; t1 = t2; t2 = t; s = 1; }
        if (t1 > tmin) { tmin = t1; axis = 1; sgn = s; }
        if (t2 < tmax) tmax = t2;
      } else if (oy < c.minY || oy > c.maxY) continue;
      // z slab
      if (dz !== 0) {
        const inv = 1 / dz;
        let t1 = (c.minZ - oz) * inv, t2 = (c.maxZ - oz) * inv, s = -1;
        if (t1 > t2) { const t = t1; t1 = t2; t2 = t; s = 1; }
        if (t1 > tmin) { tmin = t1; axis = 2; sgn = s; }
        if (t2 < tmax) tmax = t2;
      } else if (oz < c.minZ || oz > c.maxZ) continue;
      if (tmax < 0 || tmin > tmax) continue;
      const t = tmin < 0 ? 0 : tmin;          // origin inside a box: hit immediately
      if (t >= best) continue;
      best = t; hit = c;
      if (tmin < 0) { nx = -dx; ny = -dy; nz = -dz; } else {
        nx = axis === 0 ? sgn : 0; ny = axis === 1 ? sgn : 0; nz = axis === 2 ? sgn : 0;
      }
    }
    let surface = hit ? hit.surface : null;
    if (!ignoreGround && dy < 0 && oy > 0) {
      const t = -oy / dy;
      if (t < best) { best = t; hit = 'ground'; nx = 0; ny = 1; nz = 0; surface = this.groundSurface; }
    }
    if (!hit) return null;
    out.dist = best;
    out.x = ox + dx * best; out.y = oy + dy * best; out.z = oz + dz * best;
    out.nx = nx; out.ny = ny; out.nz = nz;
    out.surface = surface;
    out.collider = hit === 'ground' ? null : hit;
    return out;
  },

  /** True if a collider (or the ground) blocks the segment a->b. */
  blocked(ax, ay, az, bx, by, bz) {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-6) return false;
    _o.x = ax; _o.y = ay; _o.z = az;
    _d.x = dx / len; _d.y = dy / len; _d.z = dz / len;
    return this.raycast(_o, _d, len - 0.05, _hit) !== null;
  },
  lineOfSight(a, b) { return !this.blocked(a.x, a.y, a.z, b.x, b.y, b.z); },

  /**
   * Move a standing circle (character footprint) by (dx, dz), sliding along walls and staying
   * inside the bounds. Mutates pos. Returns true if anything was touched.
   */
  moveCircle(pos, radius, dx, dz, height = 1.8) {
    // long moves are split so a fast mover can never skip through a thin wall
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dz) / (radius * 0.8)));
    if (steps > 1) {
      let any = false;
      for (let s = 0; s < steps; s++) any = this.moveCircle(pos, radius, dx / steps, dz / steps, height) || any;
      return any;
    }
    pos.x += dx; pos.z += dz;
    let touched = false;
    const y0 = pos.y + 0.25, y1 = pos.y + height;
    for (let iter = 0; iter < 3; iter++) {
      let moved = false;
      for (let i = 0; i < this.colliders.length; i++) {
        const c = this.colliders[i];
        if (!c.enabled || c.maxY < y0 || c.minY > y1) continue;
        if (pos.x + radius < c.minX || pos.x - radius > c.maxX || pos.z + radius < c.minZ || pos.z - radius > c.maxZ) continue;
        const cx = pos.x < c.minX ? c.minX : pos.x > c.maxX ? c.maxX : pos.x;
        const cz = pos.z < c.minZ ? c.minZ : pos.z > c.maxZ ? c.maxZ : pos.z;
        const ex = pos.x - cx, ez = pos.z - cz;
        const d2 = ex * ex + ez * ez;
        if (d2 >= radius * radius) continue;
        touched = moved = true;
        if (d2 > 1e-10) {
          const d = Math.sqrt(d2), push = (radius - d) + 1e-4;
          pos.x += (ex / d) * push; pos.z += (ez / d) * push;
        } else {           // centre inside the box: leave by the shortest side
          const l = pos.x - c.minX, r = c.maxX - pos.x, b = pos.z - c.minZ, f = c.maxZ - pos.z;
          const m = Math.min(l, r, b, f);
          if (m === l) pos.x = c.minX - radius; else if (m === r) pos.x = c.maxX + radius;
          else if (m === b) pos.z = c.minZ - radius; else pos.z = c.maxZ + radius;
        }
      }
      if (!moved) break;
    }
    const B = this.bounds;
    if (pos.x < B.minX + radius) { pos.x = B.minX + radius; touched = true; }
    if (pos.x > B.maxX - radius) { pos.x = B.maxX - radius; touched = true; }
    if (pos.z < B.minZ + radius) { pos.z = B.minZ + radius; touched = true; }
    if (pos.z > B.maxZ - radius) { pos.z = B.maxZ - radius; touched = true; }
    return touched;
  },

  // ---------------------------------------------------------------- navigation
  /** Build the walkability grid + cover points. Call once after all colliders are added. */
  buildNav(cell = NAV_CELL) {
    const B = this.bounds;
    const w = Math.ceil((B.maxX - B.minX) / cell), h = Math.ceil((B.maxZ - B.minZ) / cell);
    const n = w * h;
    this.nav = {
      cell, w, h, minX: B.minX, minZ: B.minZ,
      grid: new Uint8Array(n), g: new Float32Array(n), parent: new Int32Array(n),
      stamp: new Uint32Array(n), closed: new Uint32Array(n), search: 0, heap: new Heap(n),
    };
    this._remarkNav(B.minX, B.minZ, B.maxX, B.maxZ);
    this._buildCover();
    return this.nav;
  },

  _remarkNav(x0, z0, x1, z1) {
    const N = this.nav;
    const B = this.bounds;
    const i0 = Math.max(0, Math.floor((x0 - N.minX) / N.cell)), i1 = Math.min(N.w - 1, Math.floor((x1 - N.minX) / N.cell));
    const j0 = Math.max(0, Math.floor((z0 - N.minZ) / N.cell)), j1 = Math.min(N.h - 1, Math.floor((z1 - N.minZ) / N.cell));
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const x = N.minX + (i + 0.5) * N.cell, z = N.minZ + (j + 0.5) * N.cell;
        let blocked = x < B.minX + AGENT_RADIUS || x > B.maxX - AGENT_RADIUS || z < B.minZ + AGENT_RADIUS || z > B.maxZ - AGENT_RADIUS;
        if (!blocked) {
          for (let k = 0; k < this.colliders.length; k++) {
            const c = this.colliders[k];
            if (!c.enabled || !c.nav || c.maxY < 0.3 || c.minY > 1.7) continue;
            if (x > c.minX - AGENT_RADIUS && x < c.maxX + AGENT_RADIUS && z > c.minZ - AGENT_RADIUS && z < c.maxZ + AGENT_RADIUS) { blocked = true; break; }
          }
        }
        N.grid[j * N.w + i] = blocked ? 1 : 0;
      }
    }
  },

  cellIndex(x, z) {
    const N = this.nav;
    const i = Math.floor((x - N.minX) / N.cell), j = Math.floor((z - N.minZ) / N.cell);
    if (i < 0 || j < 0 || i >= N.w || j >= N.h) return -1;
    return j * N.w + i;
  },
  isWalkable(x, z) {
    if (!this.nav) return true;
    const k = this.cellIndex(x, z);
    return k >= 0 && this.nav.grid[k] === 0;
  },
  /** Straight walk possible from a to b (grid sampled every quarter cell). */
  walkableLine(ax, az, bx, bz) {
    const N = this.nav;
    const len = Math.hypot(bx - ax, bz - az);
    const steps = Math.max(1, Math.ceil(len / (N.cell * 0.25)));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      if (!this.isWalkable(ax + (bx - ax) * t, az + (bz - az) * t)) return false;
    }
    return true;
  },
  /** Closest free cell (Euclidean) to cell k, searching outward ring by ring. */
  _nearestFree(k) {
    const N = this.nav;
    if (k >= 0 && N.grid[k] === 0) return k;
    const ci = k >= 0 ? k % N.w : 0, cj = k >= 0 ? Math.floor(k / N.w) : 0;
    let best = -1, bestD = Infinity, stopAt = 10;
    for (let r = 1; r <= stopAt; r++) {
      for (let dj = -r; dj <= r; dj++) {
        for (let di = -r; di <= r; di++) {
          if (Math.abs(di) !== r && Math.abs(dj) !== r) continue;
          const i = ci + di, j = cj + dj;
          if (i < 0 || j < 0 || i >= N.w || j >= N.h) continue;
          const q = j * N.w + i;
          if (N.grid[q] !== 0) continue;
          const d = di * di + dj * dj;
          if (d < bestD) { bestD = d; best = q; }
        }
      }
      // a ring-r hit can still be beaten by ring r+1 (corners are sqrt(2) farther): check one more ring
      if (best >= 0 && stopAt > r + 1) stopAt = r + 1;
    }
    return best;
  },

  /**
   * A* path from a to b ({x,z}). Writes smoothed waypoints (THREE.Vector3, y=0) into out and
   * returns it, or null if unreachable. The last point is the goal itself when it is walkable.
   */
  findPath(a, b, out = []) {
    const N = this.nav;
    if (!N) { out.length = 0; out.push(new THREE.Vector3(b.x, 0, b.z)); return out; }
    const s = this._nearestFree(this.cellIndex(a.x, a.z));
    const goalCell = this.cellIndex(b.x, b.z);
    const g = this._nearestFree(goalCell);
    if (s < 0 || g < 0) return null;
    out.length = 0;
    const goalExact = goalCell === g;
    if (s === g) { out.push(new THREE.Vector3(b.x, 0, b.z)); return out; }
    const W = N.w;
    const gx = g % W, gz = Math.floor(g / W);
    const H = (k) => { const dx = Math.abs(k % W - gx), dz = Math.abs(Math.floor(k / W) - gz); return (dx + dz) + (Math.SQRT2 - 2) * Math.min(dx, dz); };
    const id = ++N.search;
    N.heap.clear();
    N.stamp[s] = id; N.g[s] = 0; N.parent[s] = -1;
    N.heap.push(s, H(s));
    let found = false, exp = 0;
    while (N.heap.n > 0) {
      const k = N.heap.pop();
      if (N.closed[k] === id) continue;
      N.closed[k] = id;
      if (k === g) { found = true; break; }
      if (++exp > MAX_EXPANSIONS) break;
      const ki = k % W, kj = (k - ki) / W;
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          if (!di && !dj) continue;
          const i = ki + di, j = kj + dj;
          if (i < 0 || j < 0 || i >= W || j >= N.h) continue;
          const q = j * W + i;
          if (N.grid[q] || N.closed[q] === id) continue;
          if (di && dj && (N.grid[kj * W + i] || N.grid[j * W + ki])) continue;   // no corner cutting
          const cost = N.g[k] + (di && dj ? Math.SQRT2 : 1);
          if (N.stamp[q] === id && cost >= N.g[q]) continue;
          N.stamp[q] = id; N.g[q] = cost; N.parent[q] = k;
          N.heap.push(q, cost + H(q));
        }
      }
    }
    if (!found) return null;
    // cells -> points (goal first), then string-pull
    const raw = [];
    for (let k = g; k !== -1; k = N.parent[k]) raw.push(k);
    raw.reverse();
    const px = (k) => N.minX + ((k % W) + 0.5) * N.cell, pz = (k) => N.minZ + (Math.floor(k / W) + 0.5) * N.cell;
    let cx = a.x, cz = a.z, i = 0;
    while (i < raw.length - 1) {
      let j = raw.length - 1;
      while (j > i + 1 && !this.walkableLine(cx, cz, px(raw[j]), pz(raw[j]))) j--;
      cx = px(raw[j]); cz = pz(raw[j]);
      out.push(new THREE.Vector3(cx, 0, cz));
      i = j;
    }
    if (goalExact) {
      const last = out[out.length - 1];
      if (last && this.walkableLine(last.x, last.z, b.x, b.z)) { last.x = b.x; last.z = b.z; }
      else out.push(new THREE.Vector3(b.x, 0, b.z));
    }
    if (out.length >= 2) { // drop a first point that the second is directly reachable past
      if (this.walkableLine(a.x, a.z, out[1].x, out[1].z)) out.shift();
    }
    return out;
  },

  /** Random walkable point within r of center (Vector3) or null. */
  randomNavPoint(center, r, rng = Math.random) {
    for (let k = 0; k < 40; k++) {
      const ang = rng() * Math.PI * 2, d = Math.sqrt(rng()) * r;
      const x = center.x + Math.cos(ang) * d, z = center.z + Math.sin(ang) * d;
      if (this.isWalkable(x, z)) return new THREE.Vector3(x, 0, z);
    }
    return null;
  },

  // ---------------------------------------------------------------- cover
  _buildCover() {
    this.cover = [];
    const off = AGENT_RADIUS + 0.22;
    for (const c of this.colliders) {
      if (!c.enabled || !c.cover || c.minY > 0.3) continue;
      const h = c.maxY;
      if (h < LOW_COVER_H) continue;
      const faces = [
        { nx: 1, nz: 0, x: c.maxX + off, z0: c.minZ, z1: c.maxZ },
        { nx: -1, nz: 0, x: c.minX - off, z0: c.minZ, z1: c.maxZ },
        { nx: 0, nz: 1, z: c.maxZ + off, x0: c.minX, x1: c.maxX },
        { nx: 0, nz: -1, z: c.minZ - off, x0: c.minX, x1: c.maxX },
      ];
      for (const f of faces) {
        const along = f.nx ? [f.z0, f.z1] : [f.x0, f.x1];
        const len = along[1] - along[0];
        const n = Math.max(1, Math.floor(len / COVER_SPACING));
        for (let k = 0; k < n; k++) {
          const t = along[0] + len * (k + 0.5) / n;
          const x = f.nx ? f.x : t, z = f.nx ? t : f.z;
          if (!this.isWalkable(x, z)) continue;
          this.cover.push({ x, z, nx: f.nx, nz: f.nz, height: h, full: h >= FULL_COVER_H, collider: c,
            edge: k === 0 || k === n - 1, reservedBy: null, dead: false });
        }
      }
    }
  },

  /**
   * Best cover from `threat` near `from`. opts: {maxDist=14, minThreat=5, maxThreat=40, agent, preferFull=true}
   * Returns a cover point object (call reserveCover) or null.
   */
  findCover(from, threat, opts = {}) {
    const maxDist = opts.maxDist ?? 14, minT = opts.minThreat ?? 5, maxT = opts.maxThreat ?? 40;
    const eyeY = (threat.y || 0) + 1.55;
    let best = null, bestScore = Infinity;
    for (const cp of this.cover) {
      if (cp.dead || (cp.reservedBy && cp.reservedBy !== opts.agent)) continue;
      const d = Math.hypot(cp.x - from.x, cp.z - from.z);
      if (d > maxDist) continue;
      const tx = threat.x - cp.x, tz = threat.z - cp.z;
      const dt = Math.hypot(tx, tz);
      if (dt < minT || dt > maxT) continue;
      if ((cp.nx * tx + cp.nz * tz) / dt > -0.25) continue;          // box must be between us and the threat
      const chest = cp.full ? 1.35 : Math.min(0.7, cp.height - 0.1);
      if (!this.blocked(threat.x, eyeY, threat.z, cp.x, chest, cp.z)) continue;
      const score = d + (cp.full || opts.preferFull === false ? 0 : 4) + (dt > 28 ? (dt - 28) * 0.4 : 0);
      if (score < bestScore) { bestScore = score; best = cp; }
    }
    return best;
  },
  reserveCover(cp, agent) { if (cp) cp.reservedBy = agent; },
  releaseCover(agent) { for (const cp of this.cover) if (cp.reservedBy === agent) cp.reservedBy = null; },

  // ---------------------------------------------------------------- builders
  /** Ground plane over the bounds (or `rect` [minX, minZ, maxX, maxZ]) using a texture set; tile = metres per texture repeat. */
  addGround(surfaceSet, { tile = 4, rect = null, y = 0, color } = {}) {
    const B = this.bounds;
    const [x0, z0, x1, z1] = rect || [B.minX - 30, B.minZ - 30, B.maxX + 30, B.maxZ + 30];
    const w = x1 - x0, d = z1 - z0;
    const geo = new THREE.PlaneGeometry(w, d, 1, 1);
    geo.rotateX(-Math.PI / 2);
    const uv = geo.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * w / tile, uv.getY(i) * d / tile);
    this._owned.push(geo);
    const mesh = new THREE.Mesh(geo, assets.surface(surfaceSet, { color }));
    mesh.position.set((x0 + x1) / 2, y, (z0 + z1) / 2);
    mesh.receiveShadow = true;
    mesh.name = 'ground';
    this.staticRoot.add(mesh);
    return mesh;
  },

  /** Textured box wall/block with a collider. min/max [x,y,z]. opts: {surface (impact), tile, color, cover, collide} */
  addWall(min, max, surfaceSet, opts = {}) {
    const w = max[0] - min[0], h = max[1] - min[1], d = max[2] - min[2];
    const geo = worldBoxGeometry(w, h, d, opts.tile || 2);
    this._owned.push(geo);
    const mesh = new THREE.Mesh(geo, assets.surface(surfaceSet, { color: opts.color }));
    mesh.position.set((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.staticRoot.add(mesh);
    const c = opts.collide === false ? null : this.addBox(min, max, { surface: opts.surface || surfaceFor(surfaceSet), cover: opts.cover, object: mesh });
    return { mesh, collider: c };
  },

  /** Perimeter walls (visible) or invisible limits around the bounds. */
  addBorder({ height = 3, thickness = 0.6, surfaceSet = 'concrete_block_wall', visible = true } = {}) {
    const B = this.bounds, t = thickness;
    const sides = [
      [[B.minX - t, 0, B.minZ - t], [B.maxX + t, height, B.minZ]], [[B.minX - t, 0, B.maxZ], [B.maxX + t, height, B.maxZ + t]],
      [[B.minX - t, 0, B.minZ], [B.minX, height, B.maxZ]], [[B.maxX, 0, B.minZ], [B.maxX + t, height, B.maxZ]],
    ];
    for (const [a, b] of sides) {
      if (visible) this.addWall(a, b, surfaceSet, { cover: false });
      else this.addBox(a, b, { cover: false });
    }
  },

  /**
   * Place a model. pos [x,y,z], rotY radians (multiples of PI/2 keep colliders tight).
   * opts: {fitLength | fitHeight | fitWidth | scale, dynamic, collide=true, surface, colliders:[[min,max],...] (local, after fit), cover}
   * Returns {object, colliders} or null if the model is not loaded.
   */
  addProp(key, pos, rotY = 0, opts = {}) {
    const m = assets.model(key);
    if (!m) { console.warn(`[world] prop ${key} not loaded`); return null; }
    const obj = m.scene;
    if (opts.scale || opts.fitLength || opts.fitHeight || opts.fitWidth) {
      const { size } = assets.measure(obj);
      let s = opts.scale || 1;
      if (opts.fitHeight) s = opts.fitHeight / Math.max(1e-6, size.y);
      else if (opts.fitLength) s = opts.fitLength / Math.max(1e-6, Math.max(size.x, size.z));
      else if (opts.fitWidth) s = opts.fitWidth / Math.max(1e-6, Math.min(size.x, size.z));
      obj.scale.multiplyScalar(s);
    }
    const g = assets.grounded(obj);
    g.name = 'prop:' + key;
    g.position.set(pos[0], pos[1] || 0, pos[2]);
    g.rotation.y = rotY;
    (opts.dynamic ? this.dynamicRoot : this.staticRoot).add(g);
    g.updateMatrixWorld(true);
    const colliders = [];
    if (opts.collide !== false) {
      const surface = opts.surface || surfaceFor(key);
      if (opts.colliders) {
        const cs = Math.cos(rotY), sn = Math.sin(rotY);
        for (const [a, b] of opts.colliders) {
          const xs = [], zs = [];
          for (const [lx, lz] of [[a[0], a[2]], [b[0], a[2]], [a[0], b[2]], [b[0], b[2]]]) {
            xs.push(g.position.x + lx * cs + lz * sn); zs.push(g.position.z - lx * sn + lz * cs);
          }
          colliders.push(this.addBox([Math.min(...xs), g.position.y + a[1], Math.min(...zs)], [Math.max(...xs), g.position.y + b[1], Math.max(...zs)],
            { surface, cover: opts.cover, object: g }));
        }
      } else {
        const bb = assets.measure(g).box;
        const sh = 0.03;
        colliders.push(this.addBox([bb.min.x + sh, bb.min.y, bb.min.z + sh], [bb.max.x - sh, bb.max.y - sh, bb.max.z - sh],
          { surface, cover: opts.cover, object: g }));
      }
    }
    if (opts.dynamic && m.animations && m.animations.length && opts.animate) {
      const mixer = new THREE.AnimationMixer(g);
      const clip = typeof opts.animate === 'string' ? m.animations.find((c) => c.name.includes(opts.animate)) || m.animations[0] : m.animations[0];
      mixer.clipAction(clip).play();
      this.mixers.push(mixer);
    }
    return { object: g, colliders };
  },

  /**
   * Merge every static mesh into one mesh per material + vertex layout (draw calls: ~one per material).
   * Call once after building the level and before buildNav (colliders are unaffected).
   */
  bakeStatic() {
    const groups = new Map();
    const remove = [];
    this.staticRoot.updateMatrixWorld(true);
    this.staticRoot.traverse((o) => {
      if (!o.isMesh || o.isSkinnedMesh || o.isInstancedMesh || Array.isArray(o.material) || o.userData.noBake) return;
      if (o.geometry.morphAttributes && Object.keys(o.geometry.morphAttributes).length) return;
      const m = o.material;
      let geo = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
      geo.applyMatrix4(o.matrixWorld);
      const keep = ['position', 'normal', 'uv'];
      if (m.vertexColors) keep.push('color');
      for (const name of Object.keys(geo.attributes)) if (!keep.includes(name)) geo.deleteAttribute(name);
      if (!geo.attributes.normal) geo.computeVertexNormals();
      const sig = Object.keys(geo.attributes).sort().join(',');
      const key = `${m.uuid}|${sig}|${o.castShadow ? 1 : 0}`;
      if (!groups.has(key)) groups.set(key, { material: m, geos: [], cast: o.castShadow });
      groups.get(key).geos.push(geo);
      remove.push(o);
    });
    for (const o of remove) o.removeFromParent();
    // drop now-empty groups left from props
    const empty = [];
    this.staticRoot.traverse((o) => { if (o !== this.staticRoot && o.isGroup && !o.children.length) empty.push(o); });
    for (const o of empty) o.removeFromParent();
    let meshes = 0;
    for (const { material, geos, cast } of groups.values()) {
      const merged = mergeGeometries(geos, false);
      for (const g of geos) g.dispose();
      if (!merged) continue;
      merged.computeBoundingSphere();
      this._owned.push(merged);
      const mesh = new THREE.Mesh(merged, material);
      mesh.castShadow = cast;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.name = 'baked';
      this.staticRoot.add(mesh);
      meshes++;
    }
    return { merged: remove.length, meshes };
  },

  update(dt) { for (const m of this.mixers) m.update(dt); },

  /** Named points written by levels. Helpers for common lookups. */
  spawns(team) { return this.points['spawn_' + team] || []; },
  route(name) { return (this.points.routes && this.points.routes[name]) || []; },
};

const _o = { x: 0, y: 0, z: 0 };
const _d = { x: 0, y: 0, z: 1 };
const _hit = {};
