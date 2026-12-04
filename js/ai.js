// ai.js - soldiers that patrol, hear and spot, react, take cover and peek, flank, hunt, dodge
// grenades, throw their own and shoot with believable, improving accuracy. Allies follow the
// player. Squads share what they know. Modes give orders: move / defend / hunt / patrol / follow.
//
// aiSystem.update(dt, ctx) once per frame after player.update and before player.cameraUpdate.
// ctx: {visibility (0.5..1, night lowers sight), allowHunt (bool: in a stalemate the last enemies
// come for the player), huntAfter (s without contact)}.

import * as THREE from 'three';
import { TUNING } from './config.js';
import { clamp, dampAngle, angleWrap, events, randRange, randInt, approach } from './util.js';
import { engine } from './engine.js';
import { audio } from './audio.js';
import { world, AGENT_RADIUS } from './world.js';
import { combat } from './combat.js';
import { Character } from './character.js';
import { WeaponState, fireWeapon, grenades } from './weapons.js';
import { fx } from './fx.js';

/*
 * reaction [min,max] s before the first shot after spotting. spread: aim error cone (rad) once focused;
 * focusTime: s until fully focused (starts 2.6x worse). dmgMul: damage dealt multiplier. sight: x TUNING.ai.sight.
 * burst [min,max] rounds, burstPause [min,max] s. grenade: chance to throw when the target hides.
 * flank / cover: tendencies. hearMul: hearing range. aimSpeed: how fast the aim follows (1/s). evade: grenade dodge chance.
 */
export const DIFFICULTY = {
  easy:   { label: 'Recruit', health: 85,  reaction: [0.75, 1.1],  spread: 0.052, focusTime: 2.6, dmgMul: 0.42, sight: 0.8,  fovDeg: 100, burst: [2, 4], burstPause: [0.8, 1.4],  headChance: 0.02, grenade: 0,    flank: 0.1,  cover: 0.35, hearMul: 0.7,  aimSpeed: 2.6, evade: 0.4 },
  normal: { label: 'Regular', health: 100, reaction: [0.5, 0.8],   spread: 0.036, focusTime: 2.0, dmgMul: 0.55, sight: 1,    fovDeg: 115, burst: [3, 5], burstPause: [0.45, 0.95], headChance: 0.05, grenade: 0.12, flank: 0.25, cover: 0.55, hearMul: 1,    aimSpeed: 3.8, evade: 0.7 },
  hard:   { label: 'Veteran', health: 110, reaction: [0.34, 0.55], spread: 0.03,  focusTime: 1.5, dmgMul: 0.66, sight: 1.1,  fovDeg: 125, burst: [3, 6], burstPause: [0.4, 0.85], headChance: 0.08, grenade: 0.22, flank: 0.4,  cover: 0.7,  hearMul: 1.2,  aimSpeed: 5,   evade: 0.85 },
  elite:  { label: 'Elite',   health: 125, reaction: [0.24, 0.4],  spread: 0.024, focusTime: 1.1, dmgMul: 0.78, sight: 1.2,  fovDeg: 135, burst: [4, 7], burstPause: [0.3, 0.7],  headChance: 0.12, grenade: 0.3,  flank: 0.5,  cover: 0.8,  hearMul: 1.35, aimSpeed: 6.5, evade: 0.95 },
  ally:   { label: 'Ally',    health: 130, reaction: [0.35, 0.55], spread: 0.03,  focusTime: 1.4, dmgMul: 0.75, sight: 1.05, fovDeg: 130, burst: [3, 5], burstPause: [0.45, 0.9], headChance: 0.06, grenade: 0,    flank: 0,    cover: 0.5,  hearMul: 1,    aimSpeed: 5,   evade: 0.9 },
};

/** Preferred fighting distance per weapon class [min, max] m. */
export const BAND = { pistol: [4, 16], smg: [4, 16], ar: [8, 28], rifle: [12, 40], shotgun: [2, 8], sniper: [22, 75] };
export const SPEED = { walk: 1.6, jog: 3.6, run: 5.0, strafe: 2.4, peek: 2.2 };

/*
 * Enemy archetypes on top of the difficulty table (same realistic soldier mesh, kitted + tinted):
 * heavy: armour (body hits x armor, headshots / explosives full), slow, long LMG bursts, heavy footsteps.
 * rusher: red helmet band, bark ~1 s before a zig-zag sprint charge, low health.
 * laser: sniper with a visible laser that sweeps, then locks for ~1.5 s before the shot; breaking line of sight resets it.
 * grenadier: more grenades, throws more often (cooking telegraph, arc, ground ring, beeps - see weapons.js / fx.js).
 */
export const ARCHETYPES = {
  heavy: { label: 'Heavy', healthMul: 1.25, armor: 0.25, speedMul: 0.6, scale: 1.1, radius: 0.4,
    tint: { color: 0x58626e, strength: 0.55 }, diff: { cover: 0.1, flank: 0, burst: [9, 15], burstPause: [0.7, 1.2], grenade: 0, evade: 0.25 } },
  rusher: { label: 'Rusher', healthMul: 0.7, speedMul: 1.1, diff: { cover: 0.12, flank: 0.5, evade: 0.6, reaction: [0.3, 0.5] } },
  laser: { label: 'Sniper', healthMul: 0.9 },
  grenadier: { label: 'Grenadier', healthMul: 1, grenades: 3, diff: { grenade: 0.8 } },
};
const LASER = { sweep: 1.1, lock: 1.5, cooldown: 2.2, resweep: 0.7 };
const RUSH = { bark: 1.0, charge: 4.2, speed: 5.8, minD: 5, maxD: 32, cd: [5, 8] };

const CALM = new Set(['guard', 'patrol', 'move', 'follow']);
const COMBAT = new Set(['engage', 'cover', 'flank', 'hunt', 'evade', 'hold', 'charge']);
const UP = new THREE.Vector3(0, 1, 0);

const _eye = new THREE.Vector3();
const _tp = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _mz = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _gv = new THREE.Vector3();
const _hit = {};

function hdist(a, b) { return Math.hypot(a.x - b.x, a.z - b.z); }

// ------------------------------------------------------------------ squad
export class Squad {
  constructor(team, name = '') {
    this.team = team;
    this.name = name;
    this.members = [];
    this.threat = { pos: new THREE.Vector3(), t: -99, actor: null };
  }
  add(a) { if (!this.members.includes(a)) this.members.push(a); a.squad = this; return a; }
  remove(a) { const i = this.members.indexOf(a); if (i >= 0) this.members.splice(i, 1); if (a.squad === this) a.squad = null; }
  /** How many members can currently see an enemy. */
  engagedCount() { let n = 0; for (const m of this.members) if (m.alive && m.targetVisible) n++; return n; }
  /** Roles from weapons: sniper, rusher (shotgun / smg), one flanker among the riflemen. */
  assignRoles() {
    let flanker = false;
    for (const m of this.members) {
      const c = m.ws.def.cls;
      if (m.roleFixed) continue;
      if (c === 'sniper') m.role = 'sniper';
      else if (c === 'shotgun' || c === 'smg') m.role = 'rusher';
      else if (!flanker && this.members.length >= 3) { m.role = 'flanker'; flanker = true; }
      else m.role = 'rifleman';
    }
  }
  /** A member spotted `actor` at pos: nearby members learn about it after a short delay. */
  share(from, actor, pos) {
    this.threat.pos.copy(pos); this.threat.t = aiSystem.time; this.threat.actor = actor;
    for (const m of this.members) {
      if (m === from || !m.alive) continue;
      if (hdist(m.pos, from.pos) > TUNING.ai.alertShare) continue;
      m.alertFrom(actor, pos, randRange(0.3, 0.9));
    }
  }
}

// ------------------------------------------------------------------ agent
let nextAgent = 0;

export class Agent {
  /**
   * o: {charKey, tint, team='viper', weapon='ar_q1', difficulty='normal', pos, yaw, role, health,
   *     order: {type, pos, radius, route, target}, route (Vector3[] patrol), name}
   */
  constructor(o = {}) {
    this.kind = 'soldier';
    this.isPlayer = false;
    this.team = o.team || 'viper';
    this.alive = true;
    this.index = nextAgent++;
    this.name = o.name || `${this.team}-${this.index}`;
    this.diff = DIFFICULTY[o.difficulty] || DIFFICULTY[this.team === 'onyx' ? 'ally' : 'normal'];
    this.arch = ARCHETYPES[o.arch] ? o.arch : null;
    const A = this.arch ? ARCHETYPES[this.arch] : null;
    if (A && A.diff) this.diff = { ...this.diff, ...A.diff };
    this.maxHealth = Math.round((o.health ?? this.diff.health) * (A ? A.healthMul : 1));
    this.health = this.maxHealth;
    this.radius = A && A.radius ? A.radius : 0.34;
    const scale = o.scale ?? (A && A.scale ? A.scale : 1);
    this.height = 1.8 * scale;
    this.boss = o.boss || null;                       // act boss id (finale.js): bigger, own colours, amber command band
    this.armor = A && A.armor ? A.armor : 0;            // combat.damage: body-hit multiplier
    this.speedMul = A && A.speedMul ? A.speedMul : 1;
    this.hasHead = true;
    this.damageMul = this.diff.dmgMul * (o.dmgMul ?? 1);
    this.pos = o.pos ? new THREE.Vector3(o.pos.x, 0, o.pos.z) : new THREE.Vector3();
    this.home = this.pos.clone();
    this.role = o.role || 'rifleman';
    this.roleFixed = !!o.role;

    const tint = o.bossTint || (A && A.tint ? A.tint : o.tint || null);
    const tintKey = o.bossTint ? `boss:${this.boss}` : A && A.tint ? `arch:${this.arch}` : o.tintKey || this.team;
    this.character = new Character(o.charKey || 'soldier_ccby', { team: this.team, tint, tintKey });
    this.character.root.position.copy(this.pos);
    if (scale !== 1) this.character.root.scale.setScalar(scale);
    (engine.levelRoot || engine.scene).add(this.character.root);
    this.ws = new WeaponState(o.weapon || 'ar_q1', o.upgrades || {});
    this.ws.reserve = 1e6;
    this.character.attachWeapon(this.ws.def.model, this.ws.def.cls, {});
    this.kit = this.arch ? this.character.addKit(this.arch) : {};
    if (this.boss) Object.assign(this.kit, this.character.addKit('boss'));
    // archetype state
    this.rushPhase = ''; this.rushT = 0; this.rushCd = randRange(1.5, 3.5); this.zigT = 0; this.zigSide = 1;
    this.lzPhase = 'idle'; this.lzT = 0; this.lzCd = 0; this.laser = this.arch === 'laser' ? fx.laser(this) : null;
    this._cook = null;
    this.blindT = 0;              // flashbang: can't see, stops shooting, staggers

    this.yaw = o.yaw || 0;
    this.homeYaw = this.yaw;
    this.aimYaw = this.yaw;
    this.aimPitch = 0;
    this.vel = new THREE.Vector3();
    this.speed = 0;

    // perception
    this.target = null;            // actor we fight (seen or last known)
    this.targetVisible = false;
    this.sinceSeen = 99;
    this.lastKnown = new THREE.Vector3();
    this.awareness = 0;            // 0..1 towards spotting a candidate
    this.candidate = null;
    this.alert = 0;                // 0 calm .. 1 alarmed
    this.reactT = 0;
    this.focus = 0;
    this.aimHead = false;
    this._percT = Math.random() * 0.2;
    this._alertDelay = -1;
    this._alertActor = null;
    this._alertPos = new THREE.Vector3();
    this.hitT = 99;

    // shooting
    this.burstLeft = 0;
    this.burstPauseT = randRange(0.2, 0.6);
    this.shotT = 0;
    this.firedT = 9;
    this.grenadesLeft = A && A.grenades ? A.grenades : this.diff.grenade > 0 ? (this.diff.grenade >= 0.3 ? 2 : 1) : 0;
    this.grenadeCd = this.arch === 'grenadier' ? randRange(3, 6) : randRange(5, 10);

    // movement
    this.path = [];
    this.pathI = 0;
    this.goal = new THREE.Vector3();
    this.hasGoal = false;
    this._needPath = false;
    this.moveSpeed = 0;
    this.arrived = false;
    this.pathFailed = false;
    this._stuckT = 0;
    this._stuckRef = new THREE.Vector3().copy(this.pos);
    this._stuckN = 0;
    this._stepAcc = 0;

    // behaviour
    this.state = 'guard';
    this.stateT = 0;
    this.decideT = 0;
    this.order = null;
    this.route = o.route || null;
    this.routeI = 0;
    this.waitT = 0;
    this.lookT = 0;
    this.searchN = 0;
    this.cover = null;
    this.coverPhase = '';
    this.coverT = 0;
    this.peeks = 0;
    this.peekOk = false;
    this.peekPos = new THREE.Vector3();
    this.flankPos = new THREE.Vector3();
    this.evadeT = 0;
    this._evaded = null;
    this.investigatePos = new THREE.Vector3();
    this.deadT = 0;
    this.squad = null;

    combat.register(this);
    if (o.order) this.setOrder(o.order);
    else if (this.route && this.route.length) this._enter('patrol');
    else this._enter('guard');
  }

  // ------------------------------------------------------------------ actor contract
  headPos(out) { return this.character.headPos(out); }
  chestPos(out) { return this.character.chestPos(out); }
  eyePos(out) { this.character.headPos(out); out.y -= 0.1; return out; }

  onDamaged(info, dealt) {
    this.hitT = 0;
    const src = info.source;
    let side = 0;
    if (src && src.pos) {
      _v1.subVectors(src.pos, this.pos);
      side = Math.sign(_v1.x * -Math.cos(this.aimYaw) + _v1.z * Math.sin(this.aimYaw));
    }
    this.character.playHit(clamp(dealt / 30, 0.4, 1.6), side);
    if (src && src.isPlayer) this.character.flash(TUNING.juice.hitFlash);
    if (src && src.team !== this.team && src.alive) {
      if (!this.targetVisible || !this.target) {
        this._acquire(src, true);
        this.lastKnown.copy(src.pos);
        this.sinceSeen = 0.5;
      }
      this.alert = 1;
      if (this.state !== 'cover' || this.coverPhase === 'hide') this.decideT = Math.min(this.decideT, 0.15);
      if (this.squad) this.squad.share(this, src, src.pos);
    }
  }

  onKilled(info = {}) {
    this.alive = false;
    this.state = 'dead';
    this.deadT = 0;
    this.targetVisible = false;
    this.ws.cancelReload();
    world.releaseCover(this);
    this.cover = null;
    this._cook = null;
    this.rushPhase = '';
    if (this.laser) { fx.releaseLaser(this.laser); this.laser = null; }
    const src = info.source;
    if (src && src.isPlayer && info.part === 'head') {
      // headshot kill: the helmet comes off (a small prop), metallic tink
      this.headPos(_v1);
      _v2.set(this.pos.x - src.pos.x, 0, this.pos.z - src.pos.z).normalize();
      fx.helmetPop(_v1, _v2, this.arch === 'heavy' ? 0x5b6470 : null);
      audio.play3D('tink', _v1, { range: 60, volume: 1 });
    }
    this.character.die();
    if (src && src.isPlayer) { this.character.flash(TUNING.juice.hitFlash); this.character.freeze(TUNING.juice.hitstop); }
    combat.unregister(this);
  }

  // ------------------------------------------------------------------ orders (modes)
  /**
   * {type: 'move'|'defend'|'hunt'|'patrol'|'follow'|'guard', pos?, radius?, yaw?, route?, target?, rush?}
   * move + rush: keep running to pos even under fire (shooting on the way) - objectives like a planted charge.
   */
  setOrder(o) {
    this.order = o ? { ...o, pos: o.pos ? new THREE.Vector3(o.pos.x, 0, o.pos.z) : null } : null;
    if (!o) { this._calm(); return; }
    if (o.type === 'patrol' && o.route) { this.route = o.route; this.routeI = 0; }
    if (o.type === 'hunt') {
      if (o.target) { this.target = o.target; this.lastKnown.copy(o.target.pos); }
      else if (o.pos) this.lastKnown.copy(this.order.pos);
      this.alert = 1;
      this._enter('hunt');
      if (o.target && o.target.isPlayer) this._huntPlayer = true;     // keeps tracking the player
      return;
    }
    if (o.type === 'move' && o.rush && o.pos) { this._enter('move'); this._go(this.order.pos, SPEED.run); return; }
    if (!COMBAT.has(this.state) || this.state === 'hunt') this._calm();
  }

  /** Another squad member's report. */
  alertFrom(actor, pos, delay = 0.5) {
    if (!this.alive || this.targetVisible) return;
    this._alertDelay = delay;
    this._alertActor = actor;
    this._alertPos.copy(pos);
  }

  /** Something was heard at (x,z). loud: shots / explosions. */
  hear(n, d) {
    if (!this.alive || this.targetVisible) return;
    const loud = n.radius > 20;
    const err = d * (loud ? 0.12 : 0.25);
    this.investigatePos.set(n.x + randRange(-err, err), 0, n.z + randRange(-err, err));
    this.alert = Math.max(this.alert, loud ? 1 : 0.55);
    if (n.source && n.source.alive && n.source.team !== this.team && loud && d < n.radius * 0.5) {
      this.target = n.source;
      this.lastKnown.copy(this.investigatePos);
      this.sinceSeen = Math.min(this.sinceSeen, 3);
    }
    if (CALM.has(this.state) || this.state === 'investigate') {
      if (this.order && this.order.type === 'defend') { this.lookT = 0; this.lastKnown.copy(this.investigatePos); this.guardFace = true; }
      else this._enter('investigate');
    }
    this.awareness = Math.max(this.awareness, loud ? 0.45 : 0.2);
  }

  // ------------------------------------------------------------------ state helpers
  _enter(state) {
    if (this.state === 'cover' && state !== 'cover') { world.releaseCover(this); this.cover = null; }
    this.state = state;
    this.stateT = 0;
    this.arrived = false;
    this._huntPlayer = false;
    switch (state) {
      case 'guard': this._stop(); this.lookT = 0; break;
      case 'patrol': this._stop(); this.waitT = 0; break;
      case 'investigate': this._go(this.investigatePos, this.alert > 0.7 ? SPEED.jog : SPEED.walk * 1.25); this.lookT = 0; break;
      case 'hunt': this.searchN = 0; this.lookT = 0; this._go(this.lastKnown, SPEED.jog); break;
      case 'hold': this._stop(); this.lookT = 0; break;
      default: break;
    }
  }

  /** Back to what the order says when there is nothing to fight. */
  _calm() {
    const o = this.order;
    if (o && o.type === 'move' && o.pos) { this._enter('move'); this._go(o.pos, SPEED.jog); return; }
    if (o && o.type === 'follow' && o.target) { this._enter('follow'); return; }
    if ((o && o.type === 'patrol') || (this.route && this.route.length && !(o && o.type === 'defend'))) { this._enter('patrol'); return; }
    this._enter('guard');
    if (o && (o.type === 'defend' || o.type === 'guard') && o.pos && hdist(this.pos, o.pos) > (o.radius || 4)) this._go(o.pos, SPEED.jog);
  }

  _acquire(actor, instant = false) {
    const fresh = this.target !== actor || this.sinceSeen > 4;
    this.target = actor;
    this.awareness = 1;
    this.alert = 1;
    if (fresh) {
      this.reactT = instant ? randRange(this.diff.reaction[0] * 0.5, this.diff.reaction[1] * 0.6) : randRange(this.diff.reaction[0], this.diff.reaction[1]);
      this.focus = 0;
      this.burstLeft = 0;
      this.burstPauseT = 0;
      if (actor.isPlayer) events.emit('ai:spotted', { agent: this, target: actor });
    }
    if (!COMBAT.has(this.state)) this.decideT = 0;
  }

  // ------------------------------------------------------------------ movement
  _go(p, speed) {
    if (this.hasGoal && hdist(this.goal, p) < 0.6 && !this.pathFailed) { this.moveSpeed = speed; return; }
    this.goal.set(p.x, 0, p.z);
    this.moveSpeed = speed;
    this.hasGoal = true;
    this._needPath = true;
    this.arrived = false;
    this.pathFailed = false;
    this._stuckT = 0;
  }
  _stop() { this.hasGoal = false; this._needPath = false; this.path.length = 0; }
  /** Flashbanged for `sec` seconds: drops what it was doing, then wakes up fully alert. */
  blind(sec) {
    if (!this.alive || sec <= 0) return;
    this.blindT = Math.max(this.blindT, sec);
    this._cook = null;
    this.burstLeft = 0;
    if (this.rushPhase) { this.rushPhase = ''; if (this.kit && this.kit.stripe) this.kit.stripe.emissiveIntensity = 0.6; }
    if (this.lzPhase === 'sweep' || this.lzPhase === 'lock') { this.lzPhase = 'idle'; this.lzCd = 1; }
    aiSystem.releaseToken(this);
    this._stop();
  }

  _steer(dt) {
    if (this.hasGoal && this._needPath && aiSystem._pathBudget > 0) {
      aiSystem._pathBudget--;
      this._needPath = false;
      const p = world.findPath(this.pos, this.goal, this.path);
      if (!p || !p.length) { this.hasGoal = false; this.path.length = 0; this.pathFailed = true; }
      else this.pathI = 0;
    }
    let dx = 0, dz = 0, sp = 0;
    if (this.hasGoal && !this._needPath && this.path.length) {
      let wp = this.path[this.pathI];
      let d = hdist(wp, this.pos);
      while (d < 0.35 && this.pathI < this.path.length - 1) { this.pathI++; wp = this.path[this.pathI]; d = hdist(wp, this.pos); }
      if (this.pathI >= this.path.length - 1 && d < 0.4) {
        this.hasGoal = false; this.path.length = 0; this.arrived = true;
      } else if (d > 1e-4) {
        dx = (wp.x - this.pos.x) / d; dz = (wp.z - this.pos.z) / d;
        sp = this.moveSpeed * this.speedMul * (this.pathI >= this.path.length - 1 ? Math.min(1, 0.35 + d / 1.2) : 1);
      }
    }
    // separation from other soldiers
    let sx = 0, sz = 0;
    for (const a of aiSystem.agents) {
      if (a === this || !a.alive) continue;
      const ex = this.pos.x - a.pos.x, ez = this.pos.z - a.pos.z;
      const d2 = ex * ex + ez * ez;
      if (d2 > 1.0 || d2 < 1e-6) continue;
      const d = Math.sqrt(d2), f = (1 - d) / d;
      sx += ex * f; sz += ez * f;
    }
    const p = aiSystem.player;
    if (p && p.alive) {
      const ex = this.pos.x - p.pos.x, ez = this.pos.z - p.pos.z, d2 = ex * ex + ez * ez;
      if (d2 < 0.8 && d2 > 1e-6) { const d = Math.sqrt(d2), f = (0.9 - d) / d; sx += ex * f * 1.5; sz += ez * f * 1.5; }
    }
    const tx = dx * sp + sx * 2.2, tz = dz * sp + sz * 2.2;
    const acc = 14 * dt;
    this.vel.x = approach(this.vel.x, tx, acc);
    this.vel.z = approach(this.vel.z, tz, acc);
    const ox = this.pos.x, oz = this.pos.z;
    if (this.vel.x || this.vel.z) world.moveCircle(this.pos, this.radius, this.vel.x * dt, this.vel.z * dt, this.height);
    const mx = this.pos.x - ox, mz = this.pos.z - oz;
    this.speed = dt > 0 ? Math.hypot(mx, mz) / dt : 0;
    if (dt > 0) { this.vel.x = mx / dt; this.vel.z = mz / dt; }
    // stuck: trying to move but not getting anywhere
    if (this.hasGoal && sp > 0.5) {
      this._stuckT += dt;
      if (this._stuckT > 1.3) {
        if (hdist(this.pos, this._stuckRef) < 0.3) {
          this._stuckN++;
          if (this._stuckN >= 3) { this._stop(); this.pathFailed = true; this._stuckN = 0; }
          else {
            const side = world.randomNavPoint(this.pos, 1.6);
            if (side && this._stuckN === 2) { this.path.length = 0; this.path.push(side, this.goal.clone()); this.pathI = 0; }
            else this._needPath = true;
          }
        } else this._stuckN = 0;
        this._stuckT = 0;
        this._stuckRef.copy(this.pos);
      }
    } else { this._stuckT = 0; this._stuckRef.copy(this.pos); }
    // footsteps the player can hear
    this._stepAcc += this.speed * dt;
    if (this._stepAcc > (this.speed > 3 ? 1.55 : 1.2) * (this.arch === 'heavy' ? 0.75 : 1) && this.speed > 0.6) {
      this._stepAcc = 0;
      if (this.arch === 'heavy') audio.play3D('heavy_step', this.pos, { range: 36, volume: 1 });     // telegraph: you hear him coming
      else audio.play3D('step', this.pos, { range: 24, volume: this.speed > 3 ? 0.9 : 0.6, surface: world.groundSurface });
    }
  }

  // ------------------------------------------------------------------ perception
  _perceive(interval, ctx) {
    this.eyePos(_eye);
    const sight = TUNING.ai.sight * this.diff.sight * (ctx.visibility ?? 1);
    const halfFov = (this.diff.fovDeg * Math.PI) / 360;
    let best = null, bestD = Infinity;
    for (const e of combat.actors) {
      if (!e.alive || e.kind !== 'soldier' || e.team === this.team || e.team === 'neutral') continue;
      const dx = e.pos.x - this.pos.x, dz = e.pos.z - this.pos.z;
      const d = Math.hypot(dx, dz);
      const tracking = e === this.target && this.sinceSeen < 2;
      if (d > sight * (tracking ? 1.25 : 1)) continue;
      if (!tracking && d > 3.2) {
        const ang = Math.abs(angleWrap(Math.atan2(dx, dz) - this.aimYaw));
        if (ang > halfFov) continue;
      }
      e.chestPos(_tp);
      if (world.blocked(_eye.x, _eye.y, _eye.z, _tp.x, _tp.y, _tp.z)) {
        e.headPos(_tp);
        if (world.blocked(_eye.x, _eye.y, _eye.z, _tp.x, _tp.y, _tp.z)) continue;
      }
      if (aiSystem.smokes.length && aiSystem.smokeBlocks(_eye, _tp)) continue;
      const score = d - (e === this.target ? 6 : 0) - (e.isPlayer ? 2 : 0);
      if (score < bestD) { bestD = score; best = e; }
    }
    if (best && best === this.target && this.awareness >= 1) {
      if (this.sinceSeen > 1.5 && (this.state === 'hunt' || this.state === 'hold' || this.state === 'flank')) this.decideT = Math.min(this.decideT, 0.15);
      this.targetVisible = true;
      this.sinceSeen = 0;
      this.lastKnown.copy(best.pos);
      return;
    }
    this.targetVisible = false;
    this.sinceSeen += interval;
    if (best) {
      if (best !== this.candidate) { this.candidate = best; this.awareness = Math.min(this.awareness, 0.5); }
      const d = hdist(best.pos, this.pos);
      const f = Math.max(0, 1 - d / sight);
      let rate = (0.35 + 2.6 * f * Math.sqrt(f)) * (this.alert > 0.5 ? 2 : 1);
      if (best.isPlayer && best.sprinting) rate *= 1.3;
      if ((best._sinceShot ?? best.firedT ?? 9) < 0.5) rate *= 2.5;      // muzzle flashes give people away
      this.awareness += rate * interval;
      if (this.awareness >= 1) {
        this._acquire(best);
        this.targetVisible = true;
        this.sinceSeen = 0;
        this.lastKnown.copy(best.pos);
        if (this.squad) this.squad.share(this, best, best.pos);
      } else if (this.awareness > 0.35 && CALM.has(this.state) && !(this.order && this.order.type === 'defend')) {
        // something moved over there: look closer
        this.investigatePos.copy(best.pos);
        this.alert = Math.max(this.alert, 0.5);
        this._enter('investigate');
      } else if (this.awareness > 0.2) {
        this.lastKnown.copy(best.pos);
        this.guardFace = true;
      }
    } else {
      this.awareness = Math.max(0, this.awareness - interval * 0.25);
      if (this.target && !this.target.alive) { this.target = null; }
    }
  }

  _checkGrenades() {
    if (this.state === 'evade') return;
    for (const g of grenades.active) {
      if (g === this._evaded) continue;
      const d = hdist(g.pos, this.pos);
      if (d > TUNING.combat.grenadeRadius + 1 || g.fuse > 2.6) continue;
      this._evaded = g;
      if (Math.random() > this.diff.evade) continue;
      let ax = this.pos.x - g.pos.x, az = this.pos.z - g.pos.z;
      const l = Math.hypot(ax, az) || 1;
      ax /= l; az /= l;
      _v1.set(this.pos.x + ax * 7, 0, this.pos.z + az * 7);
      const p = world.randomNavPoint(_v1, 2.5) || _v1;
      this._enter('evade');
      this.evadeT = 2.4;
      this._go(p, SPEED.run);
      return;
    }
  }

  // ------------------------------------------------------------------ decisions
  _decideEngage() {
    this.decideT = randRange(1.3, 2.6);
    const tp = this.targetVisible ? this.target.pos : this.lastKnown;
    const d = hdist(tp, this.pos);
    const band = BAND[this.ws.def.cls] || BAND.ar;
    const hpR = this.health / this.maxHealth;
    const o = this.order;
    const leash = this._leash();
    if (this.arch === 'grenadier' && this.targetVisible && Math.random() < 0.6 && this._tryGrenade(tp)) return;
    if (!this.targetVisible && this.sinceSeen > 2.5) {
      if (this.sinceSeen > 1.5 && this.sinceSeen < 7 && this._tryGrenade(this.lastKnown)) return;
      if (leash || this.role === 'sniper') { this._enter('hold'); if (leash && hdist(this.pos, leash.pos) > leash.r) this._go(leash.pos, SPEED.jog); return; }
      this._enter('hunt');
      return;
    }
    const underFire = this.hitT < 1.5;
    if ((hpR < 0.6 || underFire || this.role === 'sniper' || (o && o.type === 'defend')) && Math.random() < this.diff.cover && this._tryCover(tp)) return;
    if (!leash && this.role !== 'sniper' && d > 9 && this.squad && this.squad.engagedCount() >= 2 &&
        Math.random() < this.diff.flank * (this.role === 'flanker' ? 1.8 : 1) && this._tryFlank(tp)) return;
    if (this.state !== 'engage') this._enter('engage');
    // distance management
    const mid = (band[0] + band[1]) / 2;
    let goal = null, speed = SPEED.strafe;
    if (d > band[1] && this.role !== 'sniper') {
      const k = (d - mid) / d;
      _v1.set(this.pos.x + (tp.x - this.pos.x) * k, 0, this.pos.z + (tp.z - this.pos.z) * k);
      goal = world.randomNavPoint(_v1, 2.5);
      speed = this.role === 'rusher' ? SPEED.run : SPEED.jog;
    } else if (d < band[0]) {
      _v1.set(this.pos.x - (tp.x - this.pos.x) / d * 4, 0, this.pos.z - (tp.z - this.pos.z) / d * 4);
      if (world.walkableLine(this.pos.x, this.pos.z, _v1.x, _v1.z)) goal = _v1.clone();
    } else if (this.role !== 'sniper') {
      const px = -(tp.z - this.pos.z) / d, pz = (tp.x - this.pos.x) / d;
      const side = Math.random() < 0.5 ? -1 : 1;
      for (const s of [side, -side]) {
        const step = randRange(2, 4.5);
        const gx = this.pos.x + px * s * step, gz = this.pos.z + pz * s * step;
        if (world.walkableLine(this.pos.x, this.pos.z, gx, gz)) { goal = new THREE.Vector3(gx, 0, gz); break; }
      }
    }
    if (goal && leash && hdist(goal, leash.pos) > leash.r + 3) goal = null;
    if (goal) this._go(goal, speed); else this._stop();
  }

  /** Area this agent must stay in ({pos, r}) or null. */
  _leash() {
    const o = this.order;
    if (!o) return null;
    if (o.type === 'defend' && o.pos) { this._leashTmp = this._leashTmp || { pos: new THREE.Vector3(), r: 0 }; this._leashTmp.pos.copy(o.pos); this._leashTmp.r = (o.radius || 6) + 6; return this._leashTmp; }
    if (o.type === 'follow' && o.target && o.target.alive) { this._leashTmp = this._leashTmp || { pos: new THREE.Vector3(), r: 0 }; this._leashTmp.pos.copy(o.target.pos); this._leashTmp.r = 14; return this._leashTmp; }
    return null;
  }

  _tryCover(tp) {
    const cp = world.findCover(this.pos, tp, { agent: this, maxDist: this.role === 'sniper' ? 20 : 12, preferFull: this.ws.def.cls !== 'sniper' });
    if (!cp) return false;
    const leash = this._leash();
    if (leash && hdist(cp, leash.pos) > leash.r) return false;
    this._enter('cover');
    world.reserveCover(cp, this);
    this.cover = cp;
    this.coverPhase = 'move';
    this.peeks = 0;
    this._computePeek(cp);
    _v1.set(cp.x, 0, cp.z);
    this._go(_v1, SPEED.run);
    return true;
  }

  _computePeek(cp) {
    this.peekOk = false;
    if (!cp.full) { this.peekPos.set(cp.x, 0, cp.z); this.peekOk = true; return; }   // low cover: shoot over it
    const c = cp.collider, off = AGENT_RADIUS + 0.4;
    const cand = cp.nx !== 0
      ? [[cp.x, c.minZ - off], [cp.x, c.maxZ + off]]
      : [[c.minX - off, cp.z], [c.maxX + off, cp.z]];
    cand.sort((a, b) => Math.hypot(a[0] - cp.x, a[1] - cp.z) - Math.hypot(b[0] - cp.x, b[1] - cp.z));
    for (const [x, z] of cand) {
      if (Math.hypot(x - cp.x, z - cp.z) > 3.5) continue;
      if (!world.isWalkable(x, z) || !world.walkableLine(cp.x, cp.z, x, z)) continue;
      this.peekPos.set(x, 0, z);
      this.peekOk = true;
      return;
    }
  }

  _coverValid(tp) {
    const cp = this.cover;
    if (!cp) return false;
    const tx = tp.x - cp.x, tz = tp.z - cp.z, dt = Math.hypot(tx, tz) || 1;
    return (cp.nx * tx + cp.nz * tz) / dt <= -0.15 && dt > 3;
  }

  _tryFlank(tp) {
    const d = hdist(tp, this.pos) || 1;
    const ux = (this.pos.x - tp.x) / d, uz = (this.pos.z - tp.z) / d;
    const side = Math.random() < 0.5 ? -1 : 1;
    _v1.set(tp.x + -uz * side * 12 + ux * 5, 0, tp.z + ux * side * 12 + uz * 5);
    const p = world.randomNavPoint(_v1, 3);
    if (!p) return false;
    const leash = this._leash();
    if (leash && hdist(p, leash.pos) > leash.r) return false;
    this._enter('flank');
    this.flankPos.copy(p);
    this._go(p, SPEED.run);
    return true;
  }

  /** Lob a grenade at pos if the arc is clear and no ally is near the blast. */
  _tryGrenade(pos) {
    if (this.grenadesLeft <= 0 || this.grenadeCd > 0 || this._cook || Math.random() > this.diff.grenade) return false;
    if (this.team !== 'onyx' && aiSystem.grenadesBusy() >= aiSystem.grenadeCap) { this.grenadeCd = 2; return false; }
    const d = hdist(pos, this.pos);
    if (d < 8 || d > 26) return false;
    for (const a of combat.alliesOf(this.team)) if (hdist(a.pos, pos) < TUNING.combat.grenadeRadius + 1) return false;
    this.headPos(_v2);
    _v2.y += 0.1;
    for (const ang of [0.62, 0.85, 1.05]) {
      const v = grenades.launchVelocity(_v2, _tp.set(pos.x, 0.1, pos.z), _gv, ang, 18);
      if (!v) continue;
      _dir.copy(v).normalize();
      if (world.raycast(_v2, _dir, 2.5, _hit, true)) continue;
      const flight = d / (v.length() * Math.cos(ang));
      // cook for a moment first (pin sound, the thrower stops) - the telegraph before the throw
      this._cook = { t: 0.65, from: _v2.clone(), vel: v.clone(), fuse: Math.max(1.2, flight + 0.45), flight };
      this.grenadesLeft--;
      this.grenadeCd = this.arch === 'grenadier' ? 9 : 14;
      this._stop();
      audio.play3D('pin', _v2, { range: 30, volume: 1 });
      this.aimYaw = Math.atan2(pos.x - this.pos.x, pos.z - this.pos.z);
      return true;
    }
    this.grenadeCd = 3;
    return false;
  }

  // ------------------------------------------------------------------ per frame
  update(dt, ctx) {
    const ch = this.character;
    const far = !!(engine.camera && engine.camera.position.distanceToSquared(this.pos) > 28 * 28);
    if (!this.alive) {
      this.deadT += dt;
      if (this.deadT < 4) ch.update(dt, far);
      return;
    }
    if (!aiSystem.active) { ch.root.position.copy(this.pos); ch.setLocomotion(0, 0); ch.update(dt, far); return; }
    this.stateT += dt;
    this.hitT += dt;
    this.firedT += dt;
    if (this.reactT > 0) this.reactT -= dt;
    if (this.grenadeCd > 0) this.grenadeCd -= dt;
    if (this.decideT > 0) this.decideT -= dt;
    if (this.shotT > 0) this.shotT -= dt;
    if (this.ws.update(dt) === 'reloaded') this.burstLeft = 0;

    // squad report arriving
    if (this._alertDelay >= 0) {
      this._alertDelay -= dt;
      if (this._alertDelay < 0 && !this.targetVisible && this._alertActor && this._alertActor.alive) {
        this.target = this._alertActor;
        this.lastKnown.copy(this._alertPos);
        this.sinceSeen = Math.min(this.sinceSeen, 2);
        this.alert = 1;
        this.awareness = Math.max(this.awareness, 0.6);
        if (CALM.has(this.state) || this.state === 'investigate') {
          if (this._leash()) { this._enter('guard'); this.guardFace = true; }
          else { this.investigatePos.copy(this._alertPos); this._enter('investigate'); }
        }
      }
    }

    // flashbanged: stagger in place, no sight, no shooting
    if (this.blindT > 0) {
      this.blindT -= dt;
      this.targetVisible = false;
      this.aimYaw += Math.sin(this.stateT * 2.3 + this.index) * dt * 1.4;
      this.aimPitch = approach(this.aimPitch, -0.35, dt * 2);
      if (this.laser) this._laserIdle(dt);
      if (this.blindT <= 0) { this.awareness = Math.max(this.awareness, 0.7); this.alert = 1; this.decideT = 0; this.reactT = 0.3; }
      ch.root.position.copy(this.pos);
      ch.root.rotation.y = this.aimYaw;
      ch.setLocomotion(0, 0);
      ch.setAim(this.aimPitch);
      ch.setUpper('loco');
      ch.update(dt, far);
      return;
    }

    // perception (staggered)
    this._percT -= dt;
    if (this._percT <= 0) {
      const iv = 0.2 + (this.index % 4) * 0.01;
      this._percT += iv;
      this._perceive(iv, ctx);
      this._checkGrenades();
    }

    // a target we have lost for long enough is forgotten
    if (this.target && (!this.target.alive || this.sinceSeen > 20)) { this.target = null; this.targetVisible = false; }
    const engaged = this.target && this.target.alive && this.sinceSeen < 10;

    // grenade being cooked: throw when the wind-up ends (dotted arc shows where it goes)
    if (this._cook) {
      this._cook.t -= dt;
      if (this._cook.t <= 0) {
        const c = this._cook;
        this._cook = null;
        grenades.throw(c.from, c.vel, this, c.fuse);
        fx.throwArc(grenades.predict(c.from, c.vel, Math.min(2.5, c.flight), 20), 1.0);
        this.character.recoil(0.5);
      }
    }
    if (this.arch === 'rusher') this._rushTick(dt, engaged);

    // ---- behaviour
    if (this.rushPhase) {
      // bark / charge drive the rusher (see _rushTick)
    } else if (this.state === 'evade') {
      this.evadeT -= dt;
      if (this.evadeT <= 0 || this.arrived || this.pathFailed) { this.decideT = 0; if (engaged) this._enter('engage'); else this._calm(); }
    } else if (engaged && this.state === 'move' && this.order && this.order.rush &&
               !(this.targetVisible && this.target && hdist(this.target.pos, this.pos) < 6)) {
      // rushing an objective: keep going, shoot on the move
      if (!this.hasGoal && !this.arrived && this.order.pos) this._go(this.order.pos, SPEED.run);
    } else if (engaged) {
      if (!COMBAT.has(this.state) || this.decideT <= 0) {
        if (this.state === 'cover' && this.decideT <= 0 && this.coverPhase !== 'move' && this._coverValid(this.targetVisible ? this.target.pos : this.lastKnown) && this.peeks < 3 && this.hitT > 0.6) this.decideT = 1.5;
        else this._decideEngage();
      }
    } else if (ctx.hunt && aiSystem.player && aiSystem.player.alive && this.team !== aiSystem.player.team && !this._leash() && this.state !== 'hunt') {
      this.target = aiSystem.player;
      this.lastKnown.copy(aiSystem.player.pos);
      this.alert = 1;
      this._enter('hunt');
      this._huntPlayer = true;
    } else if (COMBAT.has(this.state) && this.state !== 'hunt') {
      this._calm();
    }
    this._act(dt, ctx);

    // ---- motion + shooting
    this._steer(dt);
    this._aimAndShoot(dt, ctx);

    // ---- animation
    ch.root.position.copy(this.pos);
    ch.root.rotation.y = this.aimYaw;
    const fwx = Math.sin(this.aimYaw), fz = Math.cos(this.aimYaw);
    const lx = this.vel.x * -fz + this.vel.z * fwx;    // dot with right (-cos, 0, sin)
    const lz = this.vel.x * fwx + this.vel.z * fz;
    ch.setLocomotion(this.speed, Math.atan2(lx, lz));
    ch.setAim(this.aimPitch);
    const fighting = engaged || this.alert > 0.5 || COMBAT.has(this.state);
    ch.setUpper(this.firedT < 0.3 ? 'shoot' : fighting ? 'aim' : 'loco');
    ch.update(dt, far);
  }

  /** Rusher: spot -> bark (1 s, band flashes, stands still) -> zig-zag sprint at the target -> back to normal. */
  _rushTick(dt, engaged) {
    if (this.rushCd > 0) this.rushCd -= dt;
    const t = this.target;
    const d = t ? hdist(t.pos, this.pos) : 99;
    const end = () => { this.rushPhase = ''; this.rushCd = randRange(RUSH.cd[0], RUSH.cd[1]); this.decideT = 0; this._enter('engage'); };
    if (this.kit.stripe) this.kit.stripe.emissiveIntensity = this.rushPhase === 'bark' ? 1.2 + Math.sin(this.rushT * 30) * 0.9 : 0.6;
    if (!this.rushPhase) {
      if (engaged && this.targetVisible && this.rushCd <= 0 && d > RUSH.minD && d < RUSH.maxD && this.state !== 'evade' && !this._cook) {
        this.rushPhase = 'bark'; this.rushT = RUSH.bark;
        this._stop();
        audio.play3D('bark', this.pos, { range: 55, volume: 1 });
        events.emit('ai:bark', { agent: this });
      }
      return;
    }
    if (!t || !t.alive) { end(); return; }
    this.rushT -= dt;
    if (this.rushPhase === 'bark') {
      if (this.rushT <= 0) { this.rushPhase = 'charge'; this.rushT = RUSH.charge; this.zigT = 0; this._enter('charge'); }
      return;
    }
    // charge
    if (this.state !== 'charge') this._enter('charge');
    this.decideT = 1;
    if (this.rushT <= 0 || d < 3.2 || this.sinceSeen > 2.5) { end(); return; }
    this.zigT -= dt;
    if (this.zigT <= 0 || this.pathFailed) {
      this.zigT = randRange(0.45, 0.7);
      this.zigSide = -this.zigSide;
      const ux = (t.pos.x - this.pos.x) / d, uz = (t.pos.z - this.pos.z) / d;
      const step = Math.min(d - 1.5, 4.5), side = this.zigSide * randRange(1.6, 2.6);
      _v1.set(this.pos.x + ux * step - uz * side, 0, this.pos.z + uz * step + ux * side);
      const p = world.isWalkable(_v1.x, _v1.z) && world.walkableLine(this.pos.x, this.pos.z, _v1.x, _v1.z) ? _v1 : t.pos;
      this._go(p, RUSH.speed);
    }
  }

  _act(dt, ctx) {
    switch (this.state) {
      case 'guard': {
        const o = this.order;
        if (o && o.pos && !this.hasGoal && hdist(this.pos, o.pos) > (o.radius || 4) + 1.5 && !this.targetVisible) this._go(o.pos, SPEED.jog);
        if (this.arrived) { this.arrived = false; }
        this.lookT += dt;
        break;
      }
      case 'patrol': {
        const r = (this.order && this.order.route) || this.route;
        if (!r || !r.length) { this._enter('guard'); break; }
        if (this.waitT > 0) { this.waitT -= dt; this.lookT += dt; break; }
        if (this.arrived) { this.arrived = false; this.waitT = randRange(1, 3); this.routeI = (this.routeI + 1) % r.length; break; }
        if (!this.hasGoal) {
          if (this.pathFailed) { this.pathFailed = false; this.routeI = (this.routeI + 1) % r.length; }
          this._go(r[this.routeI], this.alert > 0.3 ? SPEED.walk * 1.4 : SPEED.walk);
        }
        break;
      }
      case 'move': {
        if (this.arrived || this.pathFailed || (!this.hasGoal && this.order && this.order.pos && hdist(this.pos, this.order.pos) < 1.2)) {
          const p = this.order && this.order.pos ? this.order.pos : this.pos;
          this.order = { type: 'defend', pos: p.clone(), radius: (this.order && this.order.radius) || 6 };
          this._enter('guard');
        } else if (!this.hasGoal && this.order && this.order.pos) this._go(this.order.pos, SPEED.jog);
        break;
      }
      case 'follow': {
        const lead = this.order && this.order.target;
        if (!lead || !lead.alive) { this._enter('guard'); break; }
        const side = this.index % 2 ? 1 : -1;
        const ly = lead.yaw ?? 0;
        _v1.set(lead.pos.x + -Math.cos(ly) * side * 1.9 - Math.sin(ly) * 2.4, 0, lead.pos.z + Math.sin(ly) * side * 1.9 - Math.cos(ly) * 2.4);
        const d = hdist(this.pos, _v1);
        if (d > 2.2 && (this.stateT > 0.7 || !this.hasGoal)) {
          this.stateT = 0;
          const p = world.isWalkable(_v1.x, _v1.z) ? _v1 : (world.randomNavPoint(_v1, 2) || lead.pos);
          this._go(p, d > 4.5 ? SPEED.run : Math.max(SPEED.jog, Math.min(SPEED.run, (lead.speed || 0) + 0.5)));
        } else if (d < 1.2 && this.hasGoal) this._stop();
        break;
      }
      case 'investigate': {
        if (this.arrived || this.pathFailed || (!this.hasGoal && !this._needPath)) {
          this.lookT += dt;
          if (this.lookT > 3.5) { this.alert *= 0.5; this.awareness *= 0.5; this._calm(); }
        }
        break;
      }
      case 'hunt': {
        if (this._huntPlayer && aiSystem.player && aiSystem.player.alive && this.stateT > 3) {
          this.stateT = 0;
          this.lastKnown.copy(aiSystem.player.pos);
          this._go(world.randomNavPoint(this.lastKnown, 3) || this.lastKnown, SPEED.jog);
          break;
        }
        if (this.arrived || this.pathFailed || (!this.hasGoal && !this._needPath)) {
          this.lookT += dt;
          if (this.lookT > 1.6) {
            this.lookT = 0;
            this.searchN++;
            if (this.searchN > 3) { this.target = null; this.alert = 0.4; this._huntPlayer = false; this._calm(); break; }
            const p = world.randomNavPoint(this.lastKnown, 8);
            if (p) this._go(p, SPEED.jog);
          }
        }
        break;
      }
      case 'hold': {
        const leash = this._leash();
        if (leash && !this.hasGoal && hdist(this.pos, leash.pos) > leash.r) this._go(leash.pos, SPEED.jog);
        this.lookT += dt;
        break;
      }
      case 'flank': {
        if (this.arrived || this.pathFailed || this.stateT > 12 || (this.targetVisible && this.stateT > 2.5 && hdist(this.pos, this.target.pos) < 22)) {
          this.decideT = 0;
          this._enter('engage');
        }
        break;
      }
      case 'cover': {
        const cp = this.cover;
        if (!cp) { this.decideT = 0; break; }
        const tp = this.targetVisible ? this.target.pos : this.lastKnown;
        if (this.coverPhase === 'move') {
          if (this.arrived || (!this.hasGoal && hdist(this.pos, cp) < 0.7)) { this.coverPhase = 'hide'; this.coverT = randRange(0.7, 1.6); }
          else if (this.pathFailed) { this.decideT = 0; this._enter('engage'); }
        } else if (this.coverPhase === 'hide') {
          this.coverT -= dt;
          if (this.ws.ammo < this.ws.stats.mag * 0.5) this._reload();
          if (!this._coverValid(tp)) { this.decideT = 0; this._enter('engage'); break; }
          if (this.coverT <= 0 && !this.ws.reloading) {
            if (this.peekOk) {
              this.coverPhase = 'peek'; this.coverT = randRange(1.4, 2.6); this.peeks++;
              if (hdist(this.peekPos, this.pos) > 0.3) this._go(this.peekPos, SPEED.peek);
            } else { this.decideT = 0; this._enter('engage'); }
          }
        } else if (this.coverPhase === 'peek') {
          this.coverT -= dt;
          if (this.coverT <= 0 || this.ws.reloading || (this.hitT < 0.2 && this.health < this.maxHealth * 0.5)) {
            this.coverPhase = 'hide'; this.coverT = randRange(1.0, 2.2);
            _v1.set(cp.x, 0, cp.z);
            if (hdist(_v1, this.pos) > 0.3) this._go(_v1, SPEED.peek + 0.6);
            if (!this.targetVisible && this.sinceSeen > 1.5) this._tryGrenade(this.lastKnown);
          }
        }
        break;
      }
      default: break;
    }
  }

  _reload() {
    if (!this.ws.startReload()) return false;
    audio.reload(this.ws.def.cls, this.ws.stats.reload, this.pos);
    this.character.reloadAnim(this.ws.stats.reload);
    return true;
  }

  /** Aim tracks the target (with lag); bursts when the aim is close enough and no friend is in the way. */
  _aimAndShoot(dt, ctx) {
    const t = this.target;
    let wantYaw = this.aimYaw, wantPitch = 0, rate = 6;
    const canSee = this.targetVisible && t && t.alive;
    if (canSee) {
      this.eyePos(_eye);
      if (this.burstLeft <= 0 && this.burstPauseT <= 0) this.aimHead = Math.random() < this.diff.headChance * (0.5 + this.focus);
      if (this.aimHead) t.headPos(_tp); else t.chestPos(_tp);
      _dir.subVectors(_tp, _eye);
      const hd = Math.hypot(_dir.x, _dir.z);
      wantYaw = Math.atan2(_dir.x, _dir.z);
      wantPitch = Math.atan2(_dir.y, hd);
      rate = this.diff.aimSpeed;
    } else if (this.target && this.sinceSeen < 10) {
      wantYaw = Math.atan2(this.lastKnown.x - this.pos.x, this.lastKnown.z - this.pos.z);
      rate = 4;
    } else if (this.guardFace && this.state === 'guard') {
      wantYaw = Math.atan2(this.lastKnown.x - this.pos.x, this.lastKnown.z - this.pos.z);
      if (this.lookT > 5) this.guardFace = false;
      rate = 3;
    } else if (this.speed > 0.4) {
      wantYaw = Math.atan2(this.vel.x, this.vel.z);
      rate = 7;
    } else if (this.state === 'guard' || this.state === 'patrol' || this.state === 'investigate' || this.state === 'hunt') {
      // look around
      const base = this.state === 'guard' && this.order && this.order.yaw !== undefined ? this.order.yaw
        : this.state === 'guard' && !this.order ? this.homeYaw : (this._scanBase ?? this.aimYaw);
      if (this._scanBase === undefined || this.stateT < 0.05) this._scanBase = this.aimYaw;
      wantYaw = base + Math.sin(this.lookT * 0.7 + this.index) * (this.state === 'guard' ? 0.9 : 1.3);
      rate = 1.6;
    }
    if (this.speed > 0.4 || canSee) this._scanBase = undefined;
    this.aimYaw = dampAngle(this.aimYaw, wantYaw, rate, dt);
    this.aimPitch += (wantPitch - this.aimPitch) * Math.min(1, rate * dt);
    if (!canSee) {
      if (this.arch === 'laser') this._laserIdle(dt);
      this.focus = Math.max(0, this.focus - dt * 0.25);
      if (this.ws.ammo < this.ws.stats.mag * 0.35 && this.sinceSeen > 1) this._reload();
      return;
    }
    this.focus = Math.min(1, this.focus + dt / this.diff.focusTime);
    if (this.reactT > 0 || this.state === 'evade' || this._cook || this.rushPhase === 'bark') return;
    if (this.arch === 'laser') { this._laserShoot(dt, ctx, t, wantYaw, wantPitch); return; }
    if (this.state === 'cover' && this.coverPhase !== 'peek' && !(this.cover && !this.cover.full)) return;
    if (this.ws.ammo <= 0) { this._reload(); return; }
    if (this.burstPauseT > 0) { this.burstPauseT -= dt; return; }
    const sniper = this.ws.def.cls === 'sniper';
    if (this.burstLeft <= 0) {
      // only a few hostiles may shoot at the player at once (attack tokens) - the rest keep aiming and moving
      if (t.isPlayer && !aiSystem.takeToken(this)) { this.burstPauseT = randRange(0.25, 0.6); return; }
      this.burstLeft = sniper ? 1 : this.ws.def.cls === 'shotgun' ? randInt(1, 2) : randInt(this.diff.burst[0], this.diff.burst[1]);
    }
    if (this.shotT > 0 || !this.ws.ready()) return;
    if (t.isPlayer) aiSystem.takeToken(this);
    // the aim must be roughly on target
    const yawErr = Math.abs(angleWrap(wantYaw - this.aimYaw)), pitchErr = Math.abs(wantPitch - this.aimPitch);
    if (yawErr > 0.22 || pitchErr > 0.25) return;
    const dist = _dir.length();
    if (dist > this.ws.def.range[1] * 1.6 && !sniper) return;
    if (!this._lineClear(_eye, _tp, dist)) { if (this.state === 'engage') this.decideT = Math.min(this.decideT, 0.3); return; }
    // error cone: unfocused, moving target, moving shooter, low light
    const tSpeed = t.speed || (t.vel ? Math.hypot(t.vel.x, t.vel.z) : 0);
    let err = this.diff.spread * (1 + 1.6 * (1 - this.focus));
    err *= 1 + Math.min(1, tSpeed / 5) * 0.6;
    err *= 1 + Math.min(1, this.speed / 4) * 0.3;
    if ((ctx.visibility ?? 1) < 1) err *= 1 + (1 - ctx.visibility) * 0.5;
    err += this.ws.spread(1, Math.min(1, this.speed / 5)) * 0.5;
    if (!this.ws.fire()) return;
    // shoot along the (lagging) aim
    _v1.set(Math.sin(this.aimYaw) * Math.cos(this.aimPitch), Math.sin(this.aimPitch), Math.cos(this.aimYaw) * Math.cos(this.aimPitch));
    // the remaining tracking error is part of the miss
    _v2.copy(_dir).normalize().lerp(_v1, 0.5).normalize();
    this.character.muzzlePos(_mz);
    fireWeapon(this, this.ws, _eye, _v2, { spread: err, muzzle: _mz, isPlayer: false });
    this.firedT = 0;
    this.burstLeft--;
    if (!this.ws.def.auto) this.shotT = Math.max(this.ws.stats.interval, sniper ? 1.3 : 0.3) * randRange(1, 1.4);
    if (this.burstLeft <= 0) this.burstPauseT = randRange(this.diff.burstPause[0], this.diff.burstPause[1]) * (sniper ? 2.2 : 1);
  }

  /** Laser-sniper: sweep -> lock (laser fixed on the target, glint, warning) -> shot. Losing sight during the lock resets it. */
  _laserShoot(dt, ctx, t, wantYaw, wantPitch) {
    if (this.lzCd > 0) this.lzCd -= dt;
    if (this.ws.ammo <= 0) { this._reload(); this._laserDraw(0.3, 0); return; }
    if (this.lzPhase === 'idle') {
      // the long lock is its own telegraph, so no attack token is needed
      if (this.lzCd <= 0 && !this.ws.reloading) { this.lzPhase = 'sweep'; this.lzT = LASER.sweep; }
      this._laserDraw(0.35, 0.6);
      return;
    }
    if (t.isPlayer) aiSystem.takeToken(this);
    this.lzT -= dt;
    if (this.lzPhase === 'sweep') {
      // the beam wanders onto the target
      const k = Math.max(0, this.lzT / LASER.sweep);
      this._laserDraw(0.45, 0.8, Math.sin(this.lzT * 7.3) * 0.12 * k, Math.cos(this.lzT * 5.1) * 0.05 * k);
      if (this.lzT <= 0) {
        this.lzPhase = 'lock'; this.lzT = LASER.lock;
        if (t.isPlayer) { audio.play('lock_on', { volume: 0.9 }); events.emit('ai:lock', { agent: this }); }
      }
      return;
    }
    // locked: aim exactly on the target
    this.aimYaw = wantYaw; this.aimPitch = wantPitch;
    this._laserDraw(1, 1.3 + Math.sin(this.lzT * 18) * 0.35);
    if (this.lzT > 0) return;
    if (!this.ws.ready()) return;
    if (!this._lineClear(_eye, _tp, _dir.length())) { this.lzPhase = 'sweep'; this.lzT = LASER.resweep; return; }
    this.ws.fire();
    this.character.muzzlePos(_mz);
    _v2.copy(_dir).normalize();
    fireWeapon(this, this.ws, _eye, _v2, { spread: this.diff.spread * 0.35, muzzle: _mz, isPlayer: false, tracer: true });
    this.firedT = 0;
    this.lzPhase = 'idle'; this.lzCd = LASER.cooldown;
  }
  /** Target out of sight: a locked laser breaks (player reached cover); the beam idles toward the last known spot. */
  _laserIdle(dt) {
    if (this.lzPhase === 'lock' || this.lzPhase === 'sweep') { this.lzPhase = 'idle'; this.lzCd = Math.max(this.lzCd, 0.6); }
    if (this.lzCd > 0) this.lzCd -= dt;
    this._laserDraw(this.target && this.sinceSeen < 4 ? 0.3 : 0, this.target && this.sinceSeen < 4 ? 0.5 : 0);
  }
  /** Beam from the muzzle along the aim (+ yaw/pitch offsets), to the first wall or the target. */
  _laserDraw(intensity, glint, oy = 0, op = 0) {
    const l = this.laser;
    if (!l) return;
    if (intensity <= 0 && glint <= 0) { fx.setLaser(l, this.pos, _v1.set(0, 0, 1), 0, 0, 0); return; }
    this.character.muzzlePos(_mz);
    const yaw = this.aimYaw + oy, pitch = this.aimPitch + op;
    _v1.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
    let len = 140;
    const wh = world.raycast(_mz, _v1, len, _hit);
    if (wh) len = wh.dist;
    const p = aiSystem.player;
    if (p && p.alive && this.lzPhase === 'lock' && this.target === p) { p.chestPos(_v2); len = Math.min(len, _v2.distanceTo(_mz)); }
    // the glint grows with distance so it still reads far away
    const camD = engine.camera ? engine.camera.position.distanceTo(_mz) : 20;
    fx.setLaser(l, _mz, _v1, len, intensity, glint > 0 ? glint * (0.18 + camD * 0.012) : 0);
  }

  /** No friendly soldier (or the player for allies) close to the line of fire. */
  _lineClear(from, to, len) {
    const dx = (to.x - from.x) / len, dy = (to.y - from.y) / len, dz = (to.z - from.z) / len;
    for (const a of combat.actors) {
      if (a === this || !a.alive || a.team !== this.team || a.kind !== 'soldier') continue;
      a.chestPos(_v1);
      const px = _v1.x - from.x, py = _v1.y - from.y, pz = _v1.z - from.z;
      const along = px * dx + py * dy + pz * dz;
      if (along < 0 || along > len) continue;
      const cx = px - dx * along, cy = py - dy * along, cz = pz - dz * along;
      if (cx * cx + cy * cy + cz * cz < 0.75 * 0.75) return false;
    }
    return true;
  }

  dispose() {
    if (this.laser) { fx.releaseLaser(this.laser); this.laser = null; }
    aiSystem.releaseToken(this);
    world.releaseCover(this);
    combat.unregister(this);
    if (this.squad) this.squad.remove(this);
    this.character.dispose();
  }
}

// ------------------------------------------------------------------ system
export const aiSystem = {
  agents: [],
  squads: [],
  player: null,
  active: true,          // false: soldiers stand still (countdowns, cutscenes)
  time: 0,
  sinceContact: 0,
  maxPathsPerFrame: 3,
  _pathBudget: 3,
  attackCap: 3,          // hostiles allowed to shoot the player at once (game.js sets it per difficulty)
  grenadeCap: 1,         // hostile grenades cooking or live at once
  tokens: new Map(),     // agent -> last time it used its attack token
  locks: [],             // laser snipers currently locked on the player (HUD warning arcs)
  overwatchT: 0,         // > 0: every hostile is marked for the player (Overwatch reward)
  smokes: [],            // smoke screens {pos, r, t, emitT} - block sight (cheap 2D segment test)
  _listening: false,
  _ctx: { visibility: 1, hunt: false },

  setPlayer(p) { this.player = p; },
  /** Create (or get by name) a squad for a team. */
  squad(team, name = 'squad') {
    let s = this.squads.find((q) => q.team === team && q.name === name);
    if (!s) { s = new Squad(team, name); this.squads.push(s); }
    return s;
  },
  add(agent, squad = null) {
    if (!this._listening) {
      this._listening = true;
      events.on('world:noise', (n) => this._noise(n));
    }
    if (!this.agents.includes(agent)) this.agents.push(agent);
    if (squad) squad.add(agent);
    return agent;
  },
  /** Convenience: new Agent(opts) added to the team's squad (opts.squad = name). */
  spawn(opts) {
    const a = new Agent(opts);
    return this.add(a, this.squad(a.team, opts.squad || 'squad'));
  },
  remove(agent) {
    const i = this.agents.indexOf(agent);
    if (i >= 0) this.agents.splice(i, 1);
    agent.dispose();
  },
  clear() {
    for (const a of this.agents) a.dispose();
    this.agents.length = 0;
    this.tokens.clear();
    this.locks.length = 0;
    this.overwatchT = 0;
    this.smokes.length = 0;
    this.squads.length = 0;
    this.sinceContact = 0;
    this.time = 0;
    this.active = true;
  },
  /** Attack token for shooting at the player: true if `a` holds or just got one. */
  /** Smoke screen at pos for `sec` seconds (radius grows to ~4 m). */
  addSmoke(pos, sec = 11) { this.smokes.push({ pos: pos.clone(), r: 0.5, t: sec, emitT: 0 }); },
  /** Does a sight line from a to b pass through a smoke screen? */
  smokeBlocks(a, b) {
    const dx = b.x - a.x, dz = b.z - a.z, L2 = dx * dx + dz * dz || 1e-6;
    for (const m of this.smokes) {
      const k = clamp(((m.pos.x - a.x) * dx + (m.pos.z - a.z) * dz) / L2, 0, 1);
      const px = a.x + dx * k - m.pos.x, pz = a.z + dz * k - m.pos.z;
      if (px * px + pz * pz < m.r * m.r) return true;
    }
    return false;
  },
  /**
   * Flashbang at pos: soldiers with a clear line blind for up to ~3.2 s - less when far or looking away.
   * Returns how many hostiles of the thrower were blinded.
   */
  flashbang(pos, source = null) {
    let n = 0;
    for (const a of this.agents) {
      if (!a.alive) continue;
      const d = hdist(a.pos, pos);
      if (d > 15) continue;
      a.eyePos(_eye);
      if (world.blocked(pos.x, pos.y + 0.3, pos.z, _eye.x, _eye.y, _eye.z)) continue;
      const ang = Math.abs(angleWrap(Math.atan2(pos.x - a.pos.x, pos.z - a.pos.z) - a.aimYaw));
      const f = (1 - d / 15) * 1.4 * (ang < 1.2 ? 1 : 0.55);
      a.blind(3.2 * clamp(f, 0.3, 1));
      if (source && source.team !== a.team) n++;
    }
    return n;
  },
  takeToken(a) {
    if (this.tokens.has(a) || this.tokens.size < this.attackCap) { this.tokens.set(a, this.time); return true; }
    return false;
  },
  releaseToken(a) { this.tokens.delete(a); },
  /** Hostile grenades in the air / on the ground plus ones being cooked. */
  grenadesBusy() {
    let n = 0;
    for (const g of grenades.active) if (g.hostile) n++;
    for (const a of this.agents) if (a._cook && a.alive) n++;
    return n;
  },
  alive(team) { let n = 0; for (const a of this.agents) if (a.alive && (!team || a.team === team)) n++; return n; },
  living(team) { return this.agents.filter((a) => a.alive && (!team || a.team === team)); },

  _noise(n) {
    if (!this.active) return;
    for (const a of this.agents) {
      if (!a.alive || (n.team && n.team === a.team) || (n.source && n.source === a)) continue;
      const d = Math.hypot(a.pos.x - n.x, a.pos.z - n.z);
      if (d > n.radius * a.diff.hearMul) continue;
      a.hear(n, d);
    }
  },

  /** ctx: {visibility, allowHunt, huntAfter=28}. */
  update(dt, ctx = {}) {
    this.time += dt;
    this._pathBudget = this.maxPathsPerFrame;
    const c = this._ctx;
    c.visibility = ctx.visibility ?? 1;
    c.hunt = !!ctx.allowHunt && this.sinceContact > (ctx.huntAfter ?? 28);
    let contact = false;
    for (let i = 0; i < this.agents.length; i++) {
      const a = this.agents[i];
      a.update(dt, c);
      if (a.alive && a.targetVisible && a.team !== 'onyx') contact = true;
    }
    this.sinceContact = contact ? 0 : this.sinceContact + dt;
    // tokens lapse when the holder stops shooting at the player
    const p = this.player;
    for (const [a, t] of this.tokens) {
      const busy = a.lzPhase === 'sweep' || a.lzPhase === 'lock' || a.burstLeft > 0;
      if (!a.alive || a.target !== p || !a.targetVisible || (!busy && this.time - t > 0.35)) this.tokens.delete(a);
      else if (busy) this.tokens.set(a, this.time);
    }
    // smoke screens: grow, keep emitting soft puffs, then thin out
    for (let i = this.smokes.length - 1; i >= 0; i--) {
      const m = this.smokes[i];
      m.t -= dt;
      m.r = Math.min(4.2, m.r + dt * 2.6);
      if (m.t < 1.5) m.r = Math.max(0, m.r - dt * 3);
      m.emitT -= dt;
      if (m.emitT <= 0 && m.t > 1.5) { m.emitT = 0.7; fx.smokePuff(m.pos, Math.min(1, m.r / 3)); }
      if (m.t <= 0) this.smokes.splice(i, 1);
    }
    this.locks.length = 0;
    for (const a of this.agents) if (a.alive && a.lzPhase === 'lock' && a.target === p && a.targetVisible) this.locks.push(a);
    if (this.overwatchT > 0) this.overwatchT -= dt;
  },
};
