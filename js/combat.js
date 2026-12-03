// combat.js - who can be hit, how hits are found, how damage, kills, assists and explosions work.
//
// An actor is any object with this shape (Player / Agent in Part 5, barrels here):
//   { id, team ('onyx'|'viper'|'neutral'), kind ('soldier'|'object'), alive, health, maxHealth, isPlayer,
//     pos (Vector3 at the feet), radius, height, hasHead,
//     headPos(out) -> out, chestPos(out) -> out,
//     onDamaged?(info, amount), onKilled?(info), damageScale? }
// Hit volumes: a head sphere (r 0.16 m around headPos) and a body capsule from the shins to the neck.

import * as THREE from 'three';
import { TUNING } from './config.js';
import { events } from './util.js';
import { world } from './world.js';
import { fx } from './fx.js';
import { audio } from './audio.js';
import { engine } from './engine.js';

export const HEAD_RADIUS = 0.16;
const LEG_HEIGHT = 0.85;

const _h = new THREE.Vector3();
const _c = new THREE.Vector3();
const _cam = new THREE.Vector3();
let nextActorId = 1;
const now = () => performance.now() / 1000;

// ------------------------------------------------------------------ intersection (scalars, no allocation)
/** Ray (o, d normalised) vs sphere. Returns distance or -1. */
export function raySphere(ox, oy, oz, dx, dy, dz, cx, cy, cz, r) {
  const mx = ox - cx, my = oy - cy, mz = oz - cz;
  const b = mx * dx + my * dy + mz * dz;
  const c = mx * mx + my * my + mz * mz - r * r;
  if (c > 0 && b > 0) return -1;
  const disc = b * b - c;
  if (disc < 0) return -1;
  const t = -b - Math.sqrt(disc);
  return t < 0 ? -1 : t;          // origin inside: ignore (shooter's own volume)
}

/** Ray vs capsule segment p->q radius r (Inigo Quilez). Returns distance or -1. */
export function rayCapsule(ox, oy, oz, dx, dy, dz, px, py, pz, qx, qy, qz, r) {
  const bax = qx - px, bay = qy - py, baz = qz - pz;
  const oax = ox - px, oay = oy - py, oaz = oz - pz;
  const baba = bax * bax + bay * bay + baz * baz;
  const bard = bax * dx + bay * dy + baz * dz;
  const baoa = bax * oax + bay * oay + baz * oaz;
  const rdoa = dx * oax + dy * oay + dz * oaz;
  const oaoa = oax * oax + oay * oay + oaz * oaz;
  const a = baba - bard * bard;
  let b = baba * rdoa - baoa * bard;
  let c = baba * oaoa - baoa * baoa - r * r * baba;
  let h = b * b - a * c;
  if (h >= 0 && a > 1e-9) {
    const t = (-b - Math.sqrt(h)) / a;
    const y = baoa + t * bard;
    if (y > 0 && y < baba) return t >= 0 ? t : -1;
    // caps
    const ocx = y <= 0 ? oax : ox - qx, ocy = y <= 0 ? oay : oy - qy, ocz = y <= 0 ? oaz : oz - qz;
    b = dx * ocx + dy * ocy + dz * ocz;
    c = ocx * ocx + ocy * ocy + ocz * ocz - r * r;
    h = b * b - c;
    if (h > 0) { const t2 = -b - Math.sqrt(h); return t2 >= 0 ? t2 : -1; }
    return -1;
  }
  if (a <= 1e-9) { // ray parallel to the axis: treat as sphere at the nearer end
    const t1 = raySphere(ox, oy, oz, dx, dy, dz, px, py, pz, r), t2 = raySphere(ox, oy, oz, dx, dy, dz, qx, qy, qz, r);
    if (t1 < 0) return t2; if (t2 < 0) return t1; return Math.min(t1, t2);
  }
  return -1;
}

// ------------------------------------------------------------------ combat
export const combat = {
  actors: [],
  _pending: [],     // delayed explosions (chain reactions)
  _time: 0,

  reset() { this.actors.length = 0; this._pending.length = 0; },

  /** Register an actor (fills defaults). Returns it. */
  register(a) {
    if (!a.id) a.id = nextActorId++;
    if (a.kind === undefined) a.kind = 'soldier';
    if (a.hasHead === undefined) a.hasHead = a.kind === 'soldier';
    if (a.radius === undefined) a.radius = 0.32;
    if (a.height === undefined) a.height = 1.8;
    if (!a.lastHitBy) a.lastHitBy = new Map();
    if (!this.actors.includes(a)) this.actors.push(a);
    return a;
  },
  unregister(a) { const i = this.actors.indexOf(a); if (i >= 0) this.actors.splice(i, 1); },

  /**
   * Nearest actor hit by a ray. ignore: actor (shooter) to skip. out receives
   * {actor, dist, x, y, z, part: 'head'|'body'|'legs'}. Returns out or null.
   */
  raycastActors(origin, dir, maxDist, ignore, out = {}) {
    let best = maxDist, hitA = null, part = 'body';
    const ox = origin.x, oy = origin.y, oz = origin.z, dx = dir.x, dy = dir.y, dz = dir.z;
    for (let i = 0; i < this.actors.length; i++) {
      const a = this.actors[i];
      if (!a.alive || a === ignore) continue;
      // cheap reject: distance from the actor's axis to the ray line
      const px = a.pos.x - ox, pz = a.pos.z - oz;
      const along = px * dx + (a.pos.y + 1 - oy) * dy + pz * dz;
      if (along < -1 || along > best + 1) continue;
      let tHead = -1;
      if (a.hasHead) {
        a.headPos(_h);
        tHead = raySphere(ox, oy, oz, dx, dy, dz, _h.x, _h.y, _h.z, HEAD_RADIUS);
      }
      a.chestPos(_c);
      const topY = a.hasHead ? _h.y - HEAD_RADIUS - 0.05 : a.pos.y + a.height - a.radius;
      const r = a.kind === 'soldier' ? a.radius * 0.82 : a.radius;
      const tBody = rayCapsule(ox, oy, oz, dx, dy, dz, a.pos.x, a.pos.y + r * 0.6, a.pos.z, _c.x, topY, _c.z, r);
      let t = -1, p = 'body';
      if (tHead >= 0 && (tBody < 0 || tHead <= tBody + 0.05)) { t = tHead; p = 'head'; } else if (tBody >= 0) { t = tBody; p = 'body'; }
      if (t < 0 || t >= best) continue;
      if (p === 'body' && a.kind === 'soldier' && oy + dy * t < a.pos.y + LEG_HEIGHT) p = 'legs';
      best = t; hitA = a; part = p;
    }
    if (!hitA) return null;
    out.actor = hitA; out.dist = best; out.part = part;
    out.x = ox + dx * best; out.y = oy + dy * best; out.z = oz + dz * best;
    return out;
  },

  /** Damage multiplier for a hit zone. */
  partMultiplier(part) {
    return part === 'head' ? TUNING.combat.headMul : part === 'legs' ? TUNING.combat.limbMul : 1;
  },

  /**
   * Apply damage. info: {source (actor), part, weapon, explosive, x, y, z}.
   * Returns damage dealt. Emits player:damaged, hit:confirmed, actor:killed.
   */
  damage(target, amount, info = {}) {
    if (!target || !target.alive || !(amount > 0)) return 0;
    const src = info.source || null;
    const teamHit = src && src !== target && src.team === target.team && target.team !== 'neutral';
    if (teamHit && !TUNING.combat.friendlyFire) return 0;
    if (target.damageScale) amount *= target.damageScale;
    // armoured hostiles: plates soak body / limb hits; headshots and explosives go through
    const armored = !!(target.armor && !info.explosive && info.part !== 'head');
    if (armored) amount *= target.armor;
    const dealt = Math.min(target.health, amount);
    target.health -= dealt;
    const t = now();
    if (src && src !== target) target.lastHitBy.set(src, t);
    if (target.onDamaged) target.onDamaged(info, dealt);
    if (target.isPlayer) {
      events.emit('player:damaged', { amount: dealt, from: src ? src.pos : null, source: src, explosive: !!info.explosive });
    }
    const killed = target.health <= 0.001;
    if (src && src.isPlayer && src !== target && target.kind === 'soldier') {
      events.emit('hit:confirmed', { headshot: info.part === 'head', kill: killed, target, armor: armored });
    }
    if (killed) {
      target.health = 0;
      target.alive = false;
      const assists = [];
      for (const [a, at] of target.lastHitBy) {
        if (a !== src && a.alive !== undefined && t - at <= TUNING.combat.assistWindow && a.team !== target.team) assists.push(a);
      }
      if (target.onKilled) target.onKilled(info);
      events.emit('actor:killed', {
        victim: target, killer: src, headshot: info.part === 'head', weapon: info.weapon || null,
        explosive: !!info.explosive, assists,
      });
    }
    return dealt;
  },

  /**
   * Explosion: visuals, sound, camera shake, AI noise and falloff damage (reduced through cover).
   * opts: {delay (s), ignore (actor), weapon, shake=true}
   */
  explode(pos, radius, damage, source = null, opts = {}) {
    if (opts.delay) { this._pending.push({ at: this._time + opts.delay, pos: pos.clone(), radius, damage, source, opts: { ...opts, delay: 0 } }); return; }
    fx.explosion(pos, radius);
    audio.play3D('explosion', pos, { range: 220, ref: 12, rolloff: 0.8 });
    if (opts.shake !== false && engine.camera) {
      engine.camera.getWorldPosition(_cam);
      const d = _cam.distanceTo(pos);
      engine.shake(Math.max(0, Math.min(0.9, 1.1 - d / (radius * 4.5))));
    }
    this.noise(pos, 75, source);
    for (const a of this.actors.slice()) {
      if (!a.alive || a === opts.ignore) continue;
      a.chestPos(_c);
      const d = _c.distanceTo(pos);
      if (d > radius + a.radius) continue;
      let f = 1 - Math.max(0, d - a.radius) / radius;
      f = 0.15 + 0.85 * Math.max(0, f);
      if (world.blocked(pos.x, pos.y + 0.35, pos.z, _c.x, _c.y, _c.z)) f *= 0.3;
      if (a === source) f *= 0.6;
      this.damage(a, damage * f, { source, part: 'body', weapon: opts.weapon || 'explosive', explosive: true, x: _c.x, y: _c.y, z: _c.z });
    }
  },

  /**
   * Make a placed prop explode when shot (explosive barrel). object: Object3D in the scene,
   * collider: its world collider. Returns the actor.
   */
  addExplosive(object, collider, opts = {}) {
    const center = new THREE.Vector3();
    new THREE.Box3().setFromObject(object).getCenter(center);
    const base = new THREE.Vector3(center.x, collider ? collider.minY : 0, center.z);
    const h = collider ? collider.maxY - collider.minY : 1.0;
    const r = collider ? Math.max(0.2, Math.min(collider.maxX - collider.minX, collider.maxZ - collider.minZ) / 2) : 0.35;
    const self = this;
    const actor = this.register({
      kind: 'object', team: 'neutral', alive: true, health: opts.health ?? 25, maxHealth: opts.health ?? 25,
      isPlayer: false, hasHead: false, pos: base, radius: r, height: h, object, collider,
      headPos(out) { return out.set(base.x, base.y + h + 10, base.z); },
      chestPos(out) { return out.set(base.x, base.y + h * 0.5, base.z); },
      onKilled(info) {
        object.visible = false;
        world.removeCollider(collider);
        self.unregister(actor);
        self.explode(new THREE.Vector3(base.x, base.y + h * 0.4, base.z), TUNING.combat.barrelRadius, TUNING.combat.barrelDamage,
          info.source || null, { delay: info.explosive ? 0.18 : 0.02, weapon: 'barrel' });
      },
    });
    return actor;
  },

  /** AI hearing: anything that makes noise (shots, explosions, footsteps). */
  noise(pos, radius, source = null) {
    events.emit('world:noise', { x: pos.x, y: pos.y, z: pos.z, radius, source, team: source ? source.team : null });
  },

  enemiesOf(team) { return this.actors.filter((a) => a.alive && a.kind === 'soldier' && a.team !== team && a.team !== 'neutral'); },
  alliesOf(team) { return this.actors.filter((a) => a.alive && a.kind === 'soldier' && a.team === team); },
  countAlive(team) { let n = 0; for (const a of this.actors) if (a.alive && a.kind === 'soldier' && a.team === team) n++; return n; },

  /** Closest living enemy of `team` within maxDist; with eye (Vector3) only those in line of sight. */
  nearestEnemy(pos, team, maxDist = 80, eye = null) {
    let best = null, bd = maxDist;
    for (const a of this.actors) {
      if (!a.alive || a.kind !== 'soldier' || a.team === team || a.team === 'neutral') continue;
      const d = Math.hypot(a.pos.x - pos.x, a.pos.z - pos.z);
      if (d >= bd) continue;
      if (eye) { a.chestPos(_c); if (world.blocked(eye.x, eye.y, eye.z, _c.x, _c.y, _c.z)) continue; }
      best = a; bd = d;
    }
    return best;
  },

  /** Advance delayed explosions. Call once per frame. */
  update(dt) {
    this._time += dt;
    if (!this._pending.length) return;
    for (let i = this._pending.length - 1; i >= 0; i--) {
      const p = this._pending[i];
      if (p.at <= this._time) { this._pending.splice(i, 1); this.explode(p.pos, p.radius, p.damage, p.source, p.opts); }
    }
  },
};
