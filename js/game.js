// game.js - one operation from loading to the result screen.
//
//   await game.prepare(def, onProgress)   load what the level needs, build the map, spawn everyone
//   game.begin()                          3-second countdown, then play
//   game.update(dt)                       every frame (main.js loop); does nothing without a session
//   game.pause() / resume() / quit() / restart()
//   game.hud()                            one reused object with everything the HUD draws
//
// Events: game:start {def} · game:countdown {n} · game:go · game:pause · game:resume · game:quit ·
// game:end {summary} · game:reward {text, coins, kind} · hud:message {text, bad} · player:respawn
// Per frame: input.update -> player -> mode -> AI -> grenades -> world -> combat -> fx -> camera -> audio -> input.endFrame.

import * as THREE from 'three';
import { CONFIG, TUNING } from './config.js';
import { events, seededRandom, hashString, dayKey } from './util.js';
import { engine, setEnvironment, setPaused } from './engine.js';
import { assets } from './assets.js';
import { input } from './input.js';
import { audio } from './audio.js';
import { world } from './world.js';
import { combat } from './combat.js';
import { fx } from './fx.js';
import { WEAPONS, grenades, throwFx, inArmory } from './weapons.js';
import { weaponModel } from './character.js';
import { Player } from './player.js';
import { aiSystem } from './ai.js';
import { MAPS, getOp, nextOp, quickPlayDef, starsFor, starGoals, ENEMY_WEAPONS, ENEMY_LOOKS, ALLY_LOOK, ALLY_WEAPONS,
  DIFFICULTIES, opUnlocked, archetypeMix, ARCH_WEAPONS, ARCH_AT, hasGoal, dailyChallengeDef, campaignCleared, placeProp } from './levels.js';
import { hooks } from './hooks.js';
import { createMode, MODE_INFO } from './modes.js';
import { createFinale, BOSSES } from './finale.js';
import { save } from './save.js';
import { meta } from './meta.js';
import { shop } from './shop.js';

const COUNTDOWN = 3;
const BOSS_COINS = 300, EXFIL_COINS = 150;
const ALARM_SEC = 2.5;              // 'noalarm' goal: a hostile that keeps eyes on you this long raises the alarm
const END_DELAY = 2.2;              // seconds between the decisive moment and the result screen

function freshStats() {
  return { kills: 0, headshots: 0, grenadeKills: 0, barrels: 0, assists: 0, deaths: 0, alliesLost: 0,
    objectives: 0, streak: 0, bestStreak: 0, damageTaken: 0, shots: 0, hits: 0 };
}

/** Resolve an op id / quick play spec / full definition to a definition object. */
export function resolveDef(d) {
  if (typeof d === 'string') {
    if (d.startsWith('qp:')) { const [, map, mode, diff, variant] = d.split(':'); return quickPlayDef(map, mode, diff, variant); }
    if (d.startsWith('dc:')) return dailyChallengeDef(d.slice(3), campaignCleared(save.data.levels));
    return getOp(d);
  }
  return d;
}

/** Everything a definition needs loaded. */
export function requiredAssets(def, loadout) {
  const map = MAPS[def.map];
  const looks = ENEMY_LOOKS[def.map] || ENEMY_LOOKS.harbor;
  const weapons = new Set([loadout.primary, loadout.secondary]);
  const pools = new Set([def.difficulty, 'sniper', ...(def.pools || [])]);
  for (const g of [...(def.enemies || []), ...(def.waves || [])]) {
    if (Array.isArray(g.weapons)) g.weapons.forEach((w) => weapons.add(w)); else if (g.weapons) pools.add(g.weapons);
  }
  for (const p of pools) for (const w of ENEMY_WEAPONS[p] || []) weapons.add(w);
  for (const a of new Set(archetypeMix(def))) {
    if (a === 'laser') ENEMY_WEAPONS.sniper.forEach((w) => weapons.add(w));
    const aw = ARCH_WEAPONS[a] && (ARCH_WEAPONS[a][def.difficulty] || ARCH_WEAPONS[a].normal);
    if (aw) aw.forEach((w) => weapons.add(w));
  }
  for (const w of [...weapons]) if (WEAPONS[w] && WEAPONS[w].model !== w) { weapons.delete(w); weapons.add(WEAPONS[w].model); }   // enemy-only guns reuse a model
  if (def.allies) ALLY_WEAPONS.forEach((w) => weapons.add(w));
  for (const id of def.pickups || []) if (WEAPONS[id]) weapons.add(WEAPONS[id].model);
  const extra = [...(def.pickups && def.pickups.length ? ['crate1'] : []), ...(hasGoal(def, 'intel') ? ['crate2'] : [])];
  const env = map.env(def.variant);
  return {
    models: [...new Set([...map.models, loadout.operator.charKey, ALLY_LOOK[0], ...looks.map((l) => l[0]), ...weapons, ...extra])].filter(Boolean),
    hdri: env.hdri ? [env.hdri] : [],
    textures: map.textures,
  };
}

export const game = {
  session: null,
  state: 'idle',             // idle | loading | ready | countdown | playing | paused | ended
  _prevState: null,
  _hud: {},
  _modeHud: {},

  // ------------------------------------------------------------------ setup
  /**
   * Load and build an operation (campaign op id, 'qp:map:mode:difficulty:variant', or a definition).
   * onProgress(0..1, label). Resolves the session (state 'ready'); rejects only for an unknown op.
   */
  async prepare(defIn, onProgress = () => {}) {
    const def = resolveDef(defIn);
    if (!def || !MAPS[def.map]) throw new Error(`unknown operation ${JSON.stringify(defIn)}`);
    this.teardown();
    this.state = 'loading';
    const loadout = shop.loadout();
    if (def.modifier === 'pistols') loadout.primary = null;          // daily challenge: sidearm only
    const req = requiredAssets(def, loadout);
    const { errors } = await assets.preload(req, (p, label) => onProgress(p * 0.9, label));
    if (errors && errors.length) console.warn('[game] some assets failed, stand-ins used:', errors);
    onProgress(0.92, 'Building the map');
    engine.clearLevel();
    combat.reset();
    fx.clear();
    grenades.clear();
    aiSystem.clear();
    const map = MAPS[def.map];
    const built = map.build(def.variant);
    await setEnvironment(built.env);
    for (const e of built.explosives) combat.addExplosive(e.object, e.collider);

    const s = {
      def, map, env: built.env, mode: null, player: null, time: 0, countdown: COUNTDOWN, endT: 0, ended: false, summary: null,
      stats: freshStats(), rng: seededRandom(hashString(def.id) ^ (Date.now() & 0xffff)), guardIdx: 0, routeIdx: 0, spawnIdx: 0,
      messages: [],
      archPool: def.mode === 'holdout' ? [] : archetypeMix(def),     // hold out picks archetypes per wave
      // secondary objectives / extras: intel case, alarm, power-weapon pickups, supply drops, extra HUD markers
      intel: false, alarm: false, pickups: [], extraMarkers: [], markers: [], finale: null,
      // juice state: multi-kill chain, kills without taking damage, final-kill slow motion
      lastKillT: -99, chain: 0, cleanKills: 0, slowT: 0, timeScale: 1,
      spawnGroup: (spec, team = 'viper') => this._spawnGroup(spec, team),
      message: (text, bad = false) => events.emit('hud:message', { text, bad }),
      supplyDrop: (pos) => this._supplyDrop(pos),
      placePickup: (id, pos) => this._placePickup(id, pos),
      objectiveDone: (kind) => { s.stats.objectives++; meta.track('objective', { kind }); events.emit('game:reward', { text: 'OBJECTIVE', coins: TUNING.coins.objective, kind: 'objective' }); },
    };
    this.session = s;
    // the player
    const sp = world.points.spawn_onyx[0];
    s.player = new Player({
      pos: sp, yaw: world.points.playerYaw || 0, charKey: loadout.operator.charKey, tint: loadout.operator.tint,
      loadout: { primary: loadout.primary, secondary: loadout.secondary }, upgrades: loadout.upgrades, skins: loadout.skins,
      aimAssist: save.setting('aimAssist') !== false, autoFire: !!save.setting('autoFire') && input.isTouch,
      noRegen: def.modifier === 'hardcore',
    });
    aiSystem.setPlayer(s.player);
    aiSystem.attackCap = TUNING.attackTokens[def.difficulty] || 3;
    aiSystem.grenadeCap = TUNING.grenadeCap[def.difficulty] || 1;
    // hostiles + allies
    for (const g of def.enemies || []) this._spawnGroup(g, 'viper');
    for (let i = 0; i < (def.allies || 0); i++) this._spawnAlly(i);
    for (const q of aiSystem.squads) q.assignRoles();
    s.mode = createMode(def, s);
    s.finale = createFinale(def, s);       // act boss / timed extraction after the objective
    s.mode.start();
    if (hasGoal(def, 'intel')) this._placeIntel();
    for (const id of def.pickups || []) if (def.mode !== 'holdout') this._placePickup(id, this._pickupSpot());
    aiSystem.active = false;
    onProgress(0.97, 'Compiling shaders');
    s.player.cameraUpdate(0);
    await engine.precompile();
    audio.ambience(built.env.ambience || null);
    this.state = 'ready';
    onProgress(1, 'Ready');
    return s;
  },

  /** Start the countdown (after the briefing). countdown: seconds (the first-launch hot drop uses a shorter one). */
  begin(countdown = COUNTDOWN) {
    const s = this.session;
    if (!s || this.state !== 'ready') return;
    s.countdown = countdown;
    this.state = 'countdown';
    input.setEnabled(false);
    events.emit('game:start', { def: s.def });
    events.emit('game:countdown', { n: Math.ceil(countdown) });
    if (s.def.hints) events.emit('game:hints', { def: s.def });
    CONFIG.onEvent('start', { op: s.def.id });
  },

  /** prepare + begin. */
  async start(def, onProgress) { await this.prepare(def, onProgress); this.begin(); return this.session; },

  _spawnGroup(spec, team) {
    const s = this.session, def = s.def, P = world.points;
    const diff = spec.difficulty || def.difficulty || 'normal';
    const pool = Array.isArray(spec.weapons) ? spec.weapons : ENEMY_WEAPONS[spec.weapons || diff] || ENEMY_WEAPONS.normal;
    const looks = ENEMY_LOOKS[def.map] || ENEMY_LOOKS.harbor;
    const out = [];
    const routes = Object.keys(P.routes);
    for (let i = 0; i < spec.n; i++) {
      let pos, yaw = Math.PI, order = null;
      switch (spec.at) {
        case 'guard': {
          const g = P.guards[s.guardIdx++ % P.guards.length];
          pos = g.pos.clone(); yaw = g.yaw;
          order = { type: 'guard', pos: g.pos, yaw: g.yaw, radius: 2 };
          break;
        }
        case 'patrol': {
          const name = spec.route || routes[s.routeIdx++ % routes.length];
          const r = P.routes[name] || P.routes[routes[0]];
          const k = (i * 2 + s.routeIdx) % r.length;
          pos = r[k].clone();
          order = { type: 'patrol', route: r.slice(k).concat(r.slice(0, k)) };
          break;
        }
        case 'site': {
          const site = P.sites[spec.site || def.site || 'B'];
          pos = world.randomNavPoint(site, 5, s.rng) || site.clone();
          order = { type: 'defend', pos: site, radius: 7 };
          break;
        }
        case 'point': {        // finale: boss, escorts, helicopter drops (spec.pos, spec.spread)
          pos = world.randomNavPoint(spec.pos, spec.spread ?? 1.5, s.rng) || spec.pos.clone();
          if (spec.hunt && s.player) order = { type: 'hunt', target: s.player };
          else order = { type: 'guard', pos: pos.clone(), yaw: spec.yaw || 0, radius: 2 };
          break;
        }
        case 'flag': {
          const f = P.flags.viper;
          pos = world.randomNavPoint(f, 6, s.rng) || f.clone();
          order = { type: 'defend', pos: f, radius: 9 };
          break;
        }
        default: {        // 'spawn'
          const sp = P.spawn_viper[s.spawnIdx++ % P.spawn_viper.length];
          pos = world.randomNavPoint(sp, 1.2, s.rng) || sp.clone();
          if (spec.hunt && s.player) order = { type: 'hunt', target: s.player };
          else if (spec.defendFlag) order = { type: 'defend', pos: P.flags.viper, radius: 9 };
          else { const r = P.routes[routes[s.routeIdx++ % routes.length]]; order = { type: 'patrol', route: r }; }
        }
      }
      const look = looks[(aiSystem.agents.length + i) % 3 === 2 ? 1 : 0];
      let weapon = pool[Math.floor(s.rng() * pool.length)];
      // archetype: sniper groups are always laser snipers; the op's mix fills the spawn types each archetype prefers
      let arch = null, role = spec.role;
      if (team === 'viper') {
        if (spec.role === 'sniper' || spec.weapons === 'sniper') arch = 'laser';
        else if (spec.arch) arch = spec.arch;
        else {
          const k = s.archPool.findIndex((x) => (ARCH_AT[x] || []).includes(spec.at || 'spawn'));
          if (k >= 0) arch = s.archPool.splice(k, 1)[0];
        }
        if (arch === 'laser' && WEAPONS[weapon] && WEAPONS[weapon].cls !== 'sniper') weapon = ENEMY_WEAPONS.sniper[Math.floor(s.rng() * ENEMY_WEAPONS.sniper.length)];
        const aw = arch && ARCH_WEAPONS[arch] && (ARCH_WEAPONS[arch][diff] || ARCH_WEAPONS[arch].normal);
        if (aw) weapon = aw[Math.floor(s.rng() * aw.length)];
        if (arch === 'laser') role = 'sniper'; else if (arch === 'rusher') role = 'rusher';
      }
      const a = aiSystem.spawn({
        team, pos, yaw, difficulty: diff, weapon: WEAPONS[weapon] ? weapon : 'ar_q1', role, arch,
        charKey: look[0], tint: look[1], tintKey: `${def.map}:${look[0]}:${look[1] ? look[1].color : 0}`, squad: team,
        ...(spec.extra || {}),
      });
      if (order) a.setOrder(order);
      out.push(a);
    }
    return out;
  },

  // ------------------------------------------------------------------ intel case, pickups, supply drops
  /** Intel case near the guard post farthest from the player's start (hold the action button to take it). */
  _placeIntel() {
    const s = this.session, P = world.points, start = P.spawn_onyx[0];
    let best = null, bd = -1;
    for (const g of P.guards) { const d = g.pos.distanceTo(start); if (d > bd) { bd = d; best = g; } }
    if (!best) return;
    const pos = world.randomNavPoint(best.pos, 2.5, s.rng) || best.pos.clone();
    const r = placeProp('crate2', pos.x, pos.z, 0, { dynamic: true, collide: false, scale: 2.4 });
    const marker = { pos, icon: 'i-info', label: 'INTEL', team: 'onyx' };
    s.extraMarkers.push(marker);
    s.player.addInteractable({
      label: 'Hold to take the intel', duration: 1.2, pos, range: 1.8,
      onDone: (pl = s.player) => {
        s.intel = true;
        if (r.object) r.object.visible = false;
        s.extraMarkers.splice(s.extraMarkers.indexOf(marker), 1);
        pl.removeInteractable(this._intelIt);
        save.stat('intel', 1);
        audio.play('pickup');
        events.emit('game:reward', { text: 'INTEL RECOVERED', coins: TUNING.coins.objective, xp: TUNING.xp.objective, kind: 'objective' });
        save.addCoins(TUNING.coins.objective);
        s.message('Intel recovered');
      },
    });
    this._intelIt = s.player.interactables[s.player.interactables.length - 1];
  },
  /** A nav point a third of the way from the player's start toward the enemy side (power weapons wait before the big fight). */
  _pickupSpot() {
    const s = this.session, P = world.points, a = P.spawn_onyx[0], b = P.spawn_viper[0];
    const p = new THREE.Vector3(a.x + (b.x - a.x) * 0.32, 0, a.z + (b.z - a.z) * 0.32);
    return world.randomNavPoint(p, 4, s.rng) || p;
  },
  /** A weapon crate with a power weapon on top: hold the action button to take it. */
  _placePickup(id, pos) {
    const s = this.session, def = WEAPONS[id];
    if (!def || !s) return null;
    const crate = placeProp('crate1', pos.x, pos.z, 0);
    const h = crate && crate.object ? 0.95 : 0.5;
    const wm = weaponModel(def.model, def.holdCls || def.cls, def.tint ? { tint: def.tint, tintKey: id } : {});
    if (wm) {
      wm.root.position.set(pos.x, h + 0.06, pos.z);
      wm.root.rotation.set(0, 0.6, Math.PI / 2);
      (engine.levelRoot || engine.scene).add(wm.root);
    }
    const marker = { pos: new THREE.Vector3(pos.x, 0, pos.z), icon: 'i-bullet', label: def.name.toUpperCase(), team: 'onyx' };
    const p = { id, pos: marker.pos, model: wm && wm.root, marker, it: null };
    s.extraMarkers.push(marker);
    p.it = s.player.addInteractable({
      label: `Hold to take the ${def.name}`, duration: 0.4, pos: marker.pos, range: 1.9,
      onDone: (pl = s.player) => {
        pl.givePower(id);
        audio.play('pickup');
        s.message(`${def.name} - ${def.mag} rounds`);
        this._removePickup(p);
      },
    });
    s.pickups.push(p);
    return p;
  },
  _removePickup(p) {
    const s = this.session;
    if (!s) return;
    if (p.model) p.model.removeFromParent();
    const i = s.extraMarkers.indexOf(p.marker); if (i >= 0) s.extraMarkers.splice(i, 1);
    s.player.removeInteractable(p.it);
    const k = s.pickups.indexOf(p); if (k >= 0) s.pickups.splice(k, 1);
  },
  /** Hold Out supply drop: resupply crate (ammo, health, a frag) and a launcher. */
  _supplyDrop(at) {
    const s = this.session, P = world.points;
    const pos = world.randomNavPoint(at, 3, s.rng) || at.clone();
    const marker = { pos, icon: 'i-gift', label: 'SUPPLY', team: 'onyx' };
    s.extraMarkers.push(marker);
    const crate = placeProp('crate1', pos.x, pos.z, 1, { dynamic: true, collide: false });
    const it = s.player.addInteractable({
      label: 'Hold to resupply', duration: 0.8, pos, range: 1.9,
      onDone: (pl = s.player) => {
        pl.addAmmo(6);
        for (const w of pl.weapons) if (!w.def.pickupOnly) w.reserve = Math.max(w.reserve, w.stats.reserve);
        pl.health = pl.maxHealth;
        pl.nades.frag = Math.min(4, pl.nades.frag + 1); pl.nades.flash = Math.min(3, pl.nades.flash + 1);
        audio.play('pickup');
        s.message('Resupplied: ammo, health, grenades');
        if (crate && crate.object) crate.object.visible = false;
        const i = s.extraMarkers.indexOf(marker); if (i >= 0) s.extraMarkers.splice(i, 1);
        pl.removeInteractable(it);
      },
    });
    const old = s.pickups.find((x) => x.id === 'launcher');
    if (old) this._removePickup(old);
    this._placePickup('launcher', world.randomNavPoint(at, 4, s.rng) || P.spawn_onyx[1] || at);
  },

  _spawnAlly(i) {
    const s = this.session, P = world.points;
    const sp = P.spawn_onyx[(i + 1) % P.spawn_onyx.length];
    const a = aiSystem.spawn({ team: 'onyx', pos: sp, yaw: P.playerYaw || 0, difficulty: 'ally', weapon: ALLY_WEAPONS[i % ALLY_WEAPONS.length],
      charKey: ALLY_LOOK[0], tint: ALLY_LOOK[1], tintKey: 'ally', squad: 'onyx', name: `ONYX-${i + 2}` });
    if (s.def.mode === 'ctf' && i === 1) a.setOrder({ type: 'defend', pos: P.flags.onyx, radius: 8 });
    else a.setOrder({ type: 'follow', target: s.player });
    return a;
  },

  // ------------------------------------------------------------------ per frame
  update(dt) {
    const s = this.session;
    if (!s || this.state === 'idle' || this.state === 'loading' || this.state === 'ready') return;
    const rdt = Math.min(dt, 0.05);       // real time (input, end delay)
    dt = rdt;
    input.update(rdt);
    if (this.state === 'paused') { input.endFrame(); return; }
    const pl = s.player, m = s.mode;
    // final-kill slow motion: ~0.25x for ~1.2 s, easing back at the end
    let slowK = 0;
    if (s.slowT > 0) {
      s.slowT -= rdt;
      slowK = s.slowT > 0.3 ? 1 : Math.max(0, s.slowT / 0.3);
      if (s.slowT <= 0) { slowK = 0; audio.muffle(false); }
    }
    s.timeScale = 1 - (1 - TUNING.juice.slowmoScale) * slowK;
    dt *= s.timeScale;
    if (this.state === 'playing' && !hooks.started && (input.move.x || input.move.y || input.look.x || input.look.y || input.held('fire') || input.held('aim'))) hooks.input();
    if (this.state === 'countdown') {
      const before = Math.ceil(s.countdown);
      s.countdown -= dt;
      const now = Math.ceil(s.countdown);
      if (now !== before && now > 0) { events.emit('game:countdown', { n: now }); audio.ui('beep'); }
      if (s.countdown <= 0) {
        this.state = 'playing';
        aiSystem.active = true;
        input.setEnabled(true);
        hooks.arm();
        events.emit('game:go', {});
        audio.ui('confirm');
      }
    } else if (this.state === 'playing') {
      s.time += dt;
      const fin = s.finale && s.finale.active;
      if (fin) s.finale.update(dt); else m.update(dt);
      if (!fin && !s.alarm && hasGoal(s.def, 'noalarm')) this._alarmTick(dt);
      for (const p of s.pickups) if (p.model) p.model.rotation.y += dt * 0.8;
    } else if (this.state === 'ended') {
      s.endT += rdt;
      if (s.endT > 0.6) aiSystem.active = false;
      if (!s.ended && s.endT >= END_DELAY) {
        s.ended = true;
        input.setEnabled(false);
        events.emit('game:end', { summary: s.summary });
        CONFIG.onGameOver(s.summary.score);
      }
    }
    pl.update(dt);
    aiSystem.update(dt, { visibility: s.env.visibility ?? 1, allowHunt: !!(s.finale && s.finale.active ? s.finale.allowHunt : m.allowHunt), huntAfter: 25 });
    grenades.update(dt);
    world.update(dt);
    combat.update(dt);
    fx.update(dt);
    pl.cameraUpdate(dt);
    if (slowK > 0 && engine.camera) { engine.camera.fov = pl.fov * (1 - 0.09 * slowK); engine.camera.updateProjectionMatrix(); }   // slight push-in
    audio.update();
    if (this.state === 'playing' && m.result) this._finish();
    else if (this.state === 'playing' && input.pressed('pause')) this.pause();     // Esc / P / gamepad Start
    input.endFrame();
  },

  /** 'noalarm' goal: any hostile with eyes on the player for ALARM_SEC raises the alarm (star only - no gameplay change). */
  _alarmTick(dt) {
    const s = this.session, pl = s.player;
    for (const a of aiSystem.agents) {
      if (!a.alive || a.team !== 'viper') continue;
      if (a.targetVisible && a.target === pl) a._spotT = (a._spotT || 0) + dt; else a._spotT = 0;
      if (a._spotT >= ALARM_SEC) {
        s.alarm = true;
        s.message('Alarm raised', true);
        audio.play('alarm', { volume: 0.45 });
        return;
      }
    }
  },

  // ------------------------------------------------------------------ events from combat
  _onKilled(e) {
    const s = this.session;
    if (!s || (this.state !== 'playing' && this.state !== 'countdown')) return;
    const pl = s.player, st = s.stats;
    if (e.victim === pl) {
      st.deaths++; st.streak = 0;
      if (s.finale && s.finale.active) s.finale.onPlayerDeath(); else s.mode.onPlayerDeath();
      return;
    }
    if (e.victim.bossPart) return;
    if (e.victim.kind === 'object') {
      if (e.killer === pl) { st.barrels++; meta.track('barrel', {}); }
      return;
    }
    s.mode.onKill(e.victim, e.killer);
    if (e.victim.team === 'onyx') { st.alliesLost++; s.message(`${e.victim.name || 'Ally'} is down`, true); return; }
    if (e.killer === pl) {
      st.kills++; st.streak++; st.bestStreak = Math.max(st.bestStreak, st.streak);
      if (e.headshot) st.headshots++;
      const w = e.weapon && WEAPONS[e.weapon];
      const grenade = e.weapon === 'grenade';
      if (grenade) st.grenadeKills++;
      let coins = TUNING.coins.kill, text = 'ELIMINATED';
      if (e.headshot) { coins += TUNING.coins.headshot; text = 'HEADSHOT'; }
      if (grenade) text = 'GRENADE KILL';
      if (e.weapon === 'barrel') text = 'EXPLOSIVE KILL';
      if (e.weapon === 'c4') text = 'C4 KILL';
      if (e.victim.boss) { text = 'BOSS ELIMINATED'; coins += BOSS_COINS; st.bosses = (st.bosses || 0) + 1; }
      if (w && w.pickupOnly) { text = 'LAUNCHER KILL'; save.data.stats.launcherKills = (save.data.stats.launcherKills || 0) + 1; }
      // weapon mastery (camos in the Armory)
      if (w && inArmory(w)) {
        const mk = save.data.mastery[w.id] || (save.data.mastery[w.id] = { k: 0, h: 0 });
        mk.k++; if (e.headshot) mk.h++;
        if (mk.k === 50 || mk.k === 150 || mk.k === 300) s.message(`${w.name}: mastery camo available`);
      }
      const xp = TUNING.xp.kill + (e.headshot ? TUNING.xp.headshot : 0);
      events.emit('game:reward', { text, coins, xp, kind: e.headshot ? 'head' : 'kill' });
      // multi-kill chain and kills without taking damage (text callouts only)
      s.chain = s.time - s.lastKillT <= TUNING.juice.multiKillWindow ? s.chain + 1 : 1;
      s.lastKillT = s.time;
      s.cleanKills++;
      if (s.cleanKills >= TUNING.juice.overwatchKills) {
        s.cleanKills = 0;
        aiSystem.overwatchT = TUNING.juice.overwatchSec;
        events.emit('game:callout', { text: 'Clean Sweep', sub: 'Overwatch: hostiles marked', kind: 'sweep' });
      } else if (s.chain >= 2) {
        events.emit('game:callout', { text: s.chain === 2 ? 'Double Kill' : s.chain === 3 ? 'Triple Kill' : 'Multi Kill', sub: '', kind: 'multi' });
      } else if (st.streak >= 3 && st.streak % 3 === 0) s.message(`${st.streak} kills in a row`);
      meta.track('kill', { headshot: !!e.headshot, cls: w ? w.cls : null, grenade, explosive: !!e.explosive });
    } else if (e.assists && e.assists.includes(pl)) {
      st.assists++;
      events.emit('game:reward', { text: 'ASSIST', coins: 0, kind: 'assist' });
    }
  },

  _onDamaged(e) {
    const s = this.session;
    if (s && this.state === 'playing') { s.stats.damageTaken += e.amount; s.cleanKills = 0; }
  },

  // ------------------------------------------------------------------ results
  _finish() {
    const s = this.session, m = s.mode, pl = s.player, def = s.def;
    this.state = 'ended';
    s.endT = 0;
    input.setAction(null);
    hooks.stop();
    const won = m.result === 'win';
    if (won && s.time - s.lastKillT < 0.6) { s.slowT = TUNING.juice.slowmoSec; audio.muffle(true); }   // the final kill plays out in slow motion
    const st = s.stats;
    st.shots = pl.stats.shots; st.hits = pl.stats.hits;
    const holdout = def.mode === 'holdout';
    const waves = holdout ? m.cleared : 0;
    const r = { won, time: s.time, health: pl.alive ? pl.health : 0, maxHealth: pl.maxHealth, deaths: st.deaths,
      kills: st.kills, headshots: st.headshots, intel: s.intel, alarm: s.alarm, alliesLost: st.alliesLost, wave: waves };
    const { stars, got } = starsFor(def, r);
    const campaign = def.kind === 'campaign';
    let lr = { firstClear: false, newStars: 0, prevStars: 0 };
    if (campaign) lr = save.levelResult(def.id, { won, stars, time: s.time, got });
    // hold out: best run per map
    let best = null;
    if (holdout) {
      const hs = save.data.holdout[def.map] || (save.data.holdout[def.map] = { wave: 0, score: 0 });
      best = { wave: hs.wave, newBest: waves > hs.wave };
      hs.wave = Math.max(hs.wave, waves);
      if (waves > (save.data.stats.holdoutWave || 0)) save.data.stats.holdoutWave = waves;
    }
    if (won && st.deaths === 0) save.stat('flawless', 1);
    const di = Math.max(0, DIFFICULTIES.indexOf(def.difficulty));
    const parts = [];
    if (st.kills) parts.push({ label: `Eliminations x${st.kills}`, coins: st.kills * TUNING.coins.kill });
    if (st.headshots) parts.push({ label: `Headshots x${st.headshots}`, coins: st.headshots * TUNING.coins.headshot });
    if (st.objectives) parts.push({ label: `Objectives x${st.objectives}`, coins: st.objectives * TUNING.coins.objective });
    if (holdout) { if (waves) parts.push({ label: `Waves held x${waves}`, coins: waves * 25 }); }
    else if (won) parts.push({ label: 'Operation complete', coins: TUNING.coins.win[di] });
    else parts.push({ label: 'Field pay', coins: TUNING.coins.lose });
    // daily challenge: once per day
    if (won && def.kind === 'challenge') {
      const paid = meta.completeChallenge(def.day, def.reward || 0);
      if (paid) parts.push({ label: 'Daily challenge', coins: paid });
    }
    if (st.bosses) parts.push({ label: 'Act boss', coins: BOSS_COINS });
    if (s.finale && s.finale.extracted) parts.push({ label: 'Extraction', coins: EXFIL_COINS });
    if (holdout && stars) parts.push({ label: `Hold Out stars x${stars}`, coins: stars * TUNING.coins.star });
    if (lr.newStars) parts.push({ label: `New stars x${lr.newStars}`, coins: lr.newStars * TUNING.coins.star });
    const coins = parts.reduce((a, p) => a + p.coins, 0);
    const xp = st.kills * TUNING.xp.kill + st.headshots * TUNING.xp.headshot + st.objectives * TUNING.xp.objective + (won ? TUNING.xp.win : 0);
    const rankBefore = meta.rank();
    save.addCoins(coins);
    save.addXp(xp);
    const rankAfter = meta.rank();
    for (const k of ['kills', 'headshots', 'deaths', 'shots', 'hits', 'objectives', 'grenadeKills']) if (st[k]) save.stat(k, st[k]);
    save.stat(won ? 'wins' : 'losses', 1);
    save.stat('playSec', Math.round(s.time));
    if (st.bestStreak > (save.data.stats.bestStreak || 0)) save.data.stats.bestStreak = st.bestStreak;
    meta.track('match', { won, mode: def.mode, quick: def.kind === 'quick', newStars: lr.newStars, deaths: st.deaths, difficulty: def.difficulty });
    save.flush();
    const score = Math.round(st.kills * 100 + st.headshots * 50 + st.objectives * 250 +
      (won ? 1000 + stars * 500 + Math.max(0, def.par - s.time) * 5 : 0) * (1 + di * 0.25));
    if (holdout) { const hs = save.data.holdout[def.map]; best.score = hs.score; hs.score = Math.max(hs.score, score); best.newScore = score > best.score; }
    const achievements = meta.checkAchievements();
    save.flush();
    const next = campaign && won ? nextOp(def.id) : null;
    s.summary = {
      won, reason: m.reason, def, mode: MODE_INFO[def.mode], time: s.time, stars: won || holdout ? stars : 0, got, goals: starGoals(def),
      boss: def.boss && BOSSES[def.boss] ? BOSSES[def.boss].name : null, bossDown: !!st.bosses, extracted: !!(s.finale && s.finale.extracted),
      waves, best, achievements: achievements.map((a) => a.name), intel: s.intel, alarm: s.alarm,
      newStars: lr.newStars, firstClear: lr.firstClear, coins, coinParts: parts, xp, score,
      rank: rankAfter, rankUp: rankAfter.level > rankBefore.level,
      stats: { ...st, accuracy: st.shots ? st.hits / st.shots : 0 },
      next: next && opUnlocked(next, save.data.levels) ? next.id : null,
      unlocks: lr.firstClear ? shop.unlockedBy(def.n) : [],
    };
    events.emit(won ? 'game:won' : 'game:lost', { summary: s.summary });
    audio.ui(won ? 'star' : 'deny');
  },

  // ------------------------------------------------------------------ control
  pause() {
    if (this.state !== 'playing' && this.state !== 'countdown') return false;
    this._prevState = this.state;
    this.state = 'paused';
    input.setEnabled(false);
    hooks.stop();
    setPaused(true);
    events.emit('game:pause', {});
    return true;
  },
  /** Call from a click handler (pointer lock needs a user gesture: ui calls input.requestLock() too). */
  resume() {
    if (this.state !== 'paused') return false;
    this.state = this._prevState || 'playing';
    if (this.state === 'playing') { input.setEnabled(true); hooks.arm(); }
    setPaused(false);
    events.emit('game:resume', {});
    return true;
  },
  async restart(onProgress) {
    const def = this.session && this.session.def;
    if (!def) return null;
    return this.start(def, onProgress);
  },
  quit() {
    this.teardown();
    events.emit('game:quit', {});
  },
  teardown() {
    const s = this.session;
    hooks.stop();
    audio.muffle(false);
    if (s) {
      if (s.mode) s.mode.dispose();
      if (s.player) s.player.dispose();
    }
    aiSystem.clear();
    grenades.clear();
    combat.reset();
    fx.clear();
    input.setAction(null);
    input.setEnabled(false);
    setPaused(false);
    audio.ambience(null);
    this.session = null;
    this.state = 'idle';
  },

  // ------------------------------------------------------------------ HUD snapshot (one object, reused)
  hud() {
    const s = this.session, h = this._hud;
    if (!s) return null;
    const pl = s.player, ws = pl.weapon;
    h.state = this.state;
    h.countdown = this.state === 'countdown' ? Math.ceil(s.countdown) : 0;
    h.time = s.time;
    s.mode.hud(this._modeHud);
    if (s.finale && s.finale.active) s.finale.hud(this._modeHud); else this._modeHud.boss = null;
    h.mode = this._modeHud;
    h.health = pl.health; h.maxHealth = pl.maxHealth; h.lowHp = pl.alive && pl.health / pl.maxHealth < 0.35; h.dead = !pl.alive;
    h.weaponId = ws ? ws.id : null; h.weaponName = ws ? ws.def.name : ''; h.weaponCls = ws ? ws.def.cls : '';
    h.ammo = ws ? ws.ammo : 0; h.mag = ws ? ws.stats.mag : 0; h.reserve = ws ? ws.reserve : 0; h.auto = ws ? ws.def.auto : false;
    h.reloading = !!(ws && ws.reloading); h.reloadProgress = ws ? ws.reloadProgress : 0;
    h.grenades = pl.grenades;
    h.nadeType = pl.nadeType; h.nades = pl.nades; h.radial = pl.radial; h.flash = Math.min(1, pl.flashT / 1.5);
    // objective markers + intel / pickups / supply
    if (s.extraMarkers.length) { s.markers.length = 0; s.markers.push(...this._modeHud.markers, ...s.extraMarkers); this._modeHud.markers = s.markers; }
    h.scoped = pl.scoped;
    h.crosshairHidden = pl.scoped || !pl.alive || pl.sprintT > 0.5 || pl.switchT > 0;
    h.crosshairEnemy = !!pl.enemyUnderCrosshair;
    h.crosshairGap = pl.crosshairGap(engine.height || 720);
    const it = pl.interactState;
    h.interact = it.target ? { label: it.label, progress: it.active ? it.progress : 0, active: it.active } : null;
    h.damageAngle = pl.damageAngle();
    h.kills = s.stats.kills; h.streak = s.stats.streak;
    h.carrying = !!pl.carrying;
    return h;
  },
};

// flashbang + smoke detonations (weapons.js calls these)
const _fv = new THREE.Vector3();
throwFx.flash = (pos, owner) => {
  fx.flashPop(pos);
  audio.play3D('flashbang', pos, { range: 90, volume: 1 });
  combat.noise(pos, 60, owner);
  const n = aiSystem.flashbang(pos, owner);
  const s = game.session;
  if (s && owner === s.player && n) { save.stat('blinds', n); s.message(n > 1 ? `${n} hostiles blinded` : 'Hostile blinded'); }
  // the player: close, in the open and looking at it -> white-out
  const pl = s && s.player;
  if (pl && pl.alive) {
    pl.eyePos(_fv);
    const d = _fv.distanceTo(pos);
    if (d < 13 && !world.blocked(pos.x, pos.y + 0.3, pos.z, _fv.x, _fv.y, _fv.z)) {
      const ang = Math.abs(Math.atan2(pos.x - pl.pos.x, pos.z - pl.pos.z) - pl.yaw);
      const facing = Math.cos(ang) > 0.2 ? 1 : 0.35;
      const amount = Math.min(1, (1 - d / 13) * 1.5) * facing;
      if (amount > 0.12) { pl.flashed(amount); audio.play('ring', { volume: amount }); }
    }
  }
};
throwFx.smoke = (pos) => {
  aiSystem.addSmoke(pos, 11);
  audio.play3D('smoke_pop', pos, { range: 30, volume: 0.9 });
};

events.on('actor:killed', (e) => game._onKilled(e));
events.on('player:damaged', (e) => game._onDamaged(e));
if (typeof document !== 'undefined') {
  // a hidden tab pauses the operation (portal iframes are often scrolled away or backgrounded)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') game.pause(); });
}
