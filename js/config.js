// config.js - publisher configuration, sitelock, quality presets and gameplay tuning.
// No imports, no side effects except reading window.GAME_CONFIG / location once at load.

export const VERSION = '1.0.0';
export const TITLE = 'Task Force Onyx';

/** Every option a publisher can set through window.GAME_CONFIG (see index.html). */
const DEFAULTS = {
  allowedHosts: [],       // [] = sitelock OFF. ['armorgames.com'] allows armorgames.com and every subdomain
  allowLocal: false,      // with the lock ON: also allow localhost / 127.0.0.1 / file: (publisher QA)
  checkAncestors: false,  // with the lock ON: also require the embedding page(s) to be on allowedHosts
  publisherLogo: null,    // path relative to index.html, e.g. 'publisher/logo.png'. Shown on splash + menu corner
  publisherLogoMs: 1800,  // how long the publisher logo shows before the game intro
  onReady: null,          // () => void          - main menu is interactive
  onGameOver: null,       // (score) => void     - an operation ended (win or lose)
  onEvent: null,          // (name, data) => void - optional hook for the publisher's own analytics; the game sends nothing itself
  gameplayHooks: false,   // build flag: true = call onGameplayStart/Stop (and a portal SDK's gameplayStart/Stop if present).
                          // false (licensed / Armor build) = no hooks fire at all
  onGameplayStart: null,  // () => void - the player's first input in an operation (and again after a pause)
  onGameplayStop: null,   // () => void - pause, result screen, quit
  agi: { enabled: false },// Armor Games API - stubs only (js/agi.js), stays inactive until Armor provides integration details
  quality: 'auto',        // 'auto' | 'low' | 'medium' | 'high' | 'ultra'
  startMuted: false,
  debug: false,
};

function safeFn(fn, name) {
  if (typeof fn !== 'function') return () => {};
  return (...args) => {
    try { return fn(...args); } catch (e) { console.warn(`[config] ${name} threw`, e); return undefined; }
  };
}

function readUrlFlags() {
  const out = {};
  try {
    const q = new URLSearchParams(location.search);
    if (q.has('debug')) out.debug = q.get('debug') !== '0';
    const qq = q.get('quality');
    if (qq && QUALITY_CHOICES.includes(qq)) out.quality = qq;
  } catch (e) { /* sandboxed or unusual location */ }
  return out;
}

export const QUALITY_CHOICES = ['auto', 'low', 'medium', 'high', 'ultra'];

function buildConfig(user) {
  const u = (user && typeof user === 'object') ? user : {};
  const c = { ...DEFAULTS, ...u, agi: { ...DEFAULTS.agi, ...(u.agi || {}) } };
  if (!Array.isArray(c.allowedHosts)) {
    console.warn('[config] allowedHosts must be an array - sitelock disabled');
    c.allowedHosts = [];
  }
  c.allowedHosts = c.allowedHosts.filter((h) => typeof h === 'string' && normalizeHost(h));
  if (c.publisherLogo != null && (typeof c.publisherLogo !== 'string' || /^[a-z][a-z0-9+.-]*:\/\//i.test(c.publisherLogo))) {
    console.warn('[config] publisherLogo must be a relative path inside the game folder - ignored');
    c.publisherLogo = null;
  }
  if (!QUALITY_CHOICES.includes(c.quality)) c.quality = 'auto';
  c.publisherLogoMs = Math.max(500, Math.min(5000, Number(c.publisherLogoMs) || DEFAULTS.publisherLogoMs));
  c.onReady = safeFn(c.onReady, 'onReady');
  c.onGameOver = safeFn(c.onGameOver, 'onGameOver');
  c.onEvent = safeFn(c.onEvent, 'onEvent');
  c.onGameplayStart = safeFn(c.onGameplayStart, 'onGameplayStart');
  c.onGameplayStop = safeFn(c.onGameplayStop, 'onGameplayStop');
  c.gameplayHooks = !!c.gameplayHooks;
  return Object.assign(c, readUrlFlags());
}

export const CONFIG = buildConfig(typeof window !== 'undefined' ? window.GAME_CONFIG : null);
export const DEBUG = !!CONFIG.debug;

// ------------------------------------------------------------------ sitelock
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1', ''];

export function normalizeHost(h) {
  return String(h || '').trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^\*?\./, '')
    .replace(/\.$/, '');
}

export function hostMatches(host, list) {
  const hh = normalizeHost(host);
  if (!hh) return false;
  return list.some((entry) => {
    const e = normalizeHost(entry);
    return !!e && (hh === e || hh.endsWith('.' + e));
  });
}

function ancestorHosts() {
  try {
    if (location.ancestorOrigins && location.ancestorOrigins.length) {
      return Array.from(location.ancestorOrigins, (o) => { try { return new URL(o).hostname; } catch (e) { return ''; } });
    }
  } catch (e) { /* not supported */ }
  try {
    if (window.self !== window.top && document.referrer) return [new URL(document.referrer).hostname];
  } catch (e) { /* cross-origin top: fine */ }
  return [];   // unknown embedder: allowed (fail-open), see docs
}

/**
 * Pure check, testable: env = {hostname, protocol, ancestors}, cfg = {allowedHosts, allowLocal, checkAncestors}.
 * Returns {ok, host, reason}.
 */
export function checkSitelock(env = {}, cfg = CONFIG) {
  const list = cfg.allowedHosts || [];
  if (!list.length) return { ok: true, host: '', reason: 'off' };
  const host = env.hostname !== undefined ? env.hostname : location.hostname;
  const protocol = env.protocol !== undefined ? env.protocol : location.protocol;
  const isLocal = protocol === 'file:' || LOCAL_HOSTS.includes(host);
  if (isLocal) return cfg.allowLocal ? { ok: true, host, reason: 'local' } : { ok: false, host: host || protocol, reason: 'host' };
  if (!hostMatches(host, list)) return { ok: false, host, reason: 'host' };
  if (cfg.checkAncestors) {
    const anc = env.ancestors !== undefined ? env.ancestors : ancestorHosts();
    for (const a of anc) {
      if (cfg.allowLocal && LOCAL_HOSTS.includes(a)) continue;
      if (!hostMatches(a, list)) return { ok: false, host: a, reason: 'embedder' };
    }
  }
  return { ok: true, host, reason: 'allowed' };
}

export function sitelockAllowed() {
  return checkSitelock({}, CONFIG);
}

// ------------------------------------------------------------------ device
export const IS_TOUCH = (() => {
  try {
    return matchMedia('(pointer: coarse)').matches || (navigator.maxTouchPoints > 0 && matchMedia('(hover: none)').matches);
  } catch (e) { return false; }
})();
export const IS_IOS = (() => {
  try { return /iP(hone|ad|od)/.test(navigator.platform) || (navigator.userAgent.includes('Mac') && navigator.maxTouchPoints > 1); } catch (e) { return false; }
})();

// ------------------------------------------------------------------ quality
/**
 * Ladder from best to cheapest. The auto-scaler steps DOWN through it: effects go first
 * (bloom, soft shadows, shadows, lights, particles) and resolution only in the last two steps.
 *   shadows: 0 none, 1 sun only (PCF), 2 sun + key spot (PCF soft)
 *   msaa:    samples on the post-processing render target (only used while bloom is on)
 */
export const QUALITY = {
  ultra:  { label: 'Ultra',       maxPixelRatio: 2,    renderScale: 1,    shadows: 2, shadowSize: 2048, bloom: true,  msaa: 4, dynLights: 4, decals: 200, particles: 1.0,  casings: 40, envBackground: true, shadowDist: 55 },
  high:   { label: 'High',        maxPixelRatio: 2,    renderScale: 1,    shadows: 1, shadowSize: 2048, bloom: true,  msaa: 2, dynLights: 3, decals: 150, particles: 0.85, casings: 28, envBackground: true, shadowDist: 45 },
  medium: { label: 'Medium',      maxPixelRatio: 2,    renderScale: 1,    shadows: 1, shadowSize: 1024, bloom: false, msaa: 0, dynLights: 2, decals: 100, particles: 0.7,  casings: 18, envBackground: true, shadowDist: 35 },
  low:    { label: 'Low',         maxPixelRatio: 2,    renderScale: 1,    shadows: 0, shadowSize: 0,    bloom: false, msaa: 0, dynLights: 1, decals: 50,  particles: 0.5,  casings: 8,  envBackground: true, shadowDist: 0 },
  lowres: { label: 'Performance', maxPixelRatio: 1.25, renderScale: 1,    shadows: 0, shadowSize: 0,    bloom: false, msaa: 0, dynLights: 1, decals: 40,  particles: 0.4,  casings: 6,  envBackground: true, shadowDist: 0 },
  potato: { label: 'Minimum',     maxPixelRatio: 1,    renderScale: 0.85, shadows: 0, shadowSize: 0,    bloom: false, msaa: 0, dynLights: 0, decals: 24,  particles: 0.3,  casings: 0,  envBackground: false, shadowDist: 0 },
};
export const QUALITY_LADDER = ['ultra', 'high', 'medium', 'low', 'lowres', 'potato'];
export const QUALITY_START = IS_TOUCH ? 'medium' : 'high';
export const AUTO_QUALITY = { targetFps: 58, lowFps: 50, sampleSec: 2.5, warmupSec: 3, upgradeAfterSec: 20, upgradeFps: 59.5 };

// ------------------------------------------------------------------ gameplay tuning
export const TUNING = {
  player: { health: 100, regenDelay: 5, regenRate: 9, walk: 3.2, jog: 4.4, run: 5.6, aimWalk: 2.1, backMul: 0.8, accel: 28, decel: 22,
            radius: 0.34, height: 1.8, eye: 1.62, turnSpeed: 16, interactRange: 1.9 },
  camera: { fov: 62, aimFov: 44, scopeFov: 16, near: 0.05, far: 420,
            shoulder: [0.48, 1.66, -2.45], aimShoulder: [0.4, 1.62, -1.25], sprintShoulder: [0.42, 1.6, -2.75],
            collideRadius: 0.22, follow: 18, shakeDecay: 6 },
  look: { mouse: 0.0022, touch: 0.0062, pitchMin: -1.15, pitchMax: 1.05, aimMul: 0.62, scopeMul: 0.3, touchAccel: 0.35 },
  aimAssist: { cone: 0.075, slow: 0.45, pull: 2.2, range: 70, autoFireCone: 0.035 },
  combat: { headMul: 2.2, limbMul: 0.85, grenadeDamage: 130, grenadeRadius: 6.5, grenadeFuse: 2.3, grenades: 2,
            barrelDamage: 150, barrelRadius: 5.5, friendlyFire: false, assistWindow: 4 },
  ai: { hearShot: 38, hearStep: 10, sight: 56, fovDeg: 115, alertShare: 22 },
  coins: { kill: 10, headshot: 5, objective: 50, star: 25, win: [40, 70, 110, 160], lose: 10 },
  xp: { kill: 20, headshot: 10, objective: 60, win: 120, perLevel: 400, growth: 1.12 },
  stars: { hpRatio: 0.6 },
  // how many hostiles may shoot at the player at the same time / grenades (cooking or live) at once, by op difficulty
  attackTokens: { easy: 2, normal: 3, hard: 3, elite: 4 },
  grenadeCap: { easy: 1, normal: 1, hard: 2, elite: 2 },
  juice: { slowmoScale: 0.25, slowmoSec: 1.2, hitstop: 0.05, hitFlash: 0.06, multiKillWindow: 1.6, overwatchKills: 5, overwatchSec: 10 },
};

export const TEAMS = { onyx: { name: 'ONYX', color: 0x5aaee4 }, viper: { name: 'VIPER', color: 0xe2483d } };
