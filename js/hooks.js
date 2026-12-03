// hooks.js - optional portal gameplay hooks (Poki / CrazyGames style), behind CONFIG.gameplayHooks.
// gameplayStart fires on the player's first input once an operation is live (not on page load);
// gameplayStop on pause, the result screen and quit. With the flag off (licensed builds) nothing is called.

import { CONFIG } from './config.js';

function portalSdk() {
  try {
    const cg = window.CrazyGames && window.CrazyGames.SDK;
    if (cg && cg.game) return cg.game;
    if (window.PokiSDK) return window.PokiSDK;
  } catch (e) { /* sandboxed */ }
  return null;
}

export const hooks = {
  armed: false,      // an operation is playing: the next input starts gameplay
  started: false,

  arm() { this.armed = true; },
  /** Call when the player moves, looks or fires. */
  input() {
    if (!this.armed || this.started) return;
    this.started = true;
    CONFIG.onEvent('gameplayStart', {});
    if (!CONFIG.gameplayHooks) return;
    CONFIG.onGameplayStart();
    const sdk = portalSdk();
    try { if (sdk && sdk.gameplayStart) sdk.gameplayStart(); } catch (e) { console.warn('[hooks] gameplayStart', e); }
  },
  stop() {
    this.armed = false;
    if (!this.started) return;
    this.started = false;
    CONFIG.onEvent('gameplayStop', {});
    if (!CONFIG.gameplayHooks) return;
    CONFIG.onGameplayStop();
    const sdk = portalSdk();
    try { if (sdk && sdk.gameplayStop) sdk.gameplayStop(); } catch (e) { console.warn('[hooks] gameplayStop', e); }
  },
};
