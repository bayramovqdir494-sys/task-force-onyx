// input.js - one input model for keyboard+mouse, touch and gamepad. Auto-detects the device
// the player is using and keeps body.is-touch and the touch controls in sync.
//
// Per frame: input.update(dt) first (polls gamepad), read move/look/held/pressed, then input.endFrame().
// look.x / look.y are radians to add to yaw / pitch this frame (sensitivity + invert applied;
// aim multipliers are applied by the player). move.x = strafe right, move.y = forward, length <= 1.

import { TUNING, IS_TOUCH } from './config.js';
import { events, clamp } from './util.js';

export const ACTIONS = ['fire', 'aim', 'reload', 'grenade', 'switch', 'sprint', 'interact', 'pause', 'slot1', 'slot2'];
const TOUCH_TOGGLES = new Set(['aim', 'sprint']);
const KEYS = {
  KeyW: 'fwd', ArrowUp: 'fwd', KeyS: 'back', ArrowDown: 'back', KeyA: 'left', ArrowLeft: 'left', KeyD: 'right', ArrowRight: 'right',
  ShiftLeft: 'sprint', ShiftRight: 'sprint', KeyR: 'reload', KeyG: 'grenade', KeyQ: 'switch', Digit1: 'slot1', Digit2: 'slot2',
  KeyE: 'interact', KeyF: 'interact', Escape: 'pause', KeyP: 'pause',
};
const MOVE_KEYS = new Set(['fwd', 'back', 'left', 'right']);
const PAD = { fire: 7, aim: 6, reload: 2, switch: 3, grenade: 5, interact: 0, pause: 9, sprint: 10 };
const JOY_DEAD = 0.12;
const PAD_DEAD = 0.16;
const PAD_LOOK = 3.4; // rad/s at full right-stick deflection

const held = new Set();
const pressed = new Set();
const released = new Set();
const toggles = new Set();
const moveKeys = new Set();
const padPrev = {};
let padActive = false;

const joy = { id: null, cx: 0, cy: 0, x: 0, y: 0, radius: 60, edgeT: 0, sprint: false };
const look = { id: null, x: 0, y: 0 };
const fireDrag = { id: null, x: 0, y: 0 };
const nadeDrag = { id: null, x: 0, y: 0 };   // finger drag on the grenade button picks the throwable (hold)
const btnPointers = new Map(); // pointerId -> action

let el = {};
let gestureDone = false;

function press(a) { if (!held.has(a)) pressed.add(a); held.add(a); }
function release(a) { if (held.delete(a)) released.add(a); }
function releaseAll() {
  for (const a of held) released.add(a);
  held.clear();
  moveKeys.clear();
  for (const [, a] of btnPointers) if (el.btn[a]) el.btn[a].classList.remove('held');
  btnPointers.clear();
  endJoy();
  look.id = null;
  fireDrag.id = null;
  nadeDrag.id = null; input.radialDrag.x = 0; input.radialDrag.y = 0;
}

function gesture() {
  events.emit('input:gesture', {});
  if (!gestureDone) { gestureDone = true; events.emit('input:firstGesture', {}); }
}

function capture(target, e) { try { target.setPointerCapture(e.pointerId); } catch (_) { /* synthetic or already gone */ } }

// ------------------------------------------------------------------ device switching
function setDevice(d) {
  if (input.device === d) return;
  input.device = d;
  input.isTouch = d === 'touch';
  document.body.classList.toggle('is-touch', input.isTouch);
  syncTouchLayer();
  if (d !== 'touch') { endJoy(); look.id = null; fireDrag.id = null; }
  events.emit('input:device', { device: d });
}
function syncTouchLayer() {
  if (el.layer) el.layer.hidden = !(input._touchWanted && input.isTouch);
}

// ------------------------------------------------------------------ mouse + keyboard
function onKeyDown(e) {
  gesture();
  const a = KEYS[e.code];
  if (!a) return;
  setDevice('mouse');
  if (!input.enabled) return;
  if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault();
  if (e.repeat) return;
  if (MOVE_KEYS.has(a)) moveKeys.add(a); else press(a);
}
function onKeyUp(e) {
  const a = KEYS[e.code];
  if (!a) return;
  if (MOVE_KEYS.has(a)) moveKeys.delete(a); else release(a);
}
function onPointerMoveGlobal(e) {
  if (e.pointerType !== 'mouse') return;
  const mx = e.movementX || 0, my = e.movementY || 0;
  if (Math.abs(mx) + Math.abs(my) > 2 && input.device !== 'mouse' && !padActive) setDevice('mouse');
  if (!input.enabled || input.device !== 'mouse') return;
  if (!input.pointerLocked && !input.allowUnlockedLook) return;
  input.look.x += clamp(mx, -300, 300) * TUNING.look.mouse * input.sens;
  input.look.y += clamp(my, -300, 300) * TUNING.look.mouse * input.sens * (input.invertY ? -1 : 1);
}
function onPointerDownGlobal(e) {
  gesture();
  if (e.pointerType === 'touch' || e.pointerType === 'pen') setDevice('touch');
  else if (e.pointerType === 'mouse') setDevice('mouse');
}
function onCanvasMouseDown(e) {
  if (e.pointerType !== 'mouse' || !input.enabled) return;
  if (el.canvas.focus) el.canvas.focus({ preventScroll: true });
  if (!input.pointerLocked) { input.requestLock(); if (!input.allowUnlockedLook) return; }
  if (e.button === 0) press('fire');
  else if (e.button === 2) press('aim');
}
function onMouseUp(e) {
  if (e.pointerType !== 'mouse') return;
  if (e.button === 0) release('fire');
  else if (e.button === 2) release('aim');
}
function onWheel(e) {
  if (!input.enabled || input.device !== 'mouse' || !input.pointerLocked) return;
  e.preventDefault();
  if (Math.abs(e.deltaY) > 4) { pressed.add('switch'); released.add('switch'); }
}
function onLockChange() {
  const was = input.pointerLocked;
  input.pointerLocked = document.pointerLockElement === el.canvas;
  if (was && !input.pointerLocked) {
    release('fire'); release('aim');
    events.emit('input:lockLost', {});
  }
  if (input.pointerLocked) input.allowUnlockedLook = false;
}

// ------------------------------------------------------------------ touch: joystick
function startJoy(e) {
  if (e.pointerType === 'mouse' || joy.id !== null || !input.enabled) return;
  e.preventDefault();
  joy.id = e.pointerId;
  capture(el.joyZone, e);
  const zr = el.joyZone.getBoundingClientRect();
  joy.radius = Math.max(30, el.joyBase.offsetWidth / 2);
  const m = joy.radius + 6;
  joy.cx = clamp(e.clientX, zr.left + m, Math.max(zr.left + m, zr.right - m));
  joy.cy = clamp(e.clientY, zr.top + m, Math.max(zr.top + m, zr.bottom - m));
  el.joyBase.style.left = `${joy.cx - zr.left}px`;
  el.joyBase.style.bottom = `${zr.bottom - joy.cy}px`;
  el.joyBase.classList.add('active');
  moveJoy(e);
}
function moveJoy(e) {
  if (e.pointerId !== joy.id) return;
  let dx = e.clientX - joy.cx, dy = e.clientY - joy.cy;
  const len = Math.hypot(dx, dy);
  if (len > joy.radius) { dx *= joy.radius / len; dy *= joy.radius / len; }
  el.joyKnob.style.transform = `translate(${dx}px, ${dy}px)`;
  let x = dx / joy.radius, y = -dy / joy.radius;
  const m = Math.hypot(x, y);
  if (m < JOY_DEAD) { x = 0; y = 0; } else { const k = (m - JOY_DEAD) / (1 - JOY_DEAD) / m; x *= k; y *= k; }
  joy.x = x; joy.y = y;
}
function endJoy(e) {
  if (e && e.pointerId !== joy.id) return;
  joy.id = null; joy.x = 0; joy.y = 0; joy.edgeT = 0; joy.sprint = false;
  if (el.joyKnob) el.joyKnob.style.transform = '';
  if (el.joyBase) { el.joyBase.style.left = ''; el.joyBase.style.bottom = ''; el.joyBase.classList.remove('active'); }
}

// ------------------------------------------------------------------ touch: look + buttons
function touchLook(dx, dy, mul = 1) {
  const speed = Math.hypot(dx, dy);
  const accel = 1 + TUNING.look.touchAccel * Math.min(2, speed / 18);
  const k = TUNING.look.touch * input.sens * accel * mul;
  input.look.x += dx * k;
  input.look.y += dy * k * (input.invertY ? -1 : 1);
}
function startLook(e) {
  if (e.pointerType === 'mouse' || look.id !== null || !input.enabled) return;
  e.preventDefault();
  look.id = e.pointerId; look.x = e.clientX; look.y = e.clientY;
  capture(el.lookZone, e);
}
function moveLook(e) {
  if (e.pointerId !== look.id) return;
  touchLook(e.clientX - look.x, e.clientY - look.y);
  look.x = e.clientX; look.y = e.clientY;
}
function endLook(e) { if (e.pointerId === look.id) look.id = null; }

function btnDown(e) {
  if (e.pointerType === 'mouse' || !input.enabled) return;
  e.preventDefault();
  const b = e.currentTarget;
  const a = b.dataset.action;
  capture(b, e);
  btnPointers.set(e.pointerId, a);
  if (TOUCH_TOGGLES.has(a)) {
    if (toggles.has(a)) toggles.delete(a); else toggles.add(a);
    b.classList.toggle('on', toggles.has(a));
    pressed.add(a);
  } else {
    press(a);
    b.classList.add('held');
  }
  if (a === 'fire') { fireDrag.id = e.pointerId; fireDrag.x = e.clientX; fireDrag.y = e.clientY; }
  if (a === 'grenade') { nadeDrag.id = e.pointerId; nadeDrag.x = e.clientX; nadeDrag.y = e.clientY; input.radialDrag.x = 0; input.radialDrag.y = 0; }
  input.vibrate(6);
}
function btnMove(e) {
  if (e.pointerId === nadeDrag.id) { input.radialDrag.x = e.clientX - nadeDrag.x; input.radialDrag.y = e.clientY - nadeDrag.y; return; }
  if (e.pointerId !== fireDrag.id) return;
  touchLook(e.clientX - fireDrag.x, e.clientY - fireDrag.y, 0.85);
  fireDrag.x = e.clientX; fireDrag.y = e.clientY;
}
function btnUp(e) {
  const a = btnPointers.get(e.pointerId);
  if (!a) return;
  btnPointers.delete(e.pointerId);
  if (!TOUCH_TOGGLES.has(a)) { release(a); e.currentTarget.classList.remove('held'); }
  if (e.pointerId === fireDrag.id) fireDrag.id = null;
  if (e.pointerId === nadeDrag.id) { nadeDrag.id = null; input.radialDrag.x = 0; input.radialDrag.y = 0; }
}

// ------------------------------------------------------------------ gamepad
function dead2(x, y, d) {
  const m = Math.hypot(x, y);
  if (m < d) return [0, 0];
  const k = Math.min(1, (m - d) / (1 - d)) / m;
  return [x * k, y * k];
}
function pollPad(dt) {
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  let pad = null;
  for (const p of pads) if (p && p.connected && p.mapping === 'standard') { pad = p; break; }
  if (!pad) { if (padActive) { padActive = false; for (const a in PAD) if (padPrev[a]) { release(a); padPrev[a] = false; } } return [0, 0]; }
  const [lx, ly] = dead2(pad.axes[0] || 0, pad.axes[1] || 0, PAD_DEAD);
  let [rx, ry] = dead2(pad.axes[2] || 0, pad.axes[3] || 0, PAD_DEAD);
  let any = lx || ly || rx || ry;
  for (const a in PAD) {
    const b = pad.buttons[PAD[a]];
    const on = !!b && (b.pressed || b.value > 0.35);
    if (on) any = true;
    if (on === !!padPrev[a]) continue;
    padPrev[a] = on;
    if (!input.enabled) continue;
    if (a === 'sprint') { if (on) { if (toggles.has('sprint')) toggles.delete('sprint'); else toggles.add('sprint'); pressed.add('sprint'); } }
    else if (on) press(a); else release(a);
  }
  padActive = !!any;   // true only while the pad is being used, so the mouse can take over again
  if (any && input.device !== 'gamepad') setDevice('gamepad');
  if (!input.enabled) return [0, 0];
  rx = Math.sign(rx) * rx * rx; ry = Math.sign(ry) * ry * ry;  // expo curve for fine aim
  input.look.x += rx * PAD_LOOK * dt * input.sens;
  input.look.y += ry * PAD_LOOK * 0.75 * dt * input.sens * (input.invertY ? -1 : 1);
  return [lx, -ly];
}

// ------------------------------------------------------------------ public
export const input = {
  move: { x: 0, y: 0 },
  look: { x: 0, y: 0 },
  device: IS_TOUCH ? 'touch' : 'mouse',
  isTouch: IS_TOUCH,
  enabled: false,
  pointerLocked: false,
  radialDrag: { x: 0, y: 0 },  // px the finger moved on the grenade button since it went down
  allowUnlockedLook: false,  // true after pointer lock failed (iframe without permission): look with free mouse moves
  sens: 1,
  invertY: false,
  vibration: true,
  _touchWanted: false,

  init({ canvas, layer }) {
    el = {
      canvas, layer,
      joyZone: layer.querySelector('#joy-zone'), joyBase: layer.querySelector('#joy-base'),
      joyKnob: layer.querySelector('#joy-knob'), lookZone: layer.querySelector('#look-zone'),
      actionBtn: layer.querySelector('.tbtn-action'), actionLabel: layer.querySelector('#tbtn-action-label'),
      btn: {},
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('pointerdown', onPointerDownGlobal, true);
    window.addEventListener('pointerup', () => gesture(), true);
    window.addEventListener('pointermove', onPointerMoveGlobal);
    window.addEventListener('pointerup', onMouseUp);
    window.addEventListener('blur', releaseAll);
    document.addEventListener('visibilitychange', () => { if (document.hidden) releaseAll(); });
    canvas.addEventListener('pointerdown', onCanvasMouseDown);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    layer.addEventListener('contextmenu', (e) => e.preventDefault());
    document.addEventListener('pointerlockchange', onLockChange);
    document.addEventListener('pointerlockerror', () => {
      input.allowUnlockedLook = true;
      events.emit('input:lockError', {});
    });
    el.joyZone.addEventListener('pointerdown', startJoy);
    el.joyZone.addEventListener('pointermove', moveJoy);
    el.joyZone.addEventListener('pointerup', endJoy);
    el.joyZone.addEventListener('pointercancel', endJoy);
    el.lookZone.addEventListener('pointerdown', startLook);
    el.lookZone.addEventListener('pointermove', moveLook);
    el.lookZone.addEventListener('pointerup', endLook);
    el.lookZone.addEventListener('pointercancel', endLook);
    for (const b of layer.querySelectorAll('.tbtn[data-action]')) {
      el.btn[b.dataset.action] = b;
      b.addEventListener('pointerdown', btnDown);
      b.addEventListener('pointermove', btnMove);
      b.addEventListener('pointerup', btnUp);
      b.addEventListener('pointercancel', btnUp);
      b.addEventListener('lostpointercapture', btnUp);
    }
    window.addEventListener('gamepadconnected', () => events.emit('input:gamepad', { connected: true }));
    window.addEventListener('gamepaddisconnected', () => events.emit('input:gamepad', { connected: false }));
    document.body.classList.toggle('is-touch', this.isTouch);
    syncTouchLayer();
  },

  /** Gameplay input on/off (menus: off). Turning off releases everything. */
  setEnabled(on) {
    this.enabled = !!on;
    if (!on) { releaseAll(); toggles.clear(); this.syncToggleButtons(); this.look.x = 0; this.look.y = 0; }
  },
  setSensitivity(v) { this.sens = clamp(Number(v) || 1, 0.2, 3); },
  setInvertY(b) { this.invertY = !!b; },
  showTouch(on) { this._touchWanted = !!on; syncTouchLayer(); },

  held(a) { return held.has(a) || toggles.has(a) || (a === 'sprint' && joy.sprint); },
  pressed(a) { return pressed.has(a); },
  released(a) { return released.has(a); },
  /** Turn a touch/gamepad toggle on or off (e.g. leave aim after reloading). */
  setToggle(a, on) {
    if (on) toggles.add(a); else toggles.delete(a);
    this.syncToggleButtons();
  },
  syncToggleButtons() { for (const a of TOUCH_TOGGLES) if (el.btn && el.btn[a]) el.btn[a].classList.toggle('on', toggles.has(a)); },

  /** Context button on touch (Defuse / Plant / Take flag). label=null hides it. */
  setAction(label) {
    if (!el.actionBtn) return;
    el.actionBtn.hidden = !label;
    if (label) el.actionLabel.textContent = label;
  },

  requestLock() {
    if (!el.canvas || !el.canvas.requestPointerLock || document.pointerLockElement === el.canvas) return;
    try {
      const r = el.canvas.requestPointerLock({ unadjustedMovement: true });
      if (r && r.catch) {
        r.catch(() => {
          try {
            const r2 = el.canvas.requestPointerLock();
            if (r2 && r2.catch) r2.catch(() => { this.allowUnlockedLook = true; events.emit('input:lockError', {}); });
          } catch (e) { this.allowUnlockedLook = true; }
        });
      }
    } catch (e) {
      try { el.canvas.requestPointerLock(); } catch (e2) { this.allowUnlockedLook = true; }
    }
  },
  exitLock() { if (document.pointerLockElement && document.exitPointerLock) document.exitPointerLock(); },

  vibrate(ms) {
    if (this.vibration && this.isTouch && navigator.vibrate) { try { navigator.vibrate(ms); } catch (e) { /* blocked in iframe */ } }
  },

  /** Call once at the start of every frame. */
  update(dt) {
    const [px, py] = pollPad(dt);
    let x = 0, y = 0;
    if (this.enabled) {
      if (moveKeys.has('right')) x += 1;
      if (moveKeys.has('left')) x -= 1;
      if (moveKeys.has('fwd')) y += 1;
      if (moveKeys.has('back')) y -= 1;
      x += joy.x + px; y += joy.y + py;
      // pushing the stick hard forward for 0.3 s starts sprinting (mobile convention)
      const strong = Math.hypot(joy.x, joy.y) > 0.92 && joy.y > 0.75;
      joy.edgeT = strong ? joy.edgeT + dt : 0;
      joy.sprint = joy.edgeT > 0.3;
    }
    const m = Math.hypot(x, y);
    if (m > 1) { x /= m; y /= m; }
    this.move.x = x; this.move.y = y;
  },

  /** Call once at the end of every frame: clears per-frame state. */
  endFrame() {
    pressed.clear();
    released.clear();
    this.look.x = 0;
    this.look.y = 0;
  },
};
