// Terrain height and colour field of a region: biome weights, blended biome heights, stamps, landmark
// pads, roads and the edge wall. Pure module (no three.js, no DOM). heightAt is the hot path of chunk
// building: it allocates nothing, touches only nearby shapes (region index) and evaluates only the biomes
// that carry weight at the point.
import { BIOME_IDS } from '../core/config.js';
import { hash32 } from '../core/rng.js';
import { makeNoise2D, fbm, ridged } from '../core/noise.js';
import { DEG, smoothstep, hexToLinear } from '../core/math.js';
import { BIOMES } from './biomes.js';
import { prepareRegion, TID, CRATER_REACH, TRENCH_REACH, ROAD_BLEND } from './region.js';

const NB = BIOME_IDS.length;
const I_ASH = BIOME_IDS.indexOf('ash_flats');
const I_DUNES = BIOME_IDS.indexOf('rust_dunes');
const I_OBS = BIOME_IDS.indexOf('obsidian_ridges');
const I_CRY = BIOME_IDS.indexOf('crystal_fields');
const I_MARSH = BIOME_IDS.indexOf('blight_marsh');

/**
 * Shape and colour parameters of the terrain generator (metres, degrees where named). Exported for
 * tooling and documentation; terrain built from the same seed and region is identical while these hold.
 */
export const TERRAIN_PARAMS = Object.freeze({
  // biome weights: zones pull toward their biome with strength * (1 - smoothstep(core * r, r, d)),
  // d measured after a domain warp so borders wander
  warpAmp: 40, warpFreq: 1 / 170, zoneCore: 0.55,
  pocket: 0.75, pocketFreq: 1 / 95,           // ash pockets carved into the outer part of zones
  patchMax: 0.8, patchFreq: 1 / 105, patchX: [-70, -190], // rust patches in the open ash west of the colony
  colonyAsh: [70, 110],                       // pure default biome around the colony, fading out by 110 m
  defaultFloor: 0.05,                         // default-biome share kept outside strong zone cores
  minWeight: 0.01,                            // weights below this fall continuously to zero
  // heights per biome
  ash: { base: 1.5, amp: 2.5, freq: 1 / 180, detail: 0.4, detailFreq: 1 / 22 },
  dunes: { base: 2, amp: 5, ampVar: 1, spacing: 40, dirDeg: 15, crest: 0.68, bend: 1.3, bendFreq: 1 / 250, ampFreq: 1 / 210, fbm: 1.5, fbmFreq: 1 / 120 },
  obsidian: { base: 4, amp: 40, freq: 1 / 230, maskMin: 0.4, maskFreq: 1 / 320 },
  crystal: { base: 3, amp: 6, freq: 1 / 150, step: 1.7, terrace: 0.55 },
  marsh: { base: -0.45, amp: 2.2, freq: 1 / 70 },
  swell: { amp: 4, freq: 1 / 600, pinRadius: 450 },
  dryMargin: 0.35, dryBlend: 1.2,             // ground outside the marsh stays this far above the liquid
  // passes: corridors between landmarks no road links, where ridges and dunes are lowered
  pass: { core: 10, falloff: 32, obsidian: 0.82, dunes: 0.6, linkDist: 25 },
  // stamps
  crater: { floor: 0.3, in0: 0.78, in1: 1.12, rim0: 0.72, rimPeak: 1.04, rimVar: 0.3, rimFreq: 1 / 25, ring: 12 },
  trench: { floor: 0.35, wall: 1.15, lip: 0.28, lip0: 0.8, lipPeak: 1.25, fade: 0.45 },
  // roads
  road: { spacing: 1, taps: [0, -8, 8, -16, 16], gradeDeg: 14, sink: 0.15, causeway: 0.3, padHold: 6, edgeIn: 0.6, edgeOut: 0.9, clear: 1.5, color: '#2e2a26', tint: 0.85 },
  padClear: 0.3,                              // share of a pad's falloff kept clear of scatter beyond its radius
  // edge wall
  edge: { wobble: 6, wobbleFreq: 1 / 70, foot: 4, power: 5, cragFreq: 1 / 45, crag: 0.32 },
  // colour
  color: {
    slopeDeg: [28, 46], mottle: 0.08, mottleFreq: [1 / 26, 1 / 7], accentFreq: 1 / 38, wetBand: 0.4, wetDark: 0.45,
    // per biome in BIOME_IDS order: height range for low -> high, accent amount and noise thresholds
    heightRange: [[-0.5, 5], [0.5, 8], [4, 36], [-1, 10], [-1.8, 1.5]],
    accent: [[0.35, 0.35, 0.75], [0.3, 0.3, 0.7], [0.5, 0.4, 0.8], [0.45, 0.55, 0.85], [0.5, 0.25, 0.7]],
  },
});

// ---------------------------------------------------------------------------------------------------
// scratch shared by every terrain instance (single-threaded and never re-entered)
let SEG_D = new Float64Array(16);
let SEG_S = new Float64Array(16);

function ensureSegScratch(n) {
  if (SEG_D.length < n) { SEG_D = new Float64Array(n); SEG_S = new Float64Array(n); }
}

// polynomial smooth maximum: exact max once a and b differ by more than k
function smax(a, b, k) {
  const h = k - Math.abs(a - b);
  const m = a > b ? a : b;
  return h > 0 ? m + (h * h) / (4 * k) : m;
}

/**
 * Builds the terrain of a prepared region (a raw region JSON is prepared first).
 * Design choices beyond the contract:
 * - Base height = biome heights blended by weight + a continental swell (pinned to zero at the colony,
 *   damped in the marsh); ground outside the marsh is kept `dryMargin` above the liquid with a smooth max,
 *   applied after the explicit stamps and before the pads (so craters bottom out above the sludge and a
 *   pad with an explicit low `h`, such as a flooded hollow, still goes under).
 * - Passes: every landmark that no road reaches is linked (nearest first) to the road network or an already
 *   linked landmark by a corridor in which obsidian ridges and dunes are lowered, so all landmarks have a
 *   walkable route. `terrain.passes` lists them.
 * - Craters replace the ground inside the rim with a bowl measured from the mean ground level on the rim
 *   circle (so a basin among ridges has a floor), plus a raised, slightly irregular rim.
 * - Trenches have raised lips and fade in over the first 45 % of their length.
 * - Roads follow a precomputed centreline profile (the 5-tap average along the road, grade-limited to
 *   `gradeDeg`, kept above the liquid, sunk 0.15 m outside pads); inside a pad's radius the pad wins.
 * - The edge wall starts up to `edge.wobble` m early (noise), has a rounded 4 m foot and rises as
 *   1 - (1 - t)^5, so it is a cliff right away; crags vary it by about +-15 %.
 * @param {{ seed?: number, region: object }} opts seed defaults to region.seed
 * @returns {object} Terrain (see ARCHITECTURE.md, world/terrain.js)
 */
export function createTerrain({ seed, region } = {}) {
  if (!region) throw new Error('[LLW] createTerrain needs a region');
  if (!region.index) region = prepareRegion(region);
  const P = TERRAIN_PARAMS;
  const SEED = (seed ?? region.seed) >>> 0;
  const noise = (k) => makeNoise2D(hash32(SEED, k, 0x7e77a1));
  const nWarpX = noise(1), nWarpZ = noise(2), nPocket = noise(3), nPatch = noise(4), nSwell = noise(5);
  const nAsh = noise(6), nAshD = noise(7), nDuneBend = noise(8), nDuneAmp = noise(9), nDuneF = noise(10);
  const nRidge = noise(11), nRidgeMask = noise(12), nCrys = noise(13), nMarsh = noise(14), nRim = noise(15);
  const nEdge = noise(16), nCrag = noise(17), nMottle = noise(18), nAccent = noise(19);

  const index = region.index;
  const shapes = index.shapes;
  const bounds = region.bounds;
  const bMinX = bounds.minX, bMaxX = bounds.maxX, bMinZ = bounds.minZ, bMaxZ = bounds.maxZ;
  const liquidLevel = region.liquid ? region.liquid.level : null;
  const DRY = liquidLevel === null ? -Infinity : liquidLevel + P.dryMargin;
  const DEF = Math.max(0, BIOME_IDS.indexOf(region.defaultBiome));
  const colX = region.colony ? region.colony.x : 0, colZ = region.colony ? region.colony.z : 0;

  // ---- zones
  const zones = region.biomeZones;
  const NZ = zones.length;
  const zx = new Float64Array(NZ), zz = new Float64Array(NZ), zr = new Float64Array(NZ), zr2 = new Float64Array(NZ);
  const zs = new Float64Array(NZ), zb = new Int32Array(NZ);
  zones.forEach((zn, i) => {
    zx[i] = zn.x; zz[i] = zn.z; zr[i] = zn.r; zr2[i] = zn.r * zn.r; zs[i] = zn.strength; zb[i] = BIOME_IDS.indexOf(zn.biome);
  });
  const W = new Float64Array(NB);     // weights of the last computeWeights call
  const PR = new Float64Array(NB);    // per-biome product of (1 - influence)

  const WARP_A = P.warpAmp, WARP_F = P.warpFreq, CORE = P.zoneCore;
  const POCKET = P.pocket, POCKET_F = P.pocketFreq;
  const PATCH_MAX = I_DUNES >= 0 && I_DUNES !== DEF ? P.patchMax : 0, PATCH_F = P.patchFreq;
  const PATCH_X0 = colX + P.patchX[0], PATCH_X1 = colX + P.patchX[1];
  const COL_R0 = P.colonyAsh[0], COL_R1 = P.colonyAsh[1];
  const EPS = P.minWeight;

  function computeWeights(x, z) {
    const wx = x + WARP_A * nWarpX(x * WARP_F, z * WARP_F);
    const wz = z + WARP_A * nWarpZ(x * WARP_F + 5.2, z * WARP_F - 1.3);
    for (let b = 0; b < NB; b++) PR[b] = 1;
    let pocketN = 2;   // computed on first need
    for (let i = 0; i < NZ; i++) {
      const dx = wx - zx[i], dz = wz - zz[i];
      const d2 = dx * dx + dz * dz;
      if (d2 >= zr2[i]) continue;
      const r = zr[i], d = Math.sqrt(d2);
      let inf = zs[i] * (1 - smoothstep(CORE * r, r, d));
      const outer = smoothstep(0.3 * r, 0.85 * r, d);
      if (outer > 0) {
        if (pocketN === 2) pocketN = nPocket(x * POCKET_F, z * POCKET_F);
        inf *= 1 - POCKET * outer * smoothstep(0.1, 0.6, pocketN);
      }
      PR[zb[i]] *= 1 - inf;
    }
    let Z = 0;
    for (let b = 0; b < NB; b++) {
      const r = b === DEF ? 0 : 1 - PR[b];
      W[b] = r; Z += r;
    }
    if (PATCH_MAX > 0 && x < PATCH_X0) {
      // rust breaks into the ash only where no other zone holds the ground
      const open = 1 - (Z - W[I_DUNES]);
      if (open > 0) {
        const p = PATCH_MAX * open * smoothstep(PATCH_X0, PATCH_X1, x) * smoothstep(0.2, 0.55, nPatch(x * PATCH_F, z * PATCH_F));
        if (p > 0) {
          const nd = 1 - (1 - W[I_DUNES]) * (1 - p);
          Z += nd - W[I_DUNES]; W[I_DUNES] = nd;
        }
      }
    }
    const cdx = x - colX, cdz = z - colZ, cd2 = cdx * cdx + cdz * cdz;
    if (cd2 < COL_R1 * COL_R1) {
      const keep = cd2 <= COL_R0 * COL_R0 ? 0 : smoothstep(COL_R0, COL_R1, Math.sqrt(cd2));
      Z = 0;
      for (let b = 0; b < NB; b++) if (b !== DEF) { W[b] *= keep; Z += W[b]; }
    }
    let maxR = 0;
    if (Z > 1) { for (let b = 0; b < NB; b++) if (b !== DEF) W[b] /= Z; Z = 1; }
    for (let b = 0; b < NB; b++) if (b !== DEF && W[b] > maxR) maxR = W[b];
    let D = 1 - Z;
    const floor = P.defaultFloor * (1 - smoothstep(0.8, 1, maxR));
    if (D < floor) D = floor;
    const defZone = 1 - PR[DEF];
    if (D < defZone) D = defZone;
    W[DEF] = D;
    const total = Z + D;
    let sum = 0;
    for (let b = 0; b < NB; b++) {
      const w = W[b] / total - EPS;
      W[b] = w > 0 ? w : 0;
      sum += W[b];
    }
    const inv = 1 / sum;
    for (let b = 0; b < NB; b++) W[b] *= inv;
  }

  // ---- passes: link each landmark no road reaches to the network, nearest first
  const passes = buildPasses(region, P.pass.linkDist);
  const NP = passes.length;
  const pAx = new Float64Array(NP), pAz = new Float64Array(NP), pDx = new Float64Array(NP), pDz = new Float64Array(NP), pInv = new Float64Array(NP);
  const pX0 = new Float64Array(NP), pZ0 = new Float64Array(NP), pX1 = new Float64Array(NP), pZ1 = new Float64Array(NP);
  const PASS_CORE = P.pass.core, PASS_END = P.pass.core + P.pass.falloff;
  passes.forEach((p, i) => {
    pAx[i] = p.ax; pAz[i] = p.az; pDx[i] = p.bx - p.ax; pDz[i] = p.bz - p.az;
    const l2 = pDx[i] * pDx[i] + pDz[i] * pDz[i];
    pInv[i] = l2 > 0 ? 1 / l2 : 0;
    pX0[i] = Math.min(p.ax, p.bx) - PASS_END; pX1[i] = Math.max(p.ax, p.bx) + PASS_END;
    pZ0[i] = Math.min(p.az, p.bz) - PASS_END; pZ1[i] = Math.max(p.az, p.bz) + PASS_END;
  });
  function passAt(x, z) {
    let best = 0;
    for (let i = 0; i < NP; i++) {
      if (x < pX0[i] || x > pX1[i] || z < pZ0[i] || z > pZ1[i]) continue;
      let t = ((x - pAx[i]) * pDx[i] + (z - pAz[i]) * pDz[i]) * pInv[i];
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = pAx[i] + pDx[i] * t - x, ez = pAz[i] + pDz[i] * t - z;
      const f = 1 - smoothstep(PASS_CORE, PASS_END, Math.sqrt(ex * ex + ez * ez));
      if (f > best) best = f;
    }
    return best;
  }

  // ---- biome heights
  const A = P.ash, DU = P.dunes, OB = P.obsidian, CR = P.crystal, MA = P.marsh, SW = P.swell;
  const DUNE_CX = Math.cos(DU.dirDeg * DEG) / DU.spacing, DUNE_CZ = Math.sin(DU.dirDeg * DEG) / DU.spacing;
  const swell0 = nSwell(colX * SW.freq, colZ * SW.freq);
  const SW_PIN2 = SW.pinRadius * SW.pinRadius;

  function hAsh(x, z) {
    return A.base + A.amp * fbm(nAsh, x * A.freq, z * A.freq, 3) + A.detail * fbm(nAshD, x * A.detailFreq, z * A.detailFreq, 2);
  }
  function hDunes(x, z, ampMul) {
    // transverse dunes: crest lines bent by noise, a long windward rise and a short slip face
    const u = x * DUNE_CX + z * DUNE_CZ + DU.bend * nDuneBend(x * DU.bendFreq, z * DU.bendFreq);
    const p = u - Math.floor(u);
    let prof;
    if (p < DU.crest) prof = smoothstep(0, DU.crest, p);
    else { const q = (p - DU.crest) / (1 - DU.crest), r = 1 - q; prof = r * r * (1 + 0.6 * q); }
    const amp = (DU.amp + DU.ampVar * nDuneAmp(x * DU.ampFreq, z * DU.ampFreq)) * ampMul;
    return DU.base + amp * prof + DU.fbm * fbm(nDuneF, x * DU.fbmFreq, z * DU.fbmFreq, 2);
  }
  function hObsidian(x, z, ampMul) {
    const r = ridged(nRidge, x * OB.freq, z * OB.freq, 5);
    const m = OB.maskMin + (1 - OB.maskMin) * smoothstep(-0.55, 0.45, nRidgeMask(x * OB.maskFreq, z * OB.maskFreq));
    return OB.base + OB.amp * r * Math.sqrt(r) * m * ampMul;   // r^1.5 sharpens crests into walls
  }
  function hCrystal(x, z) {
    const h = CR.base + CR.amp * fbm(nCrys, x * CR.freq, z * CR.freq, 3);
    const t = h / CR.step, fl = Math.floor(t);
    const terr = (fl + smoothstep(0.2, 0.8, t - fl)) * CR.step;
    return h + (terr - h) * CR.terrace;
  }
  function hMarsh(x, z) {
    return MA.base + MA.amp * fbm(nMarsh, x * MA.freq, z * MA.freq, 4);
  }

  // blended biome height at (x, z); computeWeights(x, z) must have run
  function blendHeight(x, z) {
    let corridor = 0;
    if (NP > 0 && (W[I_OBS] > 0 || W[I_DUNES] > 0)) corridor = passAt(x, z);
    let h = 0;
    if (W[I_ASH] > 0) h += W[I_ASH] * hAsh(x, z);
    if (W[I_DUNES] > 0) h += W[I_DUNES] * hDunes(x, z, 1 - P.pass.dunes * corridor);
    if (W[I_OBS] > 0) h += W[I_OBS] * hObsidian(x, z, 1 - P.pass.obsidian * corridor);
    if (W[I_CRY] > 0) h += W[I_CRY] * hCrystal(x, z);
    if (W[I_MARSH] > 0) h += W[I_MARSH] * hMarsh(x, z);
    // the continental swell, pinned to zero at the colony and damped in the marsh
    let s = nSwell(x * SW.freq, z * SW.freq);
    const dx = x - colX, dz = z - colZ, d2 = dx * dx + dz * dz;
    if (d2 < SW_PIN2) s -= swell0 * (1 - smoothstep(0, SW.pinRadius, Math.sqrt(d2)));
    h += SW.amp * s * (1 - 0.85 * W[I_MARSH]);
    return h;
  }

  function dryFloor(h) {
    if (h >= DRY + P.dryBlend) return h;
    const f = smax(h, DRY, P.dryBlend);
    return f + (h - f) * W[I_MARSH];
  }

  // ---- shapes compiled for this seed (indexed by shape.order)
  const NS = shapes.length;
  const nExplicit = region.stamps.filter((s) => s.kind !== 'pad').length;
  const roadStart = region.stamps.length;
  const flatH = new Float64Array(NS);
  const rimLevel = new Float64Array(NS);
  const isPad = new Uint8Array(NS);
  const padHoldK = new Float64Array(NS);
  const polyPts = new Array(NS).fill(null);   // trench points, flat [x0, z0, x1, z1, ...]
  let maxSegs = 1;
  for (const s of shapes) {
    if (s.kind === 'pad') { isPad[s.order] = 1; padHoldK[s.order] = Math.min(P.road.padHold, s.r * 0.5); }
    if (s.tid === TID.trench) { polyPts[s.order] = Float64Array.from(s.points.flat()); maxSegs = Math.max(maxSegs, s.points.length); }
  }
  for (const r of region.roads) maxSegs = Math.max(maxSegs, r.points.length);
  ensureSegScratch(maxSegs + 1);

  const CRA = P.crater, TRE = P.trench;
  let qD = 0, qS = 0;   // results of polyQuery

  // nearest distance to a polyline and the arc length there, blended across segments within ROAD_BLEND
  function polyQuery(x, z, pts, cum, nPts) {
    let dmin = Infinity;
    const ns = nPts - 1;
    for (let k = 0; k < ns; k++) {
      const ax = pts[2 * k], az = pts[2 * k + 1];
      const abx = pts[2 * k + 2] - ax, abz = pts[2 * k + 3] - az;
      const l2 = abx * abx + abz * abz;
      let t = l2 > 0 ? ((x - ax) * abx + (z - az) * abz) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = ax + abx * t - x, ez = az + abz * t - z;
      const d = Math.sqrt(ex * ex + ez * ez);
      SEG_D[k] = d; SEG_S[k] = cum[k] + (cum[k + 1] - cum[k]) * t;
      if (d < dmin) dmin = d;
    }
    let ws = 0, ss = 0;
    for (let k = 0; k < ns; k++) {
      const e = (SEG_D[k] - dmin) / ROAD_BLEND;
      if (e < 1) { const w = (1 - e) * (1 - e); ws += w; ss += w * SEG_S[k]; }
    }
    qD = dmin; qS = ss / ws;
  }

  // ---- roads: centreline profiles (filled below, after the stamps are resolved)
  const roads = region.roads;
  const NR = roads.length;
  const roadProf = new Array(NR).fill(null);
  const roadStep = new Float64Array(NR);
  const ROAD_COLOR = hexToLinear(P.road.color);

  function applyRoad(x, z, cell, i0, i1, h, padHold) {
    let n = 0, dmin = Infinity;
    for (let k = i0; k < i1; k++) {
      const s = cell[k];
      if (x < s.minX || x > s.maxX || z < s.minZ || z > s.maxZ) continue;
      const abx = s.bx - s.ax, abz = s.bz - s.az;
      const l2 = abx * abx + abz * abz;
      let t = l2 > 0 ? ((x - s.ax) * abx + (z - s.az) * abz) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = s.ax + abx * t - x, ez = s.az + abz * t - z;
      const d = Math.sqrt(ex * ex + ez * ez);
      SEG_D[n] = d; SEG_S[n] = s.s0 + s.len * t; n++;
      if (d < dmin) dmin = d;
    }
    if (n === 0) return h;
    const s0 = cell[i0];
    const hw = s0.halfWidth, outer = hw + s0.shoulder;
    if (dmin >= outer) return h;
    let ws = 0, ss = 0;
    for (let k = 0; k < n; k++) {
      const e = (SEG_D[k] - dmin) / ROAD_BLEND;
      if (e < 1) { const w = (1 - e) * (1 - e); ws += w; ss += w * SEG_S[k]; }
    }
    const b = (1 - smoothstep(hw, outer, dmin)) * (1 - padHold);
    if (b <= 0) return h;
    const prof = roadProf[s0.roadIndex];
    const f = (ss / ws) / roadStep[s0.roadIndex];
    let j = Math.floor(f);
    if (j < 0) j = 0; else if (j > prof.length - 2) j = prof.length - 2;
    let u = f - j;
    u = u < 0 ? 0 : u > 1 ? 1 : u;
    const target = prof[j] + (prof[j + 1] - prof[j]) * u;
    return h + (target - h) * b;
  }

  // ---- edge wall
  const E = region.edge, EP = P.edge;
  const E_EARLY = E.margin + EP.wobble;
  function edgeRise(x, z) {
    if (E.height <= 0) return 0;
    if (x > bMinX + E_EARLY && x < bMaxX - E_EARLY && z > bMinZ + E_EARLY && z < bMaxZ - E_EARLY) return 0;
    const m = E.margin + EP.wobble * (0.5 + 0.5 * nEdge(x * EP.wobbleFreq, z * EP.wobbleFreq));
    let dx = bMinX + m - x; const rx = x - (bMaxX - m); if (rx > dx) dx = rx;
    let dz = bMinZ + m - z; const rz = z - (bMaxZ - m); if (rz > dz) dz = rz;
    if (dx <= 0 && dz <= 0) return 0;
    if (dx < 0) dx = 0;
    if (dz < 0) dz = 0;
    const d = Math.sqrt(dx * dx + dz * dz);
    const de = d < EP.foot ? (d * d) / (2 * EP.foot) : d - EP.foot / 2;   // rounded foot
    let t = de / E.falloff;
    if (t > 1) t = 1;
    const q = 1 - t;
    let qp = q; for (let k = 1; k < EP.power; k++) qp *= q;
    const crag = ridged(nCrag, x * EP.cragFreq, z * EP.cragFreq, 3);
    return E.height * (1 - qp) * (1 - EP.crag * 0.5 + EP.crag * crag);
  }

  // ---- the height evaluator: shapes with order < upto (stamps, the dry floor, pads, roads), then the edge
  function evalHeight(x, z, upto, withEdge) {
    computeWeights(x, z);
    let h = blendHeight(x, z);
    const cell = index.cellAt(x, z);
    const n = cell.length;
    let floored = false, padHold = 0;
    let i = 0;
    while (i < n) {
      const s = cell[i];
      const o = s.order;
      if (o >= upto) break;
      if (!floored && o >= nExplicit) { h = dryFloor(h); floored = true; }
      if (s.tid === TID.road) {
        let j = i + 1;
        while (j < n && cell[j].roadIndex === s.roadIndex && cell[j].tid === TID.road) j++;
        if (roadProf[s.roadIndex] !== null) h = applyRoad(x, z, cell, i, j, h, padHold);
        i = j;
        continue;
      }
      i++;
      if (x < s.minX || x > s.maxX || z < s.minZ || z > s.maxZ) continue;
      const tid = s.tid;
      if (tid === TID.trench) {
        polyQuery(x, z, polyPts[o], s.cum, s.points.length);
        const hw = s.width * 0.5, v = qD / hw;
        if (v >= TRENCH_REACH) continue;
        const fade = smoothstep(0, TRE.fade * s.length, qS);
        if (fade <= 0) continue;
        const ch = s.depth * (1 - smoothstep(TRE.floor, TRE.wall, v));
        let lip = 0;
        if (v > TRE.lip0) lip = TRE.lip * s.depth * (v < TRE.lipPeak ? smoothstep(TRE.lip0, TRE.lipPeak, v) : 1 - smoothstep(TRE.lipPeak, TRENCH_REACH, v));
        h += (lip - ch) * fade;
        continue;
      }
      const dx = x - s.x, dz = z - s.z, d2 = dx * dx + dz * dz;
      const R = s.reach;
      if (d2 >= R * R) continue;
      const d = Math.sqrt(d2);
      if (tid === TID.flatten) {
        h += (flatH[o] - h) * (1 - smoothstep(s.r, R, d));
        if (isPad[o] === 1) {
          const hold = 1 - smoothstep(s.r - padHoldK[o], s.r, d);
          if (hold > padHold) padHold = hold;
        }
      } else if (tid === TID.plateau) {
        h += s.height * (1 - smoothstep(s.r, R, d));
      } else if (tid === TID.crater) {
        const u = d / s.r;
        if (u < CRA.in1) {
          const bowl = rimLevel[o] - s.depth * (1 - smoothstep(CRA.floor, 1, u));
          h += (bowl - h) * (1 - smoothstep(CRA.in0, CRA.in1, u));
        }
        if (s.rim !== 0 && u > CRA.rim0) {
          const bump = u < CRA.rimPeak ? smoothstep(CRA.rim0, CRA.rimPeak, u) : 1 - smoothstep(CRA.rimPeak, CRATER_REACH, u);
          h += s.rim * bump * (1 + CRA.rimVar * nRim(x * CRA.rimFreq, z * CRA.rimFreq));
        }
      }
    }
    if (!floored && upto > nExplicit) h = dryFloor(h);
    if (withEdge) h += edgeRise(x, z);
    return h;
  }

  // ---- resolve flatten heights and crater rim levels in order, then the road profiles
  for (let o = 0; o < roadStart; o++) {
    const s = shapes[o];
    if (s.tid === TID.flatten) {
      flatH[o] = s.h !== null && s.h !== undefined ? s.h : evalHeight(s.x, s.z, o, false);
    } else if (s.tid === TID.crater) {
      let sum = 0;
      for (let k = 0; k < CRA.ring; k++) {
        const a = (k / CRA.ring) * Math.PI * 2;
        sum += evalHeight(s.x + Math.cos(a) * s.r, s.z + Math.sin(a) * s.r, o, false);
      }
      rimLevel[o] = sum / CRA.ring;
    }
  }
  const pads = region.pads;
  const RP = P.road;
  const grade = Math.tan(RP.gradeDeg * DEG);
  roads.forEach((road, ri) => {
    const L = road.length;
    const n = Math.max(2, Math.ceil(L / RP.spacing) + 1);
    const step = L / (n - 1);
    const c = new Float64Array(n), pw = new Float64Array(n), prof = new Float64Array(n);
    let seg = 0;
    for (let k = 0; k < n; k++) {
      const sArc = Math.min(L, k * step);
      while (seg < road.points.length - 2 && road.cum[seg + 1] < sArc) seg++;
      const segLen = road.cum[seg + 1] - road.cum[seg];
      const t = segLen > 0 ? (sArc - road.cum[seg]) / segLen : 0;
      const [ax, az] = road.points[seg], [bx, bz] = road.points[seg + 1];
      const px = ax + (bx - ax) * t, pz = az + (bz - az) * t;
      c[k] = evalHeight(px, pz, roadStart, false);
      let w = 0;
      for (const p of pads) {
        const d = Math.hypot(px - p.x, pz - p.z);
        const pwk = 1 - smoothstep(p.r, p.r + p.falloff, d);
        if (pwk > w) w = pwk;
      }
      pw[k] = w;
    }
    // the surface follows the stamped height smoothed along the road
    for (let k = 0; k < n; k++) {
      let sum = 0;
      for (const off of RP.taps) {
        let j = k + Math.round(off / step);
        j = j < 0 ? 0 : j > n - 1 ? n - 1 : j;
        sum += c[j];
      }
      prof[k] = sum / RP.taps.length;
    }
    // grade limit: midway between the largest grade-limited profile below and the smallest above
    const g = grade * step;
    const lo = Float64Array.from(prof), hi = Float64Array.from(prof);
    for (let k = 1; k < n; k++) { lo[k] = Math.min(lo[k], lo[k - 1] + g); hi[k] = Math.max(hi[k], hi[k - 1] - g); }
    for (let k = n - 2; k >= 0; k--) { lo[k] = Math.min(lo[k], lo[k + 1] + g); hi[k] = Math.max(hi[k], hi[k + 1] - g); }
    for (let k = 0; k < n; k++) {
      let v = 0.5 * (lo[k] + hi[k]);
      if (liquidLevel !== null && v < liquidLevel + RP.causeway) v = liquidLevel + RP.causeway;
      // pads win: the road meets a pad at the pad's own height, and sinks only outside pads
      v += (c[k] - v) * pw[k];
      prof[k] = v - RP.sink * (1 - pw[k]);
    }
    roadProf[ri] = prof;
    roadStep[ri] = step;
  });

  // ---- public API
  function heightAt(x, z) {
    return evalHeight(x, z, Infinity, true);
  }

  function baseHeightAt(x, z) {
    computeWeights(x, z);
    return blendHeight(x, z);
  }

  function biomeWeights(x, z, out) {
    computeWeights(x, z);
    const o = out || new Float32Array(NB);
    for (let b = 0; b < NB; b++) o[b] = W[b];
    return o;
  }

  function biomeAt(x, z) {
    computeWeights(x, z);
    let best = 0;
    for (let b = 1; b < NB; b++) if (W[b] > W[best]) best = b;
    return BIOME_IDS[best];
  }

  const NE = 0.5;
  function normalAt(x, z, out) {
    const o = out || [0, 1, 0];
    const dx = heightAt(x + NE, z) - heightAt(x - NE, z);
    const dz = heightAt(x, z + NE) - heightAt(x, z - NE);
    const ny = 2 * NE;
    const inv = 1 / Math.sqrt(dx * dx + ny * ny + dz * dz);
    o[0] = -dx * inv; o[1] = ny * inv; o[2] = -dz * inv;
    return o;
  }

  function slopeAt(x, z) {
    const dx = heightAt(x + NE, z) - heightAt(x - NE, z);
    const dz = heightAt(x, z + NE) - heightAt(x, z - NE);
    return Math.atan(Math.sqrt(dx * dx + dz * dz) / (2 * NE)) / DEG;
  }

  function roadAt(x, z) {
    const cell = index.cellAt(x, z);
    let best = 0;
    for (let i = 0; i < cell.length; i++) {
      const s = cell[i];
      if (s.tid !== TID.road || x < s.minX || x > s.maxX || z < s.minZ || z > s.maxZ) continue;
      const abx = s.bx - s.ax, abz = s.bz - s.az;
      const l2 = abx * abx + abz * abz;
      let t = l2 > 0 ? ((x - s.ax) * abx + (z - s.az) * abz) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = s.ax + abx * t - x, ez = s.az + abz * t - z;
      const v = 1 - smoothstep(s.halfWidth - RP.edgeIn, s.halfWidth + RP.edgeOut, Math.sqrt(ex * ex + ez * ez));
      if (v > best) best = v;
    }
    return best;
  }

  function isClear(x, z) {
    const cell = index.cellAt(x, z);
    for (let i = 0; i < cell.length; i++) {
      const s = cell[i];
      if (x < s.minX || x > s.maxX || z < s.minZ || z > s.maxZ) continue;
      if (s.tid === TID.road) {
        const abx = s.bx - s.ax, abz = s.bz - s.az;
        const l2 = abx * abx + abz * abz;
        let t = l2 > 0 ? ((x - s.ax) * abx + (z - s.az) * abz) / l2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = s.ax + abx * t - x, ez = s.az + abz * t - z;
        const lim = s.halfWidth + RP.clear;
        if (ex * ex + ez * ez < lim * lim) return false;
      } else if (s.clear && s.tid !== TID.trench) {
        const lim = s.kind === 'pad' ? s.r + P.padClear * s.falloff : s.r;
        const dx = x - s.x, dz = z - s.z;
        if (dx * dx + dz * dz < lim * lim) return false;
      }
    }
    return true;
  }

  function inBounds(x, z, margin = 0) {
    return x >= bMinX + margin && x <= bMaxX - margin && z >= bMinZ + margin && z <= bMaxZ - margin;
  }

  // colour tables
  const C = P.color;
  const PAL = BIOMES.map((b) => Float64Array.from([...b.linear.low, ...b.linear.high, ...b.linear.slope, ...b.linear.accent]));
  const CH0 = Float64Array.from(C.heightRange.map((r) => r[0]));
  const CHI = Float64Array.from(C.heightRange.map((r) => 1 / (r[1] - r[0])));
  const ACC = C.accent;
  const LIQ = region.liquid ? hexToLinear(region.liquid.color) : [0, 0, 0];

  function colorAt(x, z, h, slopeDeg, out) {
    const o = out || [0, 0, 0];
    computeWeights(x, z);
    const acc = nAccent(x * C.accentFreq, z * C.accentFreq);
    const sk = smoothstep(C.slopeDeg[0], C.slopeDeg[1], slopeDeg);
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < NB; i++) {
      const w = W[i];
      if (w === 0) continue;
      const pal = PAL[i];
      let t = (h - CH0[i]) * CHI[i];
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      let cr = pal[0] + (pal[3] - pal[0]) * t, cg = pal[1] + (pal[4] - pal[1]) * t, cb = pal[2] + (pal[5] - pal[2]) * t;
      const a = ACC[i][0] * smoothstep(ACC[i][1], ACC[i][2], acc);
      cr += (pal[9] - cr) * a; cg += (pal[10] - cg) * a; cb += (pal[11] - cb) * a;
      cr += (pal[6] - cr) * sk; cg += (pal[7] - cg) * sk; cb += (pal[8] - cb) * sk;
      r += w * cr; g += w * cg; b += w * cb;
    }
    const m = 1 + C.mottle * (0.7 * nMottle(x * C.mottleFreq[0], z * C.mottleFreq[0]) + 0.3 * nMottle(x * C.mottleFreq[1] + 7.1, z * C.mottleFreq[1] - 3.3));
    r *= m; g *= m; b *= m;
    const rd = roadAt(x, z);
    if (rd > 0) {
      const k = RP.tint * rd;
      r += (ROAD_COLOR[0] - r) * k; g += (ROAD_COLOR[1] - g) * k; b += (ROAD_COLOR[2] - b) * k;
    }
    if (liquidLevel !== null) {
      const wet = 1 - smoothstep(liquidLevel, liquidLevel + C.wetBand, h);
      if (wet > 0) {
        const k = C.wetDark * wet;
        r += (LIQ[0] * 0.5 - r) * k; g += (LIQ[1] * 0.5 - g) * k; b += (LIQ[2] * 0.5 - b) * k;
      }
    }
    o[0] = r < 0 ? 0 : r > 1 ? 1 : r;
    o[1] = g < 0 ? 0 : g > 1 ? 1 : g;
    o[2] = b < 0 ? 0 : b > 1 ? 1 : b;
    return o;
  }

  return {
    seed: SEED,
    bounds,
    liquidLevel,
    region,
    passes,
    heightAt,
    baseHeightAt,
    biomeWeights,
    biomeAt,
    colorAt,
    normalAt,
    slopeAt,
    roadAt,
    isClear,
    inBounds,
  };
}

/**
 * Corridors that give every landmark a walkable route: a landmark within `linkDist` of a road (beyond
 * its pad) counts as linked; the others are linked one at a time, nearest first, by a straight corridor
 * to the nearest point of a road or of an already linked landmark. Deterministic (region data only).
 * @returns {{ ax, az, bx, bz, from: string, to: string }[]}
 */
export function buildPasses(region, linkDist = 25) {
  const segs = [];
  for (const r of region.roads) {
    for (let i = 1; i < r.points.length; i++) segs.push([r.points[i - 1][0], r.points[i - 1][1], r.points[i][0], r.points[i][1], r.id]);
  }
  const nearestOnSegs = (x, z) => {
    let best = { d: Infinity, x: 0, z: 0, id: null };
    for (const [ax, az, bx, bz, id] of segs) {
      const abx = bx - ax, abz = bz - az, l2 = abx * abx + abz * abz;
      let t = l2 > 0 ? ((x - ax) * abx + (z - az) * abz) / l2 : 0;
      t = Math.max(0, Math.min(1, t));
      const px = ax + abx * t, pz = az + abz * t, d = Math.hypot(px - x, pz - z);
      if (d < best.d) best = { d, x: px, z: pz, id };
    }
    return best;
  };
  const linked = [];
  const open = [];
  for (const l of region.landmarks) {
    const reach = (l.pad ? l.pad.r : 0) + linkDist;
    if (nearestOnSegs(l.x, l.z).d <= reach) linked.push(l);
    else open.push(l);
  }
  if (segs.length === 0 && linked.length === 0 && open.length > 0) {
    const first = open.find((l) => l.kind === 'colony') || open[0];
    open.splice(open.indexOf(first), 1);
    linked.push(first);
  }
  const passes = [];
  while (open.length > 0) {
    let best = null;
    for (const l of open) {
      const onRoad = nearestOnSegs(l.x, l.z);
      if (!best || onRoad.d < best.d) best = { l, d: onRoad.d, x: onRoad.x, z: onRoad.z, to: onRoad.id };
      for (const m of linked) {
        const d = Math.hypot(m.x - l.x, m.z - l.z);
        if (d < best.d) best = { l, d, x: m.x, z: m.z, to: m.id };
      }
    }
    passes.push({ ax: best.l.x, az: best.l.z, bx: best.x, bz: best.z, from: best.l.id, to: best.to });
    open.splice(open.indexOf(best.l), 1);
    linked.push(best.l);
  }
  return passes;
}
