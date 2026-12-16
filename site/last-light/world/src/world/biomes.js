// Biome definitions for the open-world build: names, palettes and what grows (or lies) on the ground.
// Pure module. Terrain shape parameters live in terrain.js; scatter placement lives in scatter.js and
// the visuals of each scatter type in render/scatterview.js.
import { BIOME_IDS } from '../core/config.js';
import { hexToLinear } from '../core/math.js';

/** Every scatter type a rule may name (render/scatterview.js draws one instanced mesh per type). */
export const SCATTER_TYPES = [
  'rock_small', 'rock_large', 'dune_rock', 'boulder_obsidian', 'shard_obsidian', 'crystal_cluster',
  'crystal_spire', 'dead_spire', 'bone_arch', 'blight_pod', 'debris_plate', 'ash_weed',
];

// Rule builders keep the table below readable. `radius` is the footprint radius at scale 1: the
// collider radius (radius * scale) for solid rules; decor rules keep it as a spacing hint only.
function solid(type, density, radius, slope, scale, tilt) {
  return { type, density, slope, scale, solid: true, radius, tilt, decor: false };
}
function decor(type, density, radius, slope, scale, tilt) {
  return { type, density, slope, scale, solid: false, radius, tilt, decor: true };
}

// Densities are placements per 1000 m2 before rejection (biome weight, slope, liquid, isClear).
const DEFS = {
  ash_flats: {
    name: 'Ash Flats',
    colors: { low: '#3d3a37', high: '#5e5852', slope: '#2a2724', accent: '#54463a' },
    scatter: [
      solid('rock_small', 2.5, 0.55, [0, 36], [0.6, 1.4], 0.3),
      solid('rock_large', 0.35, 1.6, [0, 30], [0.7, 1.35], 0.15),
      solid('dead_spire', 0.4, 0.3, [0, 22], [0.8, 1.5], 0.12),
      decor('debris_plate', 1.0, 0.9, [0, 25], [0.6, 1.4], 0.35),
      decor('ash_weed', 5, 0.35, [0, 30], [0.5, 1.2], 0.2),
    ],
    deposit: { resource: 'ferrite', chance: 0.22 },
  },
  rust_dunes: {
    name: 'Rust Dunes',
    colors: { low: '#6e3a20', high: '#a0582e', slope: '#4a2616', accent: '#b8703f' },
    scatter: [
      solid('dune_rock', 0.7, 1.2, [0, 32], [0.7, 1.4], 0.2),
      solid('rock_small', 0.5, 0.55, [0, 34], [0.6, 1.3], 0.3),
      decor('debris_plate', 0.5, 0.9, [0, 25], [0.6, 1.4], 0.35),
      solid('bone_arch', 0.05, 1.0, [0, 15], [0.9, 1.4], 0.05),
    ],
    deposit: { resource: 'salvage', chance: 0.18 },
  },
  obsidian_ridges: {
    name: 'Obsidian Ridges',
    colors: { low: '#121218', high: '#2b2a33', slope: '#0b0b0e', accent: '#3a2a4a' },
    scatter: [
      solid('boulder_obsidian', 0.9, 1.8, [0, 42], [0.6, 1.5], 0.3),
      solid('shard_obsidian', 1.8, 0.45, [0, 48], [0.6, 1.6], 0.35),
      solid('rock_small', 0.8, 0.55, [0, 40], [0.6, 1.3], 0.3),
    ],
    deposit: { resource: 'ferrite', chance: 0.35 },
  },
  crystal_fields: {
    name: 'Crystal Fields',
    colors: { low: '#3a4248', high: '#6d7f86', slope: '#262c31', accent: '#4fd6e6' },
    scatter: [
      solid('crystal_cluster', 1.8, 0.8, [0, 35], [0.6, 1.5], 0.25),
      solid('crystal_spire', 0.3, 0.5, [0, 25], [0.8, 1.6], 0.1),
      solid('rock_small', 0.8, 0.55, [0, 36], [0.6, 1.3], 0.3),
      decor('ash_weed', 1.5, 0.35, [0, 28], [0.5, 1.1], 0.2),
    ],
    deposit: { resource: 'crystal', chance: 0.4 },
  },
  blight_marsh: {
    name: 'Blight Marsh',
    colors: { low: '#1f2818', high: '#3d4a2a', slope: '#161c11', accent: '#6e8a2a' },
    scatter: [
      decor('blight_pod', 2.5, 0.6, [0, 20], [0.6, 1.5], 0.2),
      solid('dead_spire', 0.7, 0.3, [0, 24], [0.8, 1.6], 0.15),
      solid('rock_small', 0.4, 0.55, [0, 32], [0.6, 1.2], 0.3),
      decor('ash_weed', 3, 0.35, [0, 26], [0.5, 1.2], 0.25),
    ],
    deposit: { resource: 'biomass', chance: 0.4 },
  },
};

function linearPalette(colors) {
  return { low: hexToLinear(colors.low), high: hexToLinear(colors.high), slope: hexToLinear(colors.slope), accent: hexToLinear(colors.accent) };
}

/**
 * The five biomes, one entry per id in BIOME_IDS and in that order:
 * `{ id, index, name, colors: { low, high, slope, accent } (sRGB hex), linear: { low, high, slope, accent }
 * ([r, g, b] linear, precomputed), scatter: [rule], deposit: { resource, chance } }`.
 * Scatter rule: `{ type, density (per 1000 m2), slope: [minDeg, maxDeg], scale: [min, max], solid, radius, tilt, decor }`;
 * `radius` is the footprint at scale 1 (the collider radius times scale when `solid`).
 * Entries are frozen: they are shared by every module.
 */
export const BIOMES = Object.freeze(BIOME_IDS.map((id, index) => {
  const d = DEFS[id];
  return Object.freeze({
    id, index, name: d.name,
    colors: Object.freeze({ ...d.colors }),
    linear: Object.freeze(linearPalette(d.colors)),
    scatter: Object.freeze(d.scatter.map((r) => Object.freeze({ ...r, slope: Object.freeze(r.slope), scale: Object.freeze(r.scale) }))),
    deposit: Object.freeze({ ...d.deposit }),
  });
}));

/** Biome entries by id (`BIOME_BY_ID.rust_dunes.name`). */
export const BIOME_BY_ID = Object.freeze(Object.fromEntries(BIOMES.map((b) => [b.id, b])));

/** Index of a biome id in BIOME_IDS (and in terrain weight arrays), or -1 when unknown. */
export function biomeIndex(id) {
  return BIOME_IDS.indexOf(id);
}
