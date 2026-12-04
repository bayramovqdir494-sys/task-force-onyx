// finale.js - what happens after an operation's objective is done: an act boss fight and / or a
// timed extraction to the LZ. Modes stay as they are: Mode.end('win') is held back while a finale
// still has stages to run, and game.js runs the finale instead of the mode until it is over.
//
//   boss     one per act (ops 03 / 06 / 09 / 12): health bar, phase changes with clear telegraphs
//            (callouts, alarms, ground rings, smoke, the helicopter beam), escorts and reinforcements.
//   extract  reach the exfil point before the countdown runs out while reinforcements hunt you.
//
// The helicopter is a set piece without a mesh (no decent model in the kit): navigation lights high up,
// a searchlight beam, rotor sound and downdraft dust. Temporary until a real helicopter model exists.

import * as THREE from 'three';
import { events, clamp } from './util.js';
import { world } from './world.js';
import { combat } from './combat.js';
import { audio } from './audio.js';
import { fx } from './fx.js';
import { engine } from './engine.js';
import { aiSystem } from './ai.js';
import { save } from './save.js';

const hdist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const DIFF_HP = { easy: 0.75, normal: 1, hard: 1.15, elite: 1.3 };

/** Act bosses. hp: base health (x difficulty); phases: health fractions where the fight changes. */
export const BOSSES = {
  quartermaster: { name: 'The Quartermaster', sub: 'Armored heavy · shield escorts', arch: 'heavy', hp: 750, scale: 1.2,
    tint: { color: 0x8c7a52, strength: 0.6 }, phases: [0.66, 0.33] },
  warlord: { name: 'The Warlord', sub: 'Armored vehicle · militia commander', arch: 'heavy', hp: 800, scale: 1.18,
    tint: { color: 0xa0663e, strength: 0.6 }, phases: [0.5], vehicle: { hp: 620 } },
  ghost: { name: 'Ghost', sub: 'Elite laser sniper · relocates under smoke', arch: 'laser', hp: 420, scale: 1.08,
    tint: { color: 0xa9afb8, strength: 0.65 }, phases: [0.66, 0.33] },
  commander: { name: 'The Commander', sub: 'Rogue special forces · air support', arch: 'heavy', hp: 900, scale: 1.2,
    tint: { color: 0x7e8a98, strength: 0.6 }, phases: [0.66, 0.33] },
};
const EXTRACT = { radius: 5, reinforceEvery: 9, maxAlive: 8 };

const _v = new THREE.Vector3();
const _c = new THREE.Vector3();

// ------------------------------------------------------------------ helicopter set piece
const HELI = { alt: 24, speed: 14 };
class Heli {
  constructor() {
    const g = new THREE.Group();
    const beamMat = new THREE.MeshBasicMaterial({ color: 0xdfe8ff, transparent: true, opacity: 0.1, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false });
    this.beam = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 3.6, HELI.alt, 20, 1, true), beamMat);
    this.beam.position.y = -HELI.alt / 2;
    const spotMat = new THREE.MeshBasicMaterial({ color: 0xdfe8ff, transparent: true, opacity: 0.22, blending: THREE.AdditiveBlending, depthWrite: false, fog: false });
    this.spot = new THREE.Mesh(new THREE.CircleGeometry(3.6, 24), spotMat);
    this.spot.rotation.x = -Math.PI / 2;
    const nav = (c) => new THREE.Mesh(new THREE.SphereGeometry(0.22, 8, 6), new THREE.MeshBasicMaterial({ color: c, fog: false }));
    this.red = nav(0xff3020); this.green = nav(0x30ff60); this.white = nav(0xffffff);
    this.red.position.set(-1.6, 0, 0); this.green.position.set(1.6, 0, 0); this.white.position.set(0, 0.4, -4.5);
    g.add(this.beam, this.red, this.green, this.white);
    this.root = g;
    (engine.levelRoot || engine.scene).add(g);
    (engine.levelRoot || engine.scene).add(this.spot);
    this.pos = g.position;
    this.from = new THREE.Vector3(); this.to = new THREE.Vector3();
    this.t = 0; this.dur = 1; this.state = 'idle'; this.hoverT = 0; this.rotorT = 0; this.dustT = 0; this.blinkT = 0;
    this.visible(false);
  }
  visible(on) { this.root.visible = on; this.spot.visible = on; }
  /** Fly in from the map edge to hover over `at`. */
  flyTo(at) {
    const b = world.bounds || { minX: -40, maxX: 40, minZ: -40, maxZ: 40 };
    const side = at.x > 0 ? b.minX - 25 : b.maxX + 25;
    this.from.set(side, HELI.alt + 10, at.z * 0.4);
    if (this.state === 'hover' || this.state === 'fly') this.from.copy(this.pos);
    this.to.set(at.x, HELI.alt, at.z);
    this.t = 0; this.dur = Math.max(2.5, this.from.distanceTo(this.to) / HELI.speed);
    this.state = 'fly'; this.visible(true);
    this.pos.copy(this.from);
  }
  leave() {
    if (this.state === 'idle') return;
    this.from.copy(this.pos); this.to.set(this.pos.x * 3 + 60, HELI.alt + 15, this.pos.z * 2);
    this.t = 0; this.dur = 5; this.state = 'leave';
  }
  get arrived() { return this.state === 'hover'; }
  update(dt) {
    if (this.state === 'idle') return;
    this.blinkT += dt;
    if (this.state === 'fly' || this.state === 'leave') {
      this.t += dt;
      const k = clamp(this.t / this.dur, 0, 1), e = k * k * (3 - 2 * k);
      this.pos.lerpVectors(this.from, this.to, e);
      this.root.rotation.y = Math.atan2(this.to.x - this.from.x, this.to.z - this.from.z);
      if (k >= 1) { if (this.state === 'leave') { this.state = 'idle'; this.visible(false); return; } this.state = 'hover'; this.hoverT = 0; }
    } else {
      this.hoverT += dt;
      this.pos.set(this.to.x + Math.sin(this.hoverT * 0.7) * 0.6, HELI.alt + Math.sin(this.hoverT * 1.1) * 0.3, this.to.z + Math.cos(this.hoverT * 0.5) * 0.6);
    }
    this.beam.visible = this.state !== 'leave';
    this.spot.visible = this.beam.visible;
    this.spot.position.set(this.pos.x, 0.06, this.pos.z);
    this.red.visible = this.green.visible = (this.blinkT % 1) < 0.5;
    this.white.visible = (this.blinkT % 0.8) < 0.08;
    // rotor + downdraft
    this.rotorT -= dt;
    if (this.rotorT <= 0) { this.rotorT = 0.95; audio.play3D('rotor', this.pos, { range: 140, ref: 18, volume: 0.9 }); }
    if (this.state === 'hover') {
      this.dustT -= dt;
      if (this.dustT <= 0) { this.dustT = 0.35; _v.set(this.pos.x + (Math.random() - 0.5) * 5, 0, this.pos.z + (Math.random() - 0.5) * 5); fx.dust(_v, 3, [0.62, 0.6, 0.55]); }
    }
  }
}

// ------------------------------------------------------------------ the finale
export function createFinale(def, s) {
  return def.boss || def.extract ? new Finale(def, s) : null;
}

class Finale {
  constructor(def, s) {
    this.def = def; this.s = s;
    this.stages = [];
    if (def.boss && BOSSES[def.boss]) this.stages.push('boss');
    if (def.extract) this.stages.push('extract');
    this.active = false; this.done = false; this.stage = null;
    this.reason = ''; this.markers = []; this.alert = null; this.allowHunt = true;
    this.respawnT = -1; this.heli = null; this.leaveT = 0;
  }
  get player() { return this.s.player; }
  /** Called from Mode.end('win'): true = held back, the finale runs first. */
  intercept(reason) {
    if (this.done) return false;
    if (this.active) return true;
    this.active = true;
    this.reason = reason;
    this._next();
    return !this.done;
  }
  _next() {
    this.markers.length = 0; this.alert = null;
    const st = this.stages.shift();
    if (!st) { this.done = true; this.active = false; this.s.mode.end('win', this.reason); return; }
    this.stage = st; this.t = 0;
    if (st === 'boss') this._bossStart(); else this._extractStart();
  }
  _lose(reason) { this.done = true; this.active = false; this.s.mode.end('lose', reason); }
  /** Player death during the finale: modes with respawns (ctf) bring you back; otherwise the op is lost. */
  onPlayerDeath() {
    if (this.s.mode.respawns) { this.respawnT = this.def.respawn || 4; this.s.message(`Respawning in ${Math.round(this.respawnT)} s`, true); return false; }
    this._lose(this.stage === 'extract' ? 'You went down before the extraction' : `${this.bossDef ? this.bossDef.name : 'The boss'} got you`);
    return true;
  }
  update(dt) {
    if (!this.active) return;
    this.t += dt;
    const pl = this.player;
    if (!pl.alive && this.respawnT >= 0) {
      this.respawnT -= dt;
      if (this.respawnT <= 0) {
        this.respawnT = -1;
        const P = world.points, p = P.spawn_onyx[Math.floor(Math.random() * P.spawn_onyx.length)];
        pl.respawn(p, P.playerYaw || 0);
      }
    }
    if (this.heli) this.heli.update(dt);
    if (this.wreck) { this.wreckT -= dt; if (this.wreckT <= 0) { this.wreckT = 0.9; fx.smokePuff(this.wreck, 0.6, [0.2, 0.2, 0.21]); } }
    if (this.leaveT > 0) { this.leaveT -= dt; if (this.leaveT <= 0 && this.heli && !this.dropAt) this.heli.leave(); }
    for (let i = this.markers.length - 1; i >= 0; i--) { const m = this.markers[i]; if (m.ttl != null && (m.ttl -= dt) <= 0) this.markers.splice(i, 1); }
    if (this.stage === 'boss') this._bossUpdate(dt); else if (this.stage === 'extract') this._extractUpdate(dt);
  }

  // ---------------------------------------------------------------- boss
  _spawn(spec) { return this.s.spawnGroup(spec) || []; }
  _bossStart() {
    const B = this.bossDef = BOSSES[this.def.boss], s = this.s, P = world.points;
    this.phase = 0; this.boss = null; this.vehicle = null; this.escorts = [];
    this.shellT = 5; this.shell = null; this.ghostT = 0;
    events.emit('game:callout', { text: B.name, sub: B.sub, kind: 'boss' });
    audio.play('alarm', { volume: 0.6 });
    // a launcher near you for the armor / the helicopter fights (power weapon before the big fight)
    if ((this.def.boss === 'warlord' || this.def.boss === 'commander') && s.placePickup) {
      const p = world.randomNavPoint(this.player.pos, 6, Math.random);
      if (p) s.placePickup('launcher', p);
    }
    if (this.def.boss === 'warlord') { this._vehicleStart(); return; }
    let at, spec = { hunt: true };
    if (this.def.boss === 'ghost') {
      at = this._farGuard(26) || P.spawn_viper[0];
      spec = { hunt: false };
    } else at = P.spawn_viper[0];
    this._spawnBoss(at, spec.hunt);
    if (this.def.boss === 'quartermaster') {
      this.escorts = this._spawn({ n: 2, at: 'point', pos: at, spread: 3, hunt: true, arch: 'heavy', extra: { name: 'Shield escort' } });
      s.message('The Quartermaster is coming - armored escort');
    } else if (this.def.boss === 'ghost') {
      this._spawn({ n: 2, at: 'spawn', hunt: true, arch: 'rusher' });
      s.message('Ghost is on overwatch - watch for the laser');
    } else if (this.def.boss === 'commander') {
      this._spawn({ n: 2, at: 'point', pos: at, spread: 3, hunt: true });
      s.message('The Commander is moving on you');
    }
  }
  _spawnBoss(at, hunt) {
    const B = this.bossDef;
    const a = this._spawn({ n: 1, at: 'point', pos: at, spread: 1, hunt, arch: B.arch, role: B.arch === 'laser' ? 'sniper' : undefined,
      weapons: B.arch === 'laser' ? 'sniper' : undefined,
      extra: { boss: this.def.boss, name: B.name, bossTint: B.tint, scale: B.scale } })[0];
    if (!a) return null;
    a.maxHealth = a.health = Math.round(B.hp * (DIFF_HP[this.def.difficulty] || 1));
    a.alert = 1;
    this.boss = a;
    this.markers.length = 0;
    this.markers.push({ pos: a.pos, icon: 'i-target', label: B.name.toUpperCase().replace(/^THE /, ''), team: 'viper', urgent: true });
    return a;
  }
  /** A guard post far from the player (Ghost's perches). */
  _farGuard(minD, not = null) {
    const pl = this.player, G = world.points.guards.filter((g) => hdist(g.pos, pl.pos) >= minD && (!not || hdist(g.pos, not) > 6));
    if (!G.length) return null;
    return G[Math.floor(Math.random() * G.length)].pos.clone();
  }
  _bossUpdate(dt) {
    const s = this.s, B = this.bossDef;
    if (this.vehicle && !this.vehicle.dead) { this._vehicleUpdate(dt); return; }
    if (this.emergeT > 0) {
      this.emergeT -= dt;
      if (this.emergeT <= 0) this._spawnBoss(world.randomNavPoint(_v.copy(this.wreck).add(_c.set(0, 0, 4)), 2, Math.random) || this.wreck, true);
      return;
    }
    const a = this.boss;
    if (!a) return;
    if (!a.alive) {
      if (!this._bossDown) {
        this._bossDown = true;
        events.emit('game:callout', { text: `${B.name.replace(/^The /, '')} down`, sub: 'Act boss eliminated', kind: 'sweep' });
        const d = save.data; d.bosses = d.bosses || {}; d.bosses[this.def.boss] = true;
        save.stat('bossKills', 1);
        this.reason = `${B.name} eliminated`;
        if (this.heli) this.heli.leave();
        this._next();
      }
      return;
    }
    // phase changes: each threshold once, telegraphed by a callout + alarm before anything spawns
    const hp = a.health / a.maxHealth;
    if (this.phase < B.phases.length && hp <= B.phases[this.phase]) { this.phase++; this._phase(this.phase); }
    if (this.def.boss === 'ghost' && this.ghostT > 0) {
      this.ghostT -= dt;
      if (this.ghostT <= 0) this._ghostMove();
    }
    if (this.dropAt && this.heli && this.heli.arrived) {
      this.dropT -= dt;
      if (this.dropT <= 0) {
        this._spawn({ n: this.dropN, at: 'point', pos: this.dropAt, spread: 2.5, hunt: true, arch: this.dropArch });
        s.message('Hostiles roping down', true);
        this.dropAt = null;
        this.leaveT = 3.5;
      }
    }
  }
  _phase(n) {
    const s = this.s, a = this.boss, id = this.def.boss, pl = this.player;
    audio.play('alarm', { volume: 0.55 });
    if (id === 'quartermaster') {
      if (n === 1) {
        events.emit('game:callout', { text: 'Shield escort', sub: 'Two more armored guards inbound', kind: 'boss' });
        this._spawn({ n: 2, at: 'spawn', hunt: true, arch: 'heavy', extra: { name: 'Shield escort' } });
      } else {
        events.emit('game:callout', { text: 'Quartermaster enraged', sub: 'He pushes and throws grenades', kind: 'boss' });
        a.speedMul = 0.9; a.diff = { ...a.diff, grenade: 0.7, burst: [12, 18] }; a.grenadesLeft = 3; a.grenadeCd = 1.5;
      }
    } else if (id === 'warlord') {
      events.emit('game:callout', { text: 'Warlord calls his militia', sub: 'Reinforcements from the north', kind: 'boss' });
      this._spawn({ n: 3, at: 'spawn', hunt: true, arch: 'rusher' });
      a.speedMul = 0.85; a.grenadesLeft = 2; a.diff = { ...a.diff, grenade: 0.5 };
    } else if (id === 'ghost') {
      events.emit('game:callout', { text: 'Ghost is relocating', sub: 'Smoke out - find the new perch', kind: 'boss' });
      _v.copy(a.pos);
      aiSystem.addSmoke(_v, 9);
      audio.play3D('smoke_pop', _v, { range: 40 });
      this.ghostT = 1.4;
      this._spawn({ n: n === 1 ? 2 : 1, at: 'spawn', hunt: true, arch: 'rusher' });
      if (n === 2) this._spawn({ n: 1, at: 'guard', arch: 'laser', role: 'sniper', weapons: 'sniper' });
    } else if (id === 'commander') {
      events.emit('game:callout', { text: n === 1 ? 'Air support inbound' : 'Commander: final push', sub: 'Helicopter dropping reinforcements - watch the searchlight', kind: 'boss' });
      this._heliDrop(pl.pos, n === 1 ? ['rusher', 'grenadier', null] : ['heavy', 'rusher', 'rusher']);
      if (n === 2) { a.speedMul = 0.85; a.grenadesLeft = 2; a.diff = { ...a.diff, grenade: 0.6, burst: [12, 18] }; aiSystem.addSmoke(a.pos, 8); }
    }
  }
  _ghostMove() {
    const a = this.boss;
    if (!a || !a.alive) return;
    const to = this._farGuard(22, a.pos);
    if (!to) return;
    const p = world.randomNavPoint(to, 1, Math.random) || to;
    a.pos.set(p.x, 0, p.z); a.home.copy(a.pos);
    a.character.root.position.copy(a.pos);
    a.setOrder({ type: 'guard', pos: a.pos, yaw: Math.atan2(this.player.pos.x - p.x, this.player.pos.z - p.z), radius: 2 });
    a.alert = 1;
    this.s.message('Ghost has a new perch - follow the laser', true);
  }
  /** Helicopter: searchlight on a spot near `near` (telegraph), then reinforcements rope down there. */
  _heliDrop(near, arches) {
    const pl = this.player;
    let at = null;
    for (let i = 0; i < 8 && !at; i++) {
      const ang = Math.random() * Math.PI * 2;
      _v.set(near.x + Math.cos(ang) * 16, 0, near.z + Math.sin(ang) * 16);
      const p = world.randomNavPoint(_v, 4, Math.random);
      if (p && hdist(p, pl.pos) > 10) at = p;
    }
    at = at || world.points.spawn_viper[0].clone();
    if (!this.heli) this.heli = new Heli();
    this.heli.flyTo(at);
    this.dropAt = at; this.dropT = 2.2; this.dropN = arches.length; this.dropArch = arches[0] || undefined;
    this.markers.push({ pos: at, icon: 'i-drop', label: 'DROP ZONE', team: 'viper', ttl: 12 });
  }

  // ---------------------------------------------------------------- warlord's armored vehicle
  _vehicleStart() {
    const s = this.s, map = s.map;
    const t = (map.props || []).find((p) => p[0] === 'tank');
    const pos = t ? new THREE.Vector3(t[1], 0, t[2]) : world.points.sites.B.clone();
    const B = this.bossDef, hp = Math.round(B.vehicle.hp * (DIFF_HP[this.def.difficulty] || 1));
    const self = this;
    const v = this.vehicle = combat.register({
      kind: 'object', team: 'viper', alive: true, health: hp, maxHealth: hp, isPlayer: false, hasHead: false,
      pos, radius: 2.6, height: 2.4, armor: 0.02, bossPart: true,       // bullets barely scratch it: explosives / C4
      headPos(out) { return out.set(pos.x, 40, pos.z); },
      chestPos(out) { return out.set(pos.x, 1.3, pos.z); },
      onKilled() { self._vehicleDown(); },
    });
    v.dead = false;
    this.markers.push({ pos, icon: 'i-target', label: 'ARMOR', team: 'viper', urgent: true });
    this._spawn({ n: 2, at: 'point', pos, spread: 5, hunt: true, arch: 'heavy' });
    this._spawn({ n: 1, at: 'point', pos, spread: 5, hunt: true, arch: 'grenadier' });
    s.message('The Warlord\'s armor is shelling the area - plant C4 on it or use explosives', true);
    // C4: hold the action button at the hull, then hold it again from a safe distance to detonate
    const plantAt = world.randomNavPoint(_v.copy(pos).add(_c.set(0, 0, 3.2)), 1.5, Math.random) || pos.clone();
    this.c4 = { planted: false, pos: plantAt };
    this._plantIt = this.player.addInteractable({
      label: 'Hold to plant C4 on the armor', duration: 1.6, pos: plantAt, range: 3,
      onDone: (pl = this.player) => {
        this.c4.planted = true;
        audio.play('plant');
        pl.removeInteractable(this._plantIt);
        s.message('C4 planted - get clear, then hold the action button to detonate');
        this._detIt = pl.addInteractable({
          label: 'Hold to detonate C4', duration: 0.3, pos: pl.pos, range: 99,
          enabled: () => hdist(this.player.pos, pos) > 9,
          onDone: (p2 = this.player) => {
            p2.removeInteractable(this._detIt); this._detIt = null;
            combat.explode(_v.set(pos.x, 1.2, pos.z), 6, 120, p2, { weapon: 'c4' });
            if (v.alive) combat.damage(v, 99999, { source: p2, explosive: true, weapon: 'c4' });
          },
        });
      },
    });
  }
  _vehicleUpdate(dt) {
    const v = this.vehicle, pl = this.player;
    this.alert = this.c4 && this.c4.planted && this._detIt ? { text: hdist(pl.pos, v.pos) > 9 ? 'C4 READY - HOLD ACTION TO DETONATE' : 'GET CLEAR OF THE ARMOR' } : null;
    // main gun: a ground ring on your position (1.8 s to move), then the shell lands there
    if (this.shell) {
      this.shell.t += dt;
      fx.updateGrenadeMarker(this.shell.m, this.shell.pos, this.shell.t / 1.8);
      if (this.shell.t >= 1.8) {
        fx.releaseGrenadeMarker(this.shell.m);
        combat.explode(_v.copy(this.shell.pos).setY(0.3), 4.2, 70, null, { weapon: 'tank' });
        this.shell = null; this.shellT = 6.5;
      }
      return;
    }
    this.shellT -= dt;
    if (this.shellT > 0 || !pl.alive) return;
    pl.chestPos(_c);
    const d = hdist(pl.pos, v.pos);
    if (d > 55 || world.blocked(v.pos.x, 2.3, v.pos.z, _c.x, _c.y, _c.z)) { this.shellT = 1; return; }
    const m = fx.grenadeMarker(4.2);
    if (!m) { this.shellT = 1; return; }
    this.shell = { pos: new THREE.Vector3(pl.pos.x, 0, pl.pos.z), t: 0, m };
    audio.play3D('lock_on', v.pos, { range: 80, volume: 1 });
    audio.play3D('gl_thump', v.pos, { range: 120, volume: 1 });
  }
  _vehicleDown() {
    const v = this.vehicle, s = this.s;
    v.dead = true; v.alive = false;
    combat.unregister(v);
    if (this.shell) { fx.releaseGrenadeMarker(this.shell.m); this.shell = null; }
    if (this._plantIt) this.player.removeInteractable(this._plantIt);
    if (this._detIt) { this.player.removeInteractable(this._detIt); this._detIt = null; }
    this.alert = null;
    combat.explode(_v.set(v.pos.x, 1.4, v.pos.z), 7, 160, null, { weapon: 'tank', delay: 0.05 });
    this.wreck = v.pos.clone();
    this.wreckT = 0;
    events.emit('game:callout', { text: 'Armor destroyed', sub: 'The Warlord is out - finish him', kind: 'boss' });
    this.emergeT = 0.7;          // he climbs out once the blast is over
  }

  // ---------------------------------------------------------------- extraction
  _extractStart() {
    const s = this.s, P = world.points, pl = this.player, E = this.def.extract;
    this.lz = (E.lz ? new THREE.Vector3(E.lz[0], 0, E.lz[1]) : P.spawn_onyx[0].clone());
    const d = hdist(pl.pos, this.lz);
    this.timeLeft = E.time || clamp(Math.round(d / 3.4 + 22), 35, 75);
    this.reinT = 4; this.smokeT = 0;
    this.markers.length = 0;
    this.markers.push({ pos: this.lz, icon: 'i-exfil', label: 'EXFIL', team: 'onyx', urgent: true });
    events.emit('game:callout', { text: 'Exfil is hot', sub: `Reach the LZ in ${this.timeLeft} s`, kind: 'boss' });
    audio.play('alarm', { volume: 0.5 });
    s.message('Get to the LZ - reinforcements inbound', true);
    for (const a of aiSystem.living('viper')) if (!a.boss) a.setOrder({ type: 'hunt', target: pl });
  }
  _extractUpdate(dt) {
    const s = this.s, pl = this.player;
    this.timeLeft -= dt;
    // green signal smoke on the LZ (visual only - it does not block sight)
    this.smokeT -= dt;
    if (this.smokeT <= 0) { this.smokeT = 0.8; fx.smokePuff(this.lz, 0.7, [0.42, 0.62, 0.4]); }
    if (!this.heli) this.heli = new Heli();
    if (this.heli.state === 'idle' && (this.timeLeft < 18 || hdist(pl.pos, this.lz) < 30)) this.heli.flyTo(this.lz);
    this.reinT -= dt;
    if (this.reinT <= 0) {
      this.reinT = EXTRACT.reinforceEvery;
      if (aiSystem.alive('viper') < EXTRACT.maxAlive) this._spawn({ n: 2, at: 'spawn', hunt: true });
    }
    this.alert = this.timeLeft < 10 ? { text: 'EXFIL LEAVING', progress: null } : null;
    if (pl.alive && hdist(pl.pos, this.lz) <= EXTRACT.radius) {
      save.stat('extractions', 1);
      this.extracted = true;
      this.reason = this.reason.includes('eliminated') ? `${this.reason} · extracted` : 'Extraction complete';
      events.emit('game:callout', { text: 'Extracted', sub: 'Onyx is wheels up', kind: 'sweep' });
      this._next();
      return;
    }
    if (this.timeLeft <= 0) this._lose('Missed the extraction');
  }

  // ---------------------------------------------------------------- HUD
  hud(out) {
    if (!this.active) { out.boss = null; return out; }
    out.markers = this.markers;
    out.alert = this.alert || out.alert;
    out.progress = null;
    const pl = this.player;
    if (!pl.alive && this.respawnT > 0) out.objective = `Respawning in ${Math.ceil(this.respawnT)}`;
    if (this.stage === 'extract') {
      out.objective = out.objective && !pl.alive ? out.objective : `Reach the LZ - ${Math.round(hdist(pl.pos, this.lz))} m`;
      out.timer = Math.max(0, this.timeLeft); out.urgent = this.timeLeft <= 15;
      out.boss = null;
      return out;
    }
    const B = this.bossDef;
    out.timer = this.t; out.urgent = false;
    if (this.vehicle && !this.vehicle.dead) {
      out.objective = this.c4 && this.c4.planted ? 'Detonate the C4' : 'Destroy the armor - C4 or explosives';
      out.boss = { name: `${B.name} · armor`, hp: this.vehicle.health / this.vehicle.maxHealth, phase: 'Phase 1', sub: B.sub };
    } else if (this.boss) {
      out.objective = `Eliminate ${B.name.replace(/^The /, 'the ')}`;
      const total = B.phases.length + 1 + (B.vehicle ? 1 : 0);
      out.boss = { name: B.name, hp: Math.max(0, this.boss.health / this.boss.maxHealth), phase: `Phase ${this.phase + 1 + (B.vehicle ? 1 : 0)} / ${total}`, sub: B.sub };
    } else out.boss = null;
    return out;
  }
}
