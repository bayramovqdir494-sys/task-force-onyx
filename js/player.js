// player.js - the player's operator: third-person movement, over-the-shoulder camera with
// collision, aim / scope blend, recoil, weapon handling (fire, reload, switch, grenade), aim assist
// for touch and gamepad, hold-to-interact objectives, health regeneration and the death camera.
//
// Per frame (game.js): input.update -> player.update(dt) -> AI / modes -> player.cameraUpdate(dt) -> render.
// The player is a combat actor (see combat.js) with isPlayer = true.

import * as THREE from 'three';
import { TUNING } from './config.js';
import { clamp, damp, approach, angleWrap, events } from './util.js';
import { engine } from './engine.js';
import { input } from './input.js';
import { audio } from './audio.js';
import { world } from './world.js';
import { combat } from './combat.js';
import { Character } from './character.js';
import { fx } from './fx.js';
import { WeaponState, fireWeapon, grenades, setWhizListener, THROWABLES, WEAPONS } from './weapons.js';

const P = TUNING.player;
const C = TUNING.camera;
const L = TUNING.look;
const AA = TUNING.aimAssist;
const UP = new THREE.Vector3(0, 1, 0);

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _org = new THREE.Vector3();
const _mz = new THREE.Vector3();
const _hit = {};
const _ahit = {};
const _shoulder = new THREE.Vector3();
const _sA = new THREE.Vector3();
const _sB = new THREE.Vector3();
const _sC = new THREE.Vector3();
const _assist = { actor: null, angle: 0, yaw: 0, pitch: 0, dist: 0 };

/** Camera look direction from yaw/pitch (+Z forward at yaw 0, pitch + up). */
export function lookDir(yaw, pitch, out) {
  const c = Math.cos(pitch);
  return out.set(Math.sin(yaw) * c, Math.sin(pitch), Math.cos(yaw) * c);
}
/** Horizontal right vector for a yaw (forward x up). */
export function rightDir(yaw, out) { return out.set(-Math.cos(yaw), 0, Math.sin(yaw)); }

export class Player {
  /**
   * opts: {charKey='swat', tint, loadout: {primary, secondary}, upgrades: {weaponId: {damage, mag, reload, stability}},
   *        pos (Vector3), yaw, armor (damage taken multiplier, default 1), damageMul (dealt, default 1),
   *        grenades, aimAssist (bool), autoFire (bool), skins: {weaponId: {id, tint}} (weapon camos from the shop)}
   */
  constructor(opts = {}) {
    // ---- actor contract
    this.kind = 'soldier';
    this.team = 'onyx';
    this.isPlayer = true;
    this.alive = true;
    this.maxHealth = P.health;
    this.health = P.health;
    this.radius = P.radius;
    this.height = P.height;
    this.hasHead = true;
    this.damageScale = opts.armor ?? 1;
    this.damageMul = opts.damageMul ?? 1;
    this.pos = (opts.pos ? opts.pos.clone() : new THREE.Vector3());
    this.pos.y = 0;

    this.charKey = opts.charKey || 'swat';
    this.tint = opts.tint || null;
    this.skins = opts.skins || {};
    this.character = null;
    this._makeCharacter();

    // ---- look / move
    this.yaw = opts.yaw || 0;
    this.pitch = 0;
    this.bodyYaw = this.yaw;
    this.vel = new THREE.Vector3();
    this.speed = 0;
    this.moveAmount = 0;           // 0..1 of run speed (spread, HUD)
    this.sprinting = false;
    this.sprintT = 0;              // 0..1 camera blend
    this._sprintBlock = 0;
    this._stride = 0;
    this.aiming = false;
    this.aimT = 0;                 // 0..1 hip -> aim
    this.scoped = false;

    // ---- weapons
    const lo = opts.loadout || { primary: 'ar_q1', secondary: 'pistol_q' };
    const up = opts.upgrades || {};
    this.weapons = [lo.primary, lo.secondary].filter(Boolean).map((id) => new WeaponState(id, up[id] || {}));
    this.current = 0;
    this.switchT = 0;
    this._pendingSwitch = -1;
    // throwables on the grenade button: tap throws the current type, hold opens the pick (frag / flash / smoke)
    this.nades = { frag: opts.grenades ?? TUNING.combat.grenades, flash: THROWABLES.flash.count(), smoke: THROWABLES.smoke.count() };
    this.nadeType = 'frag';
    this.radial = { down: false, open: false, held: 0, vx: 0, vy: 0, pick: null };
    this._grenadeCd = 0;
    this.noRegen = !!opts.noRegen;   // daily challenge modifier
    this.flashT = 0;                 // own flashbang: white-out seconds left
    this._fireAnimT = 0;
    this._recoilPitch = 0;         // pitch still to recover
    this._sinceShot = 9;
    this.autoFire = !!opts.autoFire;
    this.aimAssistOn = opts.aimAssist !== false;

    // ---- objectives
    this.interactables = [];
    this.interactState = { target: null, label: '', progress: 0, active: false };
    this.carrying = null;          // CTF flag object (set by modes)

    // ---- status / stats
    this.sinceDamage = 99;
    this.deathT = 0;
    this.stats = { shots: 0, hits: 0, headshots: 0, grenades: 0, damageTaken: 0 };
    this.enemyUnderCrosshair = null;
    this.aimPoint = new THREE.Vector3();
    this.aimDist = 100;
    this.lastDamage = { amount: 0, from: null, t: 0 };

    // ---- camera
    this.camPivot = new THREE.Vector3();
    this.camPos = new THREE.Vector3();
    this._camDist = -C.shoulder[2];
    this._camReady = false;
    this.fov = C.fov;

    combat.register(this);
    setWhizListener(this);
    this._equip(this.current, true);
    this._syncCharacter(0);
  }

  // ------------------------------------------------------------------ actor contract
  headPos(out) {
    if (this.character && !this.character.dead) return this.character.headPos(out);
    return out.set(this.pos.x, this.pos.y + P.height - 0.12, this.pos.z);
  }
  chestPos(out) {
    if (this.character && !this.character.dead) return this.character.chestPos(out);
    return out.set(this.pos.x, this.pos.y + 1.25, this.pos.z);
  }
  eyePos(out) { return out.set(this.pos.x, this.pos.y + P.eye, this.pos.z); }

  onDamaged(info, dealt) {
    this.sinceDamage = 0;
    this.stats.damageTaken += dealt;
    let side = 0;
    if (info.source && info.source.pos) {
      _v1.subVectors(info.source.pos, this.pos);
      rightDir(this.yaw, _v2);
      side = Math.sign(_v1.dot(_v2));
    }
    this.lastDamage.amount = dealt; this.lastDamage.from = info.source ? info.source.pos : null; this.lastDamage.t = 0;
    engine.shake(clamp((info.explosive ? 0.35 : 0.08) + dealt / 120, 0, 0.8));
    audio.play('hurt', { volume: clamp(0.4 + dealt / 50, 0.4, 1) });
    if (this.character) this.character.playHit(clamp(dealt / 30, 0.3, 1.5), side);
    // small view punch, never enough to lose the target
    this.pitch = clamp(this.pitch + (Math.random() - 0.3) * 0.012 * clamp(dealt / 20, 0.5, 2), L.pitchMin, L.pitchMax);
    input.vibrate(info.explosive ? 60 : 25);
  }

  onKilled() {
    this.alive = false;
    this.deathT = 0;
    this.health = 0;
    const w = this.weapon;
    if (w) w.cancelReload();
    this.scoped = false; this.aiming = false;
    this.interactState.active = false; this.interactState.target = null; this.interactState.progress = 0;
    input.setAction(null);
    if (this.character) { this.character.setVisible(true); this.character.die(); }
    this._deathYaw = this.yaw;
  }

  // ------------------------------------------------------------------ setup helpers
  _makeCharacter() {
    if (this.character) this.character.dispose();
    this.character = new Character(this.charKey, { team: 'onyx', tint: this.tint, tintKey: 'player' });
    this.character.root.position.copy(this.pos);
    (engine.levelRoot || engine.scene).add(this.character.root);
  }

  get weapon() { return this.weapons[this.current] || null; }
  /** Count of the selected throwable (HUD, older callers). */
  get grenades() { return this.nades[this.nadeType] || 0; }
  set grenades(v) { this.nades[this.nadeType] = Math.max(0, v); }

  /** Power weapon from a map pickup / supply drop (third slot, dropped when empty). Refills it when already carried. */
  givePower(id) {
    const def = WEAPONS[id];
    if (!def || !this.alive) return false;
    const have = this.weapons.findIndex((w) => w.id === id);
    if (have >= 0) { this.weapons[have].refill(); if (this.current !== have) this._queueSwitch(have); return true; }
    const ws = new WeaponState(id);
    if (this.weapons.length > 2) this.weapons.length = 2;
    this.weapons.push(ws);
    this._queueSwitch(this.weapons.length - 1);
    return true;
  }
  _queueSwitch(to) {
    const ws = this.weapon;
    if (ws) ws.cancelReload();
    if (this.character) { this.character.cancelReload(); this.character.setUpper('loco'); }
    this.switchT = 0.45; this._pendingSwitch = to;
  }
  /** Own flashbang (or one landing close and in view): white screen fade, muffled ears. */
  flashed(amount) {
    if (!this.alive || amount <= 0) return;
    this.flashT = Math.max(this.flashT, 3 * amount);
    events.emit('player:flashed', { amount });
  }

  _equip(index, instant = false) {
    const ws = this.weapons[index];
    if (!ws) return;
    this.current = index;
    const skin = this.skins[ws.id] || (ws.def.tint ? { id: ws.id, tint: ws.def.tint } : null);
    if (this.character) this.character.attachWeapon(ws.def.model, ws.def.holdCls || ws.def.cls, skin && skin.tint ? { tint: skin.tint, tintKey: skin.id } : {});
    if (!instant) audio.play('bolt', { volume: 0.35, rate: 1.25 });
    events.emit('player:weapon', { weapon: ws, index });
  }

  /** Back to life at pos/yaw (respawn modes). Ammo is refilled. */
  respawn(pos, yaw = 0) {
    this.pos.set(pos.x, 0, pos.z);
    this.yaw = yaw; this.bodyYaw = yaw; this.pitch = 0;
    this.vel.set(0, 0, 0);
    this.health = this.maxHealth;
    this.alive = true;
    this.sinceDamage = 99;
    this.nades.frag = Math.max(this.nades.frag, 1);
    if (this.weapons.length > 2) { this.weapons.length = 2; if (this.current > 1) this.current = 0; }   // the power weapon is lost on death
    for (const w of this.weapons) w.refill();
    this._recoilPitch = 0;
    this._makeCharacter();
    this._equip(this.current, true);
    combat.register(this);
    this._camReady = false;
    this._syncCharacter(0);
  }

  /** Ammo crate: +n magazines on every weapon (capped at the starting reserve x 1.5). */
  addAmmo(mags = 2) {
    for (const w of this.weapons) w.reserve = Math.min(Math.round(w.stats.reserve * 1.5), w.reserve + w.stats.mag * mags);
  }

  // ------------------------------------------------------------------ interactables
  /** obj: {label, duration (s), pos (Vector3), range?, onDone(player), onStart?, onCancel?, enabled?() -> bool} */
  addInteractable(obj) { if (!this.interactables.includes(obj)) this.interactables.push(obj); return obj; }
  removeInteractable(obj) {
    const i = this.interactables.indexOf(obj);
    if (i >= 0) this.interactables.splice(i, 1);
    if (this.interactState.target === obj) this._cancelInteract();
  }
  clearInteractables() { this._cancelInteract(); this.interactables.length = 0; }
  _cancelInteract() {
    const s = this.interactState;
    if (s.active && s.target && s.target.onCancel) s.target.onCancel(this);
    s.active = false; s.progress = 0;
  }
  _nearestInteractable() {
    let best = null, bd = Infinity;
    for (const o of this.interactables) {
      if (o.enabled && !o.enabled(this)) continue;
      const d = Math.hypot(o.pos.x - this.pos.x, o.pos.z - this.pos.z);
      if (d <= (o.range ?? P.interactRange) && d < bd) { bd = d; best = o; }
    }
    return best;
  }

  // ------------------------------------------------------------------ per frame
  update(dt) {
    this.lastDamage.t += dt;
    if (!this.alive) { this.deathT += dt; this._syncCharacter(dt); return; }
    const ws = this.weapon;
    this.sinceDamage += dt;
    this._sinceShot += dt;
    if (this._grenadeCd > 0) this._grenadeCd -= dt;
    if (this._sprintBlock > 0) this._sprintBlock -= dt;
    if (this._fireAnimT > 0) this._fireAnimT -= dt;

    // ---- interact (hold): blocks moving and shooting while active
    const it = this._nearestInteractable();
    const s = this.interactState;
    if (it !== s.target) { this._cancelInteract(); s.target = it; s.label = it ? it.label : ''; }
    input.setAction(it ? it.label : null);
    if (this._interactLatch && !input.held('interact')) this._interactLatch = false;
    if (it && input.held('interact') && !this._interactLatch) {
      if (!s.active) { s.active = true; s.progress = 0; if (it.onStart) it.onStart(this); if (ws) ws.cancelReload(); }
      s.progress += dt / Math.max(0.01, it.duration);
      if (s.progress >= 1) {
        s.active = false; s.progress = 0;
        this._interactLatch = true;           // let go before the next one (no double plant / defuse)
        const done = it.onDone; s.target = null;
        if (done) done(this);
      }
    } else if (s.active) this._cancelInteract();
    const busy = s.active;

    // ---- aim
    this.aiming = input.held('aim') && !busy && this.switchT <= 0;
    const aimTarget = this.aiming && !(ws && ws.reloading && ws.def.scope) ? 1 : 0;
    this.aimT = approach(this.aimT, aimTarget, dt / 0.16);
    this.scoped = !!(ws && ws.def.scope && this.aimT > 0.9);

    // ---- look (with aim assist slow-down on touch / gamepad)
    const assist = this.aimAssistOn && input.device !== 'mouse' ? this._assistTarget() : null;
    let mul = 1 + (L.aimMul - 1) * this.aimT;
    if (this.scoped) mul = L.scopeMul;
    if (assist) mul *= AA.slow + (1 - AA.slow) * clamp(assist.angle / AA.cone, 0, 1);
    if (this.radial.open) {
      // the pick reads the look input (mouse / right stick) or the drag on the grenade button (touch)
      this.radial.vx += input.look.x / 0.05; this.radial.vy += input.look.y / 0.05;
      mul = 0;
    }
    this.yaw = angleWrap(this.yaw - input.look.x * mul);
    this.pitch = clamp(this.pitch - input.look.y * mul, L.pitchMin, L.pitchMax);
    if (assist) {
      // rotational pull while the player is moving or turning: follows strafing targets
      const active = Math.abs(input.move.x) + Math.abs(input.move.y) > 0.1 || Math.abs(input.look.x) + Math.abs(input.look.y) > 1e-4 || input.held('fire');
      if (active) {
        const k = Math.min(1, AA.pull * dt);
        this.yaw = angleWrap(this.yaw + angleWrap(assist.yaw - this.yaw) * k);
        this.pitch += (assist.pitch - this.pitch) * k * 0.6;
      }
    }

    // ---- recoil recovery (only once the trigger rests for a moment)
    if (this._recoilPitch > 0 && this._sinceShot > 0.14 && ws) {
      const r = Math.min(this._recoilPitch, ws.stats.recoil.recover * dt);
      this.pitch -= r; this._recoilPitch -= r;
    }

    // ---- movement
    const mx = busy ? 0 : input.move.x, my = busy ? 0 : input.move.y;
    const mag = Math.min(1, Math.hypot(mx, my));
    const wantsSprint = input.held('sprint') && my > 0.5 && this.aimT < 0.3 && this._sprintBlock <= 0 && !busy;
    this.sprinting = wantsSprint;
    if (this.sprinting && ws && ws.reloading && ws.def.cls === 'sniper') ws.cancelReload();
    let top = this.sprinting ? P.run : P.jog;
    top = top + (P.aimWalk - top) * this.aimT;
    top *= ws ? ws.def.moveMul : 1;
    if (this.carrying) top *= 0.92;
    const fwd = _v1.set(Math.sin(this.yaw), 0, Math.cos(this.yaw));
    const right = rightDir(this.yaw, _v2);
    const backMul = my < 0 ? 1 + (P.backMul - 1) * (-my / Math.max(mag, 1e-3)) : 1;
    _v3.set(0, 0, 0).addScaledVector(fwd, my).addScaledVector(right, mx);
    if (mag > 1e-3) _v3.multiplyScalar((top * backMul * mag) / Math.max(1e-3, Math.hypot(mx, my)));
    const rate = _v3.lengthSq() > this.vel.lengthSq() ? P.accel : P.decel;
    this.vel.x = approach(this.vel.x, _v3.x, rate * dt);
    this.vel.z = approach(this.vel.z, _v3.z, rate * dt);
    const ox = this.pos.x, oz = this.pos.z;
    world.moveCircle(this.pos, this.radius, this.vel.x * dt, this.vel.z * dt, this.height);
    const ax = (this.pos.x - ox) / Math.max(dt, 1e-4), az = (this.pos.z - oz) / Math.max(dt, 1e-4);
    // walls stop the velocity too (no sticky build-up)
    if (Math.abs(ax) < Math.abs(this.vel.x) - 0.05) this.vel.x = ax;
    if (Math.abs(az) < Math.abs(this.vel.z) - 0.05) this.vel.z = az;
    this.speed = dt > 0 ? Math.hypot(ax, az) : 0;
    this.moveAmount = clamp(this.speed / P.run, 0, 1);
    this.sprintT = approach(this.sprintT, this.sprinting && this.speed > P.jog ? 1 : 0, dt / 0.3);

    // footsteps: sound + AI hearing
    this._stride += this.speed * dt;
    const strideLen = this.sprinting ? 1.6 : 1.25;
    if (this._stride >= strideLen && this.speed > 0.6) {
      this._stride = 0;
      audio.play('step', { surface: world.groundSurface, volume: this.aimT > 0.5 ? 0.35 : 0.6 });
      combat.noise(this.pos, TUNING.ai.hearStep * (this.sprinting ? 1.5 : this.aimT > 0.5 ? 0.45 : 1), this);
    }

    // ---- what the crosshair is on (aim point drives the character's aim and the HUD)
    this._updateAimPoint();

    // ---- weapons
    if (ws) this._weapons(dt, ws, busy, assist);

    // ---- regeneration
    if (this.flashT > 0) this.flashT -= dt;
    if (!this.noRegen && this.sinceDamage > P.regenDelay && this.health < this.maxHealth) this.health = Math.min(this.maxHealth, this.health + P.regenRate * dt);

    this._syncCharacter(dt);
  }

  _weapons(dt, ws, busy, assist) {
    // switching
    if (this.switchT > 0) {
      this.switchT -= dt;
      if (this._pendingSwitch >= 0 && this.switchT <= 0.22) { this._equip(this._pendingSwitch); this._pendingSwitch = -1; }
    }
    if (!busy && this.switchT <= 0 && this.weapons.length > 1) {
      let to = -1;
      if (input.pressed('switch')) to = (this.current + 1) % this.weapons.length;
      if (input.pressed('slot1') && this.current !== 0) to = 0;
      if (input.pressed('slot2') && this.current !== 1) to = 1;
      // an empty power weapon is dropped
      if (ws.def.pickupOnly && ws.ammo <= 0 && ws.reserve <= 0 && !ws.reloading && ws.cooldown <= 0) to = 0;
      if (to >= 0) {
        this._queueSwitch(to);
        if (ws.def.pickupOnly && ws.ammo <= 0 && ws.reserve <= 0) this._dropPower = ws;
        return;
      }
    }
    if (this._dropPower && this.switchT <= 0) {
      const i = this.weapons.indexOf(this._dropPower);
      if (i > 1) this.weapons.splice(i, 1);
      this._dropPower = null;
      if (this.current >= this.weapons.length) this._equip(0, true);
    }
    const done = ws.update(dt);
    if (done === 'reloaded') events.emit('player:reloaded', { weapon: ws });
    for (const w of this.weapons) if (w !== ws) w.update(dt);   // other gun cools down silently (never reloads)

    // reload
    if (!busy && this.switchT <= 0 && input.pressed('reload')) this._startReload(ws);

    // throwables: tap = throw the selected type, hold (~0.3 s) = pick frag / flash / smoke
    const R = this.radial;
    if (input.pressed('grenade')) { R.down = true; R.held = 0; R.vx = 0; R.vy = 0; R.pick = null; }
    if (R.down) {
      if (input.held('grenade')) {
        R.held += dt;
        if (!R.open && R.held > 0.28) { R.open = true; R.pick = this.nadeType; events.emit('player:radial', { open: true }); }
        if (R.open) {
          const tx = R.vx + input.radialDrag.x / 30, ty = R.vy + input.radialDrag.y / 30;
          if (Math.hypot(tx, ty) > 1) { const a = Math.atan2(tx, -ty); R.pick = a < -0.55 ? 'frag' : a > 0.55 ? 'smoke' : 'flash'; }
        }
      } else {
        R.down = false;
        if (R.open) {
          R.open = false;
          if (R.pick && R.pick !== this.nadeType) { this.nadeType = R.pick; audio.ui('click'); events.emit('player:nadeType', { type: R.pick }); }
          events.emit('player:radial', { open: false });
        } else if (!busy && this.switchT <= 0 && this.grenades > 0 && this._grenadeCd <= 0) this.throwGrenade();
        else if (this.grenades <= 0) audio.play('empty');
      }
    }

    // fire
    let wants = ws.wants(input.held('fire'), input.pressed('fire'));
    if (!wants && this.autoFire && assist && assist.angle < AA.autoFireCone && assist.dist < ws.def.range[1] * 1.2) wants = ws.def.auto || ws.ready();
    if (busy || this.switchT > 0) wants = false;
    if (wants && this.sprinting) { this._sprintBlock = 0.35; this.sprinting = false; }
    if (wants && ws.ammo <= 0 && !ws.reloading) {
      if (input.pressed('fire')) audio.play('empty');
      if (!this._startReload(ws) && input.pressed('fire')) events.emit('player:noAmmo', { weapon: ws });
    } else if (wants && ws.ready() && this.sprintT < 0.5) {
      this._shoot(ws);
      if (ws.ammo <= 0) this._startReload(ws);
    }
  }

  _startReload(ws) {
    if (!ws.startReload()) return false;
    audio.reload(ws.def.holdCls || ws.def.cls, ws.stats.reload);
    if (this.character) this.character.reloadAnim(ws.stats.reload);
    events.emit('player:reload', { weapon: ws });
    return true;
  }

  /** Camera ray (from the screen centre) with the origin moved up to the character's chest plane. */
  aimRay(origin, dir) {
    lookDir(this.yaw, this.pitch, dir);
    origin.copy(engine.camera ? this._camWorld(origin) : this.eyePos(origin));
    this.chestPos(_v3);
    const t = Math.max(0, _v3.sub(origin).dot(dir));
    return origin.addScaledVector(dir, t);
  }
  _camWorld(out) { return this._camReady ? out.copy(this.camPos) : this.eyePos(out); }

  _shoot(ws) {
    if (!ws.fire()) return;
    this.aimRay(_org, _dir);
    if (ws.def.projectile) { this._launch(ws); return; }
    const ch = this.character;
    if (ch && ch.weapon) ch.muzzlePos(_mz); else this.chestPos(_mz);
    const spread = ws.spread(this.aimT, this.moveAmount);
    const res = fireWeapon(this, ws, _org, _dir, { spread, muzzle: _mz, isPlayer: true, tracer: !this.scoped && Math.random() < ws.def.tracer + 0.15 });
    this.stats.shots++;
    if (res.hits.length) {
      this.stats.hits++;
      for (const h of res.hits) if (h.part === 'head' && h.actor.kind === 'soldier') { this.stats.headshots++; break; }
    }
    // recoil: pitch kick (partly recovered later) + random sideways drift
    const r = ws.stats.recoil;
    const am = 1 - 0.3 * this.aimT;
    const kick = r.up * am * (0.85 + Math.random() * 0.3);
    this.pitch = clamp(this.pitch + kick, L.pitchMin, L.pitchMax);
    this._recoilPitch += kick * 0.75;
    this.yaw = angleWrap(this.yaw + (Math.random() * 2 - 1) * r.side * am);
    this._sinceShot = 0;
    this._fireAnimT = 0.35;
    engine.shake(ws.def.cls === 'shotgun' || ws.def.cls === 'sniper' ? 0.14 : ws.def.cls === 'rifle' ? 0.08 : 0.025);
    if (ch) ch.setUpper('shoot');
    input.vibrate(ws.def.cls === 'shotgun' || ws.def.cls === 'sniper' ? 18 : 8);
  }

  /** Launcher round toward the crosshair (bursts on impact; see grenades.impact). */
  _launch(ws) {
    const pr = ws.def.projectile, ch = this.character;
    if (ch && ch.weapon) ch.muzzlePos(_mz); else this.chestPos(_mz);
    _v1.copy(this.aimPoint).sub(_mz);
    if (_v1.lengthSq() < 1) _v1.copy(_dir);
    _v1.normalize();
    grenades.throw(_mz, _v2.copy(_v1).multiplyScalar(pr.speed), this, 6, { impact: { radius: pr.radius, damage: pr.damage, weapon: ws.id } });
    fx.muzzle(_mz, _v1, 'shotgun', true);
    audio.play('gl_thump', { volume: 1 });
    combat.noise(_mz, ws.def.noise, this);
    this.stats.shots++;
    const r = ws.stats.recoil;
    this.pitch = clamp(this.pitch + r.up, L.pitchMin, L.pitchMax);
    this._recoilPitch += r.up * 0.75;
    this._sinceShot = 0;
    this._fireAnimT = 0.35;
    if (ch) { ch.recoil(r.visual); ch.setUpper('shoot'); }
    engine.shake(0.18);
    input.vibrate(20);
  }

  /** Throw a grenade where the crosshair points. */
  throwGrenade() {
    if (this.grenades <= 0 || !this.alive) return false;
    this.grenades--;
    this.stats.grenades++;
    this._grenadeCd = 1.0;
    const ws = this.weapon;
    if (ws) ws.cancelReload();
    lookDir(this.yaw, clamp(this.pitch + 0.28, -0.6, 1.2), _dir);
    this.headPos(_org);
    rightDir(this.yaw, _v1);
    _org.addScaledVector(_v1, 0.25).addScaledVector(_dir, 0.45);
    const vel = _v2.copy(_dir).multiplyScalar(15).add(this.vel);
    const type = this.nadeType;
    grenades.throw(_org, vel, this, type === 'frag' ? TUNING.combat.grenadeFuse : type === 'flash' ? 1.4 : 1.1, { type });
    if (this.character) { this.character.recoil(0.6); this.character.setUpper('loco'); this._fireAnimT = 0.45; }
    audio.play('whoosh', { volume: 0.5 });
    events.emit('player:grenade', { left: this.grenades, type });
    return true;
  }

  _updateAimPoint() {
    this.aimRay(_org, _dir);
    let dist = 200;
    const wh = world.raycast(_org, _dir, dist, _hit);
    if (wh) dist = wh.dist;
    const ah = combat.raycastActors(_org, _dir, dist, this, _ahit);
    this.enemyUnderCrosshair = null;
    if (ah) {
      dist = ah.dist;
      if (ah.actor.alive && ah.actor.kind === 'soldier' && ah.actor.team !== this.team) this.enemyUnderCrosshair = ah.actor;
    }
    this.aimDist = dist;
    this.aimPoint.copy(_org).addScaledVector(_dir, dist);
  }

  /** Nearest enemy to the crosshair inside the assist cone: {actor, angle, yaw, pitch, dist} or null. */
  _assistTarget() {
    if (!this._camReady) return null;
    lookDir(this.yaw, this.pitch, _dir);
    let best = null, bestA = AA.cone;
    const cam = this.camPos;
    for (const a of combat.actors) {
      if (!a.alive || a.kind !== 'soldier' || a.team === this.team) continue;
      a.chestPos(_sA);
      _sB.subVectors(_sA, cam);
      const d = _sB.length();
      if (d > AA.range || d < 1) continue;
      _sB.divideScalar(d);
      const ang = Math.acos(clamp(_sB.dot(_dir), -1, 1));
      // wider cone up close (a fixed angle is tiny at 2 m)
      const cone = Math.min(0.3, AA.cone * (1 + 6 / d));
      if (ang > cone || ang / cone >= bestA / AA.cone) continue;
      if (world.blocked(cam.x, cam.y, cam.z, _sA.x, _sA.y, _sA.z)) continue;
      bestA = (ang / cone) * AA.cone;
      best = _assist;
      best.actor = a; best.angle = ang; best.dist = d;
      best.yaw = Math.atan2(_sB.x, _sB.z);
      best.pitch = Math.asin(clamp(_sB.y, -1, 1));
    }
    return best;
  }

  _syncCharacter(dt) {
    const ch = this.character;
    if (!ch) return;
    ch.root.position.copy(this.pos);
    if (this.alive) {
      // the body faces the aim point (shoulder camera parallax) - far targets: just the camera yaw
      this.chestPos(_sC);
      const dx = this.aimPoint.x - _sC.x, dz = this.aimPoint.z - _sC.z;
      const horiz = Math.hypot(dx, dz);
      const target = horiz > 2.5 ? Math.atan2(dx, dz) : this.yaw;
      this.bodyYaw = dt > 0 ? this.bodyYaw + angleWrap(target - this.bodyYaw) * Math.min(1, P.turnSpeed * dt) : target;
      ch.root.rotation.y = this.bodyYaw;
      const pitch = horiz > 1.2 ? Math.atan2(this.aimPoint.y - _sC.y, horiz) : this.pitch;
      ch.setAim(pitch);
      const fwd = _v1.set(Math.sin(this.bodyYaw), 0, Math.cos(this.bodyYaw));
      const rgt = rightDir(this.bodyYaw, _v2);
      const lx = this.vel.x * rgt.x + this.vel.z * rgt.z, lz = this.vel.x * fwd.x + this.vel.z * fwd.z;
      ch.setLocomotion(this.speed, Math.atan2(lx, lz));
      const ws = this.weapon;
      let upper = 'aim';
      if (this._fireAnimT > 0 && this.switchT <= 0) upper = 'shoot';
      else if (this.switchT > 0 || (this.sprintT > 0.5 && !(ws && ws.reloading))) upper = 'loco';
      ch.setUpper(upper);
      ch.setVisible(!this.scoped);
    }
    ch.update(dt, false);
  }

  // ------------------------------------------------------------------ camera
  /** Place engine.camera (after AI and modes moved things this frame). */
  cameraUpdate(dt) {
    const cam = engine.camera;
    if (!cam) return;
    if (!this.alive) { this._deathCamera(dt, cam); return; }
    const ws = this.weapon;
    // shoulder offset blend: hip -> aim, hip -> sprint
    const a = this.aimT, sp = this.sprintT * (1 - a);
    _shoulder.fromArray(C.shoulder)
      .lerp(_sA.fromArray(C.aimShoulder), a)
      .lerp(_sB.fromArray(C.sprintShoulder), sp);
    const dir = lookDir(this.yaw, this.pitch, _dir);
    const right = rightDir(this.yaw, _v2);

    if (this.scoped) {
      this.eyePos(this.camPos);
      this.camPivot.copy(this.camPos);
      this._camReady = true;
      cam.position.copy(this.camPos);
    } else {
      // pivot above the feet, smoothed so steps and slides do not jitter the view
      _v3.set(this.pos.x, this.pos.y + _shoulder.y, this.pos.z);
      if (!this._camReady) this.camPivot.copy(_v3);
      else {
        this.camPivot.x = damp(this.camPivot.x, _v3.x, C.follow, dt);
        this.camPivot.y = damp(this.camPivot.y, _v3.y, C.follow, dt);
        this.camPivot.z = damp(this.camPivot.z, _v3.z, C.follow, dt);
      }
      // the shoulder point (side offset) - keep it out of walls first
      _sA.copy(this.camPivot);
      let side = _shoulder.x;
      _sC.copy(right);
      const sh = world.raycast(_sA, _sC, side + C.collideRadius, _hit, true);
      if (sh) side = Math.max(0, sh.dist - C.collideRadius);
      _sA.addScaledVector(right, side);
      // then back along the view direction
      const want = -_shoulder.z;
      _sC.copy(dir).negate();
      const back = world.raycast(_sA, _sC, want + C.collideRadius, _hit);
      let dist = want;
      if (back) dist = Math.max(0.25, back.dist - C.collideRadius);
      // pull in at once, ease back out
      this._camDist = !this._camReady || dist < this._camDist ? dist : damp(this._camDist, dist, 6, dt);
      this.camPos.copy(_sA).addScaledVector(_sC, this._camDist);
      if (this.camPos.y < 0.2) this.camPos.y = 0.2;
      this._camReady = true;
      cam.position.copy(this.camPos);
    }
    cam.up.copy(UP);
    _v1.copy(cam.position).add(dir);
    cam.lookAt(_v1);
    // field of view
    let fov = C.fov;
    fov = fov + ((ws ? ws.def.adsFov : C.aimFov) - fov) * a;     // each weapon has its own zoom
    fov += 5 * sp;
    this.fov = fov;
    if (Math.abs(cam.fov - fov) > 0.01) { cam.fov = fov; cam.updateProjectionMatrix(); }
    engine.setShadowFocus(this.pos);
    audio.setListener(cam);
  }

  _deathCamera(dt, cam) {
    // slow orbit, rising, looking at the body
    const t = this.deathT;
    const yaw = this._deathYaw + Math.PI + t * 0.25;
    const d = Math.min(4.5, 2.4 + t * 0.8);
    const h = Math.min(3.2, 1.6 + t * 0.6);
    _v1.set(this.pos.x + Math.sin(yaw) * d, this.pos.y + h, this.pos.z + Math.cos(yaw) * d);
    _v3.set(this.pos.x, this.pos.y + 0.6, this.pos.z);
    _v2.subVectors(_v1, _v3);
    const len = _v2.length();
    _v2.divideScalar(len);
    const hit = world.raycast(_v3, _v2, len, _hit);
    if (hit) _v1.copy(_v3).addScaledVector(_v2, Math.max(0.6, hit.dist - 0.25));
    cam.position.lerp(_v1, Math.min(1, dt * 3));
    cam.lookAt(_v3);
    if (Math.abs(cam.fov - C.fov) > 0.01) { cam.fov = C.fov; cam.updateProjectionMatrix(); }
    if (this.character) this.character.setVisible(true);
    audio.setListener(cam);
  }

  // ------------------------------------------------------------------ HUD helpers
  /** Crosshair cone half-angle (radians) right now. */
  get spreadAngle() {
    const ws = this.weapon;
    return ws ? ws.spread(this.aimT, this.moveAmount) : 0;
  }
  /** Crosshair gap in CSS pixels for a viewport height. */
  crosshairGap(viewH) {
    const half = THREE.MathUtils.degToRad(this.fov) / 2;
    return Math.max(3, (Math.tan(this.spreadAngle) / Math.tan(half)) * (viewH / 2));
  }
  /** Damage direction for the HUD indicator: angle (rad, 0 = ahead, + = right) of the last hit, or null. */
  damageAngle() {
    const f = this.lastDamage.from;
    if (!f || this.lastDamage.t > 1.6) return null;
    const dx = f.x - this.pos.x, dz = f.z - this.pos.z;
    return angleWrap(this.yaw - Math.atan2(dx, dz));
  }

  dispose() {
    combat.unregister(this);
    setWhizListener(null);
    this.clearInteractables();
    input.setAction(null);
    if (this.character) this.character.dispose();
    this.character = null;
  }
}
