// modes.js - the four game modes. A mode owns the objective: its HUD text, timer, progress,
// waypoint markers, win / lose conditions and the objective props (bomb, charge, flags).
//
//   elimination  kill every hostile (optional reinforcement wave); the last few come hunting
//   defuse       a bomb is armed at a site: reach it and hold to defuse before it blows
//   demolition   plant a charge at a site, then hold the area until it detonates (they try to defuse it)
//   ctf          take the enemy flag to your base N times; protect your own; you respawn
//   holdout      defend the rally point through escalating waves; a supply drop every 5 waves; one life
//
// createMode(def, session) - session supplies {player, spawnGroup(spec) -> agents, message(text, bad),
// objectiveDone(kind)} and is owned by game.js.

import * as THREE from 'three';
import { TUNING } from './config.js';
import { events, clamp } from './util.js';
import { world } from './world.js';
import { combat } from './combat.js';
import { audio } from './audio.js';
import { fx } from './fx.js';
import { engine } from './engine.js';
import { aiSystem } from './ai.js';
import { applyTint } from './character.js';
import { placeProp } from './levels.js';

export const MODE_INFO = {
  elimination: { label: 'Elimination', icon: 'i-mode-elim', desc: 'Eliminate every hostile in the area.' },
  defuse: { label: 'Defuse', icon: 'i-mode-defuse', desc: 'Reach the armed bomb and defuse it before the timer runs out.' },
  demolition: { label: 'Demolition', icon: 'i-mode-demo', desc: 'Plant the charge on the target, then defend it until it detonates.' },
  ctf: { label: 'Capture the Flag', icon: 'i-mode-ctf', desc: 'Bring the enemy flag to your base. Protect your own.' },
  holdout: { label: 'Hold Out', icon: 'i-mode-hold', desc: 'Defend the rally point against wave after wave. One life.' },
};
const TEAM_TINT = { onyx: { color: 0x2f6fb0, strength: 0.75, all: true }, viper: { color: 0xb3322a, strength: 0.75, all: true } };
const _v = new THREE.Vector3();
const hdist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

class Mode {
  constructor(def, s) {
    this.def = def;
    this.s = s;
    this.type = def.mode;
    this.info = MODE_INFO[def.mode];
    this.result = null;           // 'win' | 'lose'
    this.reason = '';
    this.timeLimit = def.time || 240;
    this.timeLeft = this.timeLimit;
    this.elapsed = 0;
    this.markers = [];            // {pos (live Vector3), icon, label, team, urgent}
    this.respawns = false;        // the player comes back after dying (ctf)
    this.allowHunt = false;       // the last enemies come for the player (ai stalemate rule)
    this.alert = null;            // {text, progress} - enemy defusing, flag taken...
    this._props = [];
  }
  get player() { return this.s.player; }
  start() {}
  update(dt) {
    if (this.result) return;
    this.elapsed += dt;
    this.timeLeft = Math.max(0, this.timeLeft - dt);
    if (this.timeLeft <= 0) this.onTimeout();
  }
  onTimeout() { this.end('lose', 'Time is up'); }
  onKill() {}
  /** Returns true when the operation ends with the player's death. */
  onPlayerDeath() { this.end('lose', 'You went down'); return true; }
  end(result, reason) {
    if (this.result) return;
    if (result === 'win' && this.s.finale && this.s.finale.intercept(reason)) return;     // boss / extraction first
    if (this.result) return;
    this.result = result;
    this.reason = reason;
    events.emit('mode:end', { result, reason });
  }
  objective() { return this.info.desc; }
  progress() { return null; }
  score() { return null; }
  /** Snapshot for the HUD (out is reused). */
  hud(out = {}) {
    out.mode = this.type; out.icon = this.info.icon; out.label = this.info.label;
    out.objective = this.objective();
    out.timer = this.timeLeft; out.urgent = this.timeLeft <= 30;
    out.progress = this.progress();
    out.score = this.score();
    out.alert = this.alert;
    out.markers = this.markers;
    return out;
  }
  /** Objective prop (bomb, flag) - dynamic, no collider. */
  _prop(key, pos, tint) {
    const r = placeProp(key, pos.x, pos.z, 0, { dynamic: true, collide: false });
    if (r.object && tint) applyTint(r.object, `${key}:${tint.color}`, tint);
    if (r.object) this._props.push(r.object);
    return r.object;
  }
  dispose() {
    for (const o of this._props) o.removeFromParent();
    this._props.length = 0;
    if (this.player) this.player.clearInteractables();
  }
}

// ------------------------------------------------------------------ elimination
class Elimination extends Mode {
  start() {
    this.total = aiSystem.alive('viper');
    this.waves = (this.def.waves || []).slice();
    this.totalAll = this.total + this.waves.reduce((a, w) => a + w.n, 0);
    this.killed = 0;
  }
  update(dt) {
    super.update(dt);
    if (this.result) return;
    const n = aiSystem.alive('viper');
    if (this.waves.length && n <= Math.ceil(this.total * 0.4)) {
      const w = this.waves.shift();
      this.s.spawnGroup({ ...w, at: 'spawn', hunt: true });
      this.s.message('Enemy reinforcements inbound');
      audio.play('alarm', { volume: 0.5 });
    }
    const left = aiSystem.alive('viper');
    this.allowHunt = left <= 3 && !this.waves.length;
    // the last two are marked so a stalemate never drags on
    this.markers.length = 0;
    if (left > 0 && left <= 2 && !this.waves.length) {
      for (const a of aiSystem.living('viper')) this.markers.push({ pos: a.pos, icon: 'i-target', label: 'HOSTILE', team: 'viper' });
    }
    if (left === 0 && !this.waves.length) this.end('win', 'All hostiles eliminated');
  }
  onKill(victim) { if (victim.team === 'viper') this.killed++; }
  objective() {
    const n = aiSystem.alive('viper') + this.waves.reduce((a, w) => a + w.n, 0);
    return n ? `Eliminate all hostiles - ${n} left` : 'Area secure';
  }
  progress() { return clamp(this.killed / Math.max(1, this.totalAll), 0, 1); }
}

// ------------------------------------------------------------------ defuse
class Defuse extends Mode {
  start() {
    this.siteKey = this.def.site || 'B';
    this.site = world.points.sites[this.siteKey].clone();
    this.bomb = this._prop('bomb', this.site, null);
    this.defused = false;
    this._beep = 0;
    this._tick = 0;
    this.interact = this.player.addInteractable({
      label: 'Hold to defuse', duration: this.def.defuseTime || 5, pos: this.site, range: 1.9,
      onStart: () => audio.play3D('defuse_tick', this.site, { range: 20 }),
      onDone: () => {
        this.defused = true;
        audio.play('defused');
        this.s.objectiveDone('defuse');
        this.end('win', 'Bomb defused');
      },
    });
    this.markers.push({ pos: this.site, icon: 'i-mode-defuse', label: `BOMB ${this.siteKey}`, team: 'viper', urgent: true });
  }
  update(dt) {
    super.update(dt);
    if (this.result) return;
    // beeps speed up as the timer runs out
    this._beep -= dt;
    if (this._beep <= 0) {
      this._beep = clamp(this.timeLeft / 30, 0.12, 1.1);
      audio.play3D('beep', this.site, { range: 45, volume: 0.8 });
    }
    const st = this.player.interactState;
    if (st.active && st.target === this.interact) {
      this._tick -= dt;
      if (this._tick <= 0) { this._tick = 0.5; audio.play3D('defuse_tick', this.site, { range: 20 }); }
    }
  }
  onTimeout() {
    this.end('lose', 'The bomb went off');          // decided first: the blast may also take the player down
    const p = this.site.clone(); p.y = 0.4;
    combat.explode(p, 16, 450, null, { weapon: 'bomb' });
    fx.explosion(p.clone().add(_v.set(2, 0.5, 1)), 9);
    engine.shake(1);
  }
  objective() {
    const st = this.player.interactState;
    if (st.active && st.target === this.interact) return 'Defusing - keep holding';
    return `Defuse the bomb at site ${this.siteKey}`;
  }
  progress() {
    const st = this.player.interactState;
    return st.active && st.target === this.interact ? st.progress : null;
  }
}

// ------------------------------------------------------------------ demolition
class Demolition extends Mode {
  start() {
    this.siteKey = this.def.site || 'A';
    this.site = world.points.sites[this.siteKey].clone();
    this.phase = 'plant';
    this.fuse = this.def.fuse || 40;
    this.defuseNeed = this.def.enemyDefuse || 7;
    this.defuseT = 0;
    this.defuser = null;
    this._beep = 0;
    this.interact = this.player.addInteractable({
      label: 'Hold to plant', duration: this.def.plantTime || 3.2, pos: this.site, range: 1.9,
      onStart: () => audio.play('plant', { volume: 0.6 }),
      onDone: () => this._planted(),
    });
    this.markers.push({ pos: this.site, icon: 'i-mode-demo', label: `TARGET ${this.siteKey}`, team: 'viper' });
  }
  _planted() {
    this.phase = 'defend';
    this.player.removeInteractable(this.interact);
    this.charge = this._prop('bomb', this.site, null);
    this.timeLeft = this.fuse;
    this.timeLimit = this.fuse;
    audio.play('plant');
    audio.play('alarm', { volume: 0.6 });
    this.s.objectiveDone('plant');
    this.s.message('Charge planted - defend it');
    this.markers[0].label = 'CHARGE'; this.markers[0].team = 'onyx'; this.markers[0].urgent = true;
    // every hostile converges on the charge; the two closest rush it even under fire
    const all = aiSystem.living('viper').sort((x, y) => hdist(x.pos, this.site) - hdist(y.pos, this.site));
    all.forEach((a, i) => a.setOrder({ type: 'move', pos: this.site, radius: 2.5, rush: i < 2 }));
  }
  update(dt) {
    super.update(dt);
    if (this.result || this.phase !== 'defend') return;
    this._beep -= dt;
    if (this._beep <= 0) { this._beep = clamp(this.timeLeft / 25, 0.15, 1); audio.play3D('beep', this.site, { range: 45, volume: 0.8 }); }
    // an enemy standing at the charge defuses it unless stopped
    let d = null, best = 1.8;
    for (const a of aiSystem.living('viper')) { const x = hdist(a.pos, this.site); if (x < best) { best = x; d = a; } }
    if (d) {
      if (d !== this.defuser) { this.defuser = d; audio.play3D('defuse_tick', this.site, { range: 30 }); }
      this.defuseT += dt;
      this.alert = { text: 'ENEMY DEFUSING', progress: this.defuseT / this.defuseNeed };
      if (this.defuseT >= this.defuseNeed) {
        audio.play('defused');
        this.end('lose', 'The enemy defused the charge');
      }
    } else {
      this.defuser = null;
      this.defuseT = Math.max(0, this.defuseT - dt * 0.5);
      this.alert = this.defuseT > 0 ? { text: 'DEFUSE INTERRUPTED', progress: this.defuseT / this.defuseNeed } : null;
    }
  }
  onTimeout() {
    if (this.phase === 'plant') { this.end('lose', 'Out of time'); return; }
    this.end('win', 'Target destroyed');
    this.s.objectiveDone('destroy');
    const p = this.site.clone(); p.y = 0.5;
    combat.explode(p, 12, 400, this.player, { weapon: 'charge' });
    fx.explosion(p.clone().add(_v.set(-2.2, 0.8, 1.4)), 9);
    fx.explosion(p.clone().add(_v.set(1.8, 1.2, -1.6)), 8);
    engine.shake(1);
    if (this.charge) this.charge.visible = false;
  }
  objective() {
    if (this.phase === 'plant') {
      const st = this.player.interactState;
      return st.active && st.target === this.interact ? 'Planting - keep holding' : `Plant the charge at site ${this.siteKey}`;
    }
    return 'Defend the charge until it detonates';
  }
  progress() {
    if (this.phase === 'plant') { const st = this.player.interactState; return st.active && st.target === this.interact ? st.progress : null; }
    return 1 - this.timeLeft / this.fuse;
  }
}

// ------------------------------------------------------------------ capture the flag
class CTF extends Mode {
  start() {
    this.respawns = true;
    this.need = this.def.captures || 2;
    this.scoreOnyx = 0;
    this.scoreViper = 0;
    this.respawnT = -1;
    this.enemyRespawn = [];       // [{t, spec}]
    this.enemyCap = aiSystem.alive('viper');
    const F = world.points.flags;
    this.flags = {};
    for (const team of ['onyx', 'viper']) {
      const home = F[team].clone();
      const obj = this._prop('flag', home, TEAM_TINT[team]);
      this.flags[team] = { team, home, pos: home.clone(), state: 'home', carrier: null, dropT: 0, obj };
    }
    this.markers.push(
      { pos: this.flags.viper.pos, icon: 'i-mode-ctf', label: 'ENEMY FLAG', team: 'viper' },
      { pos: this.flags.onyx.pos, icon: 'i-mode-ctf', label: 'YOUR FLAG', team: 'onyx' },
    );
    this.raiders = [];
    this._assignRaiders();
  }
  _assignRaiders() {
    this.raiders = this.raiders.filter((a) => a.alive);
    const f = this.flags.onyx;
    const want = 2;
    for (const a of aiSystem.living('viper')) {
      if (this.raiders.length >= want) break;
      if (this.raiders.includes(a) || f.carrier === a) continue;
      if (a.role === 'sniper') continue;
      this.raiders.push(a);
      a.setOrder({ type: 'move', pos: f.state === 'home' ? f.home : f.pos, radius: 2 });
    }
  }
  _take(flag, actor) {
    flag.state = 'carried'; flag.carrier = actor; flag.dropT = 0;
    if (actor.isPlayer) actor.carrying = flag;
  }
  _drop(flag, at) {
    if (flag.carrier && flag.carrier.isPlayer) flag.carrier.carrying = null;
    flag.state = 'dropped'; flag.carrier = null; flag.pos.set(at.x, 0, at.z); flag.dropT = 20;
    audio.play3D('flag_drop', flag.pos, { range: 60 });
  }
  _return(flag) {
    if (flag.carrier && flag.carrier.isPlayer) flag.carrier.carrying = null;
    flag.state = 'home'; flag.carrier = null; flag.pos.copy(flag.home); flag.dropT = 0;
  }
  update(dt) {
    super.update(dt);
    if (this.result) return;
    const pl = this.player, mine = this.flags.onyx, theirs = this.flags.viper;
    // ---- the player
    if (pl.alive) {
      if (theirs.state !== 'carried' && hdist(pl.pos, theirs.pos) < 1.6) {
        this._take(theirs, pl);
        audio.play('flag_take');
        this.s.message('You have the enemy flag - bring it home');
        // the nearest hostiles drop everything to chase the carrier
        const chasers = aiSystem.living('viper').filter((a) => !this.raiders.includes(a)).sort((a, b) => hdist(a.pos, pl.pos) - hdist(b.pos, pl.pos)).slice(0, 3);
        for (const a of chasers) a.setOrder({ type: 'hunt', target: pl });
      }
      if (mine.state === 'dropped' && hdist(pl.pos, mine.pos) < 1.6) {
        this._return(mine);
        audio.play('confirm');
        this.s.message('Your flag is back at base');
      }
      if (theirs.carrier === pl && mine.state === 'home' && hdist(pl.pos, mine.home) < 2.6) {
        this.scoreOnyx++;
        this._return(theirs);
        audio.play('flag_capture');
        this.s.objectiveDone('capture');
        if (this.scoreOnyx >= this.need) { this.end('win', 'Flags captured'); return; }
        this.s.message(`Flag captured - ${this.scoreOnyx} / ${this.need}`);
        for (const a of aiSystem.living('viper')) if (a.order && a.order.type === 'hunt') a.setOrder({ type: 'defend', pos: theirs.home, radius: 9 });
      }
    }
    // ---- hostiles
    for (const a of aiSystem.living('viper')) {
      if (mine.state !== 'carried' && hdist(a.pos, mine.pos) < 1.4) {
        this._take(mine, a);
        a.setOrder({ type: 'move', pos: theirs.home, radius: 1.5 });
        audio.play('alarm', { volume: 0.7 });
        this.s.message('The enemy has your flag', true);
      }
      if (theirs.state === 'dropped' && hdist(a.pos, theirs.pos) < 1.4) {
        this._return(theirs);
        this.s.message('Enemy flag returned to their base', true);
      }
      if (mine.carrier === a && theirs.state === 'home' && hdist(a.pos, theirs.home) < 2.6) {
        this.scoreViper++;
        this._return(mine);
        audio.play('alarm');
        if (this.scoreViper >= this.need) { this.end('lose', 'The enemy captured your flag'); return; }
        this.s.message(`The enemy scored - ${this.scoreViper} / ${this.need}`, true);
        this._assignRaiders();
      }
    }
    // ---- dropped flags go home after a while
    for (const f of [mine, theirs]) {
      if (f.state !== 'dropped') continue;
      f.dropT -= dt;
      if (f.dropT <= 0) { this._return(f); this.s.message(f.team === 'onyx' ? 'Your flag returned to base' : 'Enemy flag returned to their base', f.team !== 'onyx'); }
    }
    // ---- flag models follow their carriers
    for (const f of [mine, theirs]) {
      if (f.state === 'carried' && f.carrier) f.pos.set(f.carrier.pos.x, 0, f.carrier.pos.z);
      if (!f.obj) continue;
      const carried = f.state === 'carried';
      f.obj.position.set(f.pos.x, carried ? 0.55 : 0, f.pos.z);
      f.obj.scale.setScalar(carried ? 0.6 : 1);
      if (carried && f.carrier && f.carrier.yaw !== undefined) f.obj.rotation.y = f.carrier.yaw + Math.PI;
      if (carried && f.carrier && f.carrier.aimYaw !== undefined) f.obj.rotation.y = f.carrier.aimYaw + Math.PI;
    }
    this.markers[0].label = theirs.carrier === pl ? 'FLAG (YOU)' : theirs.state === 'dropped' ? 'ENEMY FLAG (DROPPED)' : 'ENEMY FLAG';
    this.markers[1].label = mine.state === 'carried' ? 'YOUR FLAG (TAKEN)' : mine.state === 'dropped' ? 'YOUR FLAG (DROPPED)' : 'YOUR FLAG';
    this.markers[1].urgent = mine.state !== 'home';
    this.alert = mine.state === 'carried' ? { text: 'ENEMY HAS YOUR FLAG', progress: null } : null;
    // ---- raiders and enemy respawns
    if (this.raiders.some((a) => !a.alive) || this.raiders.length < 2) this._assignRaiders();
    for (const r of this.raiders) {
      if (r.alive && mine.carrier !== r && r.order && r.order.type !== 'move' && mine.state !== 'carried') r.setOrder({ type: 'move', pos: mine.pos, radius: 1 });
    }
    for (let i = this.enemyRespawn.length - 1; i >= 0; i--) {
      const e = this.enemyRespawn[i];
      e.t -= dt;
      if (e.t <= 0 && aiSystem.alive('viper') < this.enemyCap) { this.enemyRespawn.splice(i, 1); this.s.spawnGroup({ n: 1, at: 'spawn', defendFlag: true }); }
    }
    // ---- player respawn
    if (!pl.alive && this.respawnT >= 0) {
      this.respawnT -= dt;
      if (this.respawnT <= 0) {
        this.respawnT = -1;
        const sp = world.points.spawn_onyx;
        const p = sp[Math.floor(Math.random() * sp.length)];
        pl.respawn(p, world.points.playerYaw || 0);
        this.s.message('Back in the fight');
        events.emit('player:respawn', {});
      }
    }
  }
  onKill(victim) {
    if (victim.team !== 'viper') return;
    for (const f of Object.values(this.flags)) if (f.carrier === victim) this._drop(f, victim.pos);
    this.enemyRespawn.push({ t: this.def.enemyRespawn || 9 });
  }
  onPlayerDeath() {
    const f = this.flags.viper;
    if (f.carrier === this.player) this._drop(f, this.player.pos);
    this.respawnT = this.def.respawn || 4;
    this.s.message(`Respawning in ${Math.round(this.respawnT)} s`, true);
    return false;
  }
  onTimeout() {
    if (this.scoreOnyx > this.scoreViper) this.end('win', 'Time - you lead');
    else this.end('lose', this.scoreOnyx === this.scoreViper ? 'Time - no winner' : 'Time - the enemy leads');
  }
  objective() {
    const pl = this.player, mine = this.flags.onyx, theirs = this.flags.viper;
    if (!pl.alive && this.respawnT > 0) return `Respawning in ${Math.ceil(this.respawnT)}`;
    if (theirs.carrier === pl) return mine.state === 'home' ? 'Bring the flag home' : 'Get your flag back to score';
    if (mine.state === 'carried') return 'Stop the enemy carrier';
    if (mine.state === 'dropped') return 'Return your flag';
    return `Capture the enemy flag (${this.scoreOnyx}/${this.need})`;
  }
  progress() { return this.scoreOnyx / this.need; }
  score() { return `${this.scoreOnyx} : ${this.scoreViper}`; }
}

// ------------------------------------------------------------------ hold out (survival waves)
const HOLD = { radius: 13, leaveSec: 10, breakSec: 9, firstBreak: 5, supplyEvery: 5, maxAlive: 11 };
/** Hostiles in wave n (1-based): count, archetypes and difficulty grow with n. */
export function holdoutWave(n, baseDiff = 'normal') {
  const count = Math.min(4 + Math.round(n * 1.6), 22);
  const arch = [];
  if (n >= 2) arch.push('rusher');
  if (n >= 3) arch.push('grenadier');
  if (n >= 4) arch.push('heavy');
  if (n >= 6) arch.push('laser', 'rusher');
  if (n >= 8) arch.push('heavy');
  if (n >= 11) arch.push('heavy', 'grenadier', 'rusher');
  const order = ['easy', 'normal', 'hard', 'elite'];
  const di = Math.min(3, Math.max(0, order.indexOf(baseDiff)) + (n >= 12 ? 2 : n >= 6 ? 1 : 0));
  return { count, arch: arch.slice(0, count), difficulty: order[di] };
}
class HoldOut extends Mode {
  start() {
    this.point = (world.points.flags.onyx || world.points.spawn_onyx[0]).clone();
    this.wave = 0;               // waves survived = wave - (in a wave ? 1 : 0)
    this.cleared = 0;
    this.inWave = false;
    this.breakT = HOLD.firstBreak;
    this.queue = [];             // hostiles still to spawn this wave: [{arch}]
    this.spawnT = 0;
    this.outT = 0;
    this.allowHunt = true;
    this.timeLimit = 0;
    this.markers.push({ pos: this.point, icon: 'i-mode-hold', label: 'HOLD', team: 'onyx' });
    this.s.message('Hold the rally point');
  }
  update(dt) {
    if (this.result) return;
    this.elapsed += dt;
    this.timeLeft = this.inWave ? this.elapsed : Math.max(0, this.breakT);
    const pl = this.player;
    // stay near the point: leaving it for too long ends the run
    const away = pl.alive && hdist(pl.pos, this.point) > HOLD.radius;
    this.outT = away ? this.outT + dt : Math.max(0, this.outT - dt * 2);
    this.alert = this.outT > 0 ? { text: 'RETURN TO THE RALLY POINT', progress: this.outT / HOLD.leaveSec } : null;
    if (this.outT >= HOLD.leaveSec) { this.end('lose', 'You abandoned the position'); return; }
    if (!this.inWave) {
      this.breakT -= dt;
      if (this.breakT <= 0) this._startWave();
      return;
    }
    // trickle the wave in (never more than maxAlive at once)
    this.spawnT -= dt;
    if (this.queue.length && this.spawnT <= 0 && aiSystem.alive('viper') < HOLD.maxAlive) {
      const q = this.queue.shift();
      this.s.spawnGroup({ n: 1, at: 'spawn', hunt: true, arch: q.arch || undefined, difficulty: this.waveDiff });
      this.spawnT = 0.9;
    }
    if (!this.queue.length && aiSystem.alive('viper') === 0) this._waveDone();
  }
  _startWave() {
    this.wave++;
    this.inWave = true;
    // clear old bodies so long runs stay light (keep the last few)
    const dead = aiSystem.agents.filter((a) => !a.alive && a.team === 'viper' && a.deadT > 4);
    for (const a of dead.slice(0, Math.max(0, dead.length - 6))) { if (a.squad) a.squad.remove(a); aiSystem.remove(a); }
    const w = holdoutWave(this.wave, this.def.difficulty);
    this.waveDiff = w.difficulty;
    this.queue = [];
    for (let i = 0; i < w.count; i++) this.queue.push({ arch: w.arch[i] || null });
    for (let i = this.queue.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]]; }
    this.spawnT = 0;
    this.s.message(`Wave ${this.wave} - ${w.count} hostiles`);
    audio.play('alarm', { volume: 0.5 });
    events.emit('holdout:wave', { wave: this.wave, count: w.count });
  }
  _waveDone() {
    this.inWave = false;
    this.cleared = this.wave;
    this.breakT = HOLD.breakSec;
    this.s.objectiveDone('wave');
    events.emit('holdout:cleared', { wave: this.wave });
    if (this.wave % HOLD.supplyEvery === 0) {
      this.s.supplyDrop(this.point);
      this.s.message('Supply drop at the rally point');
      this.breakT += 6;
    } else this.s.message(`Wave ${this.wave} cleared`);
  }
  onPlayerDeath() { this.end('lose', `Overrun on wave ${this.wave}`); return true; }
  onTimeout() {}
  objective() {
    if (!this.inWave) return this.wave ? `Wave ${this.wave + 1} in ${Math.ceil(this.breakT)} s` : `First wave in ${Math.ceil(this.breakT)} s`;
    return `Wave ${this.wave} - ${aiSystem.alive('viper') + this.queue.length} hostiles left`;
  }
  progress() { return null; }
  score() { return null; }
  hud(out = {}) { super.hud(out); out.urgent = false; out.timer = this.inWave ? this.elapsed : this.breakT; return out; }
}

const MODES = { elimination: Elimination, defuse: Defuse, demolition: Demolition, ctf: CTF, holdout: HoldOut };

/** A mode instance for an operation definition. Call .start() once the player and the AI are placed. */
export function createMode(def, session) {
  const C = MODES[def.mode] || Elimination;
  return new C(def, session);
}
