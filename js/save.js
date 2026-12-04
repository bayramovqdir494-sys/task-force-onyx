// save.js - progress + settings in localStorage, safely.
// Works when storage is blocked (private mode, sandboxed iframe): falls back to memory and
// reports save.persistent = false so the UI can say progress will not be kept.

import { events, fillDefaults, structuredCloneSafe, isPlainObject } from './util.js';
import { AGI } from './agi.js';

const KEY = 'tfo.save.v1';
const BACKUP_KEY = 'tfo.save.corrupt';
export const SCHEMA = 1;

/** Fresh profile. Weapon ids are the model keys from assets/manifest.json. */
export function DEFAULT_SAVE() {
  return {
    v: SCHEMA,
    created: 0,
    coins: 150,
    xp: 0,
    levels: {},                                   // opId -> {stars, best, plays, wins, got: [bool x3] (goals ever met)}
    owned: { weapons: ['ar_q1', 'pistol_q'], skins: ['factory'], operators: ['op_onyx'] },
    equipped: { primary: 'ar_q1', secondary: 'pistol_q', operator: 'op_onyx', skins: {} }, // skins: weaponId -> skinId
    upgrades: {},                                 // weaponId -> {damage, mag, reload, stability} (0..4)
    settings: { sens: 1, sfx: 0.8, music: 0.45, quality: 'auto', autoFire: true, aimAssist: true,
                invertY: false, showFps: false, shake: true, shakeAmt: 1, hints: true, lastQuick: '' },
    daily: { last: '', streak: 0 },
    missions: { day: '', list: [] },              // list: [{id, target, progress, reward, claimed}]
    stats: { kills: 0, headshots: 0, deaths: 0, shots: 0, hits: 0, wins: 0, losses: 0, objectives: 0,
             grenadeKills: 0, playSec: 0, bestStreak: 0, blinds: 0, launcherKills: 0, intel: 0, flawless: 0, challenges: 0, holdoutWave: 0, bossKills: 0, extractions: 0, hostages: 0 },
    flags: { tutorialDone: false, rateShown: false, hotDrops: 0 },
    mastery: {},                                  // weaponId -> {k: kills, h: headshot kills} (mastery camos)
    ach: {},                                      // achievementId -> day unlocked
    holdout: {},                                  // mapId -> {wave, score} (best run)
    challenge: { day: '', done: false },          // daily challenge op (date-seeded)
    bosses: {},                                   // act boss id -> true (defeated once)
  };
}

/** Upgrade older saves step by step. Unknown newer versions are kept as-is (never downgrade). */
function migrate(d) {
  if (!isPlainObject(d)) return null;
  if (typeof d.v !== 'number') d.v = 1;
  // future: if (d.v < 2) { ...; d.v = 2; }
  return d;
}

function sanitize(d) {
  d.coins = Number.isFinite(d.coins) ? Math.max(0, Math.floor(d.coins)) : 0;
  d.xp = Number.isFinite(d.xp) ? Math.max(0, Math.floor(d.xp)) : 0;
  for (const k of ['weapons', 'skins', 'operators']) d.owned[k] = Array.from(new Set(d.owned[k].filter((x) => typeof x === 'string')));
  const def = DEFAULT_SAVE();
  for (const w of def.owned.weapons) if (!d.owned.weapons.includes(w)) d.owned.weapons.push(w);
  if (!d.owned.skins.includes('factory')) d.owned.skins.push('factory');
  if (!d.owned.operators.includes('op_onyx')) d.owned.operators.push('op_onyx');
  if (!d.owned.weapons.includes(d.equipped.primary)) d.equipped.primary = def.equipped.primary;
  if (!d.owned.weapons.includes(d.equipped.secondary)) d.equipped.secondary = def.equipped.secondary;
  if (!d.owned.operators.includes(d.equipped.operator)) d.equipped.operator = def.equipped.operator;
  const s = d.settings;
  const num = (v, lo, hi, dflt) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : dflt);
  s.sens = num(s.sens, 0.2, 3, 1);
  s.sfx = num(s.sfx, 0, 1, 0.8);
  s.music = num(s.music, 0, 1, 0.45);
  s.shakeAmt = num(s.shakeAmt, 0, 1, 1);
  if (!Array.isArray(d.missions.list)) d.missions.list = [];
  return d;
}

function probeStorage() {
  try {
    const s = window.localStorage;
    const k = '__tfo_probe__';
    s.setItem(k, '1');
    s.removeItem(k);
    return s;
  } catch (e) {
    return null;
  }
}

export const save = {
  data: DEFAULT_SAVE(),
  persistent: false,
  loaded: false,
  _store: null,
  _timer: 0,

  /** Read + migrate + fill missing fields. Safe to call more than once. */
  load() {
    this._store = probeStorage();
    this.persistent = !!this._store;
    let d = null;
    if (this._store) {
      const raw = this._store.getItem(KEY);
      if (raw) {
        try { d = migrate(JSON.parse(raw)); } catch (e) {
          console.warn('[save] corrupt save kept as backup, starting fresh', e);
          try { this._store.setItem(BACKUP_KEY, raw); } catch (e2) { /* full */ }
          d = null;
        }
      }
    }
    const fresh = DEFAULT_SAVE();
    if (!d) { d = fresh; d.created = Date.now(); }
    this.data = sanitize(fillDefaults(d, fresh));
    this.loaded = true;
    if (!this._store) console.info('[save] storage unavailable - progress kept in memory only');
    return this.data;
  },

  /** Debounced write (many changes in a frame = one write). */
  commit() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), 250);
  },

  flush() {
    if (this._timer) { clearTimeout(this._timer); this._timer = 0; }
    AGI.saveData(this.data);
    if (!this._store) return false;
    try {
      this._store.setItem(KEY, JSON.stringify(this.data));
      return true;
    } catch (e) {
      console.warn('[save] write failed', e);
      return false;
    }
  },

  reset() {
    const settings = structuredCloneSafe(this.data.settings);
    this.data = DEFAULT_SAVE();
    this.data.created = Date.now();
    this.data.settings = settings;            // keep audio/controls choices
    this.flush();
    events.emit('save:reset', {});
    events.emit('coins:changed', { total: this.data.coins, delta: 0 });
  },

  // ---------------------------------------------------------------- helpers
  addCoins(n) {
    const before = this.data.coins;
    this.data.coins = Math.max(0, Math.floor(before + n));
    events.emit('coins:changed', { total: this.data.coins, delta: this.data.coins - before });
    this.commit();
    return this.data.coins;
  },
  /** Spend if affordable. Returns true on success. */
  spend(n) {
    n = Math.floor(n);
    if (n < 0 || this.data.coins < n) return false;
    this.addCoins(-n);
    return true;
  },
  addXp(n) { this.data.xp = Math.max(0, Math.floor(this.data.xp + n)); this.commit(); return this.data.xp; },
  setting(key, value) {
    if (value === undefined) return this.data.settings[key];
    if (this.data.settings[key] === value) return value;
    this.data.settings[key] = value;
    events.emit('settings:changed', { key, value });
    this.commit();
    return value;
  },
  stat(key, inc = 1) { this.data.stats[key] = (this.data.stats[key] || 0) + inc; this.commit(); },
  /** Record an op result; returns {firstClear, newStars, prevStars}. */
  levelResult(id, { won, stars, time, got = null }) {
    const l = this.data.levels[id] || (this.data.levels[id] = { stars: 0, best: 0, plays: 0, wins: 0 });
    const prevStars = l.stars;
    l.plays++;
    if (won) {
      l.wins++;
      // goals met on different runs add up (older saves keep their star count)
      if (Array.isArray(got)) {
        const g = Array.isArray(l.got) ? l.got : [false, false, false];
        l.got = g.map((x, i) => !!x || !!got[i]);
        stars = Math.max(stars, l.got.filter(Boolean).length);
      }
      l.stars = Math.max(l.stars, stars);
      if (!l.best || time < l.best) l.best = Math.round(time * 10) / 10;
    }
    this.commit();
    return { firstClear: won && l.wins === 1, newStars: Math.max(0, l.stars - prevStars), prevStars };
  },
  totalStars() { return Object.values(this.data.levels).reduce((a, l) => a + (l.stars || 0), 0); },
};

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => save.flush());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') save.flush(); });
}
