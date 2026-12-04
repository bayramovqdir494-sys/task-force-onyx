// character.js - rigged, animated soldiers and the weapons in their hands.
//
// Everything is found at runtime so any rigged GLB works (names are matched by pattern; the
// inspector data in assets/manifest.json is used when present):
//  - clips are mapped to states (idle, aim, shoot, walk, run, run+shoot, strafe, back, hit, death)
//    with fallbacks, root motion is removed, and each clip is split into upper/lower body halves
//  - the model is scaled to 1.8 m and turned to face +Z (from where the hands are in the gun idle)
//  - legs turn toward the movement direction while the spine counter-twists so the torso keeps
//    aiming; vertical aim bends the spine; hits make the torso flinch; guns recoil and tilt to reload
//  - weapons are measured (long axis, muzzle end = the thinner end, down = where grip/magazine hang)
//    and fixed to the right hand in the aim pose so the barrel points forward
// Tweak tables at the top (NATURAL_SPEED, WEAPON_FIT, CHARACTER_FIT) are for fine-tuning after a visual check.

import * as THREE from 'three';
import { assets } from './assets.js';
import { dampAngle, angleWrap, clamp } from './util.js';

export const TARGET_HEIGHT = 1.8;
/** Speed (m/s) at which each locomotion clip looks right at timeScale 1. */
export const NATURAL_SPEED = { walk: 1.5, run: 4.4, runShoot: 4.0, back: 3.0, left: 3.4, right: 3.4 };
/** Weapon length (m) per class. */
export const WEAPON_LENGTH = { pistol: 0.22, smg: 0.55, ar: 0.9, rifle: 1.0, shotgun: 1.0, sniper: 1.2 };
/**
 * Where the hand holds the weapon, in the weapon's normalised frame (barrel +Z, up +Y, metres):
 * grip = fraction of length from the stock end; drop = fraction of the height below the barrel line;
 * offset/rot = final nudges (m / radians). Per model keys override per class.
 */
export const WEAPON_FIT = {
  pistol: { grip: 0.28, drop: 0.55, offset: [0, 0, 0.04], rot: [0, 0, 0] },
  smg: { grip: 0.42, drop: 0.5, offset: [0, 0, 0.05], rot: [0, 0, 0] },
  ar: { grip: 0.38, drop: 0.48, offset: [0, 0, 0.06], rot: [0, 0, 0] },
  rifle: { grip: 0.36, drop: 0.48, offset: [0, 0, 0.06], rot: [0, 0, 0] },
  shotgun: { grip: 0.36, drop: 0.45, offset: [0, 0, 0.06], rot: [0, 0, 0] },
  sniper: { grip: 0.34, drop: 0.45, offset: [0, 0, 0.06], rot: [0, 0, 0] },
  // Per model. muzzleDir beats the inspector's guess: for these two Pichuliru guns the thinner end is the
  // stock (its centre sits 4-5 cm below the bore line every other gun of that pack shares), the muzzle is -Z.
  models: {
    smg_west: { muzzleDir: '-Z' },
    shotgun_pump: { muzzleDir: '-Z' },
  },
};
/**
 * Per character model overrides: {facing (radians), scale, hide: [node names], weaponOffset: [x,y,z], weaponRot: [x,y,z],
 * aimClip (state used as the aiming pose), aimHold (freeze that clip on its first frame)}.
 * soldier_cc0 has no gun-up idle: its shooting clip, held still, is the aim pose.
 */
export const CHARACTER_FIT = {
  soldier_cc0: { aimClip: 'idleShoot', aimHold: true },
};

// ------------------------------------------------------------------ clip mapping
export const CLIP_RULES = {
  aim: [/^idle[_ ]?(gun|rifle|pistol)?[_ ]?point(ing)?$/i, /^(gun|rifle|pistol)?[_ ]?aim(ing)?([_ ]?idle)?$/i, /^idle[_ ]?aim(ing)?$/i],
  idle: [/^idle[_ ]?(gun|rifle|weapon|pistol)$/i, /^(gun|rifle|pistol)[_ ]?idle$/i, /^idle[_ ]?aim(ing)?$/i, /^idle$/i, /^idle/i],
  idleShoot: [/^idle[_ ]?(gun[_ ]?)?(shoot|fire)(ing)?$/i, /^(gun|rifle|pistol)[_ ]?(shoot|fire)$/i, /^(shoot(ing)?|fir(e|ing))$/i, /shoot|fir(e|ing)/i],
  walk: [/^walk$/i, /^walk[_ ]?(gun|rifle|forward)$/i, /^(rifle|gun|pistol)[_ ]?walk$/i, /^walk/i, /walk/i],
  run: [/^run$/i, /^run[_ ]?(gun|rifle|forward)$/i, /^(rifle|gun|pistol)[_ ]?run$/i, /^(sprint|jog)/i, /^run/i, /run/i],
  runShoot: [/^run[_ ]?(gun[_ ]?)?(shoot|fire)(ing)?$/i, /^run.*(shoot|fir)/i, /(shoot|fir).*run/i, /^run[_ ]?(gun|rifle)$/i],
  back: [/^(run|walk|jog)[_ ]?back(ward)?s?$/i, /back(ward)?s?$/i],
  left: [/^(run|walk|jog|strafe)[_ ]?left$/i, /left$/i],
  right: [/^(run|walk|jog|strafe)[_ ]?right$/i, /right$/i],
  hit: [/^hit[_ ]?re(c|ce)i(e)?ve$/i, /^hit[_ ]?react/i, /^hit/i, /damage|hurt/i],
  death: [/^death$/i, /^(death|die|dying)/i, /death|dead/i],
  roll: [/^roll/i, /dodge/i],
  duck: [/^(duck|crouch)/i],
};
const CLIP_EXCLUDE = {
  idle: /shoot|fire|walk|run|jump|punch|sword|wave|sit/i,
  idleShoot: /run|walk/i,
  walk: /back|left|right|shoot|fir/i,
  run: /back|left|right|shoot|fir/i,
  back: /shoot/i, left: /shoot|turn/i, right: /shoot|turn/i,
};
const FALLBACK = {
  idle: ['idle', 'idleShoot', 'walk', 'run'], aim: ['aim', 'idle', 'idleShoot', 'runShoot', 'run'], shoot: ['idleShoot', 'idle', 'runShoot'],
  walk: ['walk', 'run'], run: ['run', 'walk', 'runShoot'], runShoot: ['runShoot', 'run'],
  back: ['back'], left: ['left'], right: ['right'], death: ['death'], hit: ['hit'],
};

/** Strip armature prefixes: 'CharacterArmature|Run_Shoot' -> 'Run_Shoot'. */
export function clipBaseName(name) {
  return String(name).replace(/^.*\|/, '').replace(/^(mixamo\.com|armature|characterarmature)[._ ]*/i, '').trim();
}

/** {state: AnimationClip} from a clip list using CLIP_RULES (first matching rule wins). */
export function mapClips(clips) {
  const named = clips.map((c) => [clipBaseName(c.name), c]);
  const out = {};
  for (const [state, rules] of Object.entries(CLIP_RULES)) {
    const ex = CLIP_EXCLUDE[state];
    for (const rx of rules) {
      const hit = named.find(([n]) => rx.test(n) && !(ex && ex.test(n)));
      if (hit) { out[state] = hit[1]; break; }
    }
  }
  return out;
}

// ------------------------------------------------------------------ bones
const sanitize = (n) => String(n || '').replace(/\s/g, '_').replace(/[[\].:/]/g, '');
const BONE_RX = {
  hips: /hips|pelvis/i,
  spine: /spine|chest|torso|abdomen/i,
  neck: /neck/i,
  head: /^(?!.*(end|top|nub)).*head/i,
  handR: /right.?hand|hand.?r(ight)?\b|hand_?r$|r_?hand|handr$|wrist.?r\b|wristr$/i,
  handL: /left.?hand|hand.?l(eft)?\b|hand_?l$|l_?hand|handl$|wrist.?l\b|wristl$/i,
};
const FINGER_RX = /\d|end|finger|thumb|index|middle|ring|pinky|nub/i;
// rigs without a hand/wrist bone (soldier_cc0: fingers hang off LowerArm.R, its own guns off Index1.R)
const HAND_FALLBACK = {
  handR: [/^index_?1_?r$/i, /right_?hand_?index_?1$/i, /^lower_?arm_?r$/i, /fore_?arm_?r$/i, /right_?fore_?arm$/i],
  handL: [/^index_?1_?l$/i, /left_?hand_?index_?1$/i, /^lower_?arm_?l$/i, /fore_?arm_?l$/i, /left_?fore_?arm$/i],
};
const GUN_RX = /gun|pistol|rifle|weapon|smg|shotgun|sniper|knife|\bak\b|ak47|revolver|uzi|blaster|launcher|cannon|grenade|rocket|shovel|\baxe\b|sword|machete|katana|\bbat\b/i;
/** Meshes on bones that are part of the body or outfit (Quaternius soldier: Head, ShoulderPad.L/R) are never hidden. */
const KEEP_RX = /head|helmet|hat|cap|hair|face|eye|mask|goggle|shoulder|pad|armou?r|vest|body|torso|chest|leg|arm|hand|glove|foot|boot|belt|pouch|holster|backpack|radio/i;

function depth(o) { let d = 0; while (o.parent) { d++; o = o.parent; } return d; }

export function findBones(scene, info) {
  const bones = [];
  scene.traverse((o) => { if (o.isBone) bones.push(o); });
  const byName = (n) => (n ? bones.find((b) => b.name === sanitize(n)) : null);
  const pick = (rx, preferNoFinger = false) => {
    const c = bones.filter((b) => rx.test(b.name));
    if (!c.length) return null;
    c.sort((a, b) => (preferNoFinger ? (FINGER_RX.test(a.name) - FINGER_RX.test(b.name)) : 0) || depth(a) - depth(b));
    return c[0];
  };
  const ib = (info && info.bones) || {};
  const out = {
    all: bones,
    hips: byName(ib.hips) || pick(BONE_RX.hips),
    neck: byName(ib.neck) || pick(BONE_RX.neck),
    head: byName(ib.head) || pick(BONE_RX.head),
    handR: byName(ib.handR) || pick(BONE_RX.handR, true),
    handL: byName(ib.handL) || pick(BONE_RX.handL, true),
  };
  for (const side of ['handR', 'handL']) {
    const h = out[side];
    // a real wrist under forearm and upper arm: arm chain for the two-handed hold (IK)
    if (h && h.parent && h.parent.isBone && h.parent.parent && h.parent.parent.isBone && !FINGER_RX.test(h.name.replace(/\d+$/, ''))) {
      out[side === 'handR' ? 'armR' : 'armL'] = { upper: h.parent.parent, lower: h.parent, hand: h };
    }
    if (out[side]) continue;
    for (const rx of HAND_FALLBACK[side]) { const b = bones.find((x) => rx.test(x.name)); if (b) { out[side] = b; break; } }
  }
  let spine = bones.filter((b) => BONE_RX.spine.test(b.name) && b !== out.hips && !FINGER_RX.test(b.name.replace(/\d+$/, '')));
  if (!spine.length && out.hips && out.neck) {      // walk up from the neck to the hips
    for (let b = out.neck.parent; b && b !== out.hips; b = b.parent) if (b.isBone) spine.push(b);
  }
  spine.sort((a, b) => depth(a) - depth(b));
  out.spine = spine.slice(0, 3);
  return out;
}

// ------------------------------------------------------------------ clip preparation (cached per model)
const PREP = new Map();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _qInv = new THREE.Quaternion();
const _m1 = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _one = new THREE.Vector3(1, 1, 1);
const UP = new THREE.Vector3(0, 1, 0);

/** Remove horizontal hips travel (root motion) so clips play in place. */
function stripRootMotion(clip, hips) {
  if (!hips) return clip;
  const track = clip.tracks.find((t) => t.name === `${hips.name}.position`);
  if (!track || track.values.length < 6) return clip;
  const v = track.values, n = v.length;
  const travel = Math.hypot(v[n - 3] - v[0], v[n - 1] - v[2]);
  const ref = Math.max(1e-6, Math.abs(hips.position.y) || 1);
  if (travel < 0.15 * ref) return clip;
  const c = clip.clone();
  const t = c.tracks.find((tr) => tr.name === track.name);
  const vals = t.values.slice();
  for (let i = 0; i < vals.length; i += 3) { vals[i] = v[0]; vals[i + 2] = v[2]; }
  t.values = vals;
  return c;
}

/**
 * Give every clip a track for every bone any clip (or the procedural spine) touches, holding the rest pose
 * when the clip itself does not animate that bone. Without this, a bone missing from the playing clip keeps
 * whatever the previous clip left on it, and the per-frame spine twist/pitch (applied on top of the mixer
 * output) piles up frame after frame - the body slowly bends and corkscrews like a spring.
 */
function fillMissingTracks(clips, scene, extraBones = []) {
  const bones = new Map();
  scene.traverse((o) => { if (o.isBone) bones.set(o.name, o); });
  const used = new Set();
  for (const c of clips) for (const t of c.tracks) used.add(t.name);
  for (const b of extraBones) if (b) used.add(`${b.name}.quaternion`);
  return clips.map((c) => {
    const have = new Set(c.tracks.map((t) => t.name));
    const add = [];
    for (const name of used) {
      if (have.has(name)) continue;
      const dot = name.lastIndexOf('.');
      const b = bones.get(name.slice(0, dot));
      if (!b) continue;
      const prop = name.slice(dot + 1);
      if (prop === 'quaternion') add.push(new THREE.QuaternionKeyframeTrack(name, [0], b.quaternion.toArray()));
      else if (prop === 'position') add.push(new THREE.VectorKeyframeTrack(name, [0], b.position.toArray()));
      else if (prop === 'scale') add.push(new THREE.VectorKeyframeTrack(name, [0], b.scale.toArray()));
    }
    if (!add.length) return c;
    const out = c.clone();
    out.tracks.push(...add);
    return out;
  });
}

function splitClip(clip, upperSet, upper) {
  const tracks = clip.tracks.filter((t) => upperSet.has(t.name.split('.')[0]) === upper);
  return new THREE.AnimationClip(`${clip.name}#${upper ? 'U' : 'L'}`, clip.duration, tracks);
}

/**
 * Names of meshes to hide on a character: built-in props (a gun modelled into the character - the game
 * attaches its own weapon). Body / outfit pieces parented to bones (head, shoulder pads) stay. fit.hide always hides.
 */
export function propsToHide(scene, info = {}, fit = {}) {
  const hide = new Set();
  for (const n of info.builtinProps || []) { const sn = sanitize(n); if (GUN_RX.test(sn) || !KEEP_RX.test(sn)) hide.add(sn); }
  scene.traverse((o) => {
    if (!o.isMesh) return;
    const mat = Array.isArray(o.material) ? o.material.map((x) => x.name || '').join(' ') : (o.material && o.material.name) || '';
    if (GUN_RX.test(o.name) || (!o.isSkinnedMesh && GUN_RX.test(mat))) { hide.add(o.name); return; }
    if (o.isSkinnedMesh || KEEP_RX.test(o.name)) return;
    let p = o.parent, onBone = false;
    while (p) { if (p.isBone) { onBone = true; break; } p = p.parent; }
    if (onBone) hide.add(o.name);
  });
  for (const n of [...hide]) if (KEEP_RX.test(n) && !GUN_RX.test(n)) hide.delete(n);
  for (const n of fit.hide || []) hide.add(sanitize(n));
  return hide;
}

/** TARGET_HEIGHT / height of the visible (not hidden) meshes in bind pose. */
function measuredScale(scene, hide) {
  scene.updateMatrixWorld(true);
  const box = new THREE.Box3();
  scene.traverse((o) => {
    if (!o.isMesh || hide.has(o.name)) return;
    if (o.isSkinnedMesh) { o.skeleton.update(); o.computeBoundingBox(); }
    box.expandByObject(o);
  });
  if (box.isEmpty()) box.setFromObject(scene);
  const h = box.max.y - box.min.y;
  return h > 1e-4 && Number.isFinite(h) ? TARGET_HEIGHT / h : 1;
}

function prepare(key, m) {
  if (PREP.has(key)) return PREP.get(key);
  const scene = m.scene;
  const info = m.info || {};
  const fit = CHARACTER_FIT[key] || {};
  const hide = propsToHide(scene, info, fit);
  // size in bind pose without the hidden props (soldier_cc0 measures 2.28 m with its rocket launcher, ~1.75 m without);
  // the inspector's scale is only trusted when nothing is hidden
  const scale = fit.scale || (!hide.size && info.scale) || measuredScale(scene, hide);
  const bones = findBones(scene, info);
  // upper body = first spine bone + descendants
  const upperSet = new Set();
  const upperRoot = bones.spine[0] || (bones.neck && bones.neck.parent);
  if (upperRoot) upperRoot.traverse((o) => upperSet.add(o.name));
  const anims = fillMissingTracks(m.animations || [], scene, [...bones.spine, bones.hips, bones.neck, bones.head]);
  const mapped = mapClips(anims);
  const full = {}, upper = {}, lower = {};
  for (const [state, clip] of Object.entries(mapped)) {
    const c = stripRootMotion(clip, bones.hips);
    full[state] = c;
    if (upperSet.size) { upper[state] = splitClip(c, upperSet, true); lower[state] = splitClip(c, upperSet, false); }
  }
  // facing: in the aim pose the hands are in front of the chest
  let facing = fit.facing;
  if (facing === undefined) {
    facing = 0;
    const aimClip = full[fit.aimClip] || full.aim || full.idle || full.idleShoot || full.runShoot;
    if (aimClip && bones.handR && (bones.spine[0] || bones.hips)) {
      const mixer = new THREE.AnimationMixer(scene);
      const a = mixer.clipAction(aimClip);
      a.play();
      mixer.update(Math.min(0.2, aimClip.duration * 0.25));
      scene.updateMatrixWorld(true);
      bones.handR.getWorldPosition(_v1);
      if (bones.handL) { bones.handL.getWorldPosition(_v2); _v1.add(_v2).multiplyScalar(0.5); }
      (bones.spine[bones.spine.length - 1] || bones.hips).getWorldPosition(_v3);
      _v1.sub(_v3); _v1.y = 0;
      if (_v1.lengthSq() > 1e-8) {
        const ang = Math.atan2(_v1.x, _v1.z);                     // direction of the hands
        facing = -Math.round(ang / (Math.PI / 2)) * (Math.PI / 2); // models are authored axis-aligned
      }
      a.stop(); mixer.uncacheRoot(scene);
    }
  }
  if (fit.aimClip && full[fit.aimClip]) {                // dedicated aim pose for rigs without one
    full.aim = full[fit.aimClip];
    if (upperSet.size) { upper.aim = upper[fit.aimClip]; lower.aim = lower[fit.aimClip]; }
  }
  const prep = { scale, facing, full, upper, lower, upperSet, hide, aimHold: !!fit.aimHold,
    hasStrafe: !!(full.left && full.right), hasBack: !!full.back };
  PREP.set(key, prep);
  return prep;
}

// ------------------------------------------------------------------ materials (tints shared per model + tint)
const TINTED = new Map();
const SKIN_RX = /skin|face|head|hand|body_?skin|flesh|eye|hair|teeth/i;
function isSkinColor(c) { return c.r > c.g && c.g > c.b && c.r - c.b > 0.12 && c.r < 0.95 && c.r > 0.25; }

/** Clone + tint materials of an object (cached by cacheKey). tint: {color, strength (0..1), metal?, rough?} */
export function applyTint(obj, cacheKey, tint) {
  if (!tint) return;
  const col = new THREE.Color(tint.color);
  obj.traverse((o) => {
    if (!o.isMesh) return;
    const swap = (m) => {
      const k = `${cacheKey}|${m.uuid}`;
      let t = TINTED.get(k);
      if (!t) {
        t = m.clone();
        if (!SKIN_RX.test(m.name || '') && !(m.color && isSkinColor(m.color) && !tint.all)) {
          if (t.color) t.color.lerp(col, tint.strength ?? 0.6);
          if (tint.metal !== undefined) t.metalness = tint.metal;
          if (tint.rough !== undefined) t.roughness = tint.rough;
          if (tint.emissive) { t.emissive = new THREE.Color(tint.emissive); t.emissiveIntensity = tint.emissiveIntensity ?? 0.6; }
        }
        TINTED.set(k, t);
      }
      return t;
    };
    o.material = Array.isArray(o.material) ? o.material.map(swap) : swap(o.material);
  });
}

// ------------------------------------------------------------------ weapon analysis
/**
 * Pure geometry analysis of a weapon point cloud (Float32Array x,y,z...).
 * hint: {muzzleDir: '+X'|'-Z'|...} from the inspector, optional.
 * Returns unit axes r/u/f (right, up, forward in model space) and bounds in that frame.
 */
export function analyzeWeaponPoints(P, hint = null) {
  const n = P.length / 3;
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { const v = P[i * 3 + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
  const ext = [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
  const L = ext.indexOf(Math.max(...ext));
  const others = [0, 1, 2].filter((k) => k !== L);
  const slice = (lo) => {     // cross-section area + centre of the 8% end slice
    const lim = lo ? mn[L] + 0.08 * ext[L] : mx[L] - 0.08 * ext[L];
    const smn = [Infinity, Infinity], smx = [-Infinity, -Infinity], sum = [0, 0];
    let cnt = 0;
    for (let i = 0; i < n; i++) {
      const v = P[i * 3 + L];
      if (lo ? v > lim : v < lim) continue;
      cnt++;
      others.forEach((k, j) => { const w = P[i * 3 + k]; if (w < smn[j]) smn[j] = w; if (w > smx[j]) smx[j] = w; sum[j] += w; });
    }
    if (!cnt) return { area: Infinity, c: [0, 0] };
    return { area: (smx[0] - smn[0]) * (smx[1] - smn[1]), c: [sum[0] / cnt, sum[1] / cnt] };
  };
  let sign;
  if (hint && hint.muzzleDir && 'XYZ'.indexOf(hint.muzzleDir[1]) === L) sign = hint.muzzleDir[0] === '-' ? -1 : 1;
  const sLo = slice(true), sHi = slice(false);
  if (sign === undefined) sign = sHi.area <= sLo.area ? 1 : -1;
  const barrel = sign > 0 ? sHi.c : sLo.c;
  // down = the side (of the two remaining axes) that reaches farthest from the barrel line
  let best = -Infinity, downAxis = others[1], downSign = -1;
  others.forEach((k, j) => {
    for (const s of [-1, 1]) {
      let far = -Infinity;
      for (let i = 0; i < n; i++) { const d = (P[i * 3 + k] - barrel[j]) * s; if (d > far) far = d; }
      if (far > best + 1e-6) { best = far; downAxis = k; downSign = s; }
    }
  });
  const e = (k, s) => { const v = [0, 0, 0]; v[k] = s; return v; };
  const f = e(L, sign);
  const u = e(downAxis, -downSign);
  const r = [u[1] * f[2] - u[2] * f[1], u[2] * f[0] - u[0] * f[2], u[0] * f[1] - u[1] * f[0]];   // right = up x forward
  // bounds in the normalised frame (x=right, y=up, z=forward)
  const nb = { xMin: Infinity, xMax: -Infinity, yMin: Infinity, yMax: -Infinity, zMin: Infinity, zMax: -Infinity };
  let by = 0, bx = 0, bc = 0;
  for (let i = 0; i < n; i++) {
    const p0 = P[i * 3], p1 = P[i * 3 + 1], p2 = P[i * 3 + 2];
    const x = p0 * r[0] + p1 * r[1] + p2 * r[2], y = p0 * u[0] + p1 * u[1] + p2 * u[2], z = p0 * f[0] + p1 * f[1] + p2 * f[2];
    if (x < nb.xMin) nb.xMin = x; if (x > nb.xMax) nb.xMax = x;
    if (y < nb.yMin) nb.yMin = y; if (y > nb.yMax) nb.yMax = y;
    if (z < nb.zMin) nb.zMin = z; if (z > nb.zMax) nb.zMax = z;
  }
  const zCut = nb.zMax - 0.08 * (nb.zMax - nb.zMin);
  for (let i = 0; i < n; i++) {
    const p0 = P[i * 3], p1 = P[i * 3 + 1], p2 = P[i * 3 + 2];
    const z = p0 * f[0] + p1 * f[1] + p2 * f[2];
    if (z < zCut) continue;
    by += p0 * u[0] + p1 * u[1] + p2 * u[2]; bx += p0 * r[0] + p1 * r[1] + p2 * r[2]; bc++;
  }
  return { r, u, f, ...nb, barrelY: bc ? by / bc : (nb.yMin + nb.yMax) / 2, barrelX: bc ? bx / bc : 0,
    length: nb.zMax - nb.zMin, longAxis: 'XYZ'[L], muzzleSign: sign };
}

/** Rigged guns name their muzzle (Pichuliru: bone 'Attach_Muzzle'): which end of the long axis it is on, e.g. '-Z'. */
export function muzzleNodeDir(scene, P) {
  let node = null;
  scene.traverse((o) => { if (!node && /^(attach_?)?muzzle$/i.test(o.name)) node = o; });
  if (!node || !P.length) return null;
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i += 3) for (let k = 0; k < 3; k++) { const v = P[i + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
  const ext = [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
  const L = ext.indexOf(Math.max(...ext));
  node.getWorldPosition(_v1);
  const c = [_v1.x, _v1.y, _v1.z][L];
  if (!Number.isFinite(c)) return null;
  const mid = (mn[L] + mx[L]) / 2;
  if (Math.abs(c - mid) < 0.25 * ext[L]) return null;          // not near an end: ignore
  return (c > mid ? '+' : '-') + 'XYZ'[L];
}

const WEAPON_GEOM = new Map();
const SOCKETS = new Map();   // character model key -> hand-local transform of the weapon grip (solved in the aim pose)
function weaponGeometry(key, m, cls) {
  if (WEAPON_GEOM.has(key)) return WEAPON_GEOM.get(key);
  const scene = m.scene;
  scene.updateMatrixWorld(true);
  const pts = [];
  scene.traverse((o) => {
    if (!o.isMesh) return;
    const pos = o.geometry.attributes.position;
    const step = Math.max(1, Math.floor(pos.count / 3000));
    for (let i = 0; i < pos.count; i += step) { _v1.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld); pts.push(_v1.x, _v1.y, _v1.z); }
  });
  const fitC = WEAPON_FIT[cls] || WEAPON_FIT.ar;
  const fitM = WEAPON_FIT.models[key] || {};
  const fit = { ...fitC, ...fitM };
  const P = new Float32Array(pts);
  const hintDir = fit.muzzleDir || muzzleNodeDir(scene, P) || (m.info && m.info.muzzleDir) || null;
  const a = analyzeWeaponPoints(P, hintDir ? { muzzleDir: hintDir } : null);
  const basis = new THREE.Matrix4().makeBasis(new THREE.Vector3(...a.r), new THREE.Vector3(...a.u), new THREE.Vector3(...a.f));
  const q = new THREE.Quaternion().setFromRotationMatrix(basis).invert();
  if (fit.rollFlip) q.premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI));
  const s = (WEAPON_LENGTH[cls] || 0.9) / Math.max(1e-6, a.length);
  const flip = fit.rollFlip ? -1 : 1;
  const barrelY = a.barrelY * flip, yMin = fit.rollFlip ? -a.yMax : a.yMin, barrelX = a.barrelX * flip;
  const grip = new THREE.Vector3(barrelX, barrelY - (barrelY - yMin) * fit.drop, a.zMin + a.length * fit.grip).multiplyScalar(s);
  const g = {
    q, s, grip,
    muzzle: new THREE.Vector3(barrelX * s, barrelY * s, a.zMax * s + 0.015),
    eject: new THREE.Vector3((fit.rollFlip ? -a.xMin : a.xMax) * s, barrelY * s, (a.zMin + a.length * Math.min(0.75, fit.grip + 0.2)) * s),
    length: a.length * s, fit, analysis: a,
  };
  WEAPON_GEOM.set(key, g);
  return g;
}

/**
 * A weapon ready to hold: {root, muzzle, eject, length, key, cls}. root's origin is the grip,
 * barrel along +Z, up +Y, real-world size. opts.tint (skins) like applyTint.
 */
export function weaponModel(key, cls, opts = {}) {
  const m = assets.model(key);
  if (!m) return null;
  const g = weaponGeometry(key, m, cls);
  const inner = m.scene;
  inner.quaternion.copy(g.q);
  inner.scale.setScalar(g.s);
  inner.position.copy(g.grip).multiplyScalar(-1);
  const root = new THREE.Group();
  root.name = 'weapon:' + key;
  const adjust = new THREE.Group();     // fit nudges
  adjust.position.fromArray(g.fit.offset || [0, 0, 0]);
  adjust.rotation.fromArray([...(g.fit.rot || [0, 0, 0]), 'XYZ']);
  adjust.add(inner);
  root.add(adjust);
  const muzzle = new THREE.Object3D(); muzzle.position.copy(g.muzzle).sub(g.grip); adjust.add(muzzle);
  const eject = new THREE.Object3D(); eject.position.copy(g.eject).sub(g.grip); adjust.add(eject);
  if (opts.tint) applyTint(inner, `w:${key}:${opts.tintKey || JSON.stringify(opts.tint)}`, { ...opts.tint, all: true });
  shareSkeletons(inner);
  inner.traverse((o) => {
    if (!o.isMesh) return;
    o.castShadow = true; o.receiveShadow = false;
    if (o.isSkinnedMesh) o.frustumCulled = false;     // rigged guns (Pichuliru, akm): bind-pose bounds lag behind the hand
  });
  return { root, muzzle, eject, length: g.length, key, cls };
}

// ------------------------------------------------------------------ bone helpers
/** Rotate a bone by a world-space rotation (axis world, angle) keeping its parent unchanged. */
function rotateBoneWorld(bone, axis, angle) {
  if (!angle) return;
  bone.parent.getWorldQuaternion(_q1);
  _qInv.copy(_q1).invert();
  _q2.setFromAxisAngle(axis, angle);
  bone.quaternion.premultiply(_q1).premultiply(_q2).premultiply(_qInv);
  bone.updateMatrixWorld(true);
}

/** Rotate a bone by a world-space quaternion keeping its parent unchanged. */
function rotateBoneWorldQ(bone, q) {
  bone.parent.getWorldQuaternion(_q1);
  _qInv.copy(_q1).invert();
  bone.quaternion.premultiply(_q1).premultiply(q).premultiply(_qInv);
  bone.updateMatrixWorld(true);
}

const _ia = new THREE.Vector3(), _ib = new THREE.Vector3(), _ic = new THREE.Vector3();
const _id = new THREE.Vector3(), _ie = new THREE.Vector3(), _if = new THREE.Vector3(), _iq = new THREE.Quaternion();
/**
 * Analytic two-bone IK (shoulder-elbow-wrist): puts arm.hand on `target` (world), elbow bent toward
 * `pole` (world direction). Swing-only rotations, so the animation's forearm/hand twist is kept.
 */
export function solveArmIK(arm, target, pole) {
  const a = arm.upper.getWorldPosition(_ia), b = arm.lower.getWorldPosition(_ib), c = arm.hand.getWorldPosition(_ic);
  const l1 = a.distanceTo(b), l2 = b.distanceTo(c);
  if (l1 < 1e-5 || l2 < 1e-5) return;
  const dir = _id.subVectors(target, a);
  const dist = clamp(dir.length(), Math.abs(l1 - l2) + 1e-3, (l1 + l2) * 0.999);
  if (dir.lengthSq() < 1e-10) return;
  dir.normalize();
  const cosA = clamp((l1 * l1 + dist * dist - l2 * l2) / (2 * l1 * dist), -1, 1);
  const perp = _ie.copy(pole).addScaledVector(dir, -pole.dot(dir));
  if (perp.lengthSq() < 1e-8) perp.set(0, -1, 0).addScaledVector(dir, dir.y);
  perp.normalize();
  // elbow = a + dir*l1*cosA + perp*l1*sinA
  const elbow = _if.copy(a).addScaledVector(dir, l1 * cosA).addScaledVector(perp, l1 * Math.sqrt(1 - cosA * cosA));
  // upper arm: (b - a) -> (elbow - a)
  _iq.setFromUnitVectors(b.sub(a).normalize(), elbow.sub(a).normalize());
  rotateBoneWorldQ(arm.upper, _iq);
  // forearm: (c - b) -> (reach point - b)
  arm.lower.getWorldPosition(_ib);
  arm.hand.getWorldPosition(_ic);
  const reach = _ie.copy(a).addScaledVector(dir, dist);
  _iq.setFromUnitVectors(_ic.sub(_ib).normalize(), reach.sub(_ib).normalize());
  rotateBoneWorldQ(arm.lower, _iq);
}

/** Bone pose snapshot: a temporary mixer used for measuring must not leave its pose behind (the real mixer
 * only rewrites values that change, so a stale pose would stick on bones with constant tracks). */
function snapshotPose(bones) { return bones.map((b) => [b.position.clone(), b.quaternion.clone(), b.scale.clone()]); }
function restorePose(bones, snap) {
  for (let i = 0; i < bones.length; i++) { const s = snap[i]; bones[i].position.copy(s[0]); bones[i].quaternion.copy(s[1]); bones[i].scale.copy(s[2]); }
}

/** Classes held with both hands at the shoulder (everything but pistols). */
const TWO_HANDED = new Set(['smg', 'ar', 'rifle', 'shotgun', 'sniper']);
const RIFLE_FRAMES = new Map();   // character key -> {off: grip offset from the chest in root space (aim pose)}
const _rp = new THREE.Vector3(), _rq = new THREE.Vector3(), _rt = new THREE.Vector3(), _rPole = new THREE.Vector3();
const _rEuler = new THREE.Euler();

/**
 * glTF gives every skinned part (legs, body, head...) its own Skeleton over the same bones, so each part
 * recomputed and re-uploaded the same bone matrices every frame (9x per soldier). Parts whose skeletons are
 * identical share one: same pose, a fraction of the per-frame skinning work.
 */
export function shareSkeletons(root) {
  const meshes = [];
  root.traverse((o) => { if (o.isSkinnedMesh && o.skeleton) meshes.push(o); });
  const shared = [];
  for (const m of meshes) {
    const sk = m.skeleton;
    const same = shared.find((x) => x.bones.length === sk.bones.length && x.bones.every((b, i) => b === sk.bones[i]) &&
      x.boneInverses.every((inv, i) => inv.equals(sk.boneInverses[i]) ||
        inv.elements.every((v, k) => Math.abs(v - sk.boneInverses[i].elements[k]) < 1e-6)));
    if (same) { if (same !== sk) m.bind(same, m.bindMatrix); } else shared.push(sk);
  }
  return shared.length;
}

// ------------------------------------------------------------------ hit flash + archetype kit
// Flash: the character's meshes swap to a white-emissive twin of their material for ~60 ms (same shader
// program, so no compile hitch). Twins are shared per source material.
const FLASH_MATS = new Map();
function flashMaterial(m) {
  let f = FLASH_MATS.get(m.uuid);
  if (!f) {
    f = m.clone();
    if (f.emissive) { f.emissive = new THREE.Color(0xffffff); f.emissiveIntensity = 0.85; } else if (f.color) f.color = new THREE.Color(0xffffff);
    FLASH_MATS.set(m.uuid, f);
  }
  return f;
}
const KIT = {};
function kitAssets() {
  if (KIT.ready) return KIT;
  KIT.vest = new THREE.BoxGeometry(0.42, 0.4, 0.3);
  KIT.plate = new THREE.BoxGeometry(0.3, 0.26, 0.05);
  KIT.pad = new THREE.BoxGeometry(0.16, 0.08, 0.2);
  KIT.band = new THREE.TorusGeometry(0.128, 0.017, 6, 22);
  KIT.pouch = new THREE.BoxGeometry(0.1, 0.12, 0.07);
  KIT.vestMat = new THREE.MeshStandardMaterial({ color: 0x59626d, roughness: 0.7, metalness: 0.35 });
  KIT.plateMat = new THREE.MeshStandardMaterial({ color: 0x6d7884, roughness: 0.45, metalness: 0.6 });
  KIT.pouchMat = new THREE.MeshStandardMaterial({ color: 0x6b6a4a, roughness: 0.85, metalness: 0.05 });
  KIT.ready = true;
  return KIT;
}

// ------------------------------------------------------------------ Character
let nextCharId = 1;

export class Character {
  /**
   * key: model key (loaded). opts: {team, tint: {color, strength}, tintKey}
   */
  constructor(key, opts = {}) {
    const m = assets.model(key);
    if (!m) throw new Error(`character model not loaded: ${key}`);
    this.id = nextCharId++;
    this.key = key;
    this.team = opts.team || 'viper';
    const prep = prepare(key, m);
    this.prep = prep;
    this.root = new THREE.Group(); this.root.name = `char:${key}#${this.id}`;
    this.body = new THREE.Group();
    this.fix = new THREE.Group();
    this.root.add(this.body); this.body.add(this.fix); this.fix.add(m.scene);
    this.fix.scale.setScalar(prep.scale);
    this.fix.rotation.y = prep.facing;
    this.model = m.scene;
    this.model.traverse((o) => { if (o.isMesh && prep.hide.has(o.name)) o.visible = false; });
    if (opts.tint) applyTint(this.model, `c:${key}:${opts.tintKey || JSON.stringify(opts.tint)}`, opts.tint);
    shareSkeletons(this.model);
    this.bones = findBones(this.model, m.info);
    this.mixer = new THREE.AnimationMixer(this.model);
    this.lower = { action: null, state: '' };
    this.upper = { action: null, state: '' };
    this.weapon = null;
    this.dead = false;
    this.aimPitch = 0;
    this.bodyYaw = 0; this.bodyYawTarget = 0;
    this.flinch = 0; this.flinchVel = 0; this.flinchYaw = 0;
    this.kick = 0; this.kickVel = 0;
    this.reloadT = 0; this.reloadDur = 0;
    this.upperMode = 'aim';
    this.locoState = 'idle';
    this._acc = 0;
    this._fireT = 0;
    // bones the code turns on top of the animation every frame (restored before each mixer update)
    this._procBones = [...this.bones.spine];
    for (const arm of [this.bones.armR, this.bones.armL]) if (arm) this._procBones.push(arm.upper, arm.lower);
    this._procBase = [];
    this._rifle = null;
    this._freezeT = 0;
    this._flashT = 0;
    this._flashMeshes = null;
    this._playLower('idle', 1, 0);
    this._playUpper('aim', 0);
    this.mixer.update(0);
  }

  // ---------------------------------------------------------------- animation channels
  _resolve(state) {
    for (const s of FALLBACK[state] || [state]) if (this.prep.full[s]) return s;
    return null;
  }
  _clip(part, state) {
    const s = this._resolve(state);
    if (!s) return null;
    return (this.prep[part] && this.prep[part][s]) || this.prep.full[s];
  }
  _swap(ch, clip, tag, fade, timeScale, syncTo = null) {
    if (!clip) return;
    const action = this.mixer.clipAction(clip);
    if (ch.action === action) { action.timeScale = timeScale; return; }
    action.enabled = true;
    action.reset();
    action.setLoop(THREE.LoopRepeat, Infinity);
    action.timeScale = timeScale;
    if (syncTo) action.time = (syncTo.time / syncTo.getClip().duration) * clip.duration;
    action.setEffectiveWeight(1);
    if (fade > 0) action.fadeIn(fade);
    action.play();
    if (ch.action) { if (fade > 0) ch.action.fadeOut(fade); else ch.action.stop(); }
    ch.action = action;
    ch.state = tag;
  }
  _playLower(state, timeScale = 1, fade = 0.2) {
    const split = this.prep.upperSet.size > 0;
    this._swap(this.lower, this._clip(split ? 'lower' : 'full', state), state, fade, timeScale);
    this.locoState = state;
  }
  _playUpper(mode, fade = 0.15) {
    if (!this.prep.upperSet.size) return;    // no split possible: the lower channel plays full clips
    let clip, tag;
    if (mode === 'loco') { clip = this._clip('upper', this.locoState); tag = 'loco:' + this.locoState; }
    else if (mode === 'shoot') {
      const which = this.locoState !== 'idle' && this.prep.full.runShoot ? 'runShoot' : 'shoot';
      clip = this._clip('upper', which); tag = 'shoot:' + which;
    } else { clip = this._clip('upper', 'aim'); tag = 'aim'; }
    const hold = tag === 'aim' && this.prep.aimHold;
    if (this.upper.state === tag && this.upper.action) {
      if (mode === 'loco' && this.lower.action) this.upper.action.timeScale = this.lower.action.timeScale;
      return;
    }
    this._swap(this.upper, clip, tag, fade, hold ? 0 : mode === 'loco' && this.lower.action ? this.lower.action.timeScale : 1,
      mode === 'loco' ? this.lower.action : null);
  }

  /**
   * Locomotion. speed m/s; moveAngle = movement direction relative to where the character aims
   * (0 forward, +PI/2 right, PI back). Picks clip + playback speed and turns the legs.
   */
  setLocomotion(speed, moveAngle = 0) {
    if (this.dead) return;
    let state = 'idle', ts = 1, yaw = 0;
    if (speed > 0.15) {
      const a = angleWrap(moveAngle);
      const abs = Math.abs(a);
      if (abs < 0.6) {
        state = speed > 2.4 ? 'run' : 'walk';
        yaw = a;
      } else if (abs < 2.35) {
        if (this.prep.hasStrafe) { state = a > 0 ? 'right' : 'left'; yaw = (a > 0 ? a - Math.PI / 2 : a + Math.PI / 2) * 0.6; }
        else { state = speed > 2.4 ? 'run' : 'walk'; yaw = clamp(a, -1.3, 1.3); }
      } else {
        const rev = angleWrap(a - Math.PI);
        if (this.prep.hasBack) { state = 'back'; yaw = clamp(rev, -0.6, 0.6); }
        else { state = speed > 2.4 ? 'run' : 'walk'; yaw = clamp(rev, -0.8, 0.8); ts = -1; }
      }
      const nat = NATURAL_SPEED[state] || NATURAL_SPEED.run;
      ts *= clamp(speed / nat, 0.55, 1.6);
    }
    // moveAngle is measured toward the character's right (-X); a positive rotation.y turns toward its left
    // (+X), so the legs turn by -yaw to face the way they walk (they used to turn the opposite way)
    this.bodyYawTarget = -yaw;
    if (state !== this.locoState || !this.lower.action) this._playLower(state, ts);
    else this.lower.action.timeScale = ts;
    this._playUpper(this.upperMode);
  }

  /** Upper body: 'aim' (gun up), 'shoot' (firing loop), 'loco' (relaxed, follows the legs). */
  setUpper(mode) {
    if (this.dead) return;
    this.upperMode = mode;
    this._playUpper(mode);
  }

  /** Vertical aim in radians (+ up). */
  setAim(pitch) { this.aimPitch = clamp(pitch, -1.1, 1.1); }

  /** Torso flinch from a hit (dirLocalX: -1 left .. 1 right). */
  playHit(strength = 1, dirLocalX = 0) {
    if (this.dead) return;
    this.flinchVel -= 6 * strength;
    this.flinchYaw += 0.25 * strength * (dirLocalX || (Math.random() - 0.5));
  }

  /** Weapon kick (1 = rifle shot). */
  recoil(amount = 1) { this.kickVel += 9 * amount; this._fireT = 0.25; }

  /** Tilt the weapon for a reload lasting `duration` seconds. */
  reloadAnim(duration) { this.reloadT = 0; this.reloadDur = Math.max(0.2, duration); }
  cancelReload() { this.reloadDur = 0; }

  /** Play the death clip. Returns its duration (s). */
  die() {
    if (this.dead) return 0;
    this.dead = true;
    this.cancelReload();
    // a shouldered gun is placed by code each frame: hand it to the right hand so it falls with the body
    if (this._rifle && this.weapon && this.bones.handR) { this.root.updateMatrixWorld(true); this.bones.handR.attach(this.weapon.socket); this._rifle = null; }
    const clip = this.prep.full.death;
    this.body.rotation.y = 0;
    if (!clip) { // no death clip: tip over
      this._fall = 0;
      return 1.0;
    }
    this.mixer.stopAllAction();
    const a = this.mixer.clipAction(clip);
    a.reset(); a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; a.play();
    return clip.duration;
  }

  // ---------------------------------------------------------------- weapon
  /** Hold a weapon (key from the manifest, class for sizing). Returns the weaponModel record. */
  attachWeapon(key, cls, opts = {}) {
    this.detachWeapon();
    const w = weaponModel(key, cls, opts);
    if (!w) return null;
    const hand = this.bones.handR;
    const socket = new THREE.Group();
    socket.name = 'weapon-socket';
    const chest = this.bones.spine[this.bones.spine.length - 1];
    this._rifle = null;
    if (TWO_HANDED.has(cls) && this.bones.armR && this.bones.armL && chest) {
      // long guns: shouldered in front of the chest, aimed with the body, both hands placed on it by IK
      // (the rig's clips are one-handed pistol poses: holding a rifle at arm's length looked broken)
      const frame = this._solveRifleFrame(chest);
      const grip = WEAPON_FIT[cls] ? WEAPON_FIT[cls].grip : 0.38;
      const len = WEAPON_LENGTH[cls] || 0.9;
      this._rifle = { chest, off: frame.off.clone(), socket, lowReady: 0,
        // stock against the shoulder: the grip sits ~ (grip fraction x length) in front of the shoulder
        // (these rigs have short, stylised arms: the gun sits close so both hands reach it)
        fwd: clamp(grip * len * 0.62, 0.15, 0.24),
        fore: new THREE.Vector3(0, -0.035, clamp((0.55 - grip) * len, 0.1, 0.2)) };
      this.root.add(socket);
      socket.add(w.root);
      this.weapon = { ...w, socket };
      this._rifleHold(0);
      return this.weapon;
    }
    if (!hand) { // no hand bone: hold it in front of the chest
      socket.position.set(0.18, 1.3, 0.35);
      this.body.add(socket);
    } else {
      const t = this._solveSocket(hand);
      socket.position.copy(t.position);
      socket.quaternion.copy(t.quaternion);
      socket.scale.copy(t.scale);
      hand.add(socket);
    }
    socket.add(w.root);
    this.weapon = { ...w, socket };
    return this.weapon;
  }
  /** Hand-local grip transform so the barrel points along the character's forward in the aim pose (cached per model). */
  _solveSocket(hand) {
    if (SOCKETS.has(this.key)) return SOCKETS.get(this.key);
    const snap = snapshotPose(this.bones.all);
    const tmp = new THREE.AnimationMixer(this.model);
    const clip = this.prep.full[this._resolve('aim')];
    if (clip) { tmp.clipAction(clip).play(); tmp.update(Math.min(0.2, clip.duration * 0.25)); }
    const yaw = this.body.rotation.y;
    this.body.rotation.y = 0;
    this.root.updateMatrixWorld(true);
    hand.getWorldPosition(_v1);
    this.root.getWorldQuaternion(_q1);
    _m2.compose(_v1, _q1, _one);
    _m1.copy(hand.matrixWorld).invert().multiply(_m2);
    const t = { position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), scale: new THREE.Vector3() };
    _m1.decompose(t.position, t.quaternion, t.scale);
    const cf = CHARACTER_FIT[this.key] || {};
    if (cf.weaponOffset) t.position.add(_v2.fromArray(cf.weaponOffset).multiplyScalar(t.scale.x));
    if (cf.weaponRot) t.quaternion.multiply(_q2.setFromEuler(new THREE.Euler(...cf.weaponRot)));
    this.body.rotation.y = yaw;
    tmp.stopAllAction();
    tmp.uncacheRoot(this.model);
    restorePose(this.bones.all, snap);  // back to this character's own pose
    this.root.updateMatrixWorld(true);
    SOCKETS.set(this.key, t);
    return t;
  }
  /** Chest + right shoulder in root space in the aim pose (cached per model). */
  _solveRifleFrame(chest) {
    if (RIFLE_FRAMES.has(this.key)) return RIFLE_FRAMES.get(this.key);
    const snap = snapshotPose(this.bones.all);
    const tmp = new THREE.AnimationMixer(this.model);
    const clip = this.prep.full[this._resolve('aim')];
    if (clip) { tmp.clipAction(clip).play(); tmp.update(0); }
    const yaw = this.body.rotation.y;
    this.body.rotation.y = 0;
    const saved = this.root.matrixWorld.clone();
    this.root.updateMatrixWorld(true);
    const c = this.root.worldToLocal(chest.getWorldPosition(new THREE.Vector3()));
    const sh = this.root.worldToLocal(this.bones.armR.upper.getWorldPosition(new THREE.Vector3()));
    // grip: a little inside the right shoulder joint, just below it, forward (z added per weapon)
    const grip = new THREE.Vector3(sh.x * 0.85, sh.y - 0.12, sh.z);
    const frame = { off: grip.sub(c) };
    this.body.rotation.y = yaw;
    this.root.matrixWorld.copy(saved);
    tmp.stopAllAction();
    tmp.uncacheRoot(this.model);
    restorePose(this.bones.all, snap);
    this.root.updateMatrixWorld(true);
    RIFLE_FRAMES.set(this.key, frame);
    return frame;
  }

  /** Per frame: place the shouldered long gun along the aim and put both hands on it. */
  _rifleHold(dt) {
    const R = this._rifle;
    if (!R || this.dead) return;
    const sprint = this.upperMode === 'loco' && this.locoState === 'run' ? 1 : 0;
    R.lowReady += (sprint - R.lowReady) * Math.min(1, dt * 8);
    this.root.updateMatrixWorld(true);
    const pitch = this.aimPitch + this.flinch * 0.08;
    const ct = this.root.worldToLocal(R.chest.getWorldPosition(_rp));
    // grip offset pivots with the aim pitch around the chest
    _rEuler.set(-pitch, 0, 0);
    const off = _rq.copy(R.off).setZ(R.off.z + R.fwd).applyEuler(_rEuler);
    R.socket.position.copy(ct).add(off);
    R.socket.position.y -= R.lowReady * 0.08;
    R.socket.rotation.set(-pitch + R.lowReady * 0.55, R.lowReady * 0.5, R.lowReady * 0.15);
    R.socket.updateMatrixWorld(true);
    // hands: wrists just behind / below the grip points (the palm is ahead of the wrist joint)
    const q = this.root.quaternion;
    const w = this.weapon.root;
    w.updateMatrixWorld(true);
    _rt.set(0, -0.03, -0.06);
    w.localToWorld(_rt);
    _rPole.set(-0.8, -1, -0.35).applyQuaternion(q);
    solveArmIK(this.bones.armR, _rt, _rPole);
    _rt.copy(R.fore).add(_rp.set(0.02, -0.02, -0.06));
    w.localToWorld(_rt);
    _rPole.set(0.55, -1, -0.2).applyQuaternion(q);
    solveArmIK(this.bones.armL, _rt, _rPole);
  }

  detachWeapon() {
    if (!this.weapon) return;
    this.weapon.socket.removeFromParent();
    this.weapon = null;
    this._rifle = null;
  }
  muzzlePos(out) { if (this.weapon) return this.weapon.muzzle.getWorldPosition(out); return this.chestPos(out); }
  muzzleDir(out) {
    if (!this.weapon) return out.set(0, 0, 1).applyQuaternion(this.root.quaternion);
    this.weapon.muzzle.getWorldQuaternion(_q1);
    return out.set(0, 0, 1).applyQuaternion(_q1);
  }
  ejectPos(out) { if (this.weapon) return this.weapon.eject.getWorldPosition(out); return this.chestPos(out); }

  // ---------------------------------------------------------------- body points (world)
  headPos(out) {
    if (this.bones.head) { this.bones.head.getWorldPosition(out); out.y += 0.09; return out; }
    return out.copy(this.root.position).setY(this.root.position.y + TARGET_HEIGHT - 0.12);
  }
  chestPos(out) {
    if (this.bones.neck && this.bones.hips) {
      this.bones.neck.getWorldPosition(out);
      this.bones.hips.getWorldPosition(_v3);
      return out.lerp(_v3, 0.45);
    }
    return out.copy(this.root.position).setY(this.root.position.y + 1.25);
  }

  setVisible(v) { this.root.visible = v; }

  /** Hitstop: hold the current pose for `sec` (kill confirmation). */
  freeze(sec = 0.05) { this._freezeT = Math.max(this._freezeT, sec); }

  /** White emissive flash for `sec` on a hit. */
  flash(sec = 0.06) {
    if (!this._flashMeshes) {
      this._flashMeshes = [];
      this.model.traverse((o) => { if (o.isMesh && o.visible && !Array.isArray(o.material) && o.material) this._flashMeshes.push([o, o.material]); });
    }
    if (this._flashT <= 0) for (const e of this._flashMeshes) { e[1] = e[0].material; e[0].material = flashMaterial(e[1]); }
    this._flashT = sec;
  }
  _endFlash() { if (this._flashMeshes) for (const [o, m] of this._flashMeshes) o.material = m; this._flashT = 0; }

  /**
   * Readable archetype kit on the existing soldier mesh (no new models): 'heavy' plate carrier + shoulder pads,
   * 'rusher' red helmet band (own material so it can pulse), 'grenadier' grenade pouches. Returns {stripe} for the rusher.
   */
  addKit(kind) {
    const K = kitAssets(), b = this.bones;
    const chest = b.spine.length ? b.spine[b.spine.length - 1] : b.hips;
    const out = {};
    this.root.updateMatrixWorld(true);
    const fwd = _v1.set(0, 0, 1).applyQuaternion(this.root.getWorldQuaternion(_q1));
    const place = (mesh, bone, worldPos) => {
      mesh.position.copy(worldPos);
      mesh.quaternion.copy(_q1);
      mesh.castShadow = true;
      this.root.parent ? this.root.parent.add(mesh) : this.root.add(mesh);
      (bone || this.root).attach(mesh);          // keeps the world transform, then follows the bone
      this._flashMeshes = null;
    };
    if (kind === 'heavy' && chest) {
      this.chestPos(_v2);
      place(new THREE.Mesh(K.vest, K.vestMat), chest, _v2.clone().addScaledVector(fwd, 0.02));
      place(new THREE.Mesh(K.plate, K.plateMat), chest, _v2.clone().addScaledVector(fwd, 0.18).setY(_v2.y + 0.06));
      const right = _v3.crossVectors(fwd, UP).normalize();
      if (b.neck) {
        b.neck.getWorldPosition(_v2);
        for (const sd of [-1, 1]) place(new THREE.Mesh(K.pad, K.vestMat), chest, _v2.clone().addScaledVector(right, 0.2 * sd).setY(_v2.y - 0.06));
      }
    } else if (kind === 'rusher' && b.head) {
      const mat = new THREE.MeshStandardMaterial({ color: 0xd8261c, roughness: 0.5, metalness: 0.1, emissive: new THREE.Color(0x8a0d06), emissiveIntensity: 0.6 });
      const band = new THREE.Mesh(K.band, mat);
      this.headPos(_v2);
      place(band, b.head, _v2.setY(_v2.y + 0.02));
      band.quaternion.multiply(_q2.setFromAxisAngle(_v3.set(1, 0, 0), Math.PI / 2));   // lie flat around the head
      out.stripe = mat;
      this._ownMats = [mat];
    } else if (kind === 'grenadier' && chest) {
      this.chestPos(_v2);
      const right = _v3.crossVectors(fwd, UP).normalize();
      for (const sd of [-1, 0, 1]) place(new THREE.Mesh(K.pouch, K.pouchMat), chest, _v2.clone().addScaledVector(fwd, 0.17).addScaledVector(right, 0.11 * sd).setY(_v2.y - 0.12));
    }
    // act boss: amber command band (reads on night maps, no gore / no sticker look)
    if (kind === 'boss' && b.head) {
      const mat = new THREE.MeshStandardMaterial({ color: 0xe0a030, roughness: 0.45, metalness: 0.2, emissive: new THREE.Color(0xa86a10), emissiveIntensity: 0.9 });
      const band = new THREE.Mesh(K.band, mat);
      this.headPos(_v2);
      place(band, b.head, _v2.setY(_v2.y + 0.04));
      band.quaternion.multiply(_q2.setFromAxisAngle(_v3.set(1, 0, 0), Math.PI / 2));
      out.bossBand = mat;
      this._ownMats = (this._ownMats || []).concat(mat);
    }
    return out;
  }

  // ---------------------------------------------------------------- per frame
  /** far=true: animate at ~30 Hz (distant characters). */
  update(dt, far = false) {
    if (far) {
      this._acc += dt;
      if (this._acc < 1 / 30) { this._weaponAnim(dt); return; }
      dt = this._acc;
    }
    this._acc = 0;
    if (this._flashT > 0) { this._flashT -= dt; if (this._flashT <= 0) this._endFlash(); }
    if (this._freezeT > 0) { this._freezeT -= dt; return; }
    if (this._fireT > 0) this._fireT -= dt;
    // The mixer only writes a bone when its animated value changes (three.js PropertyMixer), so the
    // procedural spine twist/pitch from the last frame must be undone first or it piles up every frame
    // (the body corkscrews and folds over). Restore the mixer's own pose, animate, then save it again.
    const pb = this._procBones, base = this._procBase;
    for (let i = 0; i < pb.length; i++) if (base[i]) pb[i].quaternion.copy(base[i]);
    this.mixer.update(dt);
    for (let i = 0; i < pb.length; i++) (base[i] || (base[i] = new THREE.Quaternion())).copy(pb[i].quaternion);
    if (this.dead) {
      if (this._fall !== undefined && this._fall < 1) { this._fall = Math.min(1, this._fall + dt * 2.2); this.body.rotation.x = -this._fall * Math.PI / 2; }
      return;
    }
    this._procedural(dt);
    this._weaponAnim(dt);
    this._rifleHold(dt);
  }

  _procedural(dt) {
    this.bodyYaw = dampAngle(this.bodyYaw, this.bodyYawTarget, 9, dt);
    this.body.rotation.y = this.bodyYaw;
    // flinch spring (critically damped-ish)
    this.flinchVel += (-this.flinch * 160 - this.flinchVel * 18) * dt;
    this.flinch += this.flinchVel * dt;
    this.flinchYaw *= Math.exp(-dt * 8);
    const spine = this.bones.spine;
    if (!spine.length) return;
    this.root.updateMatrixWorld(true);
    // aim axis: root forward x up (rotating about it by +a looks up)
    _v1.set(0, 0, 1).applyQuaternion(this.root.getWorldQuaternion(_q1));
    _v2.crossVectors(_v1, UP).normalize();
    const n = spine.length;
    const twist = (-this.bodyYaw + this.flinchYaw) / n;
    const pitch = (this.aimPitch + this.flinch * 0.08) / n;
    for (const b of spine) {
      rotateBoneWorld(b, UP, twist);
      rotateBoneWorld(b, _v2, pitch);
    }
  }

  _weaponAnim(dt) {
    if (!this.weapon) return;
    this.kickVel += (-this.kick * 260 - this.kickVel * 24) * dt;
    this.kick += this.kickVel * dt;
    const r = this.weapon.root;
    let dip = 0;
    if (this.reloadDur > 0) {
      this.reloadT += dt;
      const p = Math.min(1, this.reloadT / this.reloadDur);
      dip = Math.sin(p * Math.PI);
      if (p >= 1) this.reloadDur = 0;
    }
    r.position.set(0, -0.05 * dip, -0.045 * this.kick);
    r.rotation.set(0.7 * dip - 0.09 * this.kick, 0, 0.55 * dip);
  }

  dispose() {
    this._endFlash();
    if (this._ownMats) for (const m of this._ownMats) m.dispose();
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.model);
    this.detachWeapon();
    this.root.removeFromParent();
  }
}

/** Forget cached analysis (e.g. after changing WEAPON_FIT at runtime while tuning). */
export function clearFitCache() { WEAPON_GEOM.clear(); PREP.clear(); SOCKETS.clear(); }
