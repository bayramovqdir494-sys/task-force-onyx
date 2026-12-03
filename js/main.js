// main.js - entry point: sitelock -> engine -> splash (+ publisher logo) -> loading bar -> menu.
// Sets window.__booted at once (index.html shows an error screen if this module never runs) and
// wires GAME_CONFIG.onReady (menu interactive). game.js calls GAME_CONFIG.onGameOver(score).
//
// One loop for everything: game.update (which owns input.update / input.endFrame) while an operation
// exists, otherwise the menu showcase; then the HUD; then the engine renders.

import { CONFIG, DEBUG, sitelockAllowed } from './config.js';
import { $, $$ } from './util.js';
import { engine, initEngine, startLoop, setQuality } from './engine.js';
import { assets } from './assets.js';
import { input } from './input.js';
import { audio } from './audio.js';
import { save } from './save.js';
import { AGI } from './agi.js';
import { shop } from './shop.js';
import { game } from './game.js';
import { combat } from './combat.js';
import { aiSystem } from './ai.js';
import { world } from './world.js';
import { meta } from './meta.js';
import { ui, applySettings } from './ui.js';

window.__booted = true;

function showOnly(id) {
  for (const s of $$('.screen.active')) s.classList.remove('active');
  $(id).classList.add('active');
}

function loop(dt) {
  if (game.session) game.update(dt);
  else ui.showcase.update(dt);
  ui.frame(dt);
}

/** What the menu needs: the operator and kit on show, the night sky, sounds. Operations load the rest. */
async function loadCore(onProgress) {
  await assets.loadManifest();
  await assets.loadCredits();
  if (assets.manifestError) return false;
  const lo = shop.loadout();
  const req = {
    models: [lo.operator.charKey, lo.primary, lo.secondary],
    hdri: ['courtyard_night'],
    textures: ['metal_plate'],
    sfx: assets.keys('sfx'),
  };
  await assets.preload(req, onProgress);
  return true;
}

async function boot() {
  // 1. sitelock: a copy licensed for another site stops here (nothing is loaded)
  const lock = sitelockAllowed();
  if (!lock.ok) {
    $('blocked-host').textContent = lock.reason === 'embedder' ? `Embedded on: ${lock.host}` : `Running on: ${lock.host || 'unknown host'}`;
    showOnly('scr-blocked');
    return;
  }
  // 2. engine, save, input, audio
  save.load();
  const canvas = $('game-canvas');
  try {
    initEngine(canvas);
  } catch (e) {
    console.error('[main] WebGL', e);
    window.__bootFail('This browser or device cannot show the game\'s 3D graphics (WebGL 2). Try an up-to-date Chrome, Edge, Firefox or Safari.');
    return;
  }
  const q = save.data.settings.quality;
  setQuality(q && q !== 'auto' ? q : CONFIG.quality);
  input.init({ canvas, layer: $('touch-layer') });
  input.setEnabled(false);
  audio.setMuted(!!CONFIG.startMuted);
  assets.init({ maxAnisotropy: engine.renderer && engine.renderer.capabilities ? engine.renderer.capabilities.getMaxAnisotropy() : 4 });
  ui.init();
  applySettings();
  if (DEBUG) window.__tfo = { game, ui, save, shop, assets, engine, input, audio, combat, aiSystem, world, meta };   // ?debug=1 (tests, QA)
  if (CONFIG.agi && CONFIG.agi.enabled) AGI.init();
  startLoop(loop);

  // 3. load while the splash plays; a loading bar only if it is not done by then
  let progress = 0, label = 'Preparing', done = false;
  const loadP = loadCore((p, l) => { progress = p; if (l) label = l; if (!$('scr-splash').classList.contains('active')) ui.loading(p, l); })
    .then((ok) => { done = true; return ok; })
    .catch((e) => { console.error('[main] load', e); done = true; return false; });
  const hot = ui.shouldHotDrop() && !/[?&]menu\b/.test(location.search);    // first launch: short splash, straight into Op 01
  await ui.splash(hot ? 1200 : 3300);
  if (!done) ui.loading(progress, label);
  const ok = await loadP;
  ui.loadingDone();
  if (!ok) {
    window.__bootFail('Game files are missing (assets/manifest.json). Upload the complete game folder.');
    return;
  }
  // 4. menu (or the first-launch hot drop)
  if (hot) ui.hotDrop(); else ui.menu();
  CONFIG.onReady();
}

boot().catch((e) => {
  console.error('[main] boot', e);
  window.__bootFail('The game could not start. Please reload the page.');
});
