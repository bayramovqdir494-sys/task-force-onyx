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

import { CONFIG, TUNING } from './config.js';
import { events, seededRandom, hashString } from './util.js';
import { engine, setEnvironment, setPaused } from './engine.js';
import { assets } from './assets.js';
import { input } from './input.js';
import { audio } from './audio.js';
import { world } from './world.js';
import { combat } from './combat.js';
import { fx } from './fx.js';
import { WEAPONS, grenades } from './weapons.js';
import { Player } from './player.js';
import { aiSystem } from './ai.js';
import { MAPS, getOp, nextOp, quickPlayDef, starsFor, starGoals, ENEMY_WEAPONS, ENEMY_LOOKS, ALLY_LOOK, ALLY_WEAPONS,
  DIFFICULTIES, opUnlocked, archetypeMix, ARCH_WEAPONS, ARCH_AT } from './levels.js';
import { hooks } from './hooks.js';
import { createMode, MODE_INFO } from './modes.js';
import { save } from './save.js';
import { meta } from './meta.js';
import { shop } from './shop.js';

const COUNTDOWN = 3;
const END_DELAY = 2.2;              // seconds between the decisive moment and the result screen

function freshStats() {
  return { kills: 0, headshots: 0, grenadeKills: 0, barrels: 0, assists: 0, deaths: 0, alliesLost: 0,
    objectives: 0, streak: 0, bestStreak: 0, damageTaken: 0, shots: 0, hits: 0 };
}

/** Resolve an op id / quick play spec / full definition to a definition object. */
export function resolveDef(d) {
  if (typeof d === 'string') {
    if (d.startsWith('qp:')) { const [, map, mode, diff, variant] = d.split(':'); return quickPlayDef(map, mode, diff, variant); }
    return getOp(d);
  }
  return d;
}

/** Everything a definition needs loaded. */
export function requiredAssets(def, loadout) {
  const map = MAPS[def.map];
  const looks = ENEMY_LOOKS[def.map] || ENEMY_LOOKS.harbor;
  const weapons = new Set([loadout.primary, loadout.secondary]);
  const pools = new Set([def.difficulty, 'sniper']);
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
  const env = map.env(def.variant);
  return {
    models: [...map.models, loadout.operator.charKey, ALLY_LOOK[0], ...looks.map((l) => l[0]), ...weapons].filter(Boolean),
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
      archPool: archetypeMix(def),
      // juice state: multi-kill chain, kills without taking damage, final-kill slow motion
      lastKillT: -99, chain: 0, cleanKills: 0, slowT: 0, timeScale: 1,
      spawnGroup: (spec, team = 'viper') => this._spawnGroup(spec, team),
      message: (text, bad = false) => events.emit('hud:message', { text, bad }),
      objectiveDone: (kind) => { s.stats.objectives++; meta.track('objective', { kind }); events.emit('game:reward', { text: 'OBJECTIVE', coins: TUNING.coins.objective, kind: 'objective' }); },
    };
    this.session = s;
    // the player
    const sp = world.points.spawn_onyx[0];
    s.player = new Player({
      pos: sp, yaw: world.points.playerYaw || 0, charKey: loadout.operator.charKey, tint: loadout.operator.tint,
      loadout: { primary: loadout.primary, secondary: loadout.secondary }, upgrades: loadout.upgrades, skins: loadout.skins,
      aimAssist: save.setting('aimAssist') !== false, autoFire: !!save.setting('autoFire') && input.isTouch,
    });
    aiSystem.setPlayer(s.player);
    aiSystem.attackCap = TUNING.attackTokens[def.difficulty] || 3;
    aiSystem.grenadeCap = TUNING.grenadeCap[def.difficulty] || 1;
    // hostiles + allies
    for (const g of def.enemies || []) this._spawnGroup(g, 'viper');
    for (let i = 0; i < (def.allies || 0); i++) this._spawnAlly(i);
    for (const q of aiSystem.squads) q.assignRoles();
    s.mode = createMode(def, s);
    s.mode.start();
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
      });
      if (order) a.setOrder(order);
      out.push(a);
    }
    return out;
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
      m.update(dt);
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
    aiSystem.update(dt, { visibility: s.env.visibility ?? 1, allowHunt: !!m.allowHunt, huntAfter: 25 });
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

  // ------------------------------------------------------------------ events from combat
  _onKilled(e) {
    const s = this.session;
    if (!s || (this.state !== 'playing' && this.state !== 'countdown')) return;
    const pl = s.player, st = s.stats;
    if (e.victim === pl) {
      st.deaths++; st.streak = 0;
      s.mode.onPlayerDeath();
      return;
    }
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
    const r = { won, time: s.time, health: pl.alive ? pl.health : 0, maxHealth: pl.maxHealth, deaths: st.deaths };
    const { stars, got } = starsFor(def, r);
    const campaign = def.kind === 'campaign';
    let lr = { firstClear: false, newStars: 0, prevStars: 0 };
    if (campaign) lr = save.levelResult(def.id, { won, stars, time: s.time });
    const di = Math.max(0, DIFFICULTIES.indexOf(def.difficulty));
    const parts = [];
    if (st.kills) parts.push({ label: `Eliminations x${st.kills}`, coins: st.kills * TUNING.coins.kill });
    if (st.headshots) parts.push({ label: `Headshots x${st.headshots}`, coins: st.headshots * TUNING.coins.headshot });
    if (st.objectives) parts.push({ label: `Objectives x${st.objectives}`, coins: st.objectives * TUNING.coins.objective });
    if (won) parts.push({ label: 'Operation complete', coins: TUNING.coins.win[di] });
    else parts.push({ label: 'Field pay', coins: TUNING.coins.lose });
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
    const next = campaign && won ? nextOp(def.id) : null;
    s.summary = {
      won, reason: m.reason, def, mode: MODE_INFO[def.mode], time: s.time, stars: won ? stars : 0, got, goals: starGoals(def),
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
    h.mode = this._modeHud;
    h.health = pl.health; h.maxHealth = pl.maxHealth; h.lowHp = pl.alive && pl.health / pl.maxHealth < 0.35; h.dead = !pl.alive;
    h.weaponId = ws ? ws.id : null; h.weaponName = ws ? ws.def.name : ''; h.weaponCls = ws ? ws.def.cls : '';
    h.ammo = ws ? ws.ammo : 0; h.mag = ws ? ws.stats.mag : 0; h.reserve = ws ? ws.reserve : 0; h.auto = ws ? ws.def.auto : false;
    h.reloading = !!(ws && ws.reloading); h.reloadProgress = ws ? ws.reloadProgress : 0;
    h.grenades = pl.grenades;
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

events.on('actor:killed', (e) => game._onKilled(e));
events.on('player:damaged', (e) => game._onDamaged(e));
if (typeof document !== 'undefined') {
  // a hidden tab pauses the operation (portal iframes are often scrolled away or backgrounded)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') game.pause(); });
}
