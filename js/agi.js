// agi.js - Armor Games API (AGI) hook points. INACTIVE.
//
// Armor's AGI (save games, quests, in-game purchases, analytics) needs a portal account, a
// per-game API key and Armor's own script, served by Armor. This build loads nothing
// external and makes no network calls, so every method below is a harmless stub.
// When Armor activates the integration, wire their script into these methods only:
//   - saveData / loadData -> their cloud save (keep localStorage as the fallback)
//   - purchase            -> their in-game purchase flow (the shop then calls AGI.purchase)
//   - submitScore         -> their leaderboard / quest progress
// Do not add document.domain changes here; follow Armor's current integration guide.

import { CONFIG } from './config.js';

export const AGI = {
  enabled: false,   // true only after init() succeeds with a real integration
  ready: false,

  /** Returns false: no integration in this build. */
  async init() {
    if (CONFIG.agi && CONFIG.agi.enabled) {
      console.info('[AGI] GAME_CONFIG.agi.enabled is set, but this build has no AGI integration yet - staying offline.');
    }
    this.enabled = false;
    this.ready = false;
    return false;
  },
  /** Cloud save hook. Returns false so callers keep using localStorage. */
  saveData(_data) { return false; },
  /** Cloud load hook. Resolves null = use local save. */
  async loadData() { return null; },
  /** Purchases are coins-only in this build; real-money purchases need Armor's API. */
  async purchase(_itemId) { throw new Error('AGI purchases are not active in this build'); },
  submitScore(_score) { return false; },
};
