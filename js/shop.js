// shop.js - the Armory: weapons (coins only - no real money, no ads), upgrades, weapon camos and
// operators (player outfits). Unlocks follow the campaign. All state lives in save.js.
//
// weapons.js does not import this file (no circle): the shop turns save data into a loadout
// with shop.loadout() and game.js passes it to the Player.

import { events } from './util.js';
import { save } from './save.js';
import { WEAPONS, CLASSES, UPGRADE_TRACKS, MAX_UPGRADE, applyUpgrades, ratings, inArmory } from './weapons.js';
import { campaignCleared, CAMPAIGN } from './levels.js';

/** Weapon camos (tint over the model's colours). unlockStars: campaign stars needed. */
export const SKINS = {
  factory: { name: 'Factory', price: 0, tint: null, swatch: '#3a3f46' },
  dune: { name: 'Dune', price: 400, tint: { color: 0xb59a6a, strength: 0.6, all: true }, swatch: '#b59a6a' },
  woodland: { name: 'Woodland', price: 400, tint: { color: 0x4b5a3a, strength: 0.6, all: true }, swatch: '#4b5a3a' },
  urban: { name: 'Urban Grey', price: 600, tint: { color: 0x80868e, strength: 0.6, all: true }, swatch: '#80868e' },
  arctic: { name: 'Arctic', price: 800, tint: { color: 0xdfe5ea, strength: 0.7, all: true }, swatch: '#dfe5ea' },
  nightops: { name: 'Night Ops', price: 900, tint: { color: 0x1b1f26, strength: 0.8, metal: 0.5, rough: 0.45, all: true }, swatch: '#1b1f26' },
  crimson: { name: 'Crimson', price: 1200, tint: { color: 0x7a1f1f, strength: 0.65, all: true }, swatch: '#7a1f1f' },
  carbon: { name: 'Carbon', price: 1500, tint: { color: 0x202226, strength: 0.75, metal: 0.8, rough: 0.3, all: true }, swatch: '#202226' },
  gold: { name: 'Onyx Gold', price: 5000, tint: { color: 0xd6a645, strength: 0.9, metal: 1, rough: 0.25, all: true }, swatch: '#d6a645', unlockStars: 30 },
  // weapon mastery: earned per gun with kills (then bought once for that gun with coins); stored as 'skin@weaponId'
  m_bronze: { name: 'Bronze Service', price: 300, mastery: { k: 50, h: 0 }, tint: { color: 0x8a5a32, strength: 0.8, metal: 0.85, rough: 0.35, all: true }, swatch: '#8a5a32' },
  m_silver: { name: 'Silver Service', price: 600, mastery: { k: 150, h: 25 }, tint: { color: 0xaab1ba, strength: 0.85, metal: 0.95, rough: 0.25, all: true }, swatch: '#aab1ba' },
  m_obsidian: { name: 'Obsidian Mastery', price: 1000, mastery: { k: 300, h: 75 }, tint: { color: 0x15171c, strength: 0.9, metal: 1, rough: 0.15, all: true }, swatch: '#15171c' },
};
/** Kills / headshot kills with a weapon (mastery). */
export function masteryOf(weaponId) { const m = (save.data.mastery || {})[weaponId] || {}; return { k: m.k || 0, h: m.h || 0 }; }
const masteryReady = (skin, weaponId) => { const m = masteryOf(weaponId); return m.k >= skin.mastery.k && m.h >= skin.mastery.h; };
const masteryKey = (id, weaponId) => `${id}@${weaponId}`;

/** Operators: the player's outfit (character model + tint). unlock: campaign op to clear first. */
export const OPERATORS = {
  op_onyx: { name: 'Onyx', price: 0, charKey: 'swat', tint: { color: 0x2f4a66, strength: 0.35 }, desc: 'Standard ONYX assault kit.' },
  op_shade: { name: 'Shade', price: 1500, charKey: 'swat', tint: { color: 0x1d2026, strength: 0.6 }, desc: 'Blackout kit for night work.', unlock: 3 },
  op_dune: { name: 'Dune', price: 2000, charKey: 'swat', tint: { color: 0x9c8460, strength: 0.5 }, desc: 'Desert kit.', unlock: 4 },
  op_frost: { name: 'Frost', price: 2500, charKey: 'swat', tint: { color: 0xcfd6dc, strength: 0.55 }, desc: 'Arctic kit.', unlock: 6 },
  op_ranger: { name: 'Ranger', price: 3500, charKey: 'soldier_ccby', tint: { color: 0x35506a, strength: 0.45 }, desc: 'Long-range recon outfit.', unlock: 8 },
};

/** Upgrade price: by tier, rising with each level. */
const TIER_BASE = { 1: 150, 2: 220, 3: 300, 4: 380 };
export const UPGRADES = Object.fromEntries(Object.entries(UPGRADE_TRACKS).map(([k, t]) => [k, { ...t, max: MAX_UPGRADE }]));
export function upgradePrice(def, level) { return Math.round(((TIER_BASE[def.tier] || 200) * (1 + level * 0.9)) / 10) * 10; }

const isPrimary = (w) => CLASSES[w.cls].slot === 'primary';
const opName = (n) => { const op = CAMPAIGN[n - 1]; return op ? `Op ${n}: ${op.name}` : `Op ${n}`; };

export const shop = {
  cleared() { return campaignCleared(save.data.levels); },
  totalStars() { return save.totalStars(); },

  /** Catalogue entries for a tab: 'primary' | 'secondary' | 'skins' | 'operator'. */
  items(cat, skinTarget = null) {
    const d = save.data, cleared = this.cleared();
    if (cat === 'primary' || cat === 'secondary') {
      return Object.values(WEAPONS).filter((w) => inArmory(w) && (cat === 'primary') === isPrimary(w))
        .sort((a, b) => a.unlock - b.unlock || a.price - b.price)
        .map((w) => ({ id: w.id, cat, name: w.name, cls: w.cls, classLabel: CLASSES[w.cls].label, icon: CLASSES[w.cls].icon, price: w.price,
          owned: d.owned.weapons.includes(w.id), equipped: d.equipped[cat] === w.id,
          locked: w.unlock > cleared, lockText: w.unlock > cleared ? `Clear ${opName(w.unlock)}` : '',
          upgrades: { ...(d.upgrades[w.id] || {}) }, ratings: ratings(w, d.upgrades[w.id] || {}) }));
    }
    if (cat === 'skins') {
      const stars = this.totalStars();
      return Object.entries(SKINS).map(([id, s]) => {
        if (s.mastery) {
          const wid = skinTarget || d.equipped.primary, m = masteryOf(wid), ready = masteryReady(s, wid);
          return { id, cat, name: s.name, price: s.price, swatch: s.swatch, mastery: { ...s.mastery, have: m }, owned: d.owned.skins.includes(masteryKey(id, wid)),
            equipped: (d.equipped.skins || {})[wid] === id, locked: !ready,
            lockText: ready ? '' : `${s.mastery.k} kills${s.mastery.h ? ` · ${s.mastery.h} headshots` : ''}` };
        }
        return { id, cat, name: s.name, price: s.price, swatch: s.swatch, owned: d.owned.skins.includes(id),
          equipped: Object.values(d.equipped.skins || {}).includes(id) || (id === 'factory' && !Object.keys(d.equipped.skins || {}).length),
          locked: (s.unlockStars || 0) > stars, lockText: s.unlockStars > stars ? `${s.unlockStars} stars` : '' };
      });
    }
    if (cat === 'operator') {
      return Object.entries(OPERATORS).map(([id, o]) => ({ id, cat, name: o.name, desc: o.desc, price: o.price, owned: d.owned.operators.includes(id),
        equipped: d.equipped.operator === id, locked: (o.unlock || 0) > cleared, lockText: o.unlock > cleared ? `Clear ${opName(o.unlock)}` : '' }));
    }
    return [];
  },

  /** What kind of item an id is. */
  kind(id) { return WEAPONS[id] ? 'weapon' : SKINS[id] ? 'skin' : OPERATORS[id] ? 'operator' : null; },
  price(id) { const k = this.kind(id); return k === 'weapon' ? WEAPONS[id].price : k === 'skin' ? SKINS[id].price : k === 'operator' ? OPERATORS[id].price : Infinity; },
  owned(id, weaponId = null) {
    const o = save.data.owned, k = this.kind(id);
    if (k === 'skin' && SKINS[id].mastery) return o.skins.includes(masteryKey(id, weaponId || save.data.equipped.primary));
    return k === 'weapon' ? o.weapons.includes(id) : k === 'skin' ? o.skins.includes(id) : k === 'operator' ? o.operators.includes(id) : false;
  },
  locked(id, weaponId = null) {
    const k = this.kind(id);
    if (k === 'skin' && SKINS[id].mastery) return !masteryReady(SKINS[id], weaponId || save.data.equipped.primary);
    if (k === 'weapon') return WEAPONS[id].unlock > this.cleared();
    if (k === 'operator') return (OPERATORS[id].unlock || 0) > this.cleared();
    if (k === 'skin') return (SKINS[id].unlockStars || 0) > this.totalStars();
    return true;
  },

  /** Buy with coins. Returns {ok, reason: 'owned'|'locked'|'coins'|'unknown'}. */
  buy(id, weaponId = null) {
    const k = this.kind(id);
    if (!k) return { ok: false, reason: 'unknown' };
    if (this.owned(id, weaponId)) return { ok: false, reason: 'owned' };
    if (this.locked(id, weaponId)) return { ok: false, reason: 'locked' };
    if (!save.spend(this.price(id))) return { ok: false, reason: 'coins' };
    const list = save.data.owned[k === 'weapon' ? 'weapons' : k === 'skin' ? 'skins' : 'operators'];
    list.push(k === 'skin' && SKINS[id].mastery ? masteryKey(id, weaponId || save.data.equipped.primary) : id);
    save.commit();
    events.emit('shop:bought', { id, kind: k });
    return { ok: true, reason: '' };
  },

  /**
   * Equip: slot 'primary' | 'secondary' (weapon id) | 'operator' (operator id) | 'skin' (skin id, on weaponId).
   * Returns true on success.
   */
  equip(slot, id, weaponId = null) {
    const d = save.data;
    if (slot === 'primary' || slot === 'secondary') {
      const w = WEAPONS[id];
      if (!w || !d.owned.weapons.includes(id) || isPrimary(w) !== (slot === 'primary')) return false;
      d.equipped[slot] = id;
    } else if (slot === 'operator') {
      if (!OPERATORS[id] || !d.owned.operators.includes(id)) return false;
      d.equipped.operator = id;
    } else if (slot === 'skin') {
      if (!SKINS[id] || !this.owned(id, weaponId) || !WEAPONS[weaponId] || !d.owned.weapons.includes(weaponId)) return false;
      if (!d.equipped.skins) d.equipped.skins = {};
      if (id === 'factory') delete d.equipped.skins[weaponId]; else d.equipped.skins[weaponId] = id;
    } else return false;
    save.commit();
    events.emit('shop:equipped', { slot, id, weaponId });
    return true;
  },

  /** Level of an upgrade track (0..4). */
  level(weaponId, stat) { return ((save.data.upgrades[weaponId] || {})[stat]) || 0; },
  /** Coins for the next level, or null when maxed / unknown. */
  upgradeCost(weaponId, stat) {
    const w = WEAPONS[weaponId];
    if (!w || !UPGRADES[stat]) return null;
    const lv = this.level(weaponId, stat);
    return lv >= MAX_UPGRADE ? null : upgradePrice(w, lv);
  },
  /** Buy the next upgrade level. Returns {ok, level, reason}. */
  upgrade(weaponId, stat) {
    const cost = this.upgradeCost(weaponId, stat);
    if (cost === null) return { ok: false, level: this.level(weaponId, stat), reason: 'max' };
    if (!this.owned(weaponId)) return { ok: false, level: 0, reason: 'owned' };
    if (!save.spend(cost)) return { ok: false, level: this.level(weaponId, stat), reason: 'coins' };
    const u = save.data.upgrades[weaponId] || (save.data.upgrades[weaponId] = {});
    u[stat] = (u[stat] || 0) + 1;
    save.commit();
    events.emit('shop:upgraded', { id: weaponId, stat, level: u[stat] });
    return { ok: true, level: u[stat], reason: '' };
  },
  /** Bars for the detail panel: current ratings + effective stats, and what the next level of each track would give. */
  stats(weaponId) {
    const w = WEAPONS[weaponId];
    if (!w) return null;
    const lv = { ...(save.data.upgrades[weaponId] || {}) };
    const next = {};
    for (const k of Object.keys(UPGRADES)) {
      if ((lv[k] || 0) >= MAX_UPGRADE) continue;
      next[k] = ratings(w, { ...lv, [k]: (lv[k] || 0) + 1 });
    }
    return { def: w, levels: lv, ratings: ratings(w, lv), effective: applyUpgrades(w, lv), next };
  },

  /** What clearing op n unlocks (for the result screen). */
  unlockedBy(n) {
    const out = [];
    for (const w of Object.values(WEAPONS)) if (inArmory(w) && w.unlock === n) out.push({ id: w.id, name: w.name, kind: 'weapon' });
    for (const [id, o] of Object.entries(OPERATORS)) if (o.unlock === n) out.push({ id, name: o.name, kind: 'operator' });
    return out;
  },

  /** The player's kit for game.js -> Player. */
  loadout() {
    const d = save.data;
    const op = OPERATORS[d.equipped.operator] || OPERATORS.op_onyx;
    const skins = {};
    for (const [wid, sid] of Object.entries(d.equipped.skins || {})) {
      if (SKINS[sid] && SKINS[sid].tint && this.owned(sid, wid)) skins[wid] = { id: sid, tint: SKINS[sid].tint };
    }
    const upgrades = {};
    for (const id of [d.equipped.primary, d.equipped.secondary]) if (d.upgrades[id]) upgrades[id] = { ...d.upgrades[id] };
    return {
      primary: WEAPONS[d.equipped.primary] ? d.equipped.primary : 'ar_q1',
      secondary: WEAPONS[d.equipped.secondary] ? d.equipped.secondary : 'pistol_q',
      upgrades, skins, operator: { id: d.equipped.operator, charKey: op.charKey, tint: op.tint },
    };
  },
};
