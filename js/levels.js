// levels.js - the three maps (built from data: ground, walls, props at real-world size, lights,
// spawn points, patrol routes, guard posts, bomb sites, flag bases), the 12-operation campaign,
// Quick Play definitions and the 3-star rules.
//
// Prop colliders are computed from the model sizes measured by inspect_glbs.py (raw/INSPECT.txt),
// so the level plays the same whether or not a model file is present: a missing model is replaced
// by a plain box of the same size (the game stays playable and the AI keeps its cover).

import * as THREE from 'three';
import { TUNING } from './config.js';
import { world } from './world.js';
import { assets } from './assets.js';
import { engine } from './engine.js';
import { seededRandom, hashString } from './util.js';

const V = (x, z) => new THREE.Vector3(x, 0, z);
const Q = Math.PI / 2;

/** Model sizes [x, y, z] in model units, from raw/INSPECT.txt (manifest info wins when present). */
export const PROP_DIMS = {
  sandbags: [3.162, 1.194, 0.775], sandbags_small: [2.315, 0.932, 0.747],
  barrel: [1.043, 1.347, 1.034], barrel_explosive: [0.785, 1.024, 0.785],
  crate1: [0.824, 0.824, 0.824], crate2: [0.16, 0.16, 0.16],
  container_a: [4.359, 2.131, 2.09], container_red: [5.708, 2.603, 2.559], container_green: [5.709, 2.603, 2.561],
  container_small: [2.194, 2.131, 2.09],
  building_big: [4.705, 5.677, 4.391], building_a: [4.644, 5.487, 3.856], townhouse: [7.991, 4.671, 2.744],
  tank: [17.679, 4.62, 10.093], bomb: [0.822, 0.741, 0.663], flag: [1.411, 2.332, 0.38],
};
/** Scale per prop so it sits at a believable size next to 1.8 m soldiers. */
export const PROP_SCALE = {
  barrel: 0.72, barrel_explosive: 0.88, crate1: 1.15, crate2: 3.6, container_a: 1.2, container_small: 1.1,
  building_big: 1.25, building_a: 1.25, townhouse: 1.2, tank: 0.55, bomb: 0.55, flag: 1,
};
/** Fallback colour of the stand-in box when a prop model is missing. */
const BOX_SET = { container: 'corrugated_iron', sandbag: 'coast_sand_03', crate: 'metal_plate', barrel: 'metal_plate',
  building: 'concrete_block_wall', townhouse: 'concrete_block_wall', tank: 'metal_plate' };

/**
 * World size (m) of a prop after its scale: [w, h, d]. The layouts below were designed with PROP_DIMS (the real
 * models); inspector info from the manifest is only used for props not in that table.
 */
export function propSize(key, scale = PROP_SCALE[key] ?? 1) {
  const info = assets.info(key);
  const d = PROP_DIMS[key] || (info && Array.isArray(info.size) && info.size.length === 3 && info.size) || [1, 1, 1];
  return [d[0] * scale, d[1] * scale, d[2] * scale];
}

/**
 * Place a prop: [key, x, z, quarterTurns, {y, scale, dynamic, cover, collide}]. Returns {object, colliders, key}.
 * The collider is the model's box (rotated by whole quarter turns), built from its measured size.
 */
export function placeProp(key, x, z, turns = 0, o = {}) {
  const scale = o.scale ?? PROP_SCALE[key] ?? 1;
  const [w, h, d] = propSize(key, scale);
  const y = o.y || 0;
  const rot = turns * Q;
  const local = [[[-w / 2, 0, -d / 2], [w / 2, h, d / 2]]];
  const res = world.addProp(key, [x, y, z], rot, { scale, colliders: local, dynamic: !!o.dynamic, cover: o.cover, collide: o.collide });
  if (res) return { ...res, key };
  // model missing: same-size box so collisions, cover and navigation do not change
  if (o.collide === false) return { object: null, colliders: [], key };
  const set = Object.entries(BOX_SET).find(([k]) => key.includes(k));
  const sw = turns % 2 ? d : w, sd = turns % 2 ? w : d;
  const wall = world.addWall([x - sw / 2, y, z - sd / 2], [x + sw / 2, y + h, z + sd / 2], set ? set[1] : 'concrete_block_wall', { cover: o.cover });
  return { object: wall.mesh, colliders: wall.collider ? [wall.collider] : [], key, standIn: true };
}

// ------------------------------------------------------------------ environments
const ENV = {
  day: {
    hdri: 'kloppenheim_02_puresky', exposure: 1.0, envIntensity: 0.9, bgIntensity: 1.0,
    fog: { color: 0xa9b8c6, density: 0.0075 },
    sun: { color: 0xfff1dc, intensity: 3.0, dir: [0.42, 0.8, 0.3] },
    hemi: { sky: 0xbcd2ff, ground: 0x4a4339, intensity: 0.55 },
    rim: { color: 0xcfe0ff, intensity: 0.6 }, visibility: 1, ambience: 'wind', lights: false,
  },
  dusk: {
    hdri: 'abandoned_tank_farm_04', exposure: 1.05, envIntensity: 0.85, bgIntensity: 0.95,
    fog: { color: 0xc49a76, density: 0.0095 },
    sun: { color: 0xffad6b, intensity: 2.3, dir: [-0.72, 0.34, 0.42] },
    hemi: { sky: 0xffcfa3, ground: 0x4d3a2a, intensity: 0.5 },
    rim: { color: 0xffd2a8, intensity: 0.75 }, bloom: { strength: 0.36 }, visibility: 0.9, ambience: 'wind', lights: true, lightMul: 0.5,
  },
  night: {
    hdri: 'courtyard_night', exposure: 1.0, envIntensity: 0.55, bgIntensity: 0.55,
    fog: { color: 0x18202c, density: 0.016 },
    sun: { color: 0x9fb4ff, intensity: 0.6, dir: [-0.3, 0.9, 0.25] },        // moonlight
    hemi: { sky: 0x3a4866, ground: 0x16140f, intensity: 0.42 },
    rim: { color: 0x8fb0ff, intensity: 0.55 }, bloom: { strength: 0.5, radius: 0.5 }, visibility: 0.75, ambience: 'night', lights: true, lightMul: 1,
  },
};

// ------------------------------------------------------------------ map data
/*
 * props: [key, x, z, quarterTurns, opts]; explosive barrels are dynamic (they disappear when shot).
 * walls: [min, max, textureSet, opts]. lights: [poleX, poleZ, targetX, targetZ, priority].
 * Points: +Z is north (VIPER side), the player starts in the south facing north (yaw 0).
 */
const HARBOR = {
  id: 'harbor', name: 'Harbor', desc: 'A container port on the quay. Long lanes between stacked boxes, a warehouse and an office block.',
  bounds: { minX: -36, minZ: -38, maxX: 36, maxZ: 38 }, ground: { set: 'asphalt_floor', tile: 6, surface: 'concrete' },
  patches: [{ set: 'concrete_floor_02', rect: [-36, 28, 36, 38], tile: 4 }],
  border: { set: 'concrete_block_wall', height: 3.2, north: 'quay' },
  variants: { day: 'day', night: 'night' }, defaultVariant: 'day',
  walls: [],
  props: [
    // south row (long side east-west)
    ['container_red', -22, -14, 0], ['container_green', -10, -14, 0], ['container_green', -10, -14, 0, { y: 2.603 }],
    ['container_a', 4, -14, 0], ['container_red', 18, -14, 0],
    // middle row (long side north-south): lanes between
    ['container_green', -24, 2, 1], ['container_red', -12, 2, 1], ['container_red', -12, 2, 1, { y: 2.603 }],
    ['container_a', 0, 4, 1], ['container_red', 12, 2, 1], ['container_green', 12, 2, 1, { y: 2.603 }], ['container_green', 24, 2, 1],
    // north row
    ['container_green', -16, 16, 0], ['container_red', 2, 17, 0], ['container_red', 2, 17, 0, { y: 2.603 }], ['container_a', 18, 16, 0],
    ['container_small', -30, -2, 0], ['container_small', 30, -10, 1],
    // spawn cover: the player starts out of sight and picks a lane
    ['container_red', -5.7, -28, 0], ['container_green', 0, -28, 0], ['container_red', 5.7, -28, 0],
    ['building_a', -28, -27, 0], ['building_big', 28, 24, 0], ['townhouse', -26, 30, 0],
    ['sandbags', -6, -25, 0], ['sandbags', 7, -25, 0], ['sandbags', -8, 25, 0], ['sandbags', 8, 25, 0],
    ['sandbags_small', 0, 22, 0], ['sandbags_small', -20, 8, 1], ['sandbags_small', 20, 11, 1],
    ['crate1', -4, -6, 0], ['crate1', -2.9, -6, 0], ['crate1', -3.45, -6, 0, { y: 0.95 }], ['crate1', 6, 9, 0], ['crate1', 6, 10, 0],
    ['crate1', -27, 12, 0], ['crate1', 27, -20, 0], ['crate1', 15, -24, 0], ['crate2', -1.6, -6.2, 0], ['crate2', 26, -19.8, 0],
    ['barrel', -30, 6, 0], ['barrel', -30, 7, 0], ['barrel', 31, 15, 0], ['barrel', 9, -20, 0],
    ['barrel_explosive', -14.5, -11.6, 0, { dynamic: true }], ['barrel_explosive', 9.7, 5.5, 0, { dynamic: true }],
    ['barrel_explosive', -3, 20, 0, { dynamic: true }], ['barrel_explosive', 22, 9, 0, { dynamic: true }],
  ],
  lights: [[-17, -20, -10, -8, 2], [17, -20, 10, -8, 2], [-31, 12, -18, 8, 3], [33, 12, 16, 10, 3], [-12, 27, -2, 19, 1], [14, 28, 6, 18, 1]],
  points: {
    spawn_onyx: [V(0, -34), V(-3, -33), V(3, -33), V(-6, -32), V(6, -32), V(-4.5, -35), V(4.5, -35)],
    spawn_viper: [V(0, 34), V(-4, 34), V(4, 34), V(-8, 33), V(8, 33), V(-14, 33), V(14, 33), V(18, 30), V(-18, 34)],
    sites: { A: V(-18, 8), B: V(16, 10) },
    flags: { onyx: V(0, -31), viper: V(0, 30) },
    guards: [[-6, 26.5, Math.PI], [8, 26.5, Math.PI], [0, 23.5, Math.PI], [-18, 10, Math.PI], [16, 12.5, Math.PI],
      [28, 18, Math.PI * 1.1], [-27, 20, Math.PI * 0.9], [2, 21, Math.PI]],
    routes: {
      west: [V(-30, 20), V(-29, 4), V(-20, -6), V(-17, 10)],
      east: [V(31, 10), V(27, -4), V(14, -8), V(16, 8)],
      center: [V(-4, 26), V(-6, 10), V(5, -3), V(7, 12)],
      north: [V(-12, 30), V(12, 30), V(20, 20), V(-20, 22)],
    },
  },
};

const OUTPOST = {
  id: 'outpost', name: 'Outpost', desc: 'A desert compound at dusk. A walled fort with a fuel depot and a comms post, a tank parked outside.',
  bounds: { minX: -36, minZ: -38, maxX: 36, maxZ: 38 }, ground: { set: 'coast_sand_03', tile: 5, surface: 'sand' },
  patches: [{ set: 'concrete_floor_02', rect: [-20, 4, 20, 30], tile: 4 }],
  border: { set: 'corrugated_iron', height: 2.8 },
  variants: { dusk: 'dusk' }, defaultVariant: 'dusk',
  walls: [
    // compound: gates in the south (x -3..3), west (z 13..18) and east (z 10..15)
    [[-20, 0, 4], [-3, 2.5, 4.5], 'concrete_block_wall'], [[3, 0, 4], [20, 2.5, 4.5], 'concrete_block_wall'],
    [[-20, 0, 4.5], [-19.5, 2.5, 13], 'concrete_block_wall'], [[-20, 0, 18], [-19.5, 2.5, 30], 'concrete_block_wall'],
    [[19.5, 0, 4.5], [20, 2.5, 10], 'concrete_block_wall'], [[19.5, 0, 15], [20, 2.5, 30], 'concrete_block_wall'],
    [[-20, 0, 29.5], [20, 2.5, 30], 'concrete_block_wall'],
    // spawn cover
    [[-13, 0, -26.6], [13, 2.4, -26], 'corrugated_iron'],
  ],
  props: [
    ['building_a', -11, 22, 0], ['townhouse', 9, 25, 0],
    ['barrel', 14, 10, 0], ['barrel', 14.8, 10, 0], ['barrel', 14, 10.8, 0], ['barrel', 15.6, 10.4, 0],
    ['barrel_explosive', 10.5, 9.5, 0, { dynamic: true }], ['barrel_explosive', 13, 14.5, 0, { dynamic: true }],
    ['container_small', -15, 13, 0], ['sandbags', 0, 12, 0], ['sandbags_small', -4, 18, 0], ['sandbags_small', 5, 17, 0],
    ['crate1', -17, 7, 0], ['crate1', -16, 7, 0], ['crate1', 17, 6, 0], ['crate1', 17, 7, 0], ['crate2', 16.4, 8, 0],
    // outside the walls
    ['tank', -20, -12, 0], ['container_small', 8, -8, 1], ['container_small', -4, -18, 0], ['container_small', 20, -20, 1],
    ['container_small', 28, 2, 0], ['container_a', 24, -6, 1], ['building_big', -28, -28, 0],
    ['sandbags', 0, -4, 0], ['sandbags_small', -10, -2, 0], ['sandbags_small', 12, 0, 0],
    ['sandbags', -28, 10, 1], ['sandbags', 28, 14, 1],
    ['barrel', -6, -12, 0], ['barrel', 16, -12, 0], ['barrel', -30, 24, 0],
    ['barrel_explosive', -13, -16, 0, { dynamic: true }], ['barrel_explosive', 26, -2, 0, { dynamic: true }],
    ['crate1', 4, -22, 0], ['crate1', 5, -22, 0], ['crate1', -24, 0, 0],
  ],
  lights: [[-4, 3.2, 0, 10, 2], [4, 3.2, 8, 12, 2], [-21, 15.5, -14, 16, 1], [21, 12.5, 14, 12, 1]],
  points: {
    spawn_onyx: [V(0, -34), V(-3, -33), V(3, -33), V(-6, -32), V(6, -32), V(-9, -33), V(9, -33)],
    spawn_viper: [V(0, 27), V(-3, 27), V(2.5, 27.5), V(-6, 27), V(-16, 26), V(16, 21), V(-16, 18.5), V(16, 18)],
    sites: { A: V(12, 12), B: V(-12, 10) },
    flags: { onyx: V(0, -31), viper: V(-2, 25) },
    guards: [[0, 13.4, Math.PI], [-5, 6, Math.PI], [5, 6, Math.PI], [-12, 15.5, Math.PI], [12, 16, Math.PI],
      [-26.6, 10, Math.PI * 0.8], [0, -2.5, Math.PI], [22, -2, Math.PI], [26.6, 14, Math.PI * 1.2]],
    routes: {
      west: [V(-30, 20), V(-30, -4), V(-24, -20), V(-10, -10)],
      east: [V(30, 24), V(30, -6), V(20, -14), V(12, -6)],
      compound: [V(-15, 8), V(15, 7.5), V(16, 20), V(-16, 18)],
      gate: [V(-8, 2), V(8, 2), V(8, -12), V(-8, -12)],
    },
  },
};

const BLACKSITE = {
  id: 'blacksite', name: 'Blacksite', desc: 'A walled research facility at night. A checkpoint, a maze of containers, then the lab behind a concrete wall.',
  bounds: { minX: -34, minZ: -36, maxX: 34, maxZ: 36 }, ground: { set: 'concrete_floor_02', tile: 4, surface: 'concrete' },
  patches: [{ set: 'metal_plate', rect: [-14, 11, 14, 35], tile: 3 }],
  border: { set: 'concrete_block_wall', height: 4 },
  variants: { night: 'night' }, defaultVariant: 'night',
  walls: [
    // checkpoint barriers (low cover)
    [[-10.5, 0, -18.3], [-7.5, 1.1, -17.7], 'concrete_block_wall'], [[7.5, 0, -18.3], [10.5, 1.1, -17.7], 'concrete_block_wall'],
    [[-1.5, 0, -14.3], [1.5, 1.1, -13.7], 'concrete_block_wall'],
    // inner wall with three gates (x -21..-17, -3..3, 17..21)
    [[-34, 0, 10], [-21, 3.5, 10.6], 'concrete_block_wall'], [[-17, 0, 10], [-3, 3.5, 10.6], 'concrete_block_wall'],
    [[3, 0, 10], [17, 3.5, 10.6], 'concrete_block_wall'], [[21, 0, 10], [34, 3.5, 10.6], 'concrete_block_wall'],
    // spawn cover
    [[-10, 0, -26.7], [10, 2.6, -26.1], 'concrete_block_wall'],
  ],
  props: [
    ['container_small', -18, -18, 0], ['container_small', 18, -18, 0],
    ['container_a', -22, -4, 1], ['container_red', -10, -8, 0], ['container_green', -10, 2, 0], ['container_green', -10, 2, 0, { y: 2.603 }],
    ['container_red', 10, -8, 0], ['container_green', 10, 2, 0], ['container_red', 10, 2, 0, { y: 2.603 }], ['container_a', 22, -4, 1],
    ['container_small', 0, -3, 0], ['crate1', -3, 6, 0], ['crate1', 3, 6, 0], ['crate1', 3, 6, 0, { y: 0.95 }],
    ['barrel_explosive', -14, -3, 0, { dynamic: true }], ['barrel_explosive', 14, -3, 0, { dynamic: true }], ['barrel_explosive', 5, 8, 0, { dynamic: true }],
    ['building_big', 0, 24, 0], ['building_a', -20, 26, 0], ['building_a', 20, 26, 0],
    ['sandbags_small', -19, 13, 0], ['sandbags', 0, 14, 0], ['sandbags_small', 19, 13, 0],
    ['crate1', -8, 20, 0], ['crate1', -8, 21, 0], ['crate1', 8, 20, 0], ['crate2', 8.7, 21, 0],
    ['container_small', -10, 30, 0], ['container_small', 10, 30, 0],
    ['barrel', -30, -30, 0], ['barrel', 30, -30, 0], ['barrel', -28, 16, 0], ['barrel', 28, 16, 0],
  ],
  lights: [[-5, 12, 0, 4, 3], [5, 12, 0, 18, 2], [-26, 14, -19, 7, 2], [26, 14, 19, 7, 2], [-12, -21, -5, -14, 1], [12, -21, 5, -14, 1]],
  points: {
    spawn_onyx: [V(0, -33), V(-3, -32), V(3, -32), V(-6, -33), V(6, -33), V(-4.5, -34.5), V(4.5, -34.5)],
    spawn_viper: [V(0, 33), V(-4, 33), V(4, 33), V(-14, 32), V(14, 32), V(-26, 32), V(26, 32)],
    sites: { A: V(-12, 20), B: V(12, 20) },
    flags: { onyx: V(0, -31), viper: V(0, 31) },
    guards: [[0, 15.4, Math.PI], [-19, 14.4, Math.PI], [19, 14.4, Math.PI], [-12, 17.5, Math.PI], [12, 17.5, Math.PI],
      [0, 28.2, Math.PI], [0, -12.5, Math.PI], [-9, -16.5, Math.PI], [9, -16.5, Math.PI]],
    routes: {
      lab: [V(-12, 16), V(12, 16), V(13, 33), V(-13, 33)],
      maze: [V(-16, -6), V(-4, 4), V(16, -6), V(4, -12)],
      outer_w: [V(-28, 6), V(-28, -12), V(-20, -10)],
      outer_e: [V(28, 6), V(28, -12), V(20, -10)],
    },
  },
};

// ------------------------------------------------------------------ builder
function buildMap(map, variantKey) {
  const env = ENV[map.variants[variantKey] || map.variants[map.defaultVariant]];
  world.reset(map.bounds, map.ground.surface);
  world.addGround(map.ground.set, { tile: map.ground.tile });
  for (const p of map.patches || []) world.addGround(p.set, { rect: p.rect, tile: p.tile, y: 0.015 });
  // perimeter
  const B = map.bounds, b = map.border, t = 0.6;
  world.addWall([B.minX - t, 0, B.minZ - t], [B.maxX + t, b.height, B.minZ], b.set, { cover: false });
  world.addWall([B.minX - t, 0, B.minZ], [B.minX, b.height, B.maxZ], b.set, { cover: false });
  world.addWall([B.maxX, 0, B.minZ], [B.maxX + t, b.height, B.maxZ], b.set, { cover: false });
  if (b.north === 'quay') {
    // quay edge: a low curb you can see over, an invisible wall, dark water beyond
    world.addWall([B.minX - t, 0, B.maxZ], [B.maxX + t, 0.45, B.maxZ + 0.8], 'concrete_floor_02', { cover: false });
    world.addBox([B.minX - t, 0, B.maxZ], [B.maxX + t, 6, B.maxZ + 0.8], { cover: false, surface: 'concrete' });
    const geo = new THREE.PlaneGeometry(260, 120);
    geo.rotateX(-Math.PI / 2);
    world._owned.push(geo);
    const water = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x0b1a24, roughness: 0.12, metalness: 0.35 }));
    water.position.set(0, -0.7, B.maxZ + 60.8);
    water.name = 'water';
    water.receiveShadow = true;
    world.staticRoot.add(water);
  } else {
    world.addWall([B.minX - t, 0, B.maxZ], [B.maxX + t, b.height, B.maxZ + t], b.set, { cover: false });
  }
  for (const [min, max, set, o] of map.walls) world.addWall(min, max, set, o || {});
  const explosives = [];
  for (const [key, x, z, turns, o] of map.props) {
    const r = placeProp(key, x, z, turns || 0, o || {});
    if (key === 'barrel_explosive' && r.object && r.colliders[0]) explosives.push({ object: r.object, collider: r.colliders[0] });
  }
  // lamps: a pole with a glowing head and a spot light (night / dusk only; the light count is fixed for the level)
  const lamps = [];
  if (env.lights) {
    const headMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, emissive: 0xffe2b0, emissiveIntensity: 3.2, roughness: 0.6 });
    for (const [x, z, tx, tz, prio] of map.lights) {
      world.addWall([x - 0.14, 0, z - 0.14], [x + 0.14, 8.4, z + 0.14], 'metal_plate', { cover: false });
      const hg = new THREE.BoxGeometry(0.7, 0.18, 0.4);
      world._owned.push(hg);
      const head = new THREE.Mesh(hg, headMat);
      head.position.set(x + (tx - x) * 0.04, 8.45, z + (tz - z) * 0.04);
      head.rotation.y = Math.atan2(tx - x, tz - z);
      world.staticRoot.add(head);
      lamps.push(engine.addSpot({ position: [x, 8.3, z], target: [tx, 0, tz], color: 0xffe0b0, intensity: 95 * (env.lightMul ?? 1),
        distance: 42, angle: 0.78, penumbra: 0.55, decay: 1.4, priority: prio || 0, shadow: (prio || 0) >= 3 }));
    }
  }
  // named points
  const P = map.points;
  world.points = {
    spawn_onyx: P.spawn_onyx.map((v) => v.clone()), spawn_viper: P.spawn_viper.map((v) => v.clone()),
    sites: { A: P.sites.A.clone(), B: P.sites.B.clone() },
    flags: { onyx: P.flags.onyx.clone(), viper: P.flags.viper.clone() },
    guards: P.guards.map(([x, z, yaw]) => ({ pos: V(x, z), yaw })),
    routes: Object.fromEntries(Object.entries(P.routes).map(([k, r]) => [k, r.map((v) => v.clone())])),
    playerYaw: 0,
  };
  const baked = world.bakeStatic();
  world.buildNav();
  return { env, explosives, lamps, baked };
}

/** Every model key a map needs (props + objective models). */
function mapModels(map) { return [...new Set([...map.props.map((p) => p[0]), 'bomb', 'flag'])]; }
function mapTextures(map) {
  const s = new Set([map.ground.set, map.border.set, 'metal_plate', 'concrete_floor_02', 'concrete_block_wall', 'corrugated_iron', 'coast_sand_03']);
  for (const p of map.patches || []) s.add(p.set);
  for (const w of map.walls) s.add(w[2]);
  return [...s];
}

export const MAPS = Object.fromEntries([HARBOR, OUTPOST, BLACKSITE].map((m) => [m.id, {
  ...m,
  models: mapModels(m),
  textures: mapTextures(m),
  /** Environment definition for engine.setEnvironment (+ visibility, ambience, lights). */
  env(variant) { return ENV[m.variants[variant] || m.variants[m.defaultVariant]]; },
  /** Build into the (cleared) world. Returns {env, explosives: [{object, collider}], lamps, baked}. */
  build(variant) { return buildMap(m, variant || m.defaultVariant); },
}]));
export const VARIANT_LABEL = { day: 'Day', dusk: 'Dusk', night: 'Night' };

// ------------------------------------------------------------------ enemies
/** Weapon pools for hostiles by difficulty. */
export const ENEMY_WEAPONS = {
  easy: ['pistol_q', 'smg_q1', 'ar_q2', 'ar_q1'],
  normal: ['ar_q2', 'ar_east', 'smg_q2', 'akm', 'shotgun_q', 'ar_q1'],
  hard: ['akm', 'ar_east', 'ar_west', 'smg_west', 'shotgun_pump', 'rifle_west'],
  elite: ['ar_west', 'akm', 'rifle_west', 'smg_west', 'shotgun_pump', 'ar_q3'],
  sniper: ['sniper_q', 'sniper_east'],
};
/** Looks for hostiles per map: [characterKey, tint]. Allies wear the ONYX colours. */
// One realistic soldier model for every hostile (the cartoon soldier_cc0 - big head, no wrist bones, one-handed
// poses - looked out of place next to the others), two uniform colours per map. Night colours are kept mid-tone
// so hostiles still read against dark backgrounds.
export const ENEMY_LOOKS = {
  harbor: [['soldier_ccby', { color: 0x5d6a4a, strength: 0.35 }], ['soldier_ccby', { color: 0x6e5a44, strength: 0.4 }]],
  outpost: [['soldier_ccby', { color: 0x9c8460, strength: 0.42 }], ['soldier_ccby', { color: 0x7d6a4c, strength: 0.4 }]],
  blacksite: [['soldier_ccby', { color: 0x4b5260, strength: 0.5 }], ['soldier_ccby', { color: 0x5a4f48, strength: 0.45 }]],
};
/** Weapons per enemy archetype (heavy: hostile-only LMG; rusher: close range by difficulty). */
export const ARCH_WEAPONS = {
  heavy: { easy: ['lmg_heavy'], normal: ['lmg_heavy'], hard: ['lmg_heavy'], elite: ['lmg_heavy'] },
  rusher: { easy: ['smg_q1'], normal: ['shotgun_q', 'smg_q2'], hard: ['shotgun_pump', 'smg_west'], elite: ['shotgun_pump', 'smg_west'] },
};
/** Spawn points each archetype prefers (heavy holds ground, rushers come from patrols / reinforcements). */
export const ARCH_AT = {
  heavy: ['guard', 'site', 'flag'], rusher: ['patrol', 'spawn'], laser: ['guard', 'site', 'flag'], grenadier: ['guard', 'site', 'patrol', 'flag', 'spawn'],
};
/** Campaign archetype mix (on top of each op's sniper groups, which are always laser snipers). */
const OP_MIX = {
  op01: [],
  op02: ['heavy', 'rusher'],
  op03: ['rusher', 'rusher', 'grenadier'],
  op04: ['heavy', 'grenadier', 'rusher'],
  op05: ['heavy', 'rusher', 'grenadier'],
  op06: ['rusher', 'rusher', 'laser'],
  op07: ['heavy', 'rusher', 'rusher', 'grenadier'],
  op08: ['heavy', 'rusher', 'grenadier', 'laser'],
  op09: ['heavy', 'rusher', 'rusher', 'laser'],
  op10: ['heavy', 'heavy', 'rusher', 'grenadier'],
  op11: ['heavy', 'rusher', 'rusher', 'grenadier', 'laser'],
  op12: ['heavy', 'heavy', 'rusher', 'rusher', 'grenadier'],
};
const QP_MIX = { easy: ['rusher'], normal: ['heavy', 'rusher', 'grenadier'], hard: ['heavy', 'rusher', 'rusher', 'grenadier', 'laser'],
  elite: ['heavy', 'heavy', 'rusher', 'rusher', 'grenadier', 'laser'] };
/** The archetypes mixed into an operation (def.mix overrides). */
export function archetypeMix(def) {
  if (Array.isArray(def.mix)) return def.mix.slice();
  if (def.kind === 'campaign' || def.baseOp) return (OP_MIX[def.baseOp || def.id] || []).slice();
  return (QP_MIX[def.difficulty] || QP_MIX.normal).slice();
}

export const ALLY_LOOK = ['swat', { color: 0x2f4a66, strength: 0.4 }];
export const ALLY_WEAPONS = ['ar_q3', 'smg_west', 'ar_west'];

// ------------------------------------------------------------------ campaign
/*
 * enemies: groups {n, at: 'guard'|'patrol'|'site'|'flag'|'spawn', route?, weapons?: pool name | [ids], role?, difficulty?}
 * time: seconds (defuse: bomb timer). par: 2nd-star time. Every op unlocks the next one.
 */
const G = (n, at, extra = {}) => ({ n, at, ...extra });
export const CAMPAIGN = [
  { id: 'op01', goals: ['intel', 'par'], name: 'Cold Open', map: 'harbor', variant: 'day', mode: 'elimination', difficulty: 'easy', time: 240, par: 150, hints: true,
    brief: 'A VIPER cell is moving weapons through the container port. Clear the yard. Use the containers for cover and check your corners.',
    enemies: [G(3, 'guard'), G(2, 'patrol', { route: 'center' }), G(1, 'patrol', { route: 'east' })] },
  { id: 'op02', goals: ['intel', 'headshots'], name: 'Dockside Sweep', map: 'harbor', variant: 'day', mode: 'elimination', difficulty: 'normal', time: 240, par: 165,
    brief: 'The cell called for help. Push north through the stacks and take out everyone, including the reinforcements on their way.',
    enemies: [G(3, 'guard'), G(3, 'patrol'), G(2, 'spawn')], waves: [G(3, 'spawn')] },
  { id: 'op03', boss: 'quartermaster', goals: ['par', 'noalarm'], name: 'Live Wire', map: 'harbor', variant: 'night', mode: 'defuse', difficulty: 'normal', time: 150, par: 170, site: 'B',
    brief: 'A charge is armed under the cranes at site B. Reach it and defuse it before the timer runs out. Its guards will not let you through easily. Then the Quartermaster himself comes for you.',
    enemies: [G(3, 'site'), G(2, 'guard'), G(3, 'patrol')] },
  { id: 'op04', goals: ['intel', 'health'], name: 'Sand Trap', map: 'outpost', variant: 'dusk', mode: 'elimination', difficulty: 'normal', time: 240, par: 170,
    brief: 'The outpost is the cell\'s staging base. A marksman covers the approach. Clear the compound before nightfall.',
    enemies: [G(3, 'guard'), G(3, 'patrol'), G(1, 'guard', { weapons: 'sniper', role: 'sniper' }), G(2, 'spawn')] },
  { id: 'op05', goals: ['par', 'intel'], pickups: ['launcher'], name: 'Fuel Line', map: 'outpost', variant: 'dusk', mode: 'demolition', difficulty: 'normal', time: 210, par: 130, site: 'A', fuse: 40,
    brief: 'Destroy the fuel depot. Plant the charge at site A, then hold the area until it blows - they will try to defuse it.',
    enemies: [G(3, 'site'), G(3, 'guard'), G(3, 'patrol')] },
  { id: 'op06', boss: 'warlord', goals: ['allies', 'nodown'], name: 'Black Flag', map: 'outpost', variant: 'dusk', mode: 'ctf', difficulty: 'normal', time: 300, par: 300, captures: 2, allies: 1,
    brief: 'Their command banner is in the compound. Take it home twice. Protect your own - they will come for it. The Warlord will roll out his armor when the flag falls.',
    enemies: [G(4, 'flag'), G(2, 'patrol'), G(2, 'spawn')] },
  { id: 'op07', extract: {}, goals: ['headshots', 'intel'], pickups: ['launcher'], name: 'Ghost Gate', map: 'blacksite', variant: 'night', mode: 'elimination', difficulty: 'hard', time: 270, par: 245,
    brief: 'The trail leads to a black site. Get through the checkpoint and the container maze, then clear the lab yard. Then get back to the LZ before the gate closes.',
    enemies: [G(4, 'guard'), G(3, 'patrol'), G(2, 'spawn'), G(1, 'guard', { weapons: 'sniper', role: 'sniper' })], waves: [G(3, 'spawn')] },
  { id: 'op08', goals: ['par', 'noalarm'], name: 'Dead Man\'s Switch', map: 'blacksite', variant: 'night', mode: 'defuse', difficulty: 'hard', time: 125, par: 80, site: 'A',
    brief: 'They armed the lab to cover their tracks. Site A, two minutes. Move fast and do not stop to fight everyone.',
    enemies: [G(4, 'site'), G(3, 'guard'), G(3, 'patrol')] },
  { id: 'op09', boss: 'ghost', goals: ['par', 'allies'], name: 'Night Shift', map: 'harbor', variant: 'night', mode: 'ctf', difficulty: 'hard', time: 300, par: 300, captures: 2, allies: 2,
    brief: 'Back to the port, under the floodlights. Two captures. Your team will cover the base - you make the run. Ghost, their best marksman, is somewhere on the cranes.',
    enemies: [G(4, 'flag'), G(3, 'patrol'), G(2, 'spawn')] },
  { id: 'op10', extract: {}, goals: ['intel', 'headshots'], pickups: ['launcher'], name: 'Scorched Earth', map: 'outpost', variant: 'dusk', mode: 'demolition', difficulty: 'hard', time: 200, par: 185, site: 'B', fuse: 45,
    brief: 'Take down the comms post at site B so the cell goes dark. Plant, defend, survive. After it blows, run for the LZ.',
    enemies: [G(4, 'site'), G(3, 'guard'), G(3, 'patrol')] },
  { id: 'op11', goals: ['nodown', 'allies'], name: 'Iron Curtain', map: 'blacksite', variant: 'night', mode: 'ctf', difficulty: 'elite', time: 330, par: 240, captures: 2, allies: 2,
    brief: 'Their elite team holds the lab. Steal their flag from behind the inner wall and bring it out - twice.',
    enemies: [G(4, 'flag'), G(3, 'patrol'), G(2, 'spawn')] },
  { id: 'op12', boss: 'commander', extract: {}, goals: ['intel', 'headshots'], pickups: ['launcher'], name: 'Last Light', map: 'blacksite', variant: 'night', mode: 'elimination', difficulty: 'elite', time: 300, par: 380, allies: 1,
    brief: 'The cell leadership is inside. This ends tonight. Everyone in the facility goes down. Their Commander has air support. Take him down, then make the extraction.',
    enemies: [G(4, 'guard'), G(4, 'patrol'), G(3, 'spawn'), G(1, 'guard', { weapons: 'sniper', role: 'sniper' })], waves: [G(4, 'spawn')] },
].map((op, i) => ({ ...op, n: i + 1, kind: 'campaign' }));

export function getOp(id) { return CAMPAIGN.find((o) => o.id === id) || null; }

/** Highest op number cleared in order (op N playable when N <= cleared + 1). levels: save.data.levels. */
export function campaignCleared(levels = {}) {
  let n = 0;
  for (const op of CAMPAIGN) { const l = levels[op.id]; if (l && l.wins > 0) n = op.n; else break; }
  return n;
}
export function opUnlocked(op, levels) { return op.n <= campaignCleared(levels) + 1; }
/** The op after this one, or null. */
export function nextOp(id) { const op = getOp(id); return op ? CAMPAIGN[op.n] || null : null; }

// ------------------------------------------------------------------ quick play
export const DIFFICULTIES = ['easy', 'normal', 'hard', 'elite'];
export const QUICK_UNLOCK = 1;            // ops to clear before Quick Play opens

/** A Quick Play operation on any map / mode / difficulty (variant optional). */
export function quickPlayDef(mapId, mode, difficulty = 'normal', variant = null) {
  const map = MAPS[mapId] || MAPS.harbor;
  const v = variant && map.variants[variant] ? variant : map.defaultVariant;
  const hard = difficulty === 'hard' || difficulty === 'elite';
  const base = { id: `qp:${map.id}:${mode}:${difficulty}:${v}`, kind: 'quick', name: `${map.name} ${VARIANT_LABEL[v]}`,
    map: map.id, variant: v, mode, difficulty, brief: map.desc };
  switch (mode) {
    case 'holdout': return { ...base, name: `Hold Out · ${map.name}`, time: 0, par: 0, brief: 'Hold the ONYX rally point. Waves get bigger and meaner. Every fifth wave brings a supply drop.',
      enemies: [], mix: ['rusher', 'heavy', 'grenadier', 'laser'], pools: ['hard', 'elite'], pickups: ['launcher'] };
    case 'defuse': return { ...base, time: { easy: 160, normal: 150, hard: 130, elite: 115 }[difficulty] || 150, par: 95, site: 'B',
      enemies: [G(3, 'site'), G(2, 'guard'), G(3, 'patrol')] };
    case 'demolition': return { ...base, time: 210, par: 130, site: 'A', fuse: 40,
      enemies: [G(3, 'site'), G(3, 'guard'), G(3, 'patrol')] };
    case 'ctf': return { ...base, time: 300, par: 210, captures: 2, allies: 1, enemies: [G(4, 'flag'), G(2, 'patrol'), G(2, 'spawn')] };
    default: return { ...base, mode: 'elimination', time: 240, par: 165,
      enemies: [G(3, 'guard'), G(3, 'patrol'), G(2, 'spawn'), ...(difficulty !== 'easy' ? [G(1, 'guard', { weapons: 'sniper', role: 'sniper' })] : [])],
      ...(hard ? { waves: [G(3, 'spawn')] } : {}) };
  }
}

// ------------------------------------------------------------------ stars
/*
 * ★ is always "complete the operation". ★★ and ★★★ are op-specific (def.goals), checked on the result:
 *   par (time, or bomb time to spare) · health (finish >= 60 %) · nodown (never go down) · headshots (>= 50 % of kills, 3+ kills)
 *   intel (recover the intel case) · noalarm (no hostile keeps eyes on you long enough to raise the alarm) · allies (no teammate lost)
 * Hold-Out: survive 5 / 10 / 15 waves. Stars from different runs add up (save.levelResult merges them per goal).
 */
export const HOLDOUT_STARS = [5, 10, 15];
function goalsOf(def) { return def.goals || ['par', def.mode === 'ctf' ? 'nodown' : 'health']; }
function goalText(def, g) {
  const m = Math.floor(def.par / 60), s = String(Math.round(def.par % 60)).padStart(2, '0');
  switch (g) {
    case 'par': return def.mode === 'defuse' ? `Defuse with ${Math.max(0, def.time - def.par)} s or more to spare` : `Finish within ${m}:${s}`;
    case 'health': return `Finish with ${Math.round(TUNING.stars.hpRatio * 100)} % health or more`;
    case 'nodown': return 'Never go down';
    case 'headshots': return 'Half your kills or more are headshots';
    case 'intel': return 'Recover the intel case';
    case 'noalarm': return 'Finish without raising the alarm';
    case 'allies': return 'Lose no teammates';
    default: return g;
  }
}
function goalMet(def, g, r) {
  switch (g) {
    case 'par': return r.time <= def.par + 1e-6;
    case 'health': return (r.health / Math.max(1, r.maxHealth)) >= TUNING.stars.hpRatio - 1e-6;
    case 'nodown': return (r.deaths || 0) === 0;
    case 'headshots': return (r.kills || 0) >= 3 && (r.headshots || 0) >= (r.kills || 0) * 0.5;
    case 'intel': return !!r.intel;
    case 'noalarm': return !r.alarm;
    case 'allies': return (r.alliesLost || 0) === 0;
    default: return false;
  }
}
/** The three star goals, for the briefing and the result screen. */
export function starGoals(def) {
  if (def.mode === 'holdout') return HOLDOUT_STARS.map((n) => `Survive ${n} waves`);
  return ['Complete the operation', ...goalsOf(def).map((g) => goalText(def, g))];
}
/** r: {won, time, health, maxHealth, deaths, kills, headshots, intel, alarm, alliesLost, wave}. Returns {stars: 0..3, got: [bool, bool, bool]}. */
export function starsFor(def, r) {
  const got = def.mode === 'holdout' ? HOLDOUT_STARS.map((n) => (r.wave || 0) >= n)
    : [!!r.won, ...goalsOf(def).map((g) => !!r.won && goalMet(def, g, r))];
  return { stars: got.filter(Boolean).length, got };
}
/** Does this op hide an intel case / track the alarm? */
export const hasGoal = (def, g) => goalsOf(def).includes(g);

// ------------------------------------------------------------------ daily challenge (date-seeded, no server)
export const CHALLENGE_MODS = {
  pistols: { label: 'Sidearms only', desc: 'Your primary stays in the locker.' },
  elite: { label: 'Elite opposition', desc: 'Every hostile fights at Elite level.' },
  night: { label: 'Night op', desc: 'The operation runs after dark.' },
  hardcore: { label: 'Hardcore', desc: 'No health regeneration.' },
};
export const CHALLENGE_REWARD = 400;
/** Today's challenge: a cleared campaign op with one modifier. day: 'YYYY-MM-DD'. */
export function dailyChallengeDef(day, cleared) {
  const rnd = seededRandom(hashString(`dc|${day}`));
  const pool = CAMPAIGN.filter((op) => op.n <= Math.max(1, cleared));
  const op = pool[Math.floor(rnd() * pool.length)];
  const mods = Object.keys(CHALLENGE_MODS).filter((m) => m !== 'night' || (MAPS[op.map].variants.night && op.variant !== 'night'));
  const mod = mods[Math.floor(rnd() * mods.length)];
  return { ...op, id: `dc:${day}`, kind: 'challenge', baseOp: op.id, day, modifier: mod, hints: false, reward: CHALLENGE_REWARD,
    difficulty: mod === 'elite' ? 'elite' : op.difficulty, variant: mod === 'night' ? 'night' : op.variant,
    brief: `${CHALLENGE_MODS[mod].label}. ${CHALLENGE_MODS[mod].desc} ${op.brief}` };
}
