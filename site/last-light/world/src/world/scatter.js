// Procedural scatter (rocks, crystals, spires, debris, weeds) and the small procedural resource
// deposits of each terrain chunk. Pure module (no three.js, no DOM): the same seed, terrain and chunk
// always give the same placements on every quality tier; render/scatterview.js decides what is drawn
// and turns solid placements into colliders.
import { BIOME_IDS, CHUNK } from '../core/config.js';
import { hash32 } from '../core/rng.js';
import { TAU } from '../core/math.js';
import { BIOMES } from './biomes.js';

const NB = BIOME_IDS.length;
const INV32 = 1 / 4294967296;

/**
 * Placement and deposit rules beyond the biome tables (metres and degrees). Exported for tooling and
 * tests: changing a value changes the world for every seed.
 */
export const SCATTER_PARAMS = Object.freeze({
  liquidMargin: 0.05,   // placements need ground at least this far above the liquid
  clearProbe: 0.7,      // isClear is also checked this share of the footprint radius from the centre
  baseProbe: 0.6,       // the base height is the lowest ground at the centre and this share of the radius
  baseProbeMin: 0.5,    // footprints smaller than this (radius, m) use the centre height only
  solidSpacing: 0.9,    // solids in one chunk keep (rA + rB) * this apart
  decorInSolid: 0.5,    // decor keeps its centre outside solids' footprints plus this share of its radius
  depositClear: 3,      // solids keep this far (plus their radius) from deposits, so they stay reachable
  padlessClear: 12,     // solids keep this far from the centre of a landmark without a pad (wrecks)
  maxCells: 4096,       // jittered-grid cells per rule and chunk (density cap: 1000 per 1000 m2)
});

/** Procedural deposit rules (see depositsForChunk). */
export const DEPOSIT_PARAMS = Object.freeze({
  attempts: 10,         // candidate sites tried per chunk
  inset: 6,             // a deposit stays this far inside its chunk
  boundsMargin: 40,     // and this far inside the region bounds (clear of the edge wall)
  maxSlopeDeg: 12,
  dryMargin: 0.4,       // ground at least this far above the liquid
  clearRadius: 2.5,     // isClear holds this far around the site too
  authoredGap: 24,      // keeps this far from authored deposits
  landmarkGap: 20,      // and from landmark centres (wrecks without pads included)
  amount: [80, 150],
  regen: [3, 5],
});

const DEPOSIT_NAMES = Object.freeze({
  ferrite: ['Ferrite Outcrop', 'Ore Seam', 'Iron Nodules'],
  crystal: ['Crystal Growth', 'Shard Cluster', 'Crystal Vein'],
  salvage: ['Scrap Pile', 'Buried Wreckage', 'Hull Debris'],
  biomass: ['Blight Growth', 'Spore Bloom', 'Rot Patch'],
});

// salts keep the streams of the two generators apart from each other and from other users of the seed
const SALT_SCATTER = 0x5ca77e41;
const SALT_DEPOSIT = 0x0de9051d;

// per-call scratch (single-threaded, never re-entered)
const W = new Float32Array(NB);
let solidX = new Float64Array(64), solidZ = new Float64Array(64), solidR = new Float64Array(64);

function growSolids() {
  const n = solidX.length * 2;
  const nx = new Float64Array(n), nz = new Float64Array(n), nr = new Float64Array(n);
  nx.set(solidX); nz.set(solidZ); nr.set(solidR);
  solidX = nx; solidZ = nz; solidR = nr;
}

// the four probe directions (E, S, W, N) for footprint checks
const PROBE = [1, 0, 0, 1, -1, 0, 0, -1];

/**
 * @typedef {object} Placement
 * @property {string} id      "cx,cz:i", stable for a seed and chunk
 * @property {string} type    scatter type (biomes.js SCATTER_TYPES)
 * @property {number} x
 * @property {number} y       base height: the lowest ground under the centre of its footprint
 * @property {number} z
 * @property {number} rotY    yaw, radians
 * @property {number} scale
 * @property {number} tiltX   lean about X, radians, within the rule's tilt
 * @property {number} tiltZ   lean about Z, radians
 * @property {boolean} solid  collides (placed on every tier)
 * @property {number} r       collider radius (radius * scale; 0 when not solid)
 * @property {boolean} decor  never collides; drawn when keep < the tier's decorDensity
 * @property {number} keep    [0, 1); always 0 for solids, so "draw if keep < decorDensity" holds for every placement
 */

/**
 * The scatter of chunk (cx, cz), deterministic and independent of quality (ARCHITECTURE.md,
 * world/scatter.js). Candidates come from a jittered grid per biome rule: n x n cells with
 * n = ceil(64 * sqrt(density / 1000)), each cell's candidate kept with the probability that makes the
 * expected count exactly `density` per 1000 m2; a candidate is then accepted with probability equal to
 * its biome's weight there, within the rule's slope range, with ground above the liquid, and where
 * `terrain.isClear` holds at its centre and around its footprint.
 * Choices beyond the contract (values in SCATTER_PARAMS):
 * - Solid rules of every biome are placed before decor; solids keep apart from each other and decor keeps
 *   out of solids' footprints, so props never interpenetrate within a chunk.
 * - Solids keep clear of authored and procedural deposits (so every deposit can be reached) and of the
 *   centre of landmarks without a pad (crash sites).
 * - `y` is the lowest ground among the centre and four points at 0.6 of the footprint radius, so a prop on
 *   a slope sinks into the uphill ground instead of floating on the downhill side.
 * - Every random value is a hash of (seed, chunk, rule, cell, attribute), so a placement never depends on
 *   whether another candidate was accepted.
 * @param {object} terrain from createTerrain
 * @param {number} cx chunk column (x / 64)
 * @param {number} cz chunk row (z / 64)
 * @param {number} seed the region seed
 * @returns {Placement[]}
 */
export function scatterChunk(terrain, cx, cz, seed) {
  const P = SCATTER_PARAMS;
  const S = hash32(seed | 0, SALT_SCATTER);
  const x0 = cx * CHUNK, z0 = cz * CHUNK;
  const liquid = terrain.liquidLevel;
  const minH = liquid === null || liquid === undefined ? -Infinity : liquid + P.liquidMargin;
  const out = [];
  let nSolid = 0;

  // what solids must keep away from: deposits (both kinds) and landmarks without a pad
  const avoid = keepouts(terrain, cx, cz, seed);

  for (let pass = 0; pass < 2; pass++) {
    const wantSolid = pass === 0;
    for (let b = 0; b < NB; b++) {
      const rules = BIOMES[b].scatter;
      for (let ri = 0; ri < rules.length; ri++) {
        const rule = rules[ri];
        if (rule.solid !== wantSolid) continue;
        const n = Math.max(1, Math.ceil(CHUNK * Math.sqrt(rule.density / 1000)));
        const cells = n * n;
        if (cells > P.maxCells) throw new Error(`[LLW] scatter rule ${BIOMES[b].id}.${rule.type}: density ${rule.density} is above the cap`);
        const cell = CHUNK / n;
        const keepP = (rule.density * CHUNK * CHUNK) / 1000 / cells;
        const ruleKey = b * 64 + ri;
        for (let k = 0; k < cells; k++) {
          const base = (ruleKey * P.maxCells + k) * 16;
          if (hash32(S, cx, cz, base) * INV32 >= keepP) continue;
          const x = x0 + ((k % n) + hash32(S, cx, cz, base + 1) * INV32) * cell;
          const z = z0 + (((k / n) | 0) + hash32(S, cx, cz, base + 2) * INV32) * cell;
          terrain.biomeWeights(x, z, W);
          if (hash32(S, cx, cz, base + 3) * INV32 >= W[b]) continue;
          if (!terrain.isClear(x, z)) continue;
          const slope = terrain.slopeAt(x, z);
          if (slope < rule.slope[0] || slope > rule.slope[1]) continue;
          const h = terrain.heightAt(x, z);
          if (h < minH) continue;
          const scale = rule.scale[0] + (rule.scale[1] - rule.scale[0]) * (hash32(S, cx, cz, base + 4) * INV32);
          const R = rule.radius * scale;

          // footprint: clear all round, and the lowest ground under it (also above the liquid)
          let ok = true, y = h;
          const pr = R * P.clearProbe, pb = R * P.baseProbe;
          for (let q = 0; q < 8 && ok; q += 2) {
            if (!terrain.isClear(x + PROBE[q] * pr, z + PROBE[q + 1] * pr)) ok = false;
            else if (R >= P.baseProbeMin) {
              const hq = terrain.heightAt(x + PROBE[q] * pb, z + PROBE[q + 1] * pb);
              if (hq < y) y = hq;
            }
          }
          if (!ok || y < minH) continue;

          if (wantSolid) {
            for (let a = 0; a < avoid.length && ok; a += 3) {
              const dx = x - avoid[a], dz = z - avoid[a + 1], lim = avoid[a + 2] + R;
              if (dx * dx + dz * dz < lim * lim) ok = false;
            }
            for (let s = 0; s < nSolid && ok; s++) {
              const dx = x - solidX[s], dz = z - solidZ[s], lim = (R + solidR[s]) * P.solidSpacing;
              if (dx * dx + dz * dz < lim * lim) ok = false;
            }
          } else {
            for (let s = 0; s < nSolid && ok; s++) {
              const dx = x - solidX[s], dz = z - solidZ[s], lim = solidR[s] + R * P.decorInSolid;
              if (dx * dx + dz * dz < lim * lim) ok = false;
            }
          }
          if (!ok) continue;

          if (wantSolid) {
            if (nSolid === solidX.length) growSolids();
            solidX[nSolid] = x; solidZ[nSolid] = z; solidR[nSolid] = R;
            nSolid++;
          }
          out.push({
            id: `${cx},${cz}:${out.length}`,
            type: rule.type,
            x, y, z,
            rotY: hash32(S, cx, cz, base + 5) * INV32 * TAU,
            scale,
            tiltX: (hash32(S, cx, cz, base + 6) * INV32 * 2 - 1) * rule.tilt,
            tiltZ: (hash32(S, cx, cz, base + 7) * INV32 * 2 - 1) * rule.tilt,
            solid: rule.solid,
            r: rule.solid ? R : 0,
            decor: rule.decor,
            keep: rule.solid ? 0 : hash32(S, cx, cz, base + 8) * INV32,
          });
        }
      }
    }
  }
  return out;
}

// Flat [x, z, radius, ...] of the spots solids in chunk (cx, cz) must keep away from.
function keepouts(terrain, cx, cz, seed) {
  const P = SCATTER_PARAMS;
  const region = terrain.region || {};
  const reach = 8;   // largest footprint a solid rule can have, roughly (rock_large / boulder at full scale)
  const x0 = cx * CHUNK - P.padlessClear - reach, x1 = cx * CHUNK + CHUNK + P.padlessClear + reach;
  const z0 = cz * CHUNK - P.padlessClear - reach, z1 = cz * CHUNK + CHUNK + P.padlessClear + reach;
  const near = (x, z) => x >= x0 && x <= x1 && z >= z0 && z <= z1;
  const out = [];
  for (const d of region.deposits || []) if (near(d.x, d.z)) out.push(d.x, d.z, P.depositClear);
  for (const l of region.landmarks || []) if (!l.pad && near(l.x, l.z)) out.push(l.x, l.z, P.padlessClear);
  // procedural deposits of this chunk and its neighbours (a deposit near a border reaches across it)
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (const d of depositsForChunk(terrain, cx + dx, cz + dz, seed)) if (near(d.x, d.z)) out.push(d.x, d.z, P.depositClear);
    }
  }
  return out;
}

/**
 * @typedef {object} DepositSpawn
 * @property {string} id       "dep:cx:cz"
 * @property {string} name
 * @property {string} resource one of RESOURCE_IDS (the biome's deposit resource)
 * @property {number} x
 * @property {number} z
 * @property {number} amount   units when full, 80..150
 * @property {number} regen    units per game minute, 3..5 (one decimal)
 */

/**
 * The procedural deposit of chunk (cx, cz): none or one (ARCHITECTURE.md, world/scatter.js).
 * Up to 10 candidate sites are tried, each inset 6 m into the chunk and 40 m inside the region bounds;
 * the first one on clear ground (all round within 2.5 m), sloped at most 12 degrees, at least 0.4 m above
 * the liquid and away from authored deposits (24 m) and landmark centres (20 m) is the site. The biome
 * with the largest weight there then gives the resource and the chance that the chunk has a deposit at
 * all (`biome.deposit.chance`). Deterministic; values in DEPOSIT_PARAMS.
 * @param {object} terrain from createTerrain
 * @param {number} cx
 * @param {number} cz
 * @param {number} seed the region seed
 * @returns {DepositSpawn[]}
 */
export function depositsForChunk(terrain, cx, cz, seed) {
  const D = DEPOSIT_PARAMS;
  const b = terrain.bounds;
  const ux0 = Math.max(cx * CHUNK + D.inset, b.minX + D.boundsMargin), ux1 = Math.min(cx * CHUNK + CHUNK - D.inset, b.maxX - D.boundsMargin);
  const uz0 = Math.max(cz * CHUNK + D.inset, b.minZ + D.boundsMargin), uz1 = Math.min(cz * CHUNK + CHUNK - D.inset, b.maxZ - D.boundsMargin);
  if (ux0 >= ux1 || uz0 >= uz1) return [];
  const S = hash32(seed | 0, SALT_DEPOSIT);
  const r01 = (k) => hash32(S, cx, cz, k) * INV32;
  const liquid = terrain.liquidLevel;
  const minH = liquid === null || liquid === undefined ? -Infinity : liquid + D.dryMargin;
  const region = terrain.region || {};
  const authored = region.deposits || [];
  const landmarks = region.landmarks || [];
  const cr = D.clearRadius;

  for (let a = 0; a < D.attempts; a++) {
    const x = ux0 + r01(a * 4) * (ux1 - ux0);
    const z = uz0 + r01(a * 4 + 1) * (uz1 - uz0);
    if (!terrain.isClear(x, z) || !terrain.isClear(x + cr, z) || !terrain.isClear(x - cr, z)
      || !terrain.isClear(x, z + cr) || !terrain.isClear(x, z - cr)) continue;
    if (terrain.heightAt(x, z) < minH) continue;
    if (terrain.slopeAt(x, z) > D.maxSlopeDeg) continue;
    let far = true;
    for (const d of authored) if ((d.x - x) ** 2 + (d.z - z) ** 2 < D.authoredGap ** 2) { far = false; break; }
    for (let i = 0; far && i < landmarks.length; i++) {
      const l = landmarks[i];
      if ((l.x - x) ** 2 + (l.z - z) ** 2 < D.landmarkGap ** 2) far = false;
    }
    if (!far) continue;

    // the site's biome decides whether this chunk has a deposit at all
    const biome = BIOMES[BIOME_IDS.indexOf(terrain.biomeAt(x, z))];
    if (!biome || r01(100) >= biome.deposit.chance) return [];
    const resource = biome.deposit.resource;
    const names = DEPOSIT_NAMES[resource] || ['Deposit'];
    return [{
      id: `dep:${cx}:${cz}`,
      name: names[Math.floor(r01(101) * names.length)],
      resource,
      x, z,
      amount: D.amount[0] + Math.floor(r01(102) * (D.amount[1] - D.amount[0] + 1)),
      regen: Math.round((D.regen[0] + r01(103) * (D.regen[1] - D.regen[0])) * 10) / 10,
    }];
  }
  return [];
}
