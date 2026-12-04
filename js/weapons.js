// weapons.js - weapon catalogue, upgrades, per-weapon state (ammo, fire rate, spread bloom,
// reload), the shot itself (hitscan with spread, pellets, damage falloff, hit zones, muzzle
// obstruction, tracers, bullet whiz, AI noise) and hand grenades (bouncing physics, fuse).
// Names are fictional (no real-world trademarks); `model` is the asset key in the manifest.

import * as THREE from 'three';
import { TUNING } from './config.js';
import { combat } from './combat.js';
import { world } from './world.js';
import { fx } from './fx.js';
import { audio } from './audio.js';
import { engine } from './engine.js';

export const CLASSES = {
  pistol: { label: 'Pistol', slot: 'secondary', icon: 'i-w-pistol' },
  smg: { label: 'SMG', slot: 'primary', icon: 'i-w-smg' },
  ar: { label: 'Assault rifle', slot: 'primary', icon: 'i-w-ar' },
  rifle: { label: 'Battle rifle', slot: 'primary', icon: 'i-w-ar' },
  shotgun: { label: 'Shotgun', slot: 'primary', icon: 'i-w-shotgun' },
  sniper: { label: 'Sniper rifle', slot: 'primary', icon: 'i-w-sniper' },
  launcher: { label: 'Launcher', slot: 'power', icon: 'i-w-shotgun' },       // map pickup only (never in the Armory)
};
/** Weapons the Armory sells (not hostile-only or map pickups). */
export const inArmory = (w) => !!w && !w.enemyOnly && !w.pickupOnly;

/*
 * dmg: per bullet (per pellet for shotguns) to the body. rpm: rounds per minute. auto: hold to fire.
 * spread: cone half-angles in radians {hip, aim, move (extra at full speed), bloom (per shot), max, recover (/s)}.
 * recoil: camera kick {up, side (random +-), recover (rad/s back to the aim point), visual (weapon kick)}.
 * range: [full damage until, minimum damage from], minMul: damage multiplier at long range.
 * unlock: campaign operation that must be cleared first (0 = available). price in coins.
 */
const W = (o) => ({ auto: false, pellets: 1, headMul: null, scope: false, adsFov: 44, moveMul: 1, noise: 55, tracer: 0.5, casing: true, ...o });
export const WEAPONS = {
  pistol_q: W({ name: 'P9 Sidearm', cls: 'pistol', model: 'pistol_q', tier: 1, price: 0, unlock: 0, dmg: 25, rpm: 400, mag: 12, reserve: 72, reload: 1.35,
    spread: { hip: 0.02, aim: 0.006, move: 0.012, bloom: 0.012, max: 0.05, recover: 0.09 }, recoil: { up: 0.022, side: 0.008, recover: 0.5, visual: 0.6 },
    range: [22, 45], minMul: 0.6, moveMul: 1.06, adsFov: 50, noise: 45 }),
  pistol_west: W({ name: 'K45 Tactical', cls: 'pistol', model: 'pistol_west', tier: 2, price: 900, unlock: 3, dmg: 36, rpm: 300, mag: 8, reserve: 56, reload: 1.55,
    spread: { hip: 0.022, aim: 0.005, move: 0.012, bloom: 0.018, max: 0.06, recover: 0.08 }, recoil: { up: 0.038, side: 0.012, recover: 0.45, visual: 0.85 },
    range: [24, 48], minMul: 0.6, moveMul: 1.05, adsFov: 48, noise: 50 }),
  smg_q1: W({ name: 'Striker 9', cls: 'smg', model: 'smg_q1', tier: 1, price: 1200, unlock: 2, auto: true, dmg: 17, rpm: 860, mag: 30, reserve: 150, reload: 1.85,
    spread: { hip: 0.03, aim: 0.012, move: 0.008, bloom: 0.0035, max: 0.06, recover: 0.12 }, recoil: { up: 0.011, side: 0.01, recover: 0.6, visual: 0.35 },
    range: [14, 32], minMul: 0.5, moveMul: 1.03, adsFov: 50 }),
  smg_q2: W({ name: 'Vespa SMG', cls: 'smg', model: 'smg_q2', tier: 2, price: 2200, unlock: 5, auto: true, dmg: 19, rpm: 800, mag: 32, reserve: 160, reload: 1.8,
    spread: { hip: 0.028, aim: 0.011, move: 0.008, bloom: 0.0032, max: 0.055, recover: 0.12 }, recoil: { up: 0.011, side: 0.009, recover: 0.6, visual: 0.35 },
    range: [15, 34], minMul: 0.5, moveMul: 1.03, adsFov: 50 }),
  smg_west: W({ name: 'Mk7 Compact', cls: 'smg', model: 'smg_west', tier: 3, price: 3400, unlock: 8, auto: true, dmg: 22, rpm: 720, mag: 30, reserve: 150, reload: 1.75,
    spread: { hip: 0.026, aim: 0.009, move: 0.007, bloom: 0.003, max: 0.05, recover: 0.13 }, recoil: { up: 0.012, side: 0.008, recover: 0.65, visual: 0.4 },
    range: [16, 36], minMul: 0.55, moveMul: 1.02, adsFov: 48 }),
  ar_q1: W({ name: 'ONX-4 Carbine', cls: 'ar', model: 'ar_q1', tier: 1, price: 0, unlock: 0, auto: true, dmg: 26, rpm: 640, mag: 30, reserve: 120, reload: 2.15,
    spread: { hip: 0.026, aim: 0.006, move: 0.012, bloom: 0.0045, max: 0.055, recover: 0.11 }, recoil: { up: 0.015, side: 0.008, recover: 0.55, visual: 0.5 },
    range: [35, 80], minMul: 0.65, moveMul: 0.96, adsFov: 42, noise: 60 }),
  ar_q2: W({ name: 'Kord AR-12', cls: 'ar', model: 'ar_q2', tier: 2, price: 1600, unlock: 2, auto: true, dmg: 28, rpm: 620, mag: 30, reserve: 120, reload: 2.1,
    spread: { hip: 0.025, aim: 0.0055, move: 0.012, bloom: 0.0045, max: 0.055, recover: 0.11 }, recoil: { up: 0.016, side: 0.008, recover: 0.55, visual: 0.52 },
    range: [38, 85], minMul: 0.65, moveMul: 0.96, adsFov: 42, noise: 60 }),
  ar_q3: W({ name: 'Vanguard 556', cls: 'ar', model: 'ar_q3', tier: 3, price: 2600, unlock: 4, auto: true, dmg: 29, rpm: 680, mag: 30, reserve: 120, reload: 2.05,
    spread: { hip: 0.024, aim: 0.005, move: 0.011, bloom: 0.0042, max: 0.05, recover: 0.12 }, recoil: { up: 0.016, side: 0.007, recover: 0.6, visual: 0.52 },
    range: [40, 90], minMul: 0.68, moveMul: 0.96, adsFov: 40, noise: 60 }),
  ar_east: W({ name: 'Taiga 74', cls: 'ar', model: 'ar_east', tier: 3, price: 3200, unlock: 6, auto: true, dmg: 33, rpm: 590, mag: 30, reserve: 120, reload: 2.3,
    spread: { hip: 0.028, aim: 0.0065, move: 0.013, bloom: 0.0055, max: 0.06, recover: 0.1 }, recoil: { up: 0.021, side: 0.011, recover: 0.5, visual: 0.62 },
    range: [38, 85], minMul: 0.68, moveMul: 0.95, adsFov: 42, noise: 62 }),
  ar_west: W({ name: 'Sentinel R7', cls: 'ar', model: 'ar_west', tier: 4, price: 4200, unlock: 7, auto: true, dmg: 31, rpm: 720, mag: 30, reserve: 120, reload: 2.0,
    spread: { hip: 0.023, aim: 0.0045, move: 0.011, bloom: 0.004, max: 0.05, recover: 0.13 }, recoil: { up: 0.015, side: 0.007, recover: 0.62, visual: 0.5 },
    range: [42, 95], minMul: 0.7, moveMul: 0.96, adsFov: 40, noise: 60 }),
  akm: W({ name: 'Volk-M', cls: 'ar', model: 'akm', tier: 4, price: 5200, unlock: 9, auto: true, dmg: 37, rpm: 600, mag: 30, reserve: 120, reload: 2.25,
    spread: { hip: 0.027, aim: 0.0055, move: 0.013, bloom: 0.005, max: 0.058, recover: 0.11 }, recoil: { up: 0.023, side: 0.012, recover: 0.52, visual: 0.66 },
    range: [40, 90], minMul: 0.7, moveMul: 0.95, adsFov: 42, noise: 64 }),
  rifle_west: W({ name: 'Warden DMR', cls: 'rifle', model: 'rifle_west', tier: 3, price: 3600, unlock: 5, dmg: 54, rpm: 340, mag: 15, reserve: 60, reload: 2.4,
    spread: { hip: 0.032, aim: 0.0022, move: 0.02, bloom: 0.012, max: 0.06, recover: 0.09 }, recoil: { up: 0.04, side: 0.01, recover: 0.45, visual: 0.9 },
    range: [60, 130], minMul: 0.8, moveMul: 0.93, adsFov: 30, noise: 70 }),
  shotgun_q: W({ name: 'Breacher 12', cls: 'shotgun', model: 'shotgun_q', tier: 1, price: 1800, unlock: 3, pellets: 8, dmg: 15, rpm: 130, mag: 6, reserve: 36, reload: 2.6,
    spread: { hip: 0.075, aim: 0.055, move: 0.01, bloom: 0, max: 0.075, recover: 1 }, recoil: { up: 0.06, side: 0.015, recover: 0.5, visual: 1.2 },
    range: [7, 22], minMul: 0.25, moveMul: 1.0, adsFov: 52, noise: 65, tracer: 0.25 }),
  shotgun_pump: W({ name: 'Ravager Pump', cls: 'shotgun', model: 'shotgun_pump', tier: 2, price: 3000, unlock: 6, pellets: 9, dmg: 16, rpm: 95, mag: 7, reserve: 35, reload: 2.8,
    spread: { hip: 0.068, aim: 0.05, move: 0.01, bloom: 0, max: 0.068, recover: 1 }, recoil: { up: 0.07, side: 0.016, recover: 0.45, visual: 1.35 },
    range: [9, 25], minMul: 0.25, moveMul: 0.98, adsFov: 52, noise: 65, tracer: 0.25 }),
  sniper_q: W({ name: 'Longbow R1', cls: 'sniper', model: 'sniper_q', tier: 1, price: 4500, unlock: 7, dmg: 96, headMul: 2.6, rpm: 46, mag: 5, reserve: 25, reload: 3.0,
    spread: { hip: 0.06, aim: 0.0006, move: 0.04, bloom: 0, max: 0.06, recover: 1 }, recoil: { up: 0.075, side: 0.01, recover: 0.35, visual: 1.4 },
    range: [150, 300], minMul: 0.9, moveMul: 0.88, adsFov: 16, scope: true, noise: 90, tracer: 1 }),
  sniper_east: W({ name: 'Taiga SVR', cls: 'sniper', model: 'sniper_east', tier: 2, price: 6500, unlock: 10, dmg: 84, headMul: 2.4, rpm: 110, mag: 10, reserve: 40, reload: 2.7,
    spread: { hip: 0.055, aim: 0.0009, move: 0.035, bloom: 0.004, max: 0.06, recover: 0.2 }, recoil: { up: 0.06, side: 0.012, recover: 0.4, visual: 1.2 },
    range: [130, 280], minMul: 0.85, moveMul: 0.9, adsFov: 18, scope: true, noise: 88, tracer: 1 }),
  // hostile-only (never in the Armory): the Armored Heavy's light machine gun - long suppressing bursts
  lmg_heavy: W({ name: 'Hammer LMG', cls: 'ar', model: 'akm', tier: 4, price: 0, unlock: 99, enemyOnly: true, auto: true, dmg: 24, rpm: 680, mag: 80, reserve: 400, reload: 3.4,
    spread: { hip: 0.034, aim: 0.012, move: 0.02, bloom: 0.0035, max: 0.07, recover: 0.09 }, recoil: { up: 0.018, side: 0.012, recover: 0.5, visual: 0.6 },
    range: [30, 70], minMul: 0.6, moveMul: 0.85, adsFov: 44, noise: 70, tracer: 0.75 }),
  // power weapon from map pickups / Hold-Out supply drops: pump grenade launcher, impact rounds.
  // Temporary look: the Ravager Pump model in olive drab (no launcher mesh in the asset set yet).
  launcher: W({ name: 'Thumper GL', cls: 'launcher', holdCls: 'shotgun', model: 'shotgun_pump', tier: 4, price: 0, unlock: 99, pickupOnly: true,
    projectile: { speed: 30, radius: 5.2, damage: 220 }, dmg: 0, rpm: 70, mag: 4, reserve: 0, reload: 2.6,
    spread: { hip: 0.012, aim: 0.004, move: 0.01, bloom: 0, max: 0.012, recover: 1 }, recoil: { up: 0.09, side: 0.012, recover: 0.4, visual: 1.5 },
    range: [60, 80], minMul: 1, moveMul: 0.92, adsFov: 50, noise: 70, tracer: 0, casing: false, tint: { color: 0x4a5236, strength: 0.7, all: true } }),
};
for (const [id, w] of Object.entries(WEAPONS)) w.id = id;

/** Throwables on the grenade button (tap: throw the current type; hold: pick one of these). */
export const THROWABLES = {
  frag: { label: 'Frag', short: 'FRAG', count: () => TUNING.combat.grenades },
  flash: { label: 'Flashbang', short: 'FLASH', count: () => 2 },
  smoke: { label: 'Smoke', short: 'SMOKE', count: () => 1 },
};

/** Upgrade tracks, 4 levels each. */
export const UPGRADE_TRACKS = {
  damage: { label: 'Damage', perLevel: 0.06 },     // +6 % per level
  mag: { label: 'Magazine', perLevel: 0.1 },       // +10 %
  reload: { label: 'Reload speed', perLevel: 0.08 }, // -8 % time
  stability: { label: 'Stability', perLevel: 0.1 }, // -10 % recoil and spread
};
export const MAX_UPGRADE = 4;

/** Effective stats of a weapon with upgrade levels {damage, mag, reload, stability} (0..4). */
export function applyUpgrades(def, up = {}) {
  const lv = (k) => Math.max(0, Math.min(MAX_UPGRADE, up[k] || 0));
  const st = 1 - UPGRADE_TRACKS.stability.perLevel * lv('stability');
  return {
    dmg: def.dmg * (1 + UPGRADE_TRACKS.damage.perLevel * lv('damage')),
    mag: Math.max(def.mag, Math.round(def.mag * (1 + UPGRADE_TRACKS.mag.perLevel * lv('mag')))),
    reserve: def.reserve,
    reload: def.reload * (1 - UPGRADE_TRACKS.reload.perLevel * lv('reload')),
    spread: { ...def.spread, hip: def.spread.hip * st, aim: def.spread.aim * st, move: def.spread.move * st, bloom: def.spread.bloom * st },
    recoil: { ...def.recoil, up: def.recoil.up * st, side: def.recoil.side * st, visual: def.recoil.visual * st },
    interval: 60 / def.rpm,
  };
}

/** Comparable 0..100 ratings for the Armory bars. */
export function ratings(def, up = {}) {
  const s = applyUpgrades(def, up);
  const dps = (s.dmg * def.pellets * def.rpm) / 60;
  return {
    damage: Math.min(100, (s.dmg * def.pellets) / 1.2),
    fireRate: Math.min(100, def.rpm / 9),
    accuracy: Math.max(0, Math.min(100, 100 - s.spread.aim * 3500 - s.spread.hip * 600)),
    range: Math.min(100, def.range[1] / 3),
    mobility: Math.min(100, (def.moveMul - 0.8) * 350),
    magazine: Math.min(100, s.mag * 2.6),
    dps: Math.round(dps),
  };
}

// ------------------------------------------------------------------ state of one carried weapon
export class WeaponState {
  constructor(id, upgrades = {}) {
    this.id = id;
    this.def = WEAPONS[id];
    if (!this.def) throw new Error(`unknown weapon ${id}`);
    this.stats = applyUpgrades(this.def, upgrades);
    this.ammo = this.stats.mag;
    this.reserve = this.stats.reserve;
    this.cooldown = 0;
    this.reloading = false;
    this.reloadT = 0;
    this.bloom = 0;
    this.buffered = 0;      // semi-auto: a press shortly before the weapon is ready still fires
  }
  get reloadProgress() { return this.reloading ? 1 - this.reloadT / this.stats.reload : 0; }
  get empty() { return this.ammo <= 0; }
  get canReload() { return !this.reloading && this.ammo < this.stats.mag && this.reserve > 0; }

  /** Should a shot happen this frame? held/pressed from input (or AI). */
  wants(held, pressed) {
    if (this.def.auto) return held;
    if (pressed) this.buffered = 0.15;
    return this.buffered > 0;
  }
  ready() { return !this.reloading && this.cooldown <= 0 && this.ammo > 0; }

  /** Consume one round. Returns false if not ready. */
  fire() {
    if (!this.ready()) return false;
    this.ammo--;
    this.cooldown += this.stats.interval;      // keeps the remainder of the last frame: exact cadence at any frame rate
    this.bloom = Math.min(this.stats.spread.max, this.bloom + this.stats.spread.bloom);
    this.buffered = 0;
    return true;
  }

  startReload() {
    if (!this.canReload) return false;
    this.reloading = true;
    this.reloadT = this.stats.reload;
    return true;
  }
  cancelReload() { this.reloading = false; this.reloadT = 0; }
  refill() { this.ammo = this.stats.mag; this.reserve = this.stats.reserve; this.cancelReload(); this.bloom = 0; }

  /** Current cone half-angle. moving: 0..1 of full speed. */
  spread(aimT, moving) {
    const s = this.stats.spread;
    return s.hip + (s.aim - s.hip) * aimT + s.move * moving * (1 - 0.6 * aimT) + this.bloom;
  }

  update(dt) {
    if (this.cooldown > 0) this.cooldown -= dt;      // stops just below 0 (at most one frame of carry-over)
    if (this.buffered > 0) this.buffered -= dt;
    this.bloom = Math.max(0, this.bloom - this.stats.spread.recover * dt);
    if (this.reloading) {
      this.reloadT -= dt;
      if (this.reloadT <= 0) {
        const take = Math.min(this.stats.mag - this.ammo, this.reserve);
        this.ammo += take;
        this.reserve -= take;
        this.reloading = false;
        this.reloadT = 0;
        return 'reloaded';
      }
    }
    return null;
  }
}

// ------------------------------------------------------------------ the shot
const _dir = new THREE.Vector3();
const _u = new THREE.Vector3();
const _w = new THREE.Vector3();
const _end = new THREE.Vector3();
const _mz = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _md = new THREE.Vector3();
const _wh = {};
const _wh2 = {};
const _ah = {};
const _ahG = {};
const UP = new THREE.Vector3(0, 1, 0);
const _result = { hits: [], hitWorld: false, end: new THREE.Vector3() };
const _hitPool = Array.from({ length: 12 }, () => ({ actor: null, part: null, damage: 0, killed: false }));
let whizListener = null;

/** The actor that hears bullets passing close by (the player). */
export function setWhizListener(actor) { whizListener = actor; }

/** Random direction within a cone of half-angle `spread` around dir (uniform over the disc). */
export function coneDir(dir, spread, out, rng = Math.random) {
  if (spread <= 0) return out.copy(dir);
  _u.set(0, 1, 0);
  if (Math.abs(dir.y) > 0.95) _u.set(1, 0, 0);
  _w.crossVectors(dir, _u).normalize();
  _u.crossVectors(_w, dir).normalize();
  const r = Math.tan(spread) * Math.sqrt(rng());
  const th = rng() * Math.PI * 2;
  return out.copy(dir).addScaledVector(_u, r * Math.cos(th)).addScaledVector(_w, r * Math.sin(th)).normalize();
}

/** Damage multiplier at distance d for a weapon. */
export function falloff(def, d) {
  const [a, b] = def.range;
  if (d <= a) return 1;
  if (d >= b) return def.minMul;
  return 1 + (def.minMul - 1) * ((d - a) / (b - a));
}

/**
 * Fire one trigger pull (all pellets). shooter: actor (with optional damageMul, character).
 * origin/dir: aim ray (player: camera ray; AI: eye to target). opts: {spread, muzzle (Vector3), tracer (bool), isPlayer, rng}
 * Visuals (flash, tracer, casing, recoil anim) and sounds are done here.
 * Returns {hits: [{actor, part, damage, killed}], hitWorld: bool, end: Vector3}. The result object is
 * reused by the next call (no allocation per shot) - read it right away.
 */
export function fireWeapon(shooter, ws, origin, dir, opts = {}) {
  const def = ws.def;
  const stats = ws.stats;
  const rng = opts.rng || Math.random;
  const maxDist = Math.max(120, def.range[1] * 1.5);
  const result = _result;
  result.hits.length = 0; result.hitWorld = false; result.end.copy(origin);
  const muzzle = opts.muzzle || null;
  for (let p = 0; p < def.pellets; p++) {
    coneDir(dir, opts.spread ?? 0, _dir, rng);
    let dist = maxDist;
    const wh = world.raycast(origin, _dir, maxDist, _wh);
    if (wh) dist = wh.dist;
    const ah = combat.raycastActors(origin, _dir, dist, shooter, _ah);
    let hitActor = ah ? ah.actor : null;
    let part = ah ? ah.part : null;
    _end.copy(origin).addScaledVector(_dir, ah ? ah.dist : dist);
    let worldHit = !ah && wh ? wh : null;
    // the gun may be behind cover even when the eye/camera sees over it
    if (muzzle) {
      _md.subVectors(_end, muzzle);
      const len = _md.length();
      if (len > 0.3) {
        _md.divideScalar(len);
        const block = world.raycast(muzzle, _md, len - 0.15, _wh2, true);
        if (block) {
          hitActor = null; part = null;
          worldHit = block;
          _end.set(block.x, block.y, block.z);
        }
      }
    }
    if (hitActor) {
      const mul = combat.partMultiplier(part) * (part === 'head' && def.headMul ? def.headMul / TUNING.combat.headMul : 1);
      const dmg = stats.dmg * falloff(def, origin.distanceTo(_end)) * mul * (shooter && shooter.damageMul !== undefined ? shooter.damageMul : 1);
      const before = hitActor.alive;
      const dealt = combat.damage(hitActor, dmg, { source: shooter, part, weapon: def.id, x: _end.x, y: _end.y, z: _end.z });
      const h = _hitPool[result.hits.length % _hitPool.length];
      h.actor = hitActor; h.part = part; h.damage = dealt; h.killed = before && !hitActor.alive;
      result.hits.push(h);
      if (hitActor.kind !== 'soldier') fx.impact(_end, _tmp.copy(_dir).negate(), 'metal', false);
      else if (hitActor.armor && part !== 'head') fx.armorHit(_end, _dir);      // plates: grey-blue chips + clank
      else fx.bodyHit(_end, _dir);
    } else if (worldHit) {
      result.hitWorld = true;
      _tmp.set(worldHit.nx, worldHit.ny, worldHit.nz);
      fx.impact(_end, _tmp, worldHit.surface || 'concrete', true);
    }
    // tracer from the muzzle to where the bullet went
    if (p === 0 || def.pellets > 1) {
      if ((opts.tracer ?? (rng() < def.tracer)) && (p === 0 || p % 3 === 0)) fx.tracer(muzzle || origin, _end);
    }
    // bullet passing close to the listener (not their own shots)
    if (whizListener && whizListener !== shooter && whizListener.alive && p === 0) {
      whizListener.headPos(_tmp);
      const segLen = origin.distanceTo(_end);
      const t = Math.max(0, Math.min(segLen, _mz.subVectors(_tmp, origin).dot(_dir)));
      _mz.copy(origin).addScaledVector(_dir, t);
      const miss = _mz.distanceTo(_tmp);
      if (miss < 1.6 && miss > 0.2 && !(hitActor === whizListener)) audio.play3D('whiz', _mz, { range: 30, volume: 0.9 });
    }
    result.end.copy(_end);
  }
  // shot presentation
  const ch = shooter && shooter.character;
  const mzPos = muzzle || origin;
  _md.subVectors(result.end, mzPos).normalize();
  fx.muzzle(mzPos, _md, def.cls, !!opts.isPlayer);
  audio.shot(def.cls, mzPos, !!opts.isPlayer);
  if (ch) {
    ch.recoil(stats.recoil.visual);
    if (def.casing && (opts.isPlayer || engine.preset.casings > 8)) {
      ch.ejectPos(_tmp);
      ch.root.getWorldDirection(_u);
      _w.crossVectors(_u, UP).normalize();              // forward x up = the character's right (+Z forward)
      fx.casing(_tmp, _w);
    }
  }
  combat.noise(mzPos, def.noise, shooter);
  return result;
}

// ------------------------------------------------------------------ grenades
const GRAVITY = 9.8;
const G_RADIUS = 0.07;

const NADE_COLOR = { frag: 0x3d4a2c, flash: 0x6f7378, smoke: 0x5a5f66, round: 0x8a7a3a };
function makeGrenadeMesh(type = 'frag') {
  const g = new THREE.Group();
  const body = new THREE.Mesh(type === 'frag' ? new THREE.SphereGeometry(0.055, 12, 8) : new THREE.CylinderGeometry(0.035, 0.035, 0.12, 12),
    new THREE.MeshStandardMaterial({ color: NADE_COLOR[type] || NADE_COLOR.frag, roughness: 0.6, metalness: 0.3 }));
  if (type === 'frag') body.scale.set(1, 1.25, 1);
  const lever = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.06, 0.012), new THREE.MeshStandardMaterial({ color: 0x777777, metalness: 0.9, roughness: 0.3 }));
  lever.position.set(0.04, 0.05, 0);
  g.add(body, lever);
  g.traverse((o) => { if (o.isMesh) o.castShadow = true; });
  return g;
}

/** Hooks for non-frag detonations (game.js wires them: flashbang blinds, smoke blocks sight). */
export const throwFx = { flash: null, smoke: null };

export const grenades = {
  active: [],     // {pos, vel, fuse, owner, mesh, rest, type, impact}
  _pool: {},

  /**
   * Throw from `from` with velocity `vel` (Vector3). owner: actor (damage credit).
   * opts: {type: 'frag' | 'flash' | 'smoke', impact: {radius, damage, weapon} (launcher round: bursts on contact)}
   */
  throw(from, vel, owner, fuse = TUNING.combat.grenadeFuse, opts = {}) {
    const type = opts.impact ? 'round' : opts.type || 'frag';
    const pool = this._pool[type] || (this._pool[type] = []);
    let mesh = pool.pop();
    if (!mesh) mesh = makeGrenadeMesh(type);
    mesh.visible = true;
    mesh.position.copy(from);
    (engine.levelRoot || engine.scene).add(mesh);
    const g = { pos: from.clone(), vel: vel.clone(), fuse, fuse0: fuse, owner, mesh, rest: false, spin: new THREE.Vector3(Math.random() * 12, Math.random() * 12, 0),
      hostile: !!(owner && owner.team && owner.team !== 'onyx') && type === 'frag', beepT: 0.25, type, impact: opts.impact || null };
    if (g.hostile) g.marker = fx.grenadeMarker(TUNING.combat.grenadeRadius);   // ground danger circle + timer
    this.active.push(g);
    if (!g.impact) audio.play3D('pin', from, { range: 15 });
    return g;
  },
  _remove(i) {
    const g = this.active[i];
    this.active.splice(i, 1);
    if (g.marker) { fx.releaseGrenadeMarker(g.marker); g.marker = null; }
    g.mesh.visible = false;
    g.mesh.removeFromParent();
    (this._pool[g.type] || (this._pool[g.type] = [])).push(g.mesh);
  },
  _detonate(g) {
    if (g.impact) { combat.explode(g.pos, g.impact.radius, g.impact.damage, g.owner, { weapon: g.impact.weapon || 'launcher' }); return; }
    if (g.type === 'flash') { if (throwFx.flash) throwFx.flash(g.pos, g.owner); return; }
    if (g.type === 'smoke') { if (throwFx.smoke) throwFx.smoke(g.pos, g.owner); return; }
    combat.explode(g.pos, TUNING.combat.grenadeRadius, TUNING.combat.grenadeDamage, g.owner, { weapon: 'grenade' });
  },

  /** Launch velocity to land on `target` from `from` at elevation `angle` (rad). Returns out or null if out of reach. */
  launchVelocity(from, target, out, angle = 0.62, maxSpeed = 20) {
    const dx = target.x - from.x, dz = target.z - from.z;
    const d = Math.hypot(dx, dz);
    const h = target.y - from.y;
    const c = Math.cos(angle), t = Math.tan(angle);
    const denom = 2 * c * c * (d * t - h);
    if (d < 0.5 || denom <= 0) return null;
    const v = Math.sqrt((GRAVITY * d * d) / denom);
    if (!(v <= maxSpeed)) return null;
    return out.set((dx / d) * v * c, v * Math.sin(angle), (dz / d) * v * c);
  },

  /** Positions along a throw for `seconds` (no bounces) - for aim arcs / AI checks. */
  predict(from, vel, seconds = 1.5, steps = 20) {
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      const t = (seconds * i) / steps;
      pts.push(new THREE.Vector3(from.x + vel.x * t, from.y + vel.y * t - 0.5 * GRAVITY * t * t, from.z + vel.z * t));
    }
    return pts;
  },

  update(dt) {
    for (let i = this.active.length - 1; i >= 0; i--) {
      const g = this.active[i];
      g.fuse -= dt;
      if (g.hostile) {
        // telegraph: beeps speed up as the fuse runs down; the ground ring fills toward detonation
        g.beepT -= dt;
        if (g.beepT <= 0 && g.fuse > 0.05) { g.beepT = Math.max(0.09, g.fuse * 0.22); audio.play3D('nade_beep', g.pos, { range: 28, volume: 0.8 }); }
        if (g.marker) fx.updateGrenadeMarker(g.marker, g.pos, 1 - Math.max(0, g.fuse) / g.fuse0);
      }
      if (g.fuse <= 0) {
        this._remove(i);
        this._detonate(g);
        continue;
      }
      if (g.rest) continue;
      g.vel.y -= GRAVITY * dt;
      const step = g.vel.length() * dt;
      if (step > 1e-5) {
        _dir.copy(g.vel).normalize();
        const hit = world.raycast(g.pos, _dir, step + G_RADIUS, _wh);
        // launcher round: bursts on the first wall, ground or soldier it touches
        if (g.impact) {
          const ah = combat.raycastActors(g.pos, _dir, hit ? hit.dist : step + 0.3, g.owner, _ahG);
          if (hit || ah || g.pos.y <= G_RADIUS + 0.02) {
            if (ah) g.pos.addScaledVector(_dir, Math.max(0, ah.dist - 0.2));
            else if (hit) g.pos.set(hit.x, hit.y, hit.z).addScaledVector(_tmp.set(hit.nx, hit.ny, hit.nz), 0.15);
            this._remove(i);
            this._detonate(g);
            continue;
          }
        }
        if (hit) {
          // reflect off the surface, lose energy, slide with friction
          _tmp.set(hit.nx, hit.ny, hit.nz);
          const vn = g.vel.dot(_tmp);
          g.vel.addScaledVector(_tmp, -1.4 * vn);       // restitution 0.4
          g.vel.multiplyScalar(0.62);
          g.pos.set(hit.x, hit.y, hit.z).addScaledVector(_tmp, G_RADIUS + 0.005);
          if (Math.abs(vn) > 1.2) audio.play3D('bounce', g.pos, { range: 25 });
          if (hit.ny > 0.7 && g.vel.length() < 0.6) { g.rest = true; g.vel.set(0, 0, 0); g.pos.y = Math.max(g.pos.y, G_RADIUS); }
        } else {
          g.pos.addScaledVector(g.vel, dt);
        }
      }
      if (g.pos.y < G_RADIUS) { g.pos.y = G_RADIUS; if (g.vel.y < 0) g.vel.y *= -0.3; g.vel.x *= 0.8; g.vel.z *= 0.8; }
      g.mesh.position.copy(g.pos);
      g.mesh.rotation.x += g.spin.x * dt;
      g.mesh.rotation.y += g.spin.y * dt;
    }
  },

  /** Live grenades within r of pos (AI uses this to dodge). */
  near(pos, r) { return this.active.filter((g) => g.pos.distanceTo(pos) < r); },

  clear() {
    while (this.active.length) this._remove(this.active.length - 1);
  },
};
