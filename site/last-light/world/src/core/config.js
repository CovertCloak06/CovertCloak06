// Last Light, world build: shared constants and quality tiers.
// Pure module (no three.js, no DOM), so the Node tests can import it.
// Units: metres and seconds; angles in radians unless a name ends in Deg.
// Conventions (docs/last-light/ARCHITECTURE.md): +Y up, north = -Z, east = +X,
// yaw = rotation about +Y with forward = (sin yaw, 0, cos yaw), so yaw 0 faces south (+Z)
// and yaw PI faces north.

export const VERSION = '0.1.0';

export const CHUNK = 64;                       // terrain chunk edge, metres
export const SAVE_KEY = 'lastLightWorld_v1';   // the DOM build's lastLightSave_v2 is a separate game
export const SETTINGS_KEY = 'lastLightWorld_settings';
export const SAVE_VERSION = 1;
export const AUTOSAVE_SEC = 30;

export const RESOURCE_IDS = ['ferrite', 'crystal', 'salvage', 'biomass'];
export const BIOME_IDS = ['ash_flats', 'rust_dunes', 'obsidian_ridges', 'crystal_fields', 'blight_marsh'];

// Where the page finds its data and the 3D build's shared assets, relative to the page.
// index.html may override these with window.LL_PATHS (the artifact packager does).
export const DEFAULT_PATHS = { data: './data/', assets3d: '../3d/assets/' };

// Quality tiers. Gameplay never depends on the tier: collision, scatter placement,
// deposits and simulation are identical on every tier; only what is drawn changes.
//   viewDist        detailed terrain chunks whose square is within this many metres are loaded
//   lodDist         chunk distances (to the chunk's square) where LOD 0 -> 1 and 1 -> 2 switch
//   lodSegs         grid segments per chunk edge at LOD 0, 1, 2 (64 = 1 m spacing)
//   farSpacing      grid spacing of the single far-terrain mesh drawn beyond the chunks
//   buildMsPerFrame time budget for building chunk meshes each frame
//   scatterDist     rocks, crystals and other props are drawn within this distance
//   decorDensity    share of decorative (non-solid) props drawn
//   landmarkDist    landmark visuals are built and shown within this distance
export const QUALITY = {
  low: {
    id: 'low', label: 'Low',
    viewDist: 176, lodDist: [72, 128], lodSegs: [32, 16, 8], farSpacing: 16,
    buildMsPerFrame: 4, pixelRatioMax: 1, antialias: false,
    shadows: false, shadowMapSize: 0, shadowRange: 0,
    scatterDist: 96, decorDensity: 0.35, landmarkDist: 320,
    bloom: false, fogDensity: 0.0042,
  },
  medium: {
    id: 'medium', label: 'Medium',
    viewDist: 272, lodDist: [96, 176], lodSegs: [64, 32, 16], farSpacing: 8,
    buildMsPerFrame: 6, pixelRatioMax: 1.5, antialias: true,
    shadows: true, shadowMapSize: 1024, shadowRange: 46,
    scatterDist: 144, decorDensity: 0.7, landmarkDist: 440,
    bloom: false, fogDensity: 0.0030,
  },
  high: {
    id: 'high', label: 'High',
    viewDist: 368, lodDist: [112, 224], lodSegs: [64, 32, 16], farSpacing: 8,
    buildMsPerFrame: 8, pixelRatioMax: 2, antialias: true,
    shadows: true, shadowMapSize: 2048, shadowRange: 64,
    scatterDist: 192, decorDensity: 1, landmarkDist: 560,
    bloom: true, fogDensity: 0.0024,
  },
};
export const QUALITY_IDS = ['low', 'medium', 'high'];

// Picks the starting tier. env: { ua, touch, w, h, memory (GB, navigator.deviceMemory), cores }.
// Phones, tablets and small machines start on low; everything else on medium. High is opt-in.
export function detectQuality(env = {}) {
  const ua = env.ua || '';
  const small = Math.min(env.w || 1e9, env.h || 1e9) < 820;
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua) || (env.touch && small)) return 'low';
  if ((env.memory && env.memory <= 4) || (env.cores && env.cores <= 2)) return 'low';
  return 'medium';
}

export const PLAYER = {
  radius: 0.42,             // collision circle
  walkSpeed: 2.1,
  runSpeed: 5.4,
  accel: 18,                // m/s^2 toward the wanted velocity
  decel: 24,
  turnRate: 12,             // per-second smoothing rate of the facing toward the move direction
  maxSlopeDeg: 40,          // ground steeper than this can't be walked up
  wadeDepth: 0.15,          // liquid deeper than this slows the player
  wadeFactor: 0.55,
  arriveDist: 0.35,         // click-to-move arrival tolerance
  edgeMargin: 14,           // the player stays this far inside the region bounds
};

export const CAMERA = {
  fov: 55, near: 0.1, far: 2400,
  minDist: 2.5, maxDist: 48, dist: 12,
  minPitchDeg: -8, maxPitchDeg: 82, pitchDeg: 24,
  focusHeight: 1.55,        // metres above the player's feet
  followSharpness: 14,      // exponential smoothing rate of the focus point
  zoomSharpness: 10,
  orbitSpeed: 0.0055,       // radians per pixel of drag
  zoomStep: 0.0012,         // share of the distance per wheel delta unit
  groundClearance: 0.6,     // the camera stays this far above the ground along the boom
};

export const INTERACT = {
  range: 3.2,               // metres from the player to the interactable's edge
  harvestTime: 1.4,         // seconds per harvest action
  harvestYield: 10,         // units per action (less when the deposit runs low)
  discoverRadius: 90,       // default landmark discovery radius
};

export const SIM = {
  step: 10,                 // game seconds per world-simulation step
  catchUpMax: 6 * 3600,     // most offline time simulated on load (game seconds)
  catchUpStep: 60,          // coarse step used for offline catch-up
};

export const REP = {
  min: -100, max: 100,
  propagate: 0.25,          // share of a reputation change felt by the target's allies (+) and enemies (-)
  joinBonus: 10,
  enemyJoinPenalty: 10,     // with factions hostile to the one joined
  defectPenalty: 40,        // with the faction left
  defectAllyPenalty: 10,    // with that faction's allies
  donate: 5,                // per donation
  discover: 2,              // discovering a faction's settlement
};
