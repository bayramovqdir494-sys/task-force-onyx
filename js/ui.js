// ui.js - everything on screen that is not the 3D world: screens and transitions, the main menu
// with a 3D operator showcase, campaign / quick play / briefing, the HUD (objective, timer, health,
// ammo, crosshair, hit markers, damage direction, kill feed, rewards, waypoints, radar), pause and
// result screens, the Armory, missions + daily reward, settings, credits, modal dialogs and toasts.
//
// It reads game state (game.hud(), save, shop, meta) and reacts to events; it never runs game logic.
// No outbound links: credit sources are shown as plain text.

import * as THREE from 'three';
import { CONFIG, VERSION, QUALITY, QUALITY_CHOICES, IS_TOUCH, TEAMS } from './config.js';
import { events, $, $$, el, tpl, setIcon, formatTime, formatNumber, msUntilMidnight, clamp, angleWrap, dayKey } from './util.js';
import { engine, setQuality, setEnvironment } from './engine.js';
import { assets } from './assets.js';
import { input } from './input.js';
import { audio } from './audio.js';
import { save } from './save.js';
import { world } from './world.js';
import { combat } from './combat.js';
import { WEAPONS, CLASSES, grenades, THROWABLES, inArmory } from './weapons.js';
import { Character } from './character.js';
import { aiSystem } from './ai.js';
import { MAPS, CAMPAIGN, VARIANT_LABEL, DIFFICULTIES, QUICK_UNLOCK, campaignCleared, opUnlocked, quickPlayDef, starGoals, dailyChallengeDef, CHALLENGE_MODS, HOLDOUT_STARS } from './levels.js';
import { MODE_INFO } from './modes.js';
import { game, resolveDef } from './game.js';
import { meta, DAILY_REWARDS } from './meta.js';
import { shop, SKINS, OPERATORS, UPGRADES, masteryOf } from './shop.js';

const pad2 = (n) => String(n).padStart(2, '0');
const cap = (s) => String(s || '').charAt(0).toUpperCase() + String(s || '').slice(1);
const hhmmss = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${pad2(Math.floor(s / 3600))}:${pad2(Math.floor(s / 60) % 60)}:${pad2(s % 60)}`; };
const FIRE_MODE = (def) => (def.projectile ? 'GL' : def.auto ? 'Auto' : def.cls === 'shotgun' ? 'Pump' : def.cls === 'sniper' ? 'Bolt' : 'Semi');
const TIPS = [
  'Headshots deal more than double damage. Aim for the helmet.',
  'Aiming down sights tightens your spread and slows your step - and your footsteps get quieter.',
  'Soldiers hear gunfire. A burst gives your position away; move after you shoot.',
  'Explosive barrels take everyone nearby with them - including you.',
  'Short bursts beat holding the trigger: recoil and spread grow with every shot.',
  'Behind a wall your health comes back after a few seconds without taking hits.',
  'Grenades bounce. Throw them over cover where you last saw a hostile.',
  'Hostiles flank. If the shooting stops, check your sides.',
  'Upgrades in the Armory carry over to every operation.',
  'The radar marks hostiles that are shooting or have spotted you.',
];
const HINTS = {
  mouse: ['WASD move · Mouse look · Left click fire', 'Right click aim · R reload · Shift sprint', 'G grenade · Q switch weapon · E interact · Esc pause'],
  touch: ['Left thumb moves · drag the right side to look', 'Fire button shoots · drag it to keep aiming', 'Aim zooms · tap the hand button for objectives'],
  gamepad: ['Left stick move · right stick look · RT fire', 'LT aim · X reload · RB grenade', 'Y switch · A interact · Start pause'],
};
const CREDIT_GROUPS = { three: 'Engine', character: 'Characters', weapon: 'Weapons', prop: 'Props', objective: 'Props', vehicle: 'Props',
  hdri: 'Skies (HDRI)', tex: 'Textures', texture: 'Textures', audio: 'Sound effects', sound: 'Sound effects', sfx: 'Sound effects' };

// ================================================================== screens
const DOM = {};
let active = ['scr-splash'];
const history = [];

function setScreens(ids) {
  const want = new Set(ids);
  for (const s of $$('.screen')) {
    const on = want.has(s.id);
    if (on && !s.classList.contains('active')) {
      s.classList.remove('leaving');
      s.classList.add('active');
      enter(s.id);
    } else if (!on && s.classList.contains('active')) {
      s.classList.remove('active');
      s.classList.add('leaving');
      setTimeout(() => s.classList.remove('leaving'), 260);
      leave(s.id);
    }
  }
  active = ids.slice();
}
function enter(id) {
  switch (id) {
    case 'scr-menu': renderMenu(); showcase.ensure(); break;
    case 'scr-campaign': renderCampaign(); break;
    case 'scr-quickplay': renderQuick(); break;
    case 'scr-shop': renderShop(); showcase.ensure(); break;
    case 'scr-missions': renderMissions(); break;
    case 'scr-holdout': renderHoldout(); break;
    case 'scr-records': renderRecords(); break;
    case 'scr-settings': renderSettings(); break;
    case 'scr-credits': renderCredits(); break;
    default: break;
  }
}
function leave(id) {
  if (id === 'scr-missions') clearInterval(missionsTimer);
}
/** Menu navigation with a back stack. */
function go(id) { history.push(active.slice()); setScreens([id]); }
function back() {
  if (game.state === 'paused' && active.includes('scr-settings')) { setScreens(['scr-hud', 'scr-pause']); return; }
  const prev = history.pop();
  setScreens(prev && !prev.includes('scr-brief') ? prev : ['scr-menu']);
}
function toMenu() {
  history.length = 0;
  input.showTouch(false);
  input.exitLock();
  setScreens(['scr-menu']);
  audio.music(true);
}

// ================================================================== modal + toast
let modalOpen = null;
/** {title, body, buttons: [{label, gold, danger}]} -> Promise(index | -1 when dismissed) */
function modal({ title, body, buttons = [{ label: 'OK', gold: true }] }) {
  closeModal(-1);
  const m = tpl('tpl-modal');
  m.querySelector('.modal-title').textContent = title;
  m.querySelector('.modal-body').textContent = body;
  return new Promise((resolve) => {
    modalOpen = { el: m, resolve };
    buttons.forEach((b, i) => {
      const btn = el('button', `btn${b.gold ? ' btn-gold' : ''}${b.danger ? ' btn-danger' : ''}`, b.label);
      btn.type = 'button';
      btn.addEventListener('click', () => closeModal(i));
      m.querySelector('.modal-btns').append(btn);
    });
    m.addEventListener('click', (e) => { if (e.target === m) closeModal(-1); });
    $('modal-root').append(m);
    const first = m.querySelector('.btn-gold') || m.querySelector('.btn');
    if (first) first.focus({ preventScroll: true });
  });
}
function closeModal(result) {
  if (!modalOpen) return;
  const { el: m, resolve } = modalOpen;
  modalOpen = null;
  m.remove();
  resolve(result);
}
function toast(text, ms = 2400) {
  const t = tpl('tpl-toast');
  t.querySelector('span').textContent = text;
  const root = $('toast-root');
  root.append(t);
  while (root.children.length > 3) root.firstElementChild.remove();
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 320); }, ms);
}

// ================================================================== splash + loading
function splash(ms = 3300) {
  return new Promise((resolve) => {
    const scr = $('scr-splash');
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      scr.classList.add('out');
      setTimeout(() => { scr.classList.remove('active', 'out'); resolve(); }, 560);
    };
    const run = () => {
      setTimeout(finish, ms);
      scr.addEventListener('pointerdown', finish, { once: true });
      window.addEventListener('keydown', finish, { once: true });
    };
    if (CONFIG.publisherLogo) {
      const box = $('publisher-logo'), img = box.querySelector('img');
      let shown = false;
      img.onload = () => { shown = true; box.hidden = false; setTimeout(() => { box.hidden = true; run(); }, CONFIG.publisherLogoMs); };
      img.onerror = () => { if (!shown) run(); };
      img.src = CONFIG.publisherLogo;
    } else run();
  });
}
let tipTimer = 0;
function loading(p, label) {
  if (!active.includes('scr-loading')) {
    setScreens(['scr-loading']);
    $('load-tip').replaceChildren(el('b', null, 'TIP '), document.createTextNode(TIPS[Math.floor(Math.random() * TIPS.length)]));
    clearInterval(tipTimer);
    tipTimer = setInterval(() => $('load-tip').lastChild.textContent = TIPS[Math.floor(Math.random() * TIPS.length)], 4000);
  }
  const pct = Math.round(clamp(p, 0, 1) * 100);
  $('load-fill').style.width = pct + '%';
  $('load-pct').textContent = pct + '%';
  if (label) $('load-label').textContent = label;
}
function loadingDone() { clearInterval(tipTimer); }

// ================================================================== 3D showcase (menu + armory)
const showcase = {
  built: false, ch: null, key: '', t: 0, preview: null, _q: new THREE.Vector3(),
  ensure() {
    if (game.session || !assets.has('models', 'swat')) return;
    try {
      if (!this.built) this.build();
      this.refresh();
    } catch (e) { console.warn('[ui] showcase unavailable', e); this.built = false; }   // never blocks the menu
  },
  build() {
    engine.clearLevel();
    combat.reset();
    world.reset({ minX: -8, minZ: -8, maxX: 8, maxZ: 8 }, 'concrete');
    const geo = new THREE.CircleGeometry(4.5, 48);
    geo.rotateX(-Math.PI / 2);
    world._owned.push(geo);
    const floor = new THREE.Mesh(geo, assets.surface('metal_plate', { color: 0x8a8f96 }));
    floor.receiveShadow = true;
    world.staticRoot.add(floor);
    engine.addSpot({ position: [2.4, 5.2, 3.2], target: [0, 1, 0], color: 0xffe2b8, intensity: 70, distance: 16, angle: 0.5, penumbra: 0.6, decay: 1.4, priority: 3, shadow: true });
    engine.addSpot({ position: [-3, 3.4, -2.6], target: [0, 1.3, 0], color: 0x7fa8ff, intensity: 45, distance: 12, angle: 0.7, penumbra: 0.5, decay: 1.4, priority: 2 });
    setEnvironment({ hdri: 'courtyard_night', exposure: 1.0, envIntensity: 0.55, bgIntensity: 0.22, bgBlur: 0.5,
      fog: { color: 0x07080a, density: 0.055 }, sun: { color: 0xbfd0ff, intensity: 0.45, dir: [0.3, 0.9, 0.5] },
      hemi: { sky: 0x3a4866, ground: 0x15130f, intensity: 0.35 }, rim: { color: 0x8fb0ff, intensity: 0.6 } });
    this.built = true;
    this.key = '';
  },
  /** Show the equipped kit, or an Armory preview {op, weapon, skin}. */
  refresh() {
    if (!this.built) return;
    const lo = shop.loadout();
    const pv = this.preview || {};
    const opId = pv.op || lo.operator.id;
    const op = OPERATORS[opId] || OPERATORS.op_onyx;
    const wid = pv.weapon || lo.primary;
    const w = WEAPONS[wid];
    const skinId = pv.skin !== undefined ? pv.skin : (save.data.equipped.skins || {})[wid] || 'factory';
    const key = `${opId}|${wid}|${skinId}`;
    if (key === this.key) return;
    const need = [op.charKey, w.model].filter((k) => !assets.loaded('models', k));
    if (need.length) { assets.preload({ models: need }).then(() => { this.key = ''; if (!game.session) this.refresh(); }); return; }
    this.key = key;
    try {
      if (!this.ch || this.ch.key !== op.charKey || this.ch._op !== opId) {
        if (this.ch) this.ch.dispose();
        this.ch = new Character(op.charKey, { team: 'onyx', tint: op.tint, tintKey: `op:${opId}` });
        this.ch._op = opId;
        engine.levelRoot.add(this.ch.root);
      }
      const skin = SKINS[skinId];
      this.ch.attachWeapon(w.model, w.cls, skin && skin.tint ? { tint: skin.tint, tintKey: skinId } : {});
    } catch (e) { console.warn('[ui] showcase', e); }
    $('sc-kicker').textContent = this.preview ? 'Preview' : 'Loadout';
    $('sc-name').textContent = `${op.name} · ${w.name}`;
  },
  update(dt) {
    if (!this.built || game.session) return;
    this.t += dt;
    const cam = engine.camera;
    if (this.ch) {
      this.ch.root.rotation.y = 0.45 + Math.sin(this.t * 0.3) * 0.38;
      this.ch.setLocomotion(0, 0);
      this.ch.setUpper('aim');
      this.ch.setAim(0.02);
      this.ch.update(dt);
    }
    if (cam.fov !== 30) { cam.fov = 30; cam.updateProjectionMatrix(); }
    cam.position.set(-1.05, 1.3, 5.1);
    cam.lookAt(this._q.set(-1.0, 1.0, 0));
    engine.setShadowFocus(this._q.set(0, 0, 0));
    audio.setListener(cam);
  },
  dispose() {
    if (this.ch) this.ch.dispose();
    this.ch = null;
    this.built = false;
    this.key = '';
  },
};

// ================================================================== main menu
function renderMenu() {
  const r = meta.rank();
  $('rank-name').textContent = r.name;
  $('rank-lvl').textContent = `Level ${r.level}`;
  $('xp-fill').style.width = `${Math.round(r.progress * 100)}%`;
  $('coin-count').textContent = formatNumber(save.data.coins);
  const p = meta.pending();
  $('daily-dot').hidden = !p.daily;
  $('missions-dot').hidden = !(p.missions || p.daily);
  const cleared = campaignCleared(save.data.levels);
  const next = CAMPAIGN[Math.min(cleared, CAMPAIGN.length - 1)];
  $('menu-campaign-sub').textContent = cleared >= CAMPAIGN.length ? `All ${CAMPAIGN.length} operations cleared` : `Op ${pad2(next.n)} · ${next.name}`;
  $('qp-lock-ico').hidden = cleared >= QUICK_UNLOCK;
  setIcon($('ho-ico'), cleared >= QUICK_UNLOCK ? 'i-mode-hold' : 'i-lock');
  $('ver').textContent = `v${VERSION}`;
  showcase.preview = null;
}

// ================================================================== campaign
function renderCampaign() {
  const grid = $('op-grid');
  grid.replaceChildren();
  const levels = save.data.levels, cleared = campaignCleared(levels);
  let total = 0;
  CAMPAIGN.forEach((op, i) => {
    const c = tpl('tpl-opcard');
    c.style.setProperty('--i', i);
    const th = c.querySelector('.op-thumb');
    th.dataset.map = op.map;
    if (op.variant === 'night') th.dataset.variant = 'night';
    c.querySelector('.op-num').textContent = pad2(op.n);
    setIcon(c.querySelector('.mode-ico'), MODE_INFO[op.mode].icon);
    c.querySelector('.op-name').textContent = op.name;
    c.querySelector('.op-meta').textContent = `${MODE_INFO[op.mode].label} · ${cap(op.difficulty)}`;
    const stars = (levels[op.id] && levels[op.id].stars) || 0;
    total += stars;
    c.querySelectorAll('.op-stars .star').forEach((s, k) => s.classList.toggle('on', k < stars));
    const unlocked = opUnlocked(op, levels);
    c.classList.toggle('locked', !unlocked);
    c.classList.toggle('current', op.n === cleared + 1);
    c.dataset.op = op.id;
    c.setAttribute('aria-label', `Operation ${op.n}: ${op.name}${unlocked ? '' : ' (locked)'}`);
    c.addEventListener('click', () => {
      if (!unlocked) { audio.ui('deny'); toast(`Clear Operation ${pad2(op.n - 1)} first`); return; }
      startOperation(op.id);
    });
    grid.append(c);
  });
  $('camp-stars').textContent = `${total} / ${CAMPAIGN.length * 3}`;
}

// ================================================================== quick play
const QP_MAPS = [['harbor', 'day', 'Harbor'], ['harbor', 'night', 'Harbor Night'], ['outpost', 'dusk', 'Outpost'], ['blacksite', 'night', 'Blacksite']];
const QP_MODES = ['elimination', 'defuse', 'demolition', 'ctf'];
const qp = { map: 0, mode: 0, diff: 1 };
function seg(root, labels, sel, onPick, icons) {
  root.replaceChildren();
  labels.forEach((t, i) => {
    const b = tpl('tpl-seg');
    b.querySelector('span').textContent = t;
    if (icons) { const s = b.querySelector('svg'); s.hidden = false; setIcon(s, icons[i]); }
    b.setAttribute('aria-pressed', String(i === sel));
    b.addEventListener('click', () => { onPick(i); });
    root.append(b);
  });
}
function renderQuick() {
  const last = String(save.setting('lastQuick') || '').split(':');
  if (last.length === 3 && !qp._read) {
    qp.map = clamp(Number(last[0]) || 0, 0, QP_MAPS.length - 1);
    qp.mode = clamp(Number(last[1]) || 0, 0, QP_MODES.length - 1);
    qp.diff = clamp(Number(last[2]) || 1, 0, DIFFICULTIES.length - 1);
  }
  qp._read = true;
  const redraw = () => renderQuick();
  seg($('qp-map'), QP_MAPS.map((m) => m[2]), qp.map, (i) => { qp.map = i; redraw(); });
  seg($('qp-mode'), QP_MODES.map((m) => MODE_INFO[m].label), qp.mode, (i) => { qp.mode = i; redraw(); }, QP_MODES.map((m) => MODE_INFO[m].icon));
  seg($('qp-diff'), DIFFICULTIES.map(cap), qp.diff, (i) => { qp.diff = i; redraw(); });
  const [mapId] = QP_MAPS[qp.map];
  $('qp-desc').textContent = `${MAPS[mapId].desc} ${MODE_INFO[QP_MODES[qp.mode]].desc}`;
}

// ================================================================== hold out
const ho = { map: 0, diff: 1 };
function renderHoldout() {
  const redraw = () => renderHoldout();
  seg($('ho-map'), QP_MAPS.map((m) => m[2]), ho.map, (i) => { ho.map = i; redraw(); });
  seg($('ho-diff'), DIFFICULTIES.map(cap), ho.diff, (i) => { ho.diff = i; redraw(); });
  const [mapId] = QP_MAPS[ho.map];
  const b = (save.data.holdout || {})[mapId];
  const best = $('ho-best');
  best.replaceChildren();
  best.append(document.createTextNode(`${MAPS[mapId].name} best: `));
  best.append(el('b', '', b && b.wave ? `Wave ${b.wave}` : 'none'));
  if (b && b.score) { best.append(document.createTextNode(' · score ')); best.append(el('b', '', formatNumber(b.score))); }
  best.append(document.createTextNode(` · stars at waves ${HOLDOUT_STARS.join(' / ')}`));
}

// ================================================================== service record
function renderRecords() {
  const list = $('ach-list');
  list.replaceChildren();
  const all = meta.achievements();
  for (const a of all) {
    const e = el('div', `ach${a.done ? ' done' : ''}`);
    const wrap = el('span');
    wrap.innerHTML = `<svg class="ico" viewBox="0 0 24 24"><use href="#${a.done ? 'i-medal' : 'i-lock'}"/></svg>`;
    const ico = wrap.firstElementChild;
    const body = el('div', 'ach-body');
    body.append(el('div', 'ach-name', a.name), el('div', 'ach-desc', a.desc));
    if (!a.done) { const bar = el('div', 'mi-bar'); const i = el('i'); i.style.width = `${Math.round((a.value / a.goal) * 100)}%`; bar.append(i); body.append(bar); }
    e.append(ico, body, el('span', 'ach-tag', a.done ? 'Earned' : `${formatNumber(a.value)} / ${formatNumber(a.goal)}`));
    list.append(e);
  }
  $('ach-count').textContent = `${all.filter((a) => a.done).length} / ${all.length}`;
  const st = save.data.stats, rs = $('rec-stats');
  rs.replaceChildren();
  rs.append(el('h3', '', 'Career'));
  const acc = st.shots ? Math.round((st.hits / st.shots) * 100) : 0;
  for (const [l, v] of [['Eliminations', st.kills || 0], ['Headshots', st.headshots || 0], ['Accuracy', `${acc}%`], ['Wins', st.wins || 0],
    ['Campaign stars', `${save.totalStars()} / ${CAMPAIGN.length * 3}`], ['Best Hold Out wave', st.holdoutWave || 0], ['Hostiles blinded', st.blinds || 0],
    ['Daily challenges', st.challenges || 0], ['Time in the field', formatTime(st.playSec || 0)]]) {
    const r = el('div', 'rs-row', l);
    r.append(el('b', '', String(typeof v === 'number' ? formatNumber(v) : v)));
    rs.append(r);
  }
}

// ================================================================== briefing -> operation
let pendingStart = null;
/** opts.auto: no Start button - the op begins as soon as it is loaded (first-launch hot drop, auto-continue). */
async function startOperation(defOrId, opts = {}) {
  const def = resolveDef(defOrId);
  if (!def) { toast('Operation not found'); return; }
  stopChain();
  closeModal(-1);
  audio.music(false);
  input.exitLock();
  showcase.dispose();
  const mode = MODE_INFO[def.mode];
  const map = MAPS[def.map];
  $('brief-op').textContent = def.kind === 'campaign' ? `Operation ${pad2(def.n)}` : def.kind === 'challenge' ? `Daily Challenge · ${CHALLENGE_MODS[def.modifier].label}` : def.mode === 'holdout' ? 'Hold Out' : 'Quick Play';
  $('brief-name').textContent = def.kind === 'campaign' || def.kind === 'challenge' ? def.name : `${mode.label}`;
  $('brief-map').textContent = `${map.name} · ${VARIANT_LABEL[def.variant] || ''} · ${cap(def.difficulty)}`;
  setIcon($('brief-mode-ico'), mode.icon);
  $('brief-mode').textContent = mode.label;
  $('brief-text').textContent = def.brief || mode.desc;
  const goals = $('brief-goals');
  goals.replaceChildren();
  for (const g of starGoals(def)) {
    const s = el('span');
    s.innerHTML = '<svg class="ico fill star on"><use href="#i-star"/></svg>';
    s.append(document.createTextNode(g));
    goals.append(s);
  }
  const status = $('brief-status'), fill = $('brief-fill'), go = $('brief-go');
  status.textContent = 'Establishing uplink';
  status.classList.add('typing');
  fill.style.width = '0%';
  go.hidden = true;
  setScreens(['scr-brief']);
  const token = pendingStart = {};
  try {
    await game.prepare(def, (p) => {
      if (token !== pendingStart) return;
      fill.style.width = `${Math.round(p * 100)}%`;
      status.textContent = p < 0.3 ? 'Establishing uplink' : p < 0.9 ? 'Downloading intel' : 'Deploying team';
    });
  } catch (e) {
    console.error('[ui] could not prepare', e);
    toast('The operation could not be loaded');
    toMenu();
    return;
  }
  if (token !== pendingStart) return;
  fill.style.width = '100%';
  status.textContent = 'Ready';
  status.classList.remove('typing');
  if (opts.auto) { beginOperation(opts.countdown); return; }
  go.hidden = false;
  go.focus({ preventScroll: true });
}
function beginOperation(countdown) {
  if (game.state !== 'ready') return;
  pendingStart = null;
  resetHud();
  setScreens(['scr-hud']);
  input.showTouch(true);
  if (input.device === 'mouse') input.requestLock();     // without a click (hot drop) the first click on the canvas takes the lock
  game.begin(typeof countdown === 'number' ? countdown : undefined);
}

// ---- first launch: straight into the first operation (no menus); returning players get the menu
function shouldHotDrop() {
  return campaignCleared(save.data.levels) === 0 && (save.data.flags.hotDrops || 0) < 3;
}
function hotDrop() {
  save.data.flags.hotDrops = (save.data.flags.hotDrops || 0) + 1;
  save.commit();
  history.length = 0;
  startOperation(CAMPAIGN[0].id, { auto: true, countdown: 2 });
}

// ---- session chaining: after a won campaign op, a 5 s countdown into the next one (cancel any time)
const CHAIN_SEC = 5;
let chainTimer = 0;
function stopChain() {
  if (chainTimer) { clearInterval(chainTimer); chainTimer = 0; }
  const a = $('chain-auto');
  if (a) a.hidden = true;
}
function startChain(nextId) {
  stopChain();
  const op = resolveDef(nextId);
  if (!op) return;
  const t0 = performance.now();
  const auto = $('chain-auto'), txt = $('chain-text');
  auto.hidden = false;
  const tick = () => {
    if (document.hidden) return;
    const left = Math.max(0, CHAIN_SEC - (performance.now() - t0) / 1000);
    txt.textContent = `Op ${pad2(op.n)} · ${op.name} in ${Math.ceil(left)}`;
    if (left <= 0) { stopChain(); if (game.session && game.state === 'ended') startOperation(nextId, { auto: true }); }
  };
  tick();
  chainTimer = setInterval(tick, 100);
}
/** Next piece of gear the campaign unlocks after `cleared` ops: {name, n} or null. */
function nextUnlock(cleared) {
  let best = null;
  for (const w of Object.values(WEAPONS)) if (inArmory(w) && w.unlock > cleared && (!best || w.unlock < best.n)) best = { name: w.name, n: w.unlock };
  for (const o of Object.values(OPERATORS)) if (o.unlock > cleared && (!best || o.unlock < best.n)) best = { name: o.name, n: o.unlock };
  return best;
}

// ================================================================== HUD
const H = { last: {}, vignette: 0, mmT: 0, fpsT: 0, hintT: 0, hints: [], kf: [], wp: [] };
function setText(id, value) {
  if (H.last[id] === value) return;
  H.last[id] = value;
  DOM[id].textContent = value;
}
function setClass(id, cls, on) {
  const k = id + '.' + cls;
  if (H.last[k] === on) return;
  H.last[k] = on;
  DOM[id].classList.toggle(cls, on);
}
function setStyle(id, prop, value) {
  const k = id + ':' + prop;
  if (H.last[k] === value) return;
  H.last[k] = value;
  if (prop.startsWith('--')) DOM[id].style.setProperty(prop, value); else DOM[id].style[prop] = value;
}
function setHidden(id, hidden) {
  const k = id + '#hidden';
  if (H.last[k] === hidden) return;
  H.last[k] = hidden;
  DOM[id].hidden = hidden;
}
function resetHud() {
  H.last = {};
  H.vignette = 0;
  H.hints = [];
  H.hintT = 0;
  $('killfeed').replaceChildren();
  $('reward-pop').replaceChildren();
  $('dmg-dirs').replaceChildren();
  $('center-msg').classList.remove('show');
  for (const w of H.wp) w.el.hidden = true;
  $('hitmarker').className = 'hitmarker';
}

function centerMsg(text, small = '', bad = false) {
  const c = DOM['center-msg'];
  c.replaceChildren(document.createTextNode(text));
  if (small) c.append(el('small', null, small));
  c.classList.remove('show', 'bad');
  void c.offsetWidth;                       // restart the animation
  c.classList.add('show');
  c.classList.toggle('bad', !!bad);
}

function hudFrame(dt) {
  const h = game.hud();
  if (!h || !active.includes('scr-hud')) return;
  const m = h.mode;
  // objective
  if (H.last.modeIcon !== m.icon) { H.last.modeIcon = m.icon; setIcon(DOM['hud-mode-ico'], m.icon); }
  setText('hud-objective', m.objective);
  setText('hud-timer', formatTime(m.timer));
  setClass('hud-timer', 'urgent', m.urgent && h.state === 'playing');
  const prog = m.alert && m.alert.progress != null ? m.alert.progress : m.progress;
  setHidden('hud-progress', prog == null);
  if (prog != null) setStyle('hud-progress-fill', 'width', `${Math.round(clamp(prog, 0, 1) * 100)}%`);
  // act boss health bar (finale.js)
  const bb = m.boss;
  setHidden('boss-bar', !bb);
  if (bb) {
    setText('bb-name', bb.name);
    setText('bb-phase', bb.phase);
    const w = `${(clamp(bb.hp, 0, 1) * 100).toFixed(1)}%`;
    setStyle('bb-fill', 'width', w); setStyle('bb-lag', 'width', w);
  }
  const score = m.score;
  if (H.last.score !== score) {
    H.last.score = score;
    const box = DOM['hud-score'];
    box.replaceChildren();
    if (score) {
      const [a, b] = score.split(' : ');
      box.append(el('span', 'team-onyx', `${TEAMS.onyx.name} ${a}`), el('span', null, '·'), el('span', 'team-viper', `${b} ${TEAMS.viper.name}`));
    }
  }
  // alert / hints
  const needClick = h.state === 'playing' && input.device === 'mouse' && !input.pointerLocked && !input.allowUnlockedLook;
  if (needClick && !m.alert) {
    setHidden('hud-hint', false); setClass('hud-hint', 'alert', false);
    setText('hud-hint', 'Click to take control');
  } else if (m.alert) {
    setHidden('hud-hint', false); setClass('hud-hint', 'alert', true);
    setText('hud-hint', m.alert.progress != null ? `${m.alert.text} ${Math.round(m.alert.progress * 100)}%` : m.alert.text);
  } else if (H.hints.length && h.state === 'playing') {
    H.hintT += dt;
    setHidden('hud-hint', false); setClass('hud-hint', 'alert', false);
    setText('hud-hint', H.hints[0]);
    if (H.hintT > 4.5) { H.hints.shift(); H.hintT = 0; }
  } else setHidden('hud-hint', true);
  // health
  const hp = Math.max(0, h.health), ratio = clamp(hp / h.maxHealth, 0, 1);
  setStyle('hp-fill', 'width', `${(ratio * 100).toFixed(1)}%`);
  setStyle('hp-lag', 'width', `${(ratio * 100).toFixed(1)}%`);
  setText('hp-num', String(Math.ceil(hp)));
  setClass('health', 'low', h.lowHp);
  setClass('lowhp', 'on', h.lowHp);
  H.vignette = Math.max(0, H.vignette - dt * 1.4);
  setStyle('damage-vignette', 'opacity', H.vignette.toFixed(2));
  // weapon
  setText('wpn-name', h.weaponName);
  setText('ammo-mag', String(h.ammo));
  setText('ammo-res', String(h.reserve));
  setClass('ammo', 'low', h.ammo <= Math.max(1, Math.floor(h.mag * 0.25)));
  setText('nade-count', String(h.grenades));
  if (h.nadeType) setText('nade-type', THROWABLES[h.nadeType].short);
  // throwable radial (hold the grenade button)
  const rad = h.radial;
  setHidden('nade-radial', !(rad && rad.open));
  if (rad && rad.open) {
    for (const o of DOM['nade-radial'].children) {
      const t = o.dataset.type, n = (h.nades && h.nades[t]) || 0;
      o.classList.toggle('on', rad.pick === t);
      o.classList.toggle('empty', !n);
      o.lastElementChild.textContent = String(n);
    }
  }
  // flashbang white-out
  setStyle('flash-white', 'opacity', clamp(h.flash || 0, 0, 1).toFixed(2));
  if (h.weaponId) setText('fire-mode', FIRE_MODE(WEAPONS[h.weaponId]));
  setHidden('reload-bar', !h.reloading);
  if (h.reloading) setStyle('reload-fill', 'width', `${Math.round(h.reloadProgress * 100)}%`);
  // crosshair + scope
  setStyle('crosshair', '--s', `${Math.round(clamp(h.crosshairGap, 4, 90))}px`);
  setClass('crosshair', 'enemy', h.crosshairEnemy);
  setClass('crosshair', 'hidden', h.crosshairHidden || h.state === 'ended');
  setHidden('scope', !h.scoped);
  // interact prompt
  const it = h.interact;
  setHidden('interact', !it);
  if (it) {
    setText('interact-label', it.label);
    setStyle('interact-ring', '--p', String(Math.round(it.progress * 100)));
    setHidden('interact-key', input.isTouch && input.device !== 'gamepad');      // touch: the hand button does it
    setText('interact-key', input.device === 'gamepad' ? 'A' : 'E');
  }
  waypoints(m.markers || []);
  threats();
  H.mmT -= dt;
  if (H.mmT <= 0) { H.mmT = 1 / 12; radar(); }
  if (save.data.settings.showFps) {
    H.fpsT -= dt;
    if (H.fpsT <= 0) { H.fpsT = 0.5; setText('fps', `${Math.round(engine.stats.fps)} FPS · ${QUALITY[engine.quality].label} · ${engine.stats.calls} calls`); }
  }
}

// ---- waypoints (objective markers projected onto the screen, clamped to the edges)
const _wpv = new THREE.Vector3(), _wps = { x: 0, y: 0, z: 0 };
function waypoints(markers) {
  const root = DOM.waypoints;
  while (H.wp.length < markers.length) {
    const w = el('div', 'wp');
    w.innerHTML = '<svg class="ico fill"><use href="#i-target"/></svg>';
    const label = el('span', 'wp-label'), dist = el('span', 'wp-dist');
    w.append(label, dist);
    root.append(w);
    H.wp.push({ el: w, label, dist, icon: '' });
  }
  const pl = game.session && game.session.player;
  const W = engine.width, Hh = engine.height, mx = 34, my = 46;
  H.wp.forEach((w, i) => {
    const m = markers[i];
    if (!m || !pl) { if (!w.el.hidden) w.el.hidden = true; return; }
    w.el.hidden = false;
    _wpv.set(m.pos.x, (m.pos.y || 0) + 1.7, m.pos.z);
    engine.worldToScreen(_wpv, _wps);
    let x = _wps.x, y = _wps.y;
    const behind = _wps.z > 1;
    let edge = false;
    if (behind || x < mx || x > W - mx || y < my || y > Hh - my) {
      // direction from the screen centre; behind the camera the projection is mirrored
      let dx = x - W / 2, dy = y - Hh / 2;
      if (behind) { dx = -dx; dy = -dy; if (Math.abs(dy) < 1 && Math.abs(dx) < 1) dy = 1; }
      const k = Math.min((W / 2 - mx) / Math.max(1e-3, Math.abs(dx)), (Hh / 2 - my) / Math.max(1e-3, Math.abs(dy)));
      x = W / 2 + dx * k; y = Hh / 2 + dy * k;
      edge = true;
    }
    w.el.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px) translate(-50%,-100%)`;
    if (w.icon !== m.icon) { w.icon = m.icon; setIcon(w.el.querySelector('svg'), m.icon); }
    if (w.label.textContent !== m.label) w.label.textContent = m.label;
    const d = `${Math.round(Math.hypot(m.pos.x - pl.pos.x, m.pos.z - pl.pos.z))} m`;
    if (w.dist.textContent !== d) w.dist.textContent = d;
    w.el.className = `wp ${m.team || ''}${m.urgent ? ' urgent' : ''}${edge ? ' edge' : ''}`;
  });
}

// ---- enemy telegraphs on screen: sniper lock arcs, grenades / cooking throwers / barking rushers, overwatch marks
const _tv = new THREE.Vector3(), _ts = { x: 0, y: 0, z: 0 };
function threats() {
  const s = game.session, pl = s && s.player;
  if (!pl) return;
  // yellow arcs toward laser snipers that have locked on (before the shot lands)
  const arcs = DOM['threat-dirs'].children;
  for (let i = 0; i < arcs.length; i++) {
    const a = aiSystem.locks[i];
    if (!a || !pl.alive) { if (!arcs[i].hidden) arcs[i].hidden = true; continue; }
    arcs[i].hidden = false;
    const ang = angleWrap(pl.yaw - Math.atan2(a.pos.x - pl.pos.x, a.pos.z - pl.pos.z));
    arcs[i].style.transform = `rotate(${(ang * 180 / Math.PI).toFixed(1)}deg)`;
  }
  // icons
  const items = H.tItems || (H.tItems = []);
  items.length = 0;
  for (const g of grenades.active) {
    if (g.hostile && Math.hypot(g.pos.x - pl.pos.x, g.pos.z - pl.pos.z) < 18) items.push(['nade', g.pos, 0.2, 'i-grenade']);
  }
  for (const a of aiSystem.agents) {
    if (!a.alive || a.team === 'onyx') continue;
    if (a._cook && Math.hypot(a.pos.x - pl.pos.x, a.pos.z - pl.pos.z) < 32) items.push(['cook', a.pos, 2.2, 'i-grenade']);
    else if (a.rushPhase === 'bark') items.push(['bark', a.pos, 2.2, 'i-run']);
  }
  const root = DOM['threat-icons'], pool = H.tPool || (H.tPool = []);
  while (pool.length < Math.min(6, items.length)) {
    const e = el('div', 'ti');
    e.innerHTML = '<svg class="ico fill"><use href="#i-grenade"/></svg>';
    const d = el('span');
    e.append(d);
    root.append(e);
    pool.push({ el: e, d, icon: 'i-grenade', cls: '' });
  }
  const W = engine.width, Hh = engine.height, mx = 30, my = 40;
  pool.forEach((p, i) => {
    const it = items[i];
    if (!it) { if (!p.el.hidden) p.el.hidden = true; return; }
    p.el.hidden = false;
    const [cls, pos, up, icon] = it;
    _tv.set(pos.x, (pos.y || 0) + up, pos.z);
    engine.worldToScreen(_tv, _ts);
    let x = _ts.x, y = _ts.y;
    const behind = _ts.z > 1;
    if (behind || x < mx || x > W - mx || y < my || y > Hh - my) {
      let dx = x - W / 2, dy = y - Hh / 2;
      if (behind) { dx = -dx; dy = -dy; if (Math.abs(dy) < 1 && Math.abs(dx) < 1) dy = 1; }
      const k = Math.min((W / 2 - mx) / Math.max(1e-3, Math.abs(dx)), (Hh / 2 - my) / Math.max(1e-3, Math.abs(dy)));
      x = W / 2 + dx * k; y = Hh / 2 + dy * k;
    }
    p.el.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px) translate(-50%,-100%)`;
    if (p.cls !== cls) { p.cls = cls; p.el.className = `ti ${cls}`; }
    if (p.icon !== icon) { p.icon = icon; setIcon(p.el.querySelector('svg'), icon); }
    const d = cls === 'nade' ? `${Math.round(Math.hypot(pos.x - pl.pos.x, pos.z - pl.pos.z))} m` : '';
    if (p.d.textContent !== d) p.d.textContent = d;
  });
  // overwatch: every hostile on screen gets a mark above the head
  const marks = H.owPool || (H.owPool = []);
  let n = 0;
  if (aiSystem.overwatchT > 0) {
    for (const a of aiSystem.agents) {
      if (!a.alive || a.team === 'onyx' || n >= 10) continue;
      _tv.set(a.pos.x, a.height + 0.45, a.pos.z);
      engine.worldToScreen(_tv, _ts);
      if (_ts.z > 1 || _ts.x < 0 || _ts.x > W || _ts.y < 0 || _ts.y > Hh) continue;
      if (!marks[n]) { const e = el('i', 'ow-mark'); root.append(e); marks[n] = e; }
      marks[n].hidden = false;
      marks[n].style.transform = `translate(${Math.round(_ts.x)}px,${Math.round(_ts.y)}px) rotate(45deg)`;
      n++;
    }
  }
  for (let i = n; i < marks.length; i++) if (!marks[i].hidden) marks[i].hidden = true;
}

// ---- radar: player-up, 40 m radius; walls, objectives, allies, hostiles that shoot or have spotted you
const RADAR_M = 40;
function radar() {
  const cv = DOM.minimap, s = game.session;
  if (!cv || !s) return;
  const ctx = H.mm || (H.mm = cv.getContext('2d'));
  if (!ctx) return;
  const S = cv.width, c = S / 2, k = (S / 2 - 6) / RADAR_M;
  const pl = s.player, yaw = pl.yaw, sn = Math.sin(yaw), cs = Math.cos(yaw);
  const map = (x, z) => { const dx = x - pl.pos.x, dz = z - pl.pos.z; return [c + (-dx * cs + dz * sn) * k, c - (dx * sn + dz * cs) * k]; };
  ctx.clearRect(0, 0, S, S);
  ctx.save();
  ctx.beginPath(); ctx.arc(c, c, c - 2, 0, Math.PI * 2); ctx.clip();
  ctx.fillStyle = 'rgba(150,160,175,0.5)';
  for (const col of world.colliders) {
    if (!col.enabled || col.maxY < 0.6 || col.minY > 2) continue;
    if (Math.max(Math.abs(col.minX - pl.pos.x), Math.abs(col.maxX - pl.pos.x)) > RADAR_M * 1.6 && Math.max(Math.abs(col.minZ - pl.pos.z), Math.abs(col.maxZ - pl.pos.z)) > RADAR_M * 1.6) continue;
    const a = map(col.minX, col.minZ), b = map(col.maxX, col.minZ), d = map(col.maxX, col.maxZ), e = map(col.minX, col.maxZ);
    ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.lineTo(d[0], d[1]); ctx.lineTo(e[0], e[1]); ctx.closePath(); ctx.fill();
  }
  const dot = (x, z, color, r) => {
    let [px, py] = map(x, z);
    const dx = px - c, dy = py - c, L = Math.hypot(dx, dy), lim = c - 7;
    if (L > lim) { px = c + dx / L * lim; py = c + dy / L * lim; }
    ctx.fillStyle = color; ctx.beginPath(); ctx.arc(px, py, r, 0, Math.PI * 2); ctx.fill();
  };
  for (const m of s.mode.markers || []) {
    let [px, py] = map(m.pos.x, m.pos.z);
    const dx = px - c, dy = py - c, L = Math.hypot(dx, dy), lim = c - 8;
    if (L > lim) { px = c + dx / L * lim; py = c + dy / L * lim; }
    ctx.fillStyle = m.team === 'onyx' ? '#5aaee4' : m.team === 'viper' ? '#ff6a5a' : '#f6d47e';
    ctx.beginPath(); ctx.moveTo(px, py - 6); ctx.lineTo(px + 5, py); ctx.lineTo(px, py + 6); ctx.lineTo(px - 5, py); ctx.closePath(); ctx.fill();
  }
  for (const a of aiSystem.agents) {
    if (!a.alive) continue;
    if (a.team === 'onyx') dot(a.pos.x, a.pos.z, '#5aaee4', 3.2);
    else if (a.firedT < 2 || (a.targetVisible && a.target === pl) || aiSystem.overwatchT > 0) dot(a.pos.x, a.pos.z, '#e2483d', 3.4);
  }
  ctx.restore();
  // the player: an arrow pointing up
  ctx.fillStyle = '#f6d47e';
  ctx.beginPath(); ctx.moveTo(c, c - 7); ctx.lineTo(c + 5, c + 5); ctx.lineTo(c, c + 2); ctx.lineTo(c - 5, c + 5); ctx.closePath(); ctx.fill();
}

// ---- event driven HUD pieces
function onDamaged(e) {
  if (!game.session) return;
  H.vignette = Math.min(0.85, H.vignette + 0.15 + e.amount / 40);
  const ang = game.session.player.damageAngle();
  if (ang === null) return;
  const root = $('dmg-dirs');
  const d = el('i', 'dmg-dir');
  d.style.transform = `rotate(${(ang * 180 / Math.PI).toFixed(1)}deg)`;
  root.append(d);
  while (root.children.length > 4) root.firstElementChild.remove();
  setTimeout(() => d.remove(), 1150);
}
function onHit(e) {
  const hm = $('hitmarker');
  hm.className = 'hitmarker';
  void hm.offsetWidth;
  hm.className = `hitmarker show${e.headshot ? ' head' : ''}${e.kill ? ' kill' : ''}${e.armor && !e.kill ? ' armor' : ''}`;
  audio.ui(e.kill ? 'kill' : e.headshot ? 'headshot' : 'hit');
}
function onKilled(e) {
  const s = game.session;
  if (!s || e.victim.kind !== 'soldier') return;
  const pl = s.player;
  const name = (a) => (!a ? 'UNKNOWN' : a === pl ? 'YOU' : String(a.name || a.team).toUpperCase());
  const row = tpl('tpl-killfeed');
  const k = row.querySelector('.kf-killer'), v = row.querySelector('.kf-victim');
  k.textContent = e.killer && e.killer.kind === 'object' ? 'EXPLOSION' : name(e.killer);
  k.className = `kf-killer ${e.killer ? e.killer.team : ''}`;
  v.textContent = name(e.victim);
  v.className = `kf-victim ${e.victim.team}`;
  const wsvg = row.querySelector('.kf-wpn');
  const w = e.weapon && WEAPONS[e.weapon];
  if (w) setIcon(wsvg, CLASSES[w.cls].icon);
  else { wsvg.setAttribute('viewBox', '0 0 24 24'); setIcon(wsvg, e.weapon === 'grenade' ? 'i-grenade' : 'i-target'); }
  row.querySelector('.kf-hs').hidden = !e.headshot;
  if (e.killer === pl || e.victim === pl) row.classList.add('mine');
  const feed = $('killfeed');
  feed.prepend(row);
  while (feed.children.length > 5) feed.lastElementChild.remove();
  setTimeout(() => { row.classList.add('out'); setTimeout(() => row.remove(), 420); }, 5200);
}
function onReward(e) {
  const root = $('reward-pop');
  const r = el('div', `rp${e.kind === 'head' ? ' head' : ''}`, e.text + ' ');
  if (e.coins) r.append(el('b', null, `+${e.coins}`));
  if (e.xp) r.append(el('span', 'xp', `+${e.xp} XP`));
  root.append(r);
  while (root.children.length > 4) root.firstElementChild.remove();
  setTimeout(() => r.remove(), 1350);
}

function onCallout(e) {
  const c = $('callout');
  c.replaceChildren(document.createTextNode(e.text));
  if (e.sub) c.append(el('small', null, e.sub));
  c.className = 'callout';
  void c.offsetWidth;
  c.className = `callout show ${e.kind || ''}`;
  audio.ui(e.kind === 'sweep' ? 'star' : 'confirm');
}

// ================================================================== pause + result
function showPause() {
  if (!game.session) return;
  input.exitLock();
  input.showTouch(false);
  const h = game.hud();
  $('pause-obj').textContent = h ? `${h.mode.objective} · ${formatTime(h.mode.timer)} left` : '';
  $('controls-help').hidden = input.isTouch;
  setScreens(['scr-hud', 'scr-pause']);
}
function resume() {
  if (!game.resume()) return;
  setScreens(['scr-hud']);
  input.showTouch(true);
  if (input.device === 'mouse') input.requestLock();
}
function showResult(sum) {
  input.exitLock();
  input.showTouch(false);
  const def = sum.def;
  const holdout = def.mode === 'holdout';
  const kicker = def.kind === 'campaign' ? `Operation ${pad2(def.n)} · ${def.name}` : def.kind === 'challenge' ? `Daily Challenge · ${def.name} · ${CHALLENGE_MODS[def.modifier].label}`
    : `${holdout ? 'Hold Out' : 'Quick Play'} · ${MAPS[def.map].name} · ${cap(def.difficulty)}`;
  $('res-kicker').textContent = `${kicker} · ${sum.reason}`;
  $('res-title').textContent = holdout ? `${sum.waves} Wave${sum.waves === 1 ? '' : 's'} Held` : sum.won ? 'Mission Complete' : 'Mission Failed';
  $('res-panel').classList.toggle('fail', !sum.won && !(holdout && sum.waves));
  $$('#res-stars .rstar').forEach((r, i) => {
    r.classList.remove('on');
    r.querySelector('.rstar-label').textContent = sum.goals[i];
    if ((sum.won || holdout) && sum.got[i]) setTimeout(() => { r.classList.add('on'); audio.ui('star'); }, 450 + i * 380);
  });
  const note = [];
  if (holdout && sum.best) {
    note.push(sum.best.newBest ? `New best on ${MAPS[def.map].name}` : `Best: wave ${Math.max(sum.best.wave, sum.waves)}`);
    if (sum.best.newScore) note.push('New high score');
  }
  if (def.kind === 'challenge' && sum.won) note.push(sum.coinParts.some((p) => p.label === 'Daily challenge') ? 'Daily challenge complete' : 'Daily challenge already paid today');
  if (sum.boss && sum.bossDown) note.push(`${sum.boss} eliminated`);
  if (sum.extracted) note.push('Extracted');
  if (sum.intel) note.push('Intel recovered');
  for (const a of sum.achievements || []) note.push(`Achievement: ${a}`);
  $('res-note').hidden = !note.length;
  $('res-note').textContent = note.join(' · ');
  const st = $('res-stats');
  st.replaceChildren();
  for (const [v, l] of [holdout ? [sum.waves, 'Waves'] : [formatTime(sum.time), 'Time'], [sum.stats.kills, 'Elims'], [sum.stats.headshots, 'Headshots'], [`${Math.round(sum.stats.accuracy * 100)}%`, 'Accuracy']]) {
    const c = tpl('tpl-stat');
    c.querySelector('b').textContent = String(v);
    c.querySelector('span').textContent = l;
    st.append(c);
  }
  // coins count up
  const coinsEl = $('res-coins');
  const t0 = performance.now();
  const tick = () => {
    const f = Math.min(1, (performance.now() - t0) / 900);
    coinsEl.textContent = `+${formatNumber(sum.coins * f)}`;
    if (f < 1) requestAnimationFrame(tick);
  };
  tick();
  const bonus = [];
  if (sum.newStars) bonus.push(`${sum.newStars} new star${sum.newStars > 1 ? 's' : ''}`);
  bonus.push(`+${sum.xp} XP`);
  if (sum.rankUp) bonus.push(`Rank up: ${sum.rank.name}`);
  for (const u of sum.unlocks || []) bonus.push(`Unlocked: ${u.name}`);
  $('res-bonus').textContent = bonus.join(' · ');
  $('res-next').hidden = !sum.next;
  $('res-retry').hidden = false;
  $('res-retry').classList.toggle('btn-gold', !sum.won);      // a failed op offers a retry, never the next op
  // campaign progress + next unlock + auto-continue
  const chain = $('res-chain');
  stopChain();
  if (def.kind === 'campaign') {
    const cleared = campaignCleared(save.data.levels);
    chain.hidden = false;
    $('chain-count').textContent = `${cleared} / ${CAMPAIGN.length}`;
    $('chain-fill').style.width = `${Math.round((cleared / CAMPAIGN.length) * 100)}%`;
    const nu = nextUnlock(cleared);
    $('chain-unlock').textContent = nu ? `Next unlock: ${nu.name} · clear Operation ${pad2(nu.n)} (${Math.max(0, nu.n - cleared)} to go)` : 'Every weapon and operator unlocked';
    if (sum.won && sum.next) startChain(sum.next);
  } else chain.hidden = true;
  setScreens(['scr-hud', 'scr-result']);
  if (sum.rankUp) setTimeout(() => toast(`Promoted to ${sum.rank.name}`), 1400);
  for (const u of sum.unlocks || []) setTimeout(() => toast(`New in the Armory: ${u.name}`), 2000);
  const focus = sum.next ? $('res-next') : $('res-retry');
  setTimeout(() => focus.focus({ preventScroll: true }), 300);
}

// ================================================================== armory
const armory = { tab: 'primary', sel: {}, skinTarget: null };
function itemsFor(tab) { return shop.items(tab, armory.skinTarget); }
function renderShop() {
  $('shop-coins').textContent = formatNumber(save.data.coins);
  $$('#shop-tabs .tab').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === armory.tab)));
  const list = $('shop-list');
  list.replaceChildren();
  if (!armory.skinTarget || !shop.owned(armory.skinTarget)) armory.skinTarget = save.data.equipped.primary;
  const items = itemsFor(armory.tab);
  if (!armory.sel[armory.tab] || !items.some((i) => i.id === armory.sel[armory.tab])) {
    const eq = items.find((i) => i.equipped) || items[0];
    armory.sel[armory.tab] = eq && eq.id;
  }
  for (const it of items) {
    const row = tpl('tpl-shopitem');
    const svg = row.querySelector('svg');
    if (it.cat === 'skins') {
      const sw = el('span', 'swatch');
      sw.style.background = it.swatch;
      svg.replaceWith(sw);
    } else if (it.cat === 'operator') {
      svg.setAttribute('viewBox', '0 0 24 24');
      setIcon(svg, 'i-user');
    } else setIcon(svg, it.icon);
    row.querySelector('.si-label').textContent = it.name;
    row.querySelector('.si-sub').textContent = it.cat === 'skins' ? (it.mastery ? `Mastery · ${WEAPONS[armory.skinTarget].name}` : 'Weapon camo') : it.cat === 'operator' ? (it.desc || 'Operator') : it.classLabel;
    const tag = row.querySelector('.si-tag');
    if (it.equipped && it.cat !== 'skins') { tag.textContent = 'Equipped'; row.classList.add('equipped'); }
    else if (it.owned) { tag.textContent = 'Owned'; row.classList.add('owned'); }
    else if (it.locked) { tag.textContent = it.lockText; row.classList.add('locked'); }
    else { tag.innerHTML = '<svg class="ico fill coin"><use href="#i-coin"/></svg>'; tag.append(document.createTextNode(formatNumber(it.price))); }
    row.setAttribute('aria-selected', String(it.id === armory.sel[armory.tab]));
    row.addEventListener('click', () => {
      armory.sel[armory.tab] = it.id;
      if ((it.cat === 'primary' || it.cat === 'secondary') && it.owned) armory.skinTarget = it.id;   // camos go on guns you own
      renderShop();
    });
    list.append(row);
  }
  renderShopDetail(items.find((i) => i.id === armory.sel[armory.tab]));
}
function statBar(root, name, value, preview, text) {
  const e = tpl('tpl-statbar');
  e.querySelector('.stat-name').textContent = name;
  e.querySelector('.stat-track i').style.width = `${clamp(value, 0, 100).toFixed(0)}%`;
  e.querySelector('.stat-track b').style.width = `${clamp(preview, 0, 100).toFixed(0)}%`;
  e.querySelector('.stat-val').textContent = text;
  root.append(e);
  return e;
}
function renderShopDetail(it) {
  const stats = $('shop-stats'), ups = $('shop-upgrades'), buy = $('shop-buy');
  stats.replaceChildren(); ups.replaceChildren();
  if (!it) return;
  const label = $('shop-buy-label'), ico = $('shop-buy-ico');
  $('shop-name').textContent = it.name;
  showcase.preview = it.cat === 'operator' ? { op: it.id } : it.cat === 'skins' ? { weapon: armory.skinTarget, skin: it.id } : { weapon: it.id };
  showcase.refresh();
  if (it.cat === 'primary' || it.cat === 'secondary') {
    const w = WEAPONS[it.id], s = shop.stats(it.id), r = s.ratings, e = s.effective;
    $('shop-class').textContent = `${CLASSES[w.cls].label} · Tier ${w.tier}`;
    const bars = [
      ['Damage', 'damage', `${Math.round(e.dmg)}${w.pellets > 1 ? ` x${w.pellets}` : ''}`],
      ['Fire rate', 'fireRate', `${w.rpm}`],
      ['Accuracy', 'accuracy', `${Math.round(r.accuracy)}`],
      ['Range', 'range', `${w.range[0]} m`],
      ['Mobility', 'mobility', `${Math.round(r.mobility)}`],
      ['Magazine', 'magazine', `${e.mag}`],
    ];
    const rows = bars.map(([n, k, t]) => [k, statBar(stats, n, r[k], r[k], t)]);
    if (it.owned) {
      for (const [k, u] of Object.entries(UPGRADES)) {
        const row = tpl('tpl-upgrade');
        row.querySelector('.upg-name').textContent = u.label;
        const lv = shop.level(it.id, k);
        row.querySelectorAll('.pips i').forEach((p, i) => p.classList.toggle('on', i < lv));
        const cost = shop.upgradeCost(it.id, k);
        const btn = row.querySelector('.btn');
        btn.querySelector('span').textContent = cost === null ? 'MAX' : formatNumber(cost);
        btn.disabled = cost === null;
        // hovering an upgrade previews its effect on the bars (gold)
        const nx = s.next[k];
        const show = (on) => { for (const [key, bar] of rows) bar.querySelector('.stat-track b').style.width = `${clamp(on && nx ? nx[key] : r[key], 0, 100).toFixed(0)}%`; };
        btn.addEventListener('pointerenter', () => show(true));
        btn.addEventListener('pointerleave', () => show(false));
        btn.addEventListener('focus', () => show(true));
        btn.addEventListener('blur', () => show(false));
        btn.addEventListener('click', () => {
          const res = shop.upgrade(it.id, k);
          if (res.ok) { audio.ui('buy'); toast(`${w.name}: ${u.label} level ${res.level}`); renderShop(); }
          else { audio.ui('deny'); toast(res.reason === 'coins' ? 'Not enough coins' : 'Fully upgraded'); }
        });
        ups.append(row);
      }
    }
  } else if (it.cat === 'skins') {
    const target = WEAPONS[armory.skinTarget] || WEAPONS[save.data.equipped.primary];
    $('shop-class').textContent = `Camo · applies to ${target.name}`;
    if (it.mastery) {
      const m = it.mastery;
      statBar(stats, 'Kills', (m.have.k / m.k) * 100, 0, `${Math.min(m.have.k, m.k)} / ${m.k}`);
      if (m.h) statBar(stats, 'Headshots', (m.have.h / m.h) * 100, 0, `${Math.min(m.have.h, m.h)} / ${m.h}`);
      ups.append(el('div', 'set-note', `Mastery camo for the ${target.name} only. Earn it with kills using this gun, then buy it once with coins. Visual only.`));
    }
    const note = el('div', 'set-note', 'Pick a weapon in the Primary or Sidearm tab first to choose which gun wears this camo.');
    ups.append(note);
  } else {
    const op = OPERATORS[it.id];
    $('shop-class').textContent = 'Operator';
    ups.append(el('div', 'set-note', op.desc));
  }
  // main button
  buy.disabled = false;
  ico.hidden = true;
  const equippedSkin = it.cat === 'skins' && ((save.data.equipped.skins || {})[armory.skinTarget] || 'factory') === it.id;
  if (!it.owned && it.locked) { label.textContent = it.lockText; buy.disabled = true; setIcon(ico, 'i-lock'); ico.hidden = false; }
  else if (!it.owned) { label.textContent = `Buy · ${formatNumber(it.price)}`; setIcon(ico, 'i-coin'); ico.hidden = false; }
  else if ((it.cat !== 'skins' && it.equipped) || equippedSkin) { label.textContent = 'Equipped'; buy.disabled = true; }
  else label.textContent = it.cat === 'skins' ? `Apply to ${WEAPONS[armory.skinTarget].name}` : 'Equip';
  buy.onclick = () => {
    if (!it.owned) {
      const r = shop.buy(it.id, armory.skinTarget);
      if (!r.ok) { audio.ui('deny'); toast(r.reason === 'coins' ? 'Not enough coins' : r.reason === 'locked' ? it.lockText : 'Unavailable'); return; }
      audio.ui('buy');
      toast(`Purchased: ${it.name}`);
    }
    const slot = it.cat === 'skins' ? 'skin' : it.cat;
    shop.equip(slot, it.id, armory.skinTarget);
    showcase.key = '';
    renderShop();
  };
}

// ================================================================== missions + daily
let missionsTimer = 0;
function renderMissions() {
  const ds = meta.dailyStatus();
  const row = $('daily-row');
  row.replaceChildren();
  DAILY_REWARDS.forEach((v, i) => {
    const c = tpl('tpl-daycell');
    c.querySelector('.day-n').textContent = `Day ${i + 1}`;
    c.querySelector('b').textContent = formatNumber(v);
    const doneUpTo = ds.claimedToday ? ds.nextDay : ds.nextDay - 1;
    if (i < doneUpTo) c.classList.add('done');
    if (i === ds.nextDay - 1 && ds.canClaim) c.classList.add('today');
    row.append(c);
  });
  const claim = $('daily-claim');
  claim.disabled = !ds.canClaim;
  claim.textContent = ds.canClaim ? `Claim ${formatNumber(ds.reward)}` : 'Claimed';
  claim.onclick = () => {
    const r = meta.claimDaily();
    if (r.ok) { audio.ui('coin'); toast(`Supply drop: +${r.coins} coins`); renderMissions(); renderMenu(); }
  };
  const list = $('mission-list');
  list.replaceChildren();
  meta.missions().forEach((m) => {
    const e = tpl('tpl-mission');
    e.querySelector('.mi-text').textContent = m.text;
    e.querySelector('.mi-bar i').style.width = `${Math.round(Math.min(1, m.progress / m.target) * 100)}%`;
    e.querySelector('.mi-count').textContent = `${Math.min(m.progress, m.target)} / ${m.target}`;
    e.querySelector('.mi-reward').textContent = `${m.reward} coins`;
    const b = e.querySelector('.btn');
    b.hidden = !m.done || m.claimed;
    if (m.claimed) e.classList.add('claimed');
    b.addEventListener('click', () => {
      const r = meta.claimMission(m.index);
      if (r.ok) { audio.ui('coin'); toast(`Order complete: +${r.coins} coins`); renderMissions(); }
    });
    list.append(e);
  });
  renderChallenge();
  const tickTimes = () => {
    const ms = msUntilMidnight();
    $('missions-reset').textContent = `New orders in ${hhmmss(ms)}`;
    const d = meta.dailyStatus();
    $('daily-note').textContent = d.canClaim ? (d.streak ? `Streak: ${d.streak} day${d.streak > 1 ? 's' : ''}. Claim today to keep it.` : 'Come back every day - the drop grows for 7 days.')
      : `Streak: ${d.streak} day${d.streak > 1 ? 's' : ''}. Next drop in ${hhmmss(ms)}.`;
  };
  tickTimes();
  clearInterval(missionsTimer);
  missionsTimer = setInterval(tickTimes, 1000);
}

function renderChallenge() {
  const cleared = campaignCleared(save.data.levels), cs = meta.challengeStatus();
  const def = dailyChallengeDef(cs.day, cleared), mod = CHALLENGE_MODS[def.modifier];
  const open = cleared >= 1;
  $('dc-name').textContent = `Op ${pad2(def.n)} · ${def.name}`;
  $('dc-mod').textContent = `${mod.label} · ${cap(def.difficulty)}`;
  $('dc-note').textContent = !open ? 'Clear Operation 01 to unlock daily challenges.' : cs.done ? 'Complete. A new challenge arrives at midnight.' : `${mod.desc} Reward: ${formatNumber(def.reward)} coins.`;
  const go = $('dc-go');
  go.disabled = !open;
  go.textContent = cs.done ? 'Replay' : 'Deploy';
  go.onclick = () => { if (open) startOperation(def.id); };
}

// ================================================================== settings
function rangeFill(inp) { inp.style.setProperty('--v', `${((inp.value - inp.min) / (inp.max - inp.min)) * 100}%`); }
function renderSettings() {
  const s = save.data.settings;
  const setR = (id, v, fmt) => { const i = $(id); i.value = v; rangeFill(i); $(id + '-out').textContent = fmt(v); };
  setR('set-sens', s.sens, (v) => Number(v).toFixed(2));
  setR('set-sfx', s.sfx, (v) => Math.round(v * 100));
  setR('set-music', s.music, (v) => Math.round(v * 100));
  setR('set-shakeamt', s.shakeAmt ?? 1, (v) => Math.round(v * 100));
  $('set-invert').checked = !!s.invertY;
  $('set-autofire').checked = !!s.autoFire;
  $('set-aimassist').checked = s.aimAssist !== false;
  $('set-shake').checked = s.shake !== false;
  $('set-fps').checked = !!s.showFps;
  $('row-autofire').hidden = !(input.isTouch || IS_TOUCH);
  seg($('set-quality'), QUALITY_CHOICES.map(cap), QUALITY_CHOICES.indexOf(engine.qualityChoice), (i) => {
    save.setting('quality', QUALITY_CHOICES[i]);
    setQuality(QUALITY_CHOICES[i]);
    renderSettings();
  });
  qualityNote();
  const fsOk = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
  $('set-fullscreen').disabled = !fsOk;
  $('set-storage-note').textContent = save.persistent ? 'Progress is saved in this browser.' : 'This page cannot store data - progress lasts until the tab is closed.';
}
function qualityNote() {
  const n = $('set-quality-note');
  if (!n) return;
  const q = QUALITY[engine.quality];
  n.textContent = engine.qualityChoice === 'auto'
    ? `Auto: currently ${q.label} (${Math.round(engine.stats.fps)} fps)${engine.stats.capped30 ? ' - your device limits the frame rate to 30' : ''}`
    : `${q.label}${engine.quality === 'low' || engine.quality === 'lowres' || engine.quality === 'potato' ? ' - no shadows or glow' : ''}`;
}
/** Push saved settings into the engine, input and audio (boot + every change). */
export function applySettings() {
  const s = save.data.settings;
  input.setSensitivity(s.sens);
  input.setInvertY(!!s.invertY);
  audio.setVolumes({ sfx: s.sfx, music: s.music });
  engine.shakeEnabled = s.shake !== false;
  engine.shakeScale = clamp(s.shakeAmt ?? 1, 0, 1);
  DOM.fps && (DOM.fps.hidden = !s.showFps);
  const pl = game.session && game.session.player;
  if (pl) { pl.aimAssistOn = s.aimAssist !== false; pl.autoFire = !!s.autoFire && input.isTouch; }
}
function bindSettings() {
  const bindRange = (id, key, fmt) => {
    const i = $(id);
    i.addEventListener('input', () => { rangeFill(i); $(id + '-out').textContent = fmt(i.value); save.setting(key, Number(i.value)); applySettings(); });
  };
  bindRange('set-sens', 'sens', (v) => Number(v).toFixed(2));
  bindRange('set-sfx', 'sfx', (v) => Math.round(v * 100));
  bindRange('set-music', 'music', (v) => Math.round(v * 100));
  bindRange('set-shakeamt', 'shakeAmt', (v) => Math.round(v * 100));
  $('set-sfx').addEventListener('change', () => audio.ui('click'));
  const bindToggle = (id, key) => $(id).addEventListener('change', (e) => { save.setting(key, e.target.checked); applySettings(); });
  bindToggle('set-invert', 'invertY');
  bindToggle('set-autofire', 'autoFire');
  bindToggle('set-aimassist', 'aimAssist');
  bindToggle('set-shake', 'shake');
  bindToggle('set-fps', 'showFps');
  $('set-fullscreen').addEventListener('click', () => {
    const d = document, root = $('app');
    try {
      if (d.fullscreenElement || d.webkitFullscreenElement) (d.exitFullscreen || d.webkitExitFullscreen).call(d);
      else (root.requestFullscreen || root.webkitRequestFullscreen).call(root).catch(() => toast('Fullscreen is not allowed here'));
    } catch (e) { toast('Fullscreen is not allowed here'); }
  });
  $('set-reset').addEventListener('click', async () => {
    const r = await modal({ title: 'Reset progress?', body: 'Coins, weapons, upgrades, stars and ranks are erased. Your settings stay.',
      buttons: [{ label: 'Cancel' }, { label: 'Reset', danger: true }] });
    if (r !== 1) return;
    save.reset();
    showcase.key = '';
    toast('Progress reset');
    renderSettings();
  });
}

// ================================================================== credits
let creditsDone = false;
function renderCredits() {
  if (creditsDone) return;
  const list = $('credits-list');
  list.replaceChildren();
  const groups = new Map();
  for (const c of assets.credits || []) {
    const g = CREDIT_GROUPS[c.group] || 'Other';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(c);
  }
  for (const [g, items] of groups) {
    const box = el('div', 'cr-group');
    box.append(el('h3', null, g));
    for (const c of items) {
      const r = tpl('tpl-credit');
      r.querySelector('.cr-title').textContent = c.title;
      r.querySelector('.cr-author').textContent = c.author || 'Unknown author';
      r.querySelector('.cr-lic').textContent = c.license;
      r.querySelector('.cr-src').textContent = c.source || '';
      const note = [c.attribution, c.changes ? `Changes: ${c.changes}` : ''].filter(Boolean).join(' ');
      if (note) { const n = r.querySelector('.cr-note'); n.hidden = false; n.textContent = note; }
      box.append(r);
    }
    list.append(box);
  }
  const own = el('div', 'cr-group');
  own.append(el('h3', null, 'Game'));
  const r = tpl('tpl-credit');
  r.querySelector('.cr-title').textContent = 'Code, interface, synthesized sound and music';
  r.querySelector('.cr-author').textContent = 'Made with AI assistance';
  r.querySelector('.cr-lic').textContent = 'See AI_DISCLOSURE.md';
  r.querySelector('.cr-src').textContent = `Task Force Onyx v${VERSION}`;
  own.append(r);
  list.append(own);
  if (!(assets.credits || []).length) list.prepend(el('div', 'set-note', 'Credits file not found (assets/CREDITS.json) - run build.sh.'));
  creditsDone = true;
}

// ================================================================== public API
export const ui = {
  go, back, toMenu, modal, toast, splash, loading, loadingDone, startOperation, showcase, setScreens,
  get screens() { return active.slice(); },

  init() {
    for (const id of ['hud-objective', 'hud-timer', 'hud-progress', 'hud-progress-fill', 'hud-score', 'hud-mode-ico', 'hud-hint', 'hp-fill', 'hp-lag',
      'hp-num', 'health', 'lowhp', 'damage-vignette', 'wpn-name', 'ammo-mag', 'ammo-res', 'ammo', 'boss-bar', 'bb-name', 'bb-phase', 'bb-fill', 'bb-lag', 'nade-count', 'nade-type', 'nade-radial', 'flash-white', 'fire-mode', 'reload-bar',
      'reload-fill', 'crosshair', 'scope', 'interact', 'interact-label', 'interact-ring', 'interact-key', 'fps', 'center-msg', 'minimap', 'waypoints',
      'threat-dirs', 'threat-icons']) {
      DOM[id] = $(id);
    }
    // navigation
    for (const b of $$('[data-nav]')) {
      b.addEventListener('click', () => {
        const to = b.dataset.nav;
        if ((to === 'quickplay' || to === 'holdout') && campaignCleared(save.data.levels) < QUICK_UNLOCK) { audio.ui('deny'); toast(`Clear Operation ${pad2(QUICK_UNLOCK)} to unlock ${to === 'holdout' ? 'Hold Out' : 'Quick Play'}`); return; }
        go(`scr-${to === 'shop' ? 'shop' : to}`);
      });
    }
    for (const b of $$('[data-back]')) b.addEventListener('click', back);
    $('btn-daily').addEventListener('click', () => go('scr-missions'));
    $('qp-go').addEventListener('click', () => {
      const [mapId, variant] = QP_MAPS[qp.map];
      save.setting('lastQuick', `${qp.map}:${qp.mode}:${qp.diff}`);
      startOperation(quickPlayDef(mapId, QP_MODES[qp.mode], DIFFICULTIES[qp.diff], variant));
    });
    $('ho-go').addEventListener('click', () => {
      const [mapId, variant] = QP_MAPS[ho.map];
      startOperation(quickPlayDef(mapId, 'holdout', DIFFICULTIES[ho.diff], variant));
    });
    $('brief-go').addEventListener('click', beginOperation);
    // pause + result
    $('btn-pause').addEventListener('click', () => game.pause());
    $('btn-resume').addEventListener('click', resume);
    $('btn-pause-settings').addEventListener('click', () => setScreens(['scr-settings']));
    $('btn-restart').addEventListener('click', async () => {
      const r = await modal({ title: 'Restart operation?', body: 'Progress in this attempt is lost.', buttons: [{ label: 'Cancel' }, { label: 'Restart', gold: true }] });
      if (r === 1) startOperation(game.session.def);
    });
    $('btn-quit').addEventListener('click', async () => {
      const r = await modal({ title: 'Quit to menu?', body: 'Progress in this attempt is lost.', buttons: [{ label: 'Stay' }, { label: 'Quit', danger: true }] });
      if (r === 1) { game.quit(); toMenu(); }
    });
    $('res-menu').addEventListener('click', () => { stopChain(); game.quit(); toMenu(); });
    $('res-retry').addEventListener('click', () => { stopChain(); startOperation(game.session.def); });
    $('res-next').addEventListener('click', () => { stopChain(); const n = game.session && game.session.summary && game.session.summary.next; if (n) startOperation(n); });
    $('chain-cancel').addEventListener('click', () => { stopChain(); $('res-next').focus({ preventScroll: true }); });
    // armory tabs
    for (const t of $$('#shop-tabs .tab')) t.addEventListener('click', () => { armory.tab = t.dataset.tab; renderShop(); });
    bindSettings();
    // sounds for every button; hover ticks with a mouse
    document.addEventListener('click', (e) => {
      const b = e.target.closest('.btn, .seg-btn, .tab, .op-card, .shop-item, .tbtn');
      if (!b || b.classList.contains('tbtn') || b.closest('.op-card.locked')) return;
      audio.ui('click');
    }, true);
    document.addEventListener('pointerover', (e) => {
      if (e.pointerType !== 'mouse') return;
      const b = e.target.closest('.btn, .op-card, .shop-item, .seg-btn, .tab');
      if (b && !b.contains(e.relatedTarget)) audio.ui('hover');
    });
    // keyboard: Esc closes dialogs and goes back in menus (in play, input.js turns Esc into 'pause')
    window.addEventListener('keydown', (e) => {
      if (e.code !== 'Escape') return;
      if (modalOpen) { closeModal(-1); return; }
      if (chainTimer) { stopChain(); return; }
      if (game.state === 'paused' && active.includes('scr-settings')) { back(); return; }
      if (active.length === 1 && active[0] === 'scr-brief') { pendingStart = null; game.quit(); toMenu(); return; }   // cancel the briefing
      if (active.length === 1 && $(active[0]).querySelector('[data-back]')) back();
    });
    // events
    events.on('player:damaged', onDamaged);
    events.on('hit:confirmed', onHit);
    events.on('actor:killed', onKilled);
    events.on('game:reward', onReward);
    events.on('game:callout', onCallout);
    events.on('hud:message', (e) => centerMsg(e.text, '', e.bad));
    events.on('game:countdown', (e) => centerMsg(String(e.n)));
    events.on('game:go', () => {
      const s = game.session;
      centerMsg('Go', s ? s.mode.objective() : '');
      if (s && s.def.hints && !save.data.flags.tutorialDone) {
        H.hints = HINTS[input.device === 'touch' || input.isTouch ? 'touch' : input.device === 'gamepad' ? 'gamepad' : 'mouse'].slice();
        H.hintT = 0;
        save.data.flags.tutorialDone = true;
        save.commit();
      }
    });
    events.on('game:won', (e) => centerMsg('Mission Complete', e.summary.reason));
    events.on('game:lost', (e) => centerMsg('Mission Failed', e.summary.reason, true));
    events.on('game:end', (e) => showResult(e.summary));
    events.on('game:pause', showPause);
    events.on('player:respawn', () => centerMsg('Respawned'));
    events.on('player:noAmmo', () => toast('Out of ammo - switch weapon'));
    events.on('input:lockLost', () => { if (game.state === 'playing') game.pause(); });
    events.on('input:device', () => { if (game.state === 'playing' || game.state === 'countdown') input.showTouch(true); });
    events.on('quality:changed', (e) => { qualityNote(); audio.setHrtf(['high', 'ultra'].includes(e.name) && !IS_TOUCH); });
    events.on('coins:changed', (e) => { $('coin-count').textContent = formatNumber(e.total); $('shop-coins').textContent = formatNumber(e.total); });
    events.on('mission:progress', (e) => {
      if (!e.done) return;
      const m = meta.missions().find((x) => x.id === e.id);
      if (m) toast(`Order complete: ${m.text}`);
    });
    events.on('save:reset', () => renderMenu());
    events.on('achievement', (e) => { if (game.state !== 'ended') toast(`Achievement: ${e.name} · +${formatNumber(e.coins)} coins`); });
    events.on('player:nadeType', (e) => { if (THROWABLES[e.type]) toast(`${THROWABLES[e.type].label} ready`); });
    // phones: turning to portrait mid-operation pauses it (the rotate overlay covers the screen)
    try {
      matchMedia('(orientation: portrait)').addEventListener('change', (q) => { if (q.matches && document.body.classList.contains('is-touch')) game.pause(); });
    } catch (e) { /* old Safari */ }
    if (CONFIG.publisherLogo) {
      const img = el('img');
      img.alt = 'Publisher';
      img.src = CONFIG.publisherLogo;
      img.onerror = () => img.remove();
      $('menu-publisher').append(img);
    }
    applySettings();
  },

  /** Called once per frame by main.js after game.update / showcase.update. */
  frame(dt) {
    if (game.session && (game.state === 'countdown' || game.state === 'playing' || game.state === 'ended' || game.state === 'paused')) hudFrame(dt);
  },

  menu() { toMenu(); },
  shouldHotDrop, hotDrop,
};
