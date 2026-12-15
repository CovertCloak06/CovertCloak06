// =============================================================================
// LAST LIGHT · 3D colony prototype (engine-direction test, Three.js r170)
// ES modules through an import map, no build step. The only global this module
// creates is window.__LL (test and capture hooks, see section 15).
//
//   1. Imports & config          9. Characters (Unit, clip mapping)
//   2. Utilities                10. Effects (bolts, flashes, rings)
//   3. Renderer, scene, camera  11. HUD (DOM overlay)
//   4. Procedural textures      12. Input & WoW-style camera
//   5. Materials                13. Gameplay (hero, crew, raid, turret, economy)
//   6. World                    14. Simulation loop (pause / step)
//   7. Buildings                15. Boot & test hooks
//   8. Navigation
// =============================================================================

// =============================================================================
// 1. IMPORTS & CONFIG
// =============================================================================
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

const ASSET_BASE = new URL('./assets/', import.meta.url).href;
const DRACO_PATH = 'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/draco/gltf/';
const VERSION = '0.7.0';
const QS = new URLSearchParams(location.search);
const FLAG = (k) => QS.has(k) && QS.get(k) !== '0';
const DEBUG = FLAG('debug');

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;

const CFG = {
  fogColor: 0x0d0f14,
  fogDensity: 0.0128,
  exposure: 1.45,
  bloom: { strength: 0.6, radius: 0.4, threshold: 0.36 },
  colonyHalf: 20,            // the colony deck spans -20..20 m on x and z
  worldRadius: 90,           // nothing walks, spawns or gets picked beyond this (terrain is flat to r 95)
  deckTop: 0.05,             // walkway deck surface height
  navInflate: 0.8,           // clearance kept from obstacles when planning paths
  cam: { fov: 55, minDist: 6, maxDist: 40, minPitch: 10, maxPitch: 75, yaw: 0, pitch: 20, dist: 10, focusHeight: 1.45, engageDelay: 1.5, engageOffset: 25 },
  hero: { walk: 1.7, run: 4.6, autoRunDist: 12, range: 0.5, damage: 24, cooldown: 1.05, regen: 6 },
  crew: { walk: 1.45, run: 3.9 },
  raider: { walk: 1.6, run: 3.5, range: 0.95, brange: 1.15, damage: 9, bdamage: 12, cooldown: 1.45, scrap: [10, 16], crystals: [1, 2], crystalChance: 0.3, corpse: 2.3 },
  // The Conqueror, an alien warlord that leads every `every`th wave. Its strikes come from its
  // clips (manifest hitTime / meleeRange / aoe): a ground slam that hits everything round the
  // impact, and a three-blow combo whose blows cleave everyone within `cleave` degrees of its
  // front. clipDamage is per blow; structures (buildings, the tank) take bdamage. Below `enrage`
  // of its HP it roars again, then moves 25% faster and strikes 40% faster.
  boss: { walk: 0.95, run: 0.95, range: 1.2, brange: 1.4, damage: 26, bdamage: 60, clipDamage: { attack_slam: 55, attack_combo: 26 }, cooldown: 1.5, cleave: 70, scrap: [120, 160], crystals: [5, 8], crystalChance: 1, corpse: 6, mass: 6, every: 5, spawnDist: 44, enrage: 0.5 },
  // The squad: range and damage per shot, seconds between shots, and how far from its post (the
  // gunner: from the turret) a soldier goes after a raider. The assault trooper swings his hammer
  // at a raider that closes inside `close` metres (edge to edge). bolt = tracer style (fireBolt).
  defense: {
    gunner: { range: 15, damage: 8, cooldown: 0.85, leash: 26 },
    recon: { range: 17, damage: 8, cooldown: 0.75, leash: 28 },
    assault: { range: 13, damage: 9, cooldown: 0.9, leash: 28, close: 3.2, hammer: 26, hammerCooldown: 2.4 },
    sniper: { range: 32, damage: 28, cooldown: 2.4, leash: 36, bolt: 'sniper' },
  },
  turret: { range: 27, damage: 7, interval: 0.42, turnRate: 2.6 },
  // The battle tank: drive speed (m/s) and hull turn (rad/s); the turret's reach, damage per
  // shell (half that to raiders within `splash` m of the impact), seconds between shells and turn
  // rate; seconds until a wreck is repaired in the motor pool.
  tank: { speed: 3.2, turn: 1.6, range: 24, damage: 16, splash: 1.8, interval: 1.1, turretTurn: 1.9, respawn: 25 },
  // a wave is `count` raiders plus `grow` more for every wave before it (live raiders capped at maxAlive)
  raid: { interval: 60, count: 6, grow: 1, spawnDist: 60, maxAlive: 12 },
  respawn: 5,
};

// Colony layout: 3 x 3 grid of 8 m plots on 12 m centres (4 m walkways),
// the centre plot is the plaza. Raids come from the north (-Z), so the turret
// faces outward that way. face = yaw of the building's local +Z (its front).
const BUILDINGS = [
  { id: 'reactor',    name: 'Reactor',                x: -12, z: -12, face: 0,            height: 9,   camH: 7.5, hp: 420, prod: { fuel: 0.35 },      light: 0xff7a2a,
    desc: 'Fusion core that keeps the colony alive. Produces fuel; if it goes dark, so does everything else.' },
  { id: 'turret',     name: 'Defense Turret',         x: 0,   z: -12, face: Math.PI,      height: 4.5, camH: 3.5, hp: 480, prod: {},                light: 0xffa040,
    desc: 'Heavy twin-cannon emplacement covering the northern approach. Upgrades increase its damage.' },
  { id: 'salvage',    name: 'Salvage Rig',            x: 12,  z: -12, face: 0,            height: 9,   camH: 3.5, hp: 340, prod: { scrap: 0.6 },      light: 0xffa040,
    desc: 'Crane, crusher and scrap hopper that strip wreckage for usable metal. Produces scrap.' },
  { id: 'command',    name: 'Command Tower',          x: -12, z: 0,   face: Math.PI / 2,  height: 12,  camH: 9,   hp: 520, prod: { crystals: 0.025 }, light: 0xffa24a,
    desc: 'Nerve centre of the colony. Long-range scanners track raiders and survey the crystal fields.' },
  { id: 'greenhouse', name: 'Hydroponics Greenhouse', x: 12,  z: 0,   face: -Math.PI / 2, height: 5,   camH: 4,   hp: 280, prod: { rations: 0.45 },   light: 0xffb05a, lightMul: 0.6,
    desc: 'Cyan-lit grow hall that turns recycled water and lamp light into rations.' },
  { id: 'habitat',    name: 'Habitat',                x: -12, z: 12,  face: Math.PI / 2,  height: 5,   camH: 4.5, hp: 340, prod: {},                light: 0xffb05a,
    desc: 'Pressurised living modules for the crew. Fallen colonists are patched up and redeployed from here.' },
];

// Crew roles. Job spots: building side (front/back/left/right in the
// building's own frame) plus a lateral offset, or an explicit point.
const CREW_DEFS = [
  { role: 'engineer',  spots: [{ b: 'reactor', side: 'front', off: -1.6 }, { b: 'salvage', side: 'front', off: 1.2 }, { b: 'reactor', side: 'right', off: 0.8 }] },
  { role: 'gunner',    spots: [{ b: 'turret', side: 'back', off: 1.2 }, { b: 'turret', side: 'left', off: 0 }, { b: 'turret', side: 'right', off: -0.5 }] },
  { role: 'medic',     spots: [{ b: 'habitat', side: 'front', off: -1.2 }, { b: 'greenhouse', side: 'front', off: 1.4 }, { b: 'habitat', side: 'front', off: 1.6 }] },
  { role: 'commander', spots: [{ b: 'command', side: 'front', off: 0.8 }, { x: 0.8, z: -2.6, lx: 0, lz: -12 }, { b: 'command', side: 'front', off: -1.8 }] },
  // Special forces walk the perimeter between raids. In a raid each holds a post on the north line
  // (raids come from the north), clear of the tank's lane up the east walkway, and fights from it.
  { role: 'assault', post: { x: -2.4, z: -18.6, lx: -2.4, lz: -40 }, spots: [{ x: -2.4, z: -18.6, lx: -2.4, lz: -40 }, { x: -5.9, z: -5.8, lx: -5.9, lz: -14 }, { x: -18.2, z: -13.4, lx: -30, lz: -24 }] },
  { role: 'recon', post: { x: 9.6, z: -18.4, lx: 4, lz: -40 }, spots: [{ x: 18.2, z: -18.2, lx: 30, lz: -30 }, { x: 9.6, z: -18.4, lx: 4, lz: -40 }, { x: 18.0, z: 2.0, lx: 30, lz: 2 }] },
  { role: 'sniper', post: { x: -10.6, z: -18.4, lx: 0, lz: -44 }, spots: [{ x: -10.6, z: -18.4, lx: 0, lz: -44 }, { x: -6.0, z: 6.0, lx: -6, lz: 14 }, { x: -18.3, z: 0.5, lx: -30, lz: 0.5 }] },
];
const COVER_SPOTS = [{ x: -6.4, z: 14.5 }, { x: -6.6, z: 10.8 }, { x: -5.6, z: 12.6 }];
const HERO_SPAWN = { x: 0.6, z: 1.8 };

const DEFAULT_MANIFEST = {
  characters: {
    crew_robot: { file: 'crew_robot.glb', height: 1.8, clips: { emote: ['Wave', 'ThumbsUp', 'Yes'] }, tintMaterials: ['Main'], armorMaterials: ['Grey'] },
  },
  units: {
    hero: { name: 'Vara', model: 'crew_robot', height: 1.85, tint: '#3a3632', accent: '#c9782a', armor: '#26282c', hp: 240 },
    engineer: { name: 'Engineer', model: 'crew_robot', height: 1.78, tint: '#2e3136', accent: '#d2a51f', armor: '#25272b', hp: 120 },
    gunner: { name: 'Gunner', model: 'crew_robot', height: 1.84, tint: '#2e3136', accent: '#7d8c4f', armor: '#25272b', hp: 150 },
    medic: { name: 'Medic', model: 'crew_robot', height: 1.76, tint: '#2e3136', accent: '#d8dcd4', armor: '#25272b', hp: 110 },
    commander: { name: 'Commander', model: 'crew_robot', height: 1.9, tint: '#2e3136', accent: '#4f72a8', armor: '#25272b', hp: 170 },
    raider: { name: 'Raider', model: 'crew_robot', height: 2.0, tint: '#2a2220', accent: '#8a1a12', armor: '#1e1817', emissive: '#ff2a12', hp: 130 },
    assault: { name: 'Assault', model: 'crew_robot', height: 1.9, tint: '#2e3136', accent: '#b8642a', armor: '#25272b', hp: 200 },
    sniper: { name: 'Sniper', model: 'crew_robot', height: 1.8, tint: '#2e3136', accent: '#6f7d45', armor: '#25272b', hp: 120 },
    recon: { name: 'Recon', model: 'crew_robot', height: 1.85, tint: '#2e3136', accent: '#4f8a8a', armor: '#25272b', hp: 150 },
    conqueror: { name: 'The Conqueror', model: 'crew_robot', height: 2.8, tint: '#2a2220', accent: '#8a1a12', armor: '#1e1817', emissive: '#ff2a12', hp: 3000, radius: 0.8 },
  },
  buildings: {},
  vehicles: {},
};

// =============================================================================
// 2. UTILITIES
// =============================================================================
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(20261214);   // gameplay randomness (deterministic for captures)
const trng = mulberry32(7);         // texture randomness
const srng = mulberry32(99);        // stand-in model randomness
const rand = (a = 0, b = 1) => a + (b - a) * rng();
const randInt = (a, b) => Math.floor(rand(a, b + 1));
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const damp = (cur, tgt, lambda, dt) => tgt + (cur - tgt) * Math.exp(-lambda * dt);
const wrapPi = (a) => a - TAU * Math.floor((a + Math.PI) / TAU);
const dampAngle = (cur, tgt, lambda, dt) => cur + wrapPi(tgt - cur) * (1 - Math.exp(-lambda * dt));
const approachAngle = (cur, tgt, step) => { const d = wrapPi(tgt - cur); return Math.abs(d) <= step ? tgt : cur + Math.sign(d) * step; };
const dist2D = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

function hash2(x, y) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function vnoise(x, y, P = 0) {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  let x0 = xi, x1 = xi + 1;
  if (P > 0) { x0 = ((xi % P) + P) % P; x1 = (x0 + 1) % P; }
  return lerp(lerp(hash2(x0, yi), hash2(x1, yi), u), lerp(hash2(x0, yi + 1), hash2(x1, yi + 1), u), v);
}
function fbm(x, y, oct = 4, P = 0) {
  let s = 0, a = 0.5, f = 1, n = 0;
  for (let i = 0; i < oct; i++) { s += a * vnoise(x * f, y * f, P ? P * f : 0); n += a; a *= 0.5; f *= 2; }
  return s / n;
}
const matsOf = (o) => (Array.isArray(o.material) ? o.material : o.material ? [o.material] : []);

// Shared temporaries (no allocation in hot loops).
const _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3(), _v4 = new THREE.Vector3();
const _q1 = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _q3 = new THREE.Quaternion();
const _ray = new THREE.Ray();
const UP = new THREE.Vector3(0, 1, 0);
const ZAXIS = new THREE.Vector3(0, 0, 1);

// =============================================================================
// 3. RENDERER, SCENE, CAMERA
// =============================================================================
const canvas = document.getElementById('scene');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
} catch (err) {
  // No WebGL (unsupported, switched off or blocked): say so instead of hanging on the loading screen.
  const box = document.getElementById('loading'), msg = document.getElementById('loading-msg');
  if (box && msg) { box.classList.add('error'); msg.textContent = 'Can’t start 3D graphics: WebGL is unavailable in this browser'; }
  throw err;
}
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight, false);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = CFG.exposure;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.info.autoReset = false;   // reset once per frame (the bloom composer renders several passes)

const scene = new THREE.Scene();
scene.background = new THREE.Color(CFG.fogColor);
scene.fog = new THREE.FogExp2(CFG.fogColor, CFG.fogDensity);

const camera = new THREE.PerspectiveCamera(CFG.cam.fov, window.innerWidth / window.innerHeight, 0.1, 3000);
let viewW = window.innerWidth, viewH = window.innerHeight;

// Bloom: the scene renders into a half-float target (linear, no tone mapping),
// UnrealBloom adds glow from the brightest pixels, OutputPass tone-maps and
// converts to sRGB. ?nobloom renders straight to the canvas (faster software captures).
const BLOOM = !FLAG('nobloom');
let composer = null, bloomPass = null;
if (BLOOM) {
  const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
  composer = new EffectComposer(renderer, rt);
  composer.addPass(new RenderPass(scene, camera));
  bloomPass = new UnrealBloomPass(new THREE.Vector2(256, 256), CFG.bloom.strength, CFG.bloom.radius, CFG.bloom.threshold);
  composer.addPass(bloomPass);
  composer.addPass(new OutputPass());
}

function fitViewport() {
  viewW = window.innerWidth; viewH = window.innerHeight;
  const pr = Math.min(window.devicePixelRatio || 1, 2);
  renderer.setPixelRatio(pr);
  renderer.setSize(viewW, viewH, false);
  if (composer) { composer.setPixelRatio(pr); composer.setSize(viewW, viewH); }
  const aspect = viewW / Math.max(1, viewH);
  camera.aspect = aspect;
  camera.fov = aspect < 1 ? lerp(70, CFG.cam.fov, clamp((aspect - 0.45) / 0.55, 0, 1)) : CFG.cam.fov;
  camera.updateProjectionMatrix();
}
fitViewport();

// =============================================================================
// 4. PROCEDURAL TEXTURES (canvas, deterministic)
// =============================================================================
const TEX = {};
function makeCanvas(w, h = w) { const c = document.createElement('canvas'); c.width = w; c.height = h; return [c, c.getContext('2d')]; }
function canvasTexture(c, { srgb = true, repeat = true } = {}) {
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  return t;
}
// Draw something that wraps across the edges of a tileable square canvas.
function wrapDraw(S, x, y, r, fn) {
  for (const dx of [-S, 0, S]) for (const dy of [-S, 0, S]) {
    const px = x + dx, py = y + dy;
    if (px > -r && px < S + r && py > -r && py < S + r) fn(px, py);
  }
}
function grain(g, S, amt, r = 1, gg = 1, b = 1) {
  const img = g.getImageData(0, 0, S, S), d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (trng() - 0.5) * amt;
    d[i] = clamp(d[i] + n * r, 0, 255); d[i + 1] = clamp(d[i + 1] + n * gg, 0, 255); d[i + 2] = clamp(d[i + 2] + n * b, 0, 255);
  }
  g.putImageData(img, 0, 0);
}
function blotches(g, S, n, rMin, rMax, colorFn) {
  for (let i = 0; i < n; i++) {
    const x = trng() * S, y = trng() * S, r = rMin + trng() * (rMax - rMin), col = colorFn();
    wrapDraw(S, x, y, r, (px, py) => {
      const gr = g.createRadialGradient(px, py, 0, px, py, r);
      gr.addColorStop(0, col); gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr; g.beginPath(); g.arc(px, py, r, 0, TAU); g.fill();
    });
  }
}

function texGround() {
  const S = 512, [c, g] = makeCanvas(S);
  g.fillStyle = '#3a312a'; g.fillRect(0, 0, S, S);
  blotches(g, S, 220, 12, 70, () => (trng() < 0.55 ? `rgba(12,10,8,${0.07 + trng() * 0.1})` : `rgba(96,80,64,${0.06 + trng() * 0.08})`));
  blotches(g, S, 40, 20, 60, () => `rgba(60,34,26,${0.06 + trng() * 0.06})`); // faint rust-red alien soil
  g.lineCap = 'round';
  for (let i = 0; i < 30; i++) {
    let x = trng() * S, y = trng() * S, a = trng() * TAU;
    const pts = [[x, y]], n = 8 + Math.floor(trng() * 16);
    for (let k = 0; k < n; k++) { a += (trng() - 0.5) * 1.0; x += Math.cos(a) * 6; y += Math.sin(a) * 6; pts.push([x, y]); }
    const w = 0.6 + trng() * 1.5;
    for (const dx of [-S, 0, S]) for (const dy of [-S, 0, S]) {
      g.strokeStyle = 'rgba(5,4,3,0.6)'; g.lineWidth = w; g.beginPath();
      pts.forEach(([px, py], k) => (k ? g.lineTo(px + dx, py + dy) : g.moveTo(px + dx, py + dy)));
      g.stroke();
    }
  }
  for (let i = 0; i < 900; i++) {
    const x = trng() * S, y = trng() * S, r = 0.6 + trng() * 2.2, light = trng() < 0.6;
    const col = light ? `rgba(120,104,88,${0.25 + trng() * 0.35})` : `rgba(4,3,2,${0.3 + trng() * 0.3})`;
    wrapDraw(S, x, y, r, (px, py) => { g.fillStyle = col; g.beginPath(); g.arc(px, py, r, 0, TAU); g.fill(); });
  }
  grain(g, S, 20, 1, 0.92, 0.85);
  return canvasTexture(c);
}

function texDeck() {
  const S = 256, [c, g] = makeCanvas(S);
  g.fillStyle = '#18191c'; g.fillRect(0, 0, S, S);
  for (let py = 0; py < 2; py++) for (let px = 0; px < 2; px++) {
    const l = 54 + Math.floor(trng() * 16);
    g.fillStyle = `rgb(${l},${l + 2},${l + 6})`; g.fillRect(px * 128 + 2, py * 128 + 2, 124, 124);
    g.fillStyle = 'rgba(255,255,255,0.055)';
    for (let yy = 8; yy < 124; yy += 9) for (let xx = 8 + ((yy / 9) % 2) * 4; xx < 122; xx += 9) {
      g.save(); g.translate(px * 128 + xx, py * 128 + yy); g.rotate(((xx + yy) % 2 ? 1 : -1) * 0.7); g.fillRect(-2.5, -0.7, 5, 1.4); g.restore();
    }
    g.fillStyle = 'rgba(255,255,255,0.08)'; g.fillRect(px * 128 + 2, py * 128 + 2, 124, 1.5);
    g.fillStyle = 'rgba(0,0,0,0.35)'; g.fillRect(px * 128 + 2, py * 128 + 124.5, 124, 1.5);
    for (const [bx, by] of [[8, 8], [120, 8], [8, 120], [120, 120]]) {
      g.fillStyle = '#2a2b2e'; g.beginPath(); g.arc(px * 128 + bx, py * 128 + by, 3.2, 0, TAU); g.fill();
      g.fillStyle = 'rgba(255,255,255,0.18)'; g.beginPath(); g.arc(px * 128 + bx - 0.8, py * 128 + by - 0.8, 1.2, 0, TAU); g.fill();
    }
  }
  blotches(g, S, 26, 6, 26, () => `rgba(120,58,22,${0.12 + trng() * 0.18})`);
  blotches(g, S, 30, 8, 30, () => `rgba(0,0,0,${0.12 + trng() * 0.16})`);
  g.strokeStyle = 'rgba(200,200,200,0.06)'; g.lineWidth = 0.7;
  for (let i = 0; i < 40; i++) { const x = trng() * S, y = trng() * S, a = trng() * TAU, l = 6 + trng() * 30; g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * l, y + Math.sin(a) * l); g.stroke(); }
  grain(g, S, 12);
  return canvasTexture(c);
}

function texPlate() {
  const S = 512, [c, g] = makeCanvas(S);
  g.fillStyle = '#1c1d20'; g.fillRect(0, 0, S, S);
  const rivet = (x, y) => { g.fillStyle = '#1e1f22'; g.beginPath(); g.arc(x, y, 3, 0, TAU); g.fill(); g.fillStyle = 'rgba(255,255,255,0.2)'; g.beginPath(); g.arc(x - 0.9, y - 0.9, 1.2, 0, TAU); g.fill(); };
  for (let row = 0; row < 4; row++) {
    let x = 0; const y = row * 128;
    while (x < S) {
      const w = Math.min(S - x, [128, 192, 256][Math.floor(trng() * 3)]);
      const l = 70 + Math.floor(trng() * 26);
      g.fillStyle = `rgb(${l},${l + 1},${l + 5})`; g.fillRect(x + 2, y + 2, w - 4, 124);
      g.fillStyle = 'rgba(255,255,255,0.07)'; g.fillRect(x + 2, y + 2, w - 4, 2);
      g.fillStyle = 'rgba(0,0,0,0.3)'; g.fillRect(x + 2, y + 123, w - 4, 3);
      for (let rx = x + 10; rx < x + w - 6; rx += 18) { rivet(rx, y + 9); rivet(rx, y + 119); }
      x += w;
    }
  }
  for (let i = 0; i < 90; i++) {
    const x = trng() * S, y = trng() * S, h = 24 + trng() * 110, w = 2 + trng() * 7, a = 0.25 + trng() * 0.35;
    for (const dy of [-S, 0]) {
      const gr = g.createLinearGradient(0, y + dy, 0, y + dy + h);
      gr.addColorStop(0, `rgba(146,70,26,${a})`); gr.addColorStop(1, 'rgba(110,55,20,0)');
      g.fillStyle = gr; g.fillRect(x, y + dy, w, h);
    }
  }
  blotches(g, S, 50, 6, 34, () => `rgba(130,62,22,${0.15 + trng() * 0.22})`);
  blotches(g, S, 40, 10, 50, () => `rgba(0,0,0,${0.12 + trng() * 0.16})`);
  grain(g, S, 14);
  return canvasTexture(c);
}

function texRust() {
  const S = 512, [c, g] = makeCanvas(S);
  g.fillStyle = '#5a3522'; g.fillRect(0, 0, S, S);
  blotches(g, S, 220, 10, 60, () => {
    const r = trng();
    if (r < 0.35) return `rgba(150,74,30,${0.2 + trng() * 0.3})`;
    if (r < 0.6) return `rgba(30,20,16,${0.2 + trng() * 0.3})`;
    if (r < 0.8) return `rgba(96,96,98,${0.15 + trng() * 0.2})`;
    return `rgba(190,110,50,${0.15 + trng() * 0.2})`;
  });
  for (let i = 0; i < 400; i++) { const x = trng() * S, y = trng() * S; g.fillStyle = `rgba(20,10,6,${0.3 + trng() * 0.4})`; g.fillRect(x, y, 1 + trng() * 2.5, 1 + trng() * 2.5); }
  g.fillStyle = 'rgba(0,0,0,0.35)';
  for (let y = 0; y < S; y += 128) g.fillRect(0, y, S, 2);
  grain(g, S, 26, 1, 0.85, 0.7);
  return canvasTexture(c);
}

function texHazard() {
  const W = 256, H = 64, [c, g] = makeCanvas(W, H);
  g.fillStyle = '#17171a'; g.fillRect(0, 0, W, H);
  g.fillStyle = '#d9a41c';
  for (let x = -H; x < W + H; x += 64) { g.beginPath(); g.moveTo(x, H); g.lineTo(x + 32, H); g.lineTo(x + 32 + H, 0); g.lineTo(x + H, 0); g.closePath(); g.fill(); }
  for (let i = 0; i < 260; i++) { g.fillStyle = trng() < 0.6 ? `rgba(20,16,12,${0.2 + trng() * 0.5})` : `rgba(140,80,30,${0.2 + trng() * 0.3})`; g.fillRect(trng() * W, trng() * H, 1 + trng() * 4, 1 + trng() * 3); }
  grain(g, 64, 0);
  return canvasTexture(c);
}

function drawChevrons(g, cx, top, size, thick, gap, color) {
  g.strokeStyle = color; g.lineWidth = thick; g.lineJoin = 'miter'; g.lineCap = 'butt';
  for (let i = 0; i < 3; i++) {
    const y = top + i * gap;
    g.beginPath(); g.moveTo(cx - size, y + size * 0.72); g.lineTo(cx, y); g.lineTo(cx + size, y + size * 0.72); g.stroke();
  }
}

function texBanner() {
  const W = 128, H = 256, [c, g] = makeCanvas(W, H);
  const gr = g.createLinearGradient(0, 0, 0, H); gr.addColorStop(0, '#8e1d15'); gr.addColorStop(1, '#4e0c09');
  g.fillStyle = gr; g.fillRect(0, 0, W, H);
  for (let x = 0; x < W; x += 6) { g.fillStyle = `rgba(0,0,0,${0.05 + 0.08 * Math.abs(Math.sin(x * 0.21))})`; g.fillRect(x, 0, 3, H); }
  g.strokeStyle = 'rgba(16,3,2,0.8)'; g.lineWidth = 8; g.strokeRect(4, 4, W - 8, H - 8);
  g.strokeStyle = 'rgba(232,206,160,0.55)'; g.lineWidth = 2.5; g.strokeRect(12, 12, W - 24, H - 40);
  drawChevrons(g, W / 2, 62, 36, 11, 30, '#ece0cb');
  g.fillStyle = 'rgba(236,224,203,0.85)'; g.fillRect(W / 2 - 22, 176, 44, 3);
  g.globalCompositeOperation = 'destination-out';
  g.beginPath(); g.moveTo(0, H); g.lineTo(W / 2, H - 30); g.lineTo(W, H); g.closePath(); g.fill();
  g.globalCompositeOperation = 'source-over';
  grain(g, 128, 10);
  const t = canvasTexture(c, { repeat: false });
  return t;
}

// Commander's cape: colony navy with the light chevron emblem, kept bright enough
// to read as cloth under moonlight (the old banner-times-grey read as a black slab).
function texCape() {
  const W = 128, H = 192, [c, g] = makeCanvas(W, H);
  const gr = g.createLinearGradient(0, 0, 0, H); gr.addColorStop(0, '#3d5d8f'); gr.addColorStop(1, '#22365a');
  g.fillStyle = gr; g.fillRect(0, 0, W, H);
  for (let x = 0; x < W; x += 6) { g.fillStyle = `rgba(0,0,0,${0.05 + 0.09 * Math.abs(Math.sin(x * 0.23))})`; g.fillRect(x, 0, 3, H); }
  g.strokeStyle = 'rgba(214,176,96,0.8)'; g.lineWidth = 5; g.strokeRect(5, -4, W - 10, H - 14);
  drawChevrons(g, W / 2, 46, 30, 9, 25, 'rgba(236,224,203,0.92)');
  g.globalCompositeOperation = 'destination-out';
  g.beginPath(); g.moveTo(0, H);
  for (let x = 0; x <= W; x += 16) g.lineTo(x, H - 4 - (x / 16) % 2 * 16);
  g.lineTo(W, H); g.closePath(); g.fill();
  g.globalCompositeOperation = 'source-over';
  grain(g, 128, 8);
  return canvasTexture(c, { repeat: false });
}

function texCloak() {
  const W = 128, H = 192, [c, g] = makeCanvas(W, H);
  const gr = g.createLinearGradient(0, 0, 0, H); gr.addColorStop(0, '#a41e14'); gr.addColorStop(1, '#520c07');
  g.fillStyle = gr; g.fillRect(0, 0, W, H);
  for (let x = 0; x < W; x += 5) { g.fillStyle = `rgba(0,0,0,${0.06 + 0.1 * Math.abs(Math.sin(x * 0.3))})`; g.fillRect(x, 0, 2.5, H); }
  blotches(g, 128, 18, 6, 18, () => `rgba(10,2,1,${0.2 + trng() * 0.3})`);
  g.globalCompositeOperation = 'destination-out';
  g.beginPath(); g.moveTo(0, H);
  for (let x = 0; x <= W; x += 8) g.lineTo(x, H - 6 - trng() * 34);
  g.lineTo(W, H); g.closePath(); g.fill();
  for (let i = 0; i < 6; i++) { g.beginPath(); g.arc(trng() * W, 60 + trng() * 100, 2 + trng() * 4, 0, TAU); g.fill(); }
  g.globalCompositeOperation = 'source-over';
  return canvasTexture(c, { repeat: false });
}

function texEmblemDecal() {
  const S = 512, [c, g] = makeCanvas(S);
  g.clearRect(0, 0, S, S);
  g.strokeStyle = 'rgba(236,222,196,0.75)'; g.lineWidth = 10;
  g.beginPath(); g.arc(S / 2, S / 2, 226, 0, TAU); g.stroke();
  g.lineWidth = 3; g.beginPath(); g.arc(S / 2, S / 2, 206, 0, TAU); g.stroke();
  drawChevrons(g, S / 2, 130, 140, 34, 82, 'rgba(236,222,196,0.82)');
  g.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 1400; i++) { g.fillStyle = `rgba(0,0,0,${0.3 + trng() * 0.7})`; g.beginPath(); g.arc(trng() * S, trng() * S, 0.6 + trng() * 3.5, 0, TAU); g.fill(); }
  g.globalCompositeOperation = 'source-over';
  return canvasTexture(c, { repeat: false });
}

function texPadDecal() {
  const S = 512, [c, g] = makeCanvas(S);
  g.clearRect(0, 0, S, S);
  const segs = 24;
  for (let i = 0; i < segs; i++) {
    g.strokeStyle = i % 2 ? 'rgba(20,20,22,0.9)' : 'rgba(217,164,28,0.9)'; g.lineWidth = 26;
    g.beginPath(); g.arc(S / 2, S / 2, 220, (i / segs) * TAU, ((i + 1) / segs) * TAU); g.stroke();
  }
  g.strokeStyle = 'rgba(236,222,196,0.7)'; g.lineWidth = 4; g.beginPath(); g.arc(S / 2, S / 2, 186, 0, TAU); g.stroke();
  g.fillStyle = 'rgba(236,222,196,0.78)'; g.font = 'bold 120px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText('LZ-1', S / 2, S / 2 + 6);
  g.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 1100; i++) { g.fillStyle = `rgba(0,0,0,${0.3 + trng() * 0.7})`; g.beginPath(); g.arc(trng() * S, trng() * S, 0.6 + trng() * 3, 0, TAU); g.fill(); }
  g.globalCompositeOperation = 'source-over';
  return canvasTexture(c, { repeat: false });
}

function texGlow() {
  const S = 64, [c, g] = makeCanvas(S);
  const gr = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.2, 'rgba(255,255,255,0.65)');
  gr.addColorStop(0.5, 'rgba(255,255,255,0.18)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr; g.fillRect(0, 0, S, S);
  return canvasTexture(c, { repeat: false });
}

// Fake light pool for lamp heads: a soft warm disc laid on the deck (additive).
function texLightPool() {
  const S = 128, [c, g] = makeCanvas(S);
  const gr = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  gr.addColorStop(0, 'rgba(255,255,255,0.9)'); gr.addColorStop(0.35, 'rgba(255,255,255,0.45)');
  gr.addColorStop(0.7, 'rgba(255,255,255,0.12)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr; g.fillRect(0, 0, S, S);
  return canvasTexture(c, { repeat: false });
}

// Smoke / steam puff: a lumpy soft blob (alpha only, tinted by the sprite colour).
function texSmoke() {
  const S = 64, [c, g] = makeCanvas(S);
  const img = g.createImageData(S, S), d = img.data;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const dx = (x + 0.5) / S - 0.5, dy = (y + 0.5) / S - 0.5;
    const r = Math.hypot(dx, dy) * 2;
    const n = fbm(x / 12 + 5, y / 12 + 9, 3);
    const a = clamp((1 - smoothstep(0.35, 1, r + (n - 0.5) * 0.5)) * (0.55 + 0.45 * n), 0, 1);
    const k = (y * S + x) * 4;
    d[k] = d[k + 1] = d[k + 2] = 255; d[k + 3] = a * 255;
  }
  g.putImageData(img, 0, 0);
  return canvasTexture(c, { repeat: false });
}

function texPlanet() {
  const W = 512, H = 256, [c, g] = makeCanvas(W, H);
  const img = g.createImageData(W, H), d = img.data;
  const pal = [[34, 52, 60], [86, 112, 112], [164, 146, 112], [128, 80, 54], [206, 192, 158], [64, 82, 92]];
  for (let y = 0; y < H; y++) {
    const lat = y / H;
    const pole = Math.sin(lat * Math.PI);
    for (let x = 0; x < W; x++) {
      const u = x / W;
      const turb = fbm(u * 8, lat * 12, 4, 8);
      const b = lat * 10 + turb * 1.8;
      const t1 = 0.5 + 0.5 * Math.sin(b * 3.1);
      const t2 = 0.5 + 0.5 * Math.sin(b * 7.7 + 1.3);
      // Smooth blend between neighbouring palette entries (floor-indexing stair-stepped the bands).
      const f = t1 * (pal.length - 1), i0 = Math.min(pal.length - 2, Math.floor(f)), w = smoothstep(0, 1, f - i0);
      const pa = pal[i0], pb = pal[i0 + 1], pc = pal[(i0 + 2) % pal.length];
      const ca = [lerp(pa[0], pb[0], w), lerp(pa[1], pb[1], w), lerp(pa[2], pb[2], w)];
      let r = lerp(ca[0], pc[0], t2 * 0.35), gg = lerp(ca[1], pc[1], t2 * 0.35), bb = lerp(ca[2], pc[2], t2 * 0.35);
      const dx = (u - 0.62) * 2.2, dy = (lat - 0.6) * 6;
      const spot = Math.exp(-(dx * dx + dy * dy) * 3);
      r = lerp(r, 176, spot * 0.75); gg = lerp(gg, 92, spot * 0.75); bb = lerp(bb, 62, spot * 0.75);
      const shade = 0.55 + 0.45 * pole;
      const k = (y * W + x) * 4;
      d[k] = r * shade; d[k + 1] = gg * shade; d[k + 2] = bb * shade; d[k + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return canvasTexture(c, { repeat: false });
}

function texRing() {
  const W = 512, [c, g] = makeCanvas(W, 4);
  const img = g.createImageData(W, 4), d = img.data;
  for (let x = 0; x < W; x++) {
    const t = x / (W - 1);
    let a = 0.25 + 0.75 * fbm(t * 40, 0.5, 3);
    a *= smoothstep(0, 0.06, t) * (1 - smoothstep(0.9, 1, t));
    a *= 1 - 0.85 * Math.exp(-Math.pow((t - 0.63) / 0.025, 2));
    const warm = 0.5 + 0.5 * Math.sin(t * 30);
    for (let y = 0; y < 4; y++) {
      const k = (y * W + x) * 4;
      d[k] = lerp(150, 210, warm); d[k + 1] = lerp(140, 180, warm); d[k + 2] = lerp(130, 140, warm); d[k + 3] = a * 235;
    }
  }
  g.putImageData(img, 0, 0);
  return canvasTexture(c, { repeat: false });
}

function initTextures() {
  TEX.ground = texGround();
  TEX.deck = texDeck();
  TEX.plate = texPlate();
  TEX.rust = texRust();
  TEX.hazard = texHazard();
  TEX.banner = texBanner();
  TEX.cloak = texCloak();
  TEX.emblem = texEmblemDecal();
  TEX.pad = texPadDecal();
  TEX.glow = texGlow();
  TEX.planet = texPlanet();
  TEX.ring = texRing();
  TEX.cape = texCape();
  TEX.pool = texLightPool();
  TEX.smoke = texSmoke();
}

// =============================================================================
// 5. MATERIALS (names follow the Blender asset contract)
// =============================================================================
const MAT = {};
function initMaterials() {
  const std = (name, o, uvScale = 0) => { const m = new THREE.MeshStandardMaterial(o); m.name = name; if (uvScale) m.userData.uvScale = uvScale; return m; };
  MAT.steel_dark = std('steel_dark', { color: 0x8c929a, map: TEX.plate, roughness: 0.55, metalness: 0.45 }, 4);
  MAT.steel_dark_ds = std('steel_dark', { color: 0x8c929a, map: TEX.plate, roughness: 0.55, metalness: 0.45, side: THREE.DoubleSide }, 4);
  MAT.steel_rust = std('steel_rust', { color: 0xd8c4b4, map: TEX.rust, roughness: 0.82, metalness: 0.15 }, 3);
  MAT.steel_rust_ds = std('steel_rust', { color: 0xd8c4b4, map: TEX.rust, roughness: 0.82, metalness: 0.15, side: THREE.DoubleSide }, 3);
  MAT.crane_yellow = std('hazard_yellow', { color: 0xe0a820, map: TEX.plate, roughness: 0.6, metalness: 0.35 }, 4);
  MAT.plate_red = std('plate_red', { map: TEX.banner, roughness: 0.92, metalness: 0, side: THREE.DoubleSide, alphaTest: 0.5 });
  MAT.hazard_yellow = std('hazard_yellow', { map: TEX.hazard, roughness: 0.7, metalness: 0.25 }, 1.2);
  MAT.hazard_black = std('hazard_black', { color: 0x1b1b1e, roughness: 0.6, metalness: 0.5 });
  MAT.glass_cyan = std('glass_cyan', { color: 0x5cc9d2, roughness: 0.08, metalness: 0.1, transparent: true, opacity: 0.3, emissive: 0x0c5a64, emissiveIntensity: 0.9, depthWrite: false, side: THREE.DoubleSide });
  MAT.plant_green = std('plant_green', { color: 0x4f8f2c, roughness: 0.75, emissive: 0x123f0a, emissiveIntensity: 0.7, flatShading: true });
  MAT.deck_metal = std('deck_metal', { color: 0xd8ccc0, map: TEX.deck, roughness: 0.66, metalness: 0.4 }, 2);
  MAT.emblem_light = std('emblem_light', { color: 0xe8dcc8, roughness: 0.6 });
  MAT.rock = std('rock', { color: 0x3a332d, roughness: 0.95, metalness: 0.0, flatShading: true });
  MAT.cloak = std('cloth_red', { map: TEX.cloak, roughness: 0.95, side: THREE.DoubleSide, alphaTest: 0.5 });
  MAT.cape_cmd = std('cloth_command', { map: TEX.cape, roughness: 0.95, side: THREE.DoubleSide, alphaTest: 0.5 });
  const emi = (name, color, intensity) => std(name, { color: 0x111111, emissive: color, emissiveIntensity: intensity, roughness: 0.45, metalness: 0.1 });
  // Gains match EMI_GAIN applied to the kit GLBs, so a lamp strip here and a window there read the same.
  MAT.EMI_amber = emi('EMI_amber', 0xffa040, 0.8);
  MAT.EMI_orange = emi('EMI_orange', 0xff5c16, 1.1);
  MAT.EMI_cyan = emi('EMI_cyan', 0x44e4ff, 0.6);
  MAT.EMI_red = emi('EMI_red', 0xff2616, 1.05);
  MAT.EMI_green = emi('EMI_green', 0x70ff50, 0.63);
}

// =============================================================================
// 6. WORLD (ground, colony deck, sky, planet, rocks, lights)
// =============================================================================
const skyGroup = new THREE.Group();   // follows the camera so the sky has no parallax
scene.add(skyGroup);
const PLANET_DIR = new THREE.Vector3(Math.sin(26 * DEG) * Math.cos(9 * DEG), Math.sin(9 * DEG), -Math.cos(26 * DEG) * Math.cos(9 * DEG)).normalize();
let moon = null, hemi = null, fill = null, flashLight = null;
const MOON_DIR = new THREE.Vector3(-0.55, 0.78, 0.32).normalize();
const navBoxes = [];        // static obstacles (building footprints, lamp posts, barricades, props)
const circleObstacles = []; // push-out only (big rocks, crystal clusters): {x, z, r}
const lampPosts = [];       // plaza lamp posts, faded by the camera when they crowd the view
const steamVents = [];      // world points that puff steam (reactor stack, habitat vents)

function groundHeight(x, z) {
  const r = Math.hypot(x, z);
  if (r < 95) return 0;
  return smoothstep(95, 330, r) * (fbm(x * 0.004 + 11, z * 0.004 - 7, 4) * 26 - 5) + smoothstep(160, 600, r) * fbm(x * 0.0016, z * 0.0016, 3) * 70;
}
const standY = (x, z) => (Math.abs(x) <= CFG.colonyHalf && Math.abs(z) <= CFG.colonyHalf ? CFG.deckTop : groundHeight(x, z));
// Keep a point inside the flat play area (terrain rises beyond r 95, raiders spawn near r 64).
function clampToWorld(p, R = CFG.worldRadius) {
  const r = Math.hypot(p.x, p.z);
  if (r > R) { p.x *= R / r; p.z *= R / r; }
  return p;
}

function buildEnvironmentMap() {
  // A tiny night "room" rendered into a PMREM so metal picks up cool sky and warm glints.
  const env = new THREE.Scene();
  const sky = new THREE.Mesh(new THREE.SphereGeometry(50, 32, 16), new THREE.ShaderMaterial({
    side: THREE.BackSide,
    uniforms: { top: { value: new THREE.Color(0x1a2640) }, mid: { value: new THREE.Color(0x2a2f3a) }, bot: { value: new THREE.Color(0x120c08) } },
    vertexShader: 'varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: 'uniform vec3 top, mid, bot; varying vec3 vP; void main(){ float h = vP.y; vec3 c = h > 0.0 ? mix(mid, top, smoothstep(0.0, 0.7, h)) : mix(mid, bot, smoothstep(0.0, 0.4, -h)); gl_FragColor = vec4(c, 1.0); }',
  }));
  env.add(sky);
  const warm = new THREE.MeshBasicMaterial({ color: new THREE.Color(1.0, 0.55, 0.22).multiplyScalar(3) });
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * TAU + 0.3;
    const p = new THREE.Mesh(new THREE.PlaneGeometry(5 + i % 3 * 2, 1.4), warm);
    p.position.set(Math.cos(a) * 30, 2 + (i % 2) * 3, Math.sin(a) * 30); p.lookAt(0, p.position.y, 0); env.add(p);
  }
  const cool = new THREE.Mesh(new THREE.CircleGeometry(6, 24), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.6, 0.75, 1.0).multiplyScalar(1.6) }));
  cool.position.set(-20, 34, 14); cool.lookAt(0, 0, 0); env.add(cool);
  const pm = new THREE.PMREMGenerator(renderer);
  const rt = pm.fromScene(env, 0.03);
  scene.environment = rt.texture;
  scene.environmentIntensity = 0.4;
  pm.dispose();
  env.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
}

function buildGround() {
  const SIZE = 1400, SEG = 140;
  const geo = new THREE.PlaneGeometry(SIZE, SIZE, SEG, SEG);
  geo.rotateX(-Math.PI / 2);
  const pos = geo.attributes.position, uv = geo.attributes.uv;
  const col = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    pos.setY(i, groundHeight(x, z));
    const n = fbm(x * 0.018 + 3, z * 0.018 + 5, 3);
    const shade = 0.62 + 0.62 * n;
    const warm = fbm(x * 0.006 - 9, z * 0.006 + 2, 2);
    col[i * 3] = shade * (0.95 + warm * 0.12); col[i * 3 + 1] = shade * 0.94; col[i * 3 + 2] = shade * (0.98 - warm * 0.1);
    uv.setXY(i, x / 6.5, z / 6.5);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.computeVertexNormals();
  const ground = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ name: 'ground_alien', map: TEX.ground, vertexColors: true, roughness: 0.97, metalness: 0 }));
  ground.receiveShadow = true;
  ground.name = 'ground';
  scene.add(ground);
}

function buildColonyDeck() {
  const H = CFG.colonyHalf;
  // One deck slab covering the colony with holes where the building plots sit.
  const shape = new THREE.Shape();
  shape.moveTo(-H, -H); shape.lineTo(H, -H); shape.lineTo(H, H); shape.lineTo(-H, H); shape.closePath();
  for (const b of BUILDINGS) {
    const hole = new THREE.Path();
    const x0 = b.x - 4, x1 = b.x + 4, y0 = -(b.z + 4), y1 = -(b.z - 4);
    hole.moveTo(x0, y0); hole.lineTo(x0, y1); hole.lineTo(x1, y1); hole.lineTo(x1, y0); hole.closePath();
    shape.holes.push(hole);
  }
  const geo = new THREE.ExtrudeGeometry(shape, { depth: CFG.deckTop, bevelEnabled: false, steps: 1 });
  geo.rotateX(-Math.PI / 2);
  const uv = geo.attributes.uv;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 0.5, uv.getY(i) * 0.5);
  const deck = new THREE.Mesh(geo, MAT.deck_metal);
  deck.receiveShadow = true; deck.name = 'colony_deck';
  scene.add(deck);

  // Trim, hazard edge and marker lights, merged.
  const k = new Kit((n) => MAT[n]);
  const e = H - 0.3;
  k.box('hazard_yellow', 2 * H, 0.012, 0.5, 0, CFG.deckTop + 0.006, -e);
  k.box('hazard_yellow', 2 * H, 0.012, 0.5, 0, CFG.deckTop + 0.006, e);
  k.box('hazard_yellow', 0.5, 0.012, 2 * H - 1.0, -e, CFG.deckTop + 0.006, 0);
  k.box('hazard_yellow', 0.5, 0.012, 2 * H - 1.0, e, CFG.deckTop + 0.006, 0);
  k.box('steel_dark', 2 * H + 0.3, 0.14, 0.15, 0, 0.07, -H - 0.05); k.box('steel_dark', 2 * H + 0.3, 0.14, 0.15, 0, 0.07, H + 0.05);
  k.box('steel_dark', 0.15, 0.14, 2 * H, -H - 0.05, 0.07, 0); k.box('steel_dark', 0.15, 0.14, 2 * H, H + 0.05, 0.07, 0);
  // Lamp posts at the plaza corners. Each is its own small group so the camera can fade the ones
  // that crowd the lens or stand between it and Vara (updateLampFade).
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const x = sx * 3.7, z = sz * 3.7;
    const lk = new Kit((n) => MAT[n]);
    lk.box('steel_rust', 0.36, 0.3, 0.36, x, 0.2, z);
    lk.cyl('steel_rust', 0.08, 4.0, x, 2.3, z, { seg: 8 });
    lk.box('steel_rust', 0.9, 0.12, 0.2, x - sx * 0.3, 4.3, z - sz * 0.3, Math.atan2(sx, sz) + Math.PI / 2);
    lk.box('EMI_amber', 0.42, 0.06, 0.16, x - sx * 0.55, 4.22, z - sz * 0.55, Math.atan2(sx, sz) + Math.PI / 2);
    const lg = new THREE.Group(); lg.name = 'lamp_post'; lk.build(lg); scene.add(lg);
    navBoxes.push({ minX: x - 0.2, minZ: z - 0.2, maxX: x + 0.2, maxZ: z + 0.2, lamp: true });
    const halo = addHalo(x - sx * 0.55, 4.1, z - sz * 0.55, 0xffa64a, 2.2, 0.3);
    // The lamps light nothing for real (four more shadowless point lights cost too much on
    // software GL), so a warm pool on the deck sells it. The pool is not faded with the post.
    lightPool(x - sx * 0.55, z - sz * 0.55, 4.2, 0xffa64a, 0.34);
    lampPosts.push({ x, z, top: 4.4, a: 1, halo, haloOpacity: 0.3, parts: lg.children.map((mesh) => ({ mesh, base: mesh.material, fade: null })) });
  }
  const g = new THREE.Group(); g.name = 'colony_trim'; k.build(g); scene.add(g);

  // Marker light dashes along the deck edge.
  const marks = [];
  for (let t = -H + 1.25; t <= H - 1.2; t += 2.5) { marks.push([t, -H + 0.12, 0]); marks.push([t, H - 0.12, 0]); marks.push([-H + 0.12, t, 1]); marks.push([H - 0.12, t, 1]); }
  const inst = new THREE.InstancedMesh(UNIT_BOX, MAT.EMI_amber, marks.length);
  const m4 = new THREE.Matrix4();
  marks.forEach(([x, z, rot], i) => {
    m4.compose(_v1.set(x, CFG.deckTop + 0.02, z), _q1.setFromAxisAngle(UP, rot ? Math.PI / 2 : 0), _v2.set(0.55, 0.04, 0.09));
    inst.setMatrixAt(i, m4);
  });
  inst.name = 'deck_markers';
  scene.add(inst);

  // Painted decals: the colony emblem on the plaza and the landing zone.
  const decal = (tex, size, x, z) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(size, size), new THREE.MeshStandardMaterial({ map: tex, transparent: true, roughness: 0.8, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 }));
    m.rotation.x = -Math.PI / 2; m.position.set(x, CFG.deckTop + 0.004, z); m.receiveShadow = true; m.renderOrder = 1; scene.add(m);
  };
  decal(TEX.emblem, 6.6, 0, 0);
  decal(TEX.pad, 7.0, 12, 12);
}

function addHalo(x, y, z, color, size, opacity, parent = scene) {
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: TEX.glow, color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false }));
  s.position.set(x, y, z); s.scale.setScalar(size); s.renderOrder = 2;
  parent.add(s);
  return s;
}

const POOL_GEO = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
function lightPool(x, z, size, color, opacity, parent = scene) {
  const m = new THREE.Mesh(POOL_GEO, new THREE.MeshBasicMaterial({ map: TEX.pool, color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false, fog: false, polygonOffset: true, polygonOffsetFactor: -3 }));
  m.position.set(x, standY(x, z) + 0.012, z); m.scale.set(size, 1, size); m.renderOrder = 1; m.name = 'light_pool';
  parent.add(m);
  return m;
}

// Props that make the deck read as a working colony: a barricade line and two floodlight
// masts on the north raid lane, a cargo pod on LZ-1, crate stacks and a pipe run.
// Everything solid gets a nav box so units path around it.
function buildColonyProps() {
  const k = new Kit((n) => MAT[n]);
  const navBox = (x0, z0, x1, z1) => navBoxes.push({ minX: Math.min(x0, x1), minZ: Math.min(z0, z1), maxX: Math.max(x0, x1), maxZ: Math.max(z0, z1), prop: true });
  // Barricade: low plated segments with a 6 m gap on the lane so raiders funnel into the turret's arc.
  for (const [xa, xb] of [[-13, -3.2], [3.2, 13]]) {
    const zc = -25.2;
    for (let x = xa; x < xb - 0.01; x += 2.45) {
      const w = Math.min(2.35, xb - x), cx = x + w / 2, tilt = ((Math.round(x * 7) % 3) - 1) * 0.05;
      k.box('steel_rust', w, 1.05, 0.34, cx, 0.53, zc, tilt);
      k.box('hazard_yellow', w, 0.16, 0.36, cx, 0.86, zc, tilt);
      k.box('steel_dark', 0.16, 1.25, 0.6, x + 0.1, 0.62, zc + 0.05);
    }
    k.box('steel_dark', 0.22, 1.3, 0.7, xb - 0.1, 0.65, zc + 0.05);
    navBox(xa, zc - 0.3, xb, zc + 0.35);
  }
  // Floodlight masts aimed down the raid lane (real spot lights: the north is where fights happen).
  // Each mast is its own group so the camera fades it like a lamp post (updateLampFade).
  for (const sx of [-1, 1]) {
    const x = sx * 8.2, z = -21.6;
    const mk = new Kit((n) => MAT[n]);
    mk.box('steel_rust', 0.7, 0.3, 0.7, x, 0.15, z);
    mk.cyl('steel_rust', 0.11, 6.2, x, 3.3, z, { seg: 8 });
    mk.box('steel_dark', 1.5, 0.16, 0.24, x, 6.3, z);
    for (const o of [-0.45, 0.45]) {
      mk.box('steel_dark', 0.46, 0.34, 0.28, x + o, 6.15, z - 0.12, 0, -0.5);
      mk.box('EMI_amber', 0.36, 0.24, 0.03, x + o, 6.06, z - 0.27, 0, -0.5);
    }
    const mg = new THREE.Group(); mg.name = 'floodlight_mast'; mk.build(mg); scene.add(mg);
    navBox(x - 0.4, z - 0.4, x + 0.4, z + 0.4);
    const spot = new THREE.SpotLight(0xffc48a, 260, 60, 0.42, 0.55, 2);
    spot.position.set(x, 6.1, z - 0.3);
    spot.target.position.set(sx * 2.5, 0, -44);
    spot.name = 'floodlight';
    scene.add(spot, spot.target);
    const halo = addHalo(x, 6.05, z - 0.35, 0xffb070, 2.6, 0.3);
    lampPosts.push({ x, z, top: 6.45, a: 1, halo, haloOpacity: 0.3, parts: mg.children.map((mesh) => ({ mesh, base: mesh.material, fade: null })) });
  }
  // Cargo pod parked on LZ-1.
  {
    const x = 12.6, z = 12.4, ry = 0.35;
    const pod = new Kit((n) => MAT[n]);
    pod.box('steel_dark', 3.4, 2.1, 2.3, 0, 1.25, 0);
    pod.box('steel_rust', 3.5, 0.24, 2.4, 0, 2.38, 0);
    pod.box('hazard_yellow', 3.42, 0.22, 2.32, 0, 0.5, 0);
    pod.box('plate_red', 0.04, 1.1, 1.3, 1.73, 1.45, 0);
    pod.box('EMI_amber', 0.05, 0.08, 1.6, -1.72, 1.95, 0);
    for (const [lx, lz] of [[-1.4, -0.95], [1.4, -0.95], [-1.4, 0.95], [1.4, 0.95]]) pod.cyl('steel_rust', 0.12, 0.5, lx, 0.25, lz, { seg: 8 });
    const g = new THREE.Group(); g.name = 'cargo_pod'; g.position.set(x, CFG.deckTop, z); g.rotation.y = ry; pod.build(g); scene.add(g);
    navBox(x - 2.05, z - 1.75, x + 2.05, z + 1.75);
  }
  // Crate stacks and barrels along the walkways (clear of the plaza and the building fronts).
  const crate = (x, z, s, ry, h = 1) => {
    k.box('steel_rust', s, s * h, s, x, CFG.deckTop + s * h / 2, z, ry);
    k.box('steel_dark', s * 1.02, 0.06, s * 1.02, x, CFG.deckTop + s * h * 0.82, z, ry);
  };
  const barrel = (x, z) => { k.cyl('plate_red', 0.3, 0.9, x, CFG.deckTop + 0.45, z, { seg: 10 }); k.cyl('steel_dark', 0.31, 0.06, x, CFG.deckTop + 0.75, z, { seg: 10 }); };
  for (const [x, z] of [[-17.6, 6.2], [17.4, -6.4], [6.4, 17.6], [-6.2, -17.5]]) {
    crate(x, z, 1.1, 0.1); crate(x + 1.15, z + 0.1, 0.9, -0.2); crate(x + 0.4, z, 0.85, 0.3); k.box('steel_rust', 0.85, 0.85, 0.85, x + 0.45, CFG.deckTop + 1.1 + 0.42, z + 0.05, 0.3);
    barrel(x - 0.8, z + 0.8); barrel(x - 0.15, z + 1.05);
    navBox(x - 1.25, z - 0.8, x + 1.8, z + 1.5);
  }
  // Pipe run from the reactor's flank to the command tower along the west walkway.
  k.cyl('steel_rust', 0.16, 7.4, -16.9, 0.32, -6.2, { rx: Math.PI / 2, seg: 10 });
  k.cyl('steel_dark', 0.11, 7.4, -17.35, 0.26, -6.2, { rx: Math.PI / 2, seg: 8 });
  for (let z = -9.4; z <= -3; z += 1.6) k.box('steel_dark', 0.9, 0.36, 0.14, -17.1, 0.2, z);
  navBox(-17.6, -9.9, -16.6, -2.5);
  const g = new THREE.Group(); g.name = 'colony_props'; k.build(g); scene.add(g);
  // Steam vents (puffed by the effects system).
  // Positions come from the kit (reactor smokestack top, HAB-03 chimney) mapped through each plot's transform.
  steamVents.push({ x: -14.78, y: 9.05, z: -14.68, rate: 2.4, size: 1.7 }, { x: -14.8, y: 5.4, z: 15.0, rate: 1.0, size: 0.9 });
}

function buildScatter() {
  // Rocks and spires (instanced), avoiding the colony and the raid lane to the north.
  const rocks = new THREE.InstancedMesh(new THREE.DodecahedronGeometry(1, 0), MAT.rock, 170);
  const m4 = new THREE.Matrix4();
  let n = 0;
  const r2 = mulberry32(4242);
  while (n < 170) {
    const a = r2() * TAU, r = 26 + Math.pow(r2(), 1.4) * 140;
    const x = Math.cos(a) * r, z = Math.sin(a) * r;
    if (Math.abs(x) < 26 && Math.abs(z) < 26) continue;
    if (Math.abs(x) < 16 && z < -20 && z > -80) continue;
    const s = 0.35 + Math.pow(r2(), 2) * 2.6;
    m4.compose(_v1.set(x, groundHeight(x, z) - s * 0.25, z), _q1.setFromEuler(new THREE.Euler(r2() * 3, r2() * 3, r2() * 3)), _v2.set(s * (0.8 + r2() * 0.8), s * (0.45 + r2() * 0.45), s * (0.8 + r2() * 0.7)));
    rocks.setMatrixAt(n++, m4);
    if (s > 0.6 && r < CFG.worldRadius + 2) circleObstacles.push({ x, z, r: 0.8 * Math.max(_v2.x, _v2.z) });   // units walk around big rocks
  }
  rocks.castShadow = true; rocks.receiveShadow = true; rocks.name = 'rocks';
  scene.add(rocks);

  // Jagged rock spires on the horizon: tapered, irregular frustums (tops stay in frame).
  const spireGeo = new THREE.CylinderGeometry(0.16, 1, 1, 7, 4);
  {
    const sp = spireGeo.attributes.position, r3 = mulberry32(777);
    const jit = new Map();
    for (let i = 0; i < sp.count; i++) {
      const key = `${sp.getX(i).toFixed(3)},${sp.getY(i).toFixed(3)},${sp.getZ(i).toFixed(3)}`;
      let j = jit.get(key);
      if (!j) { j = [0.75 + r3() * 0.5, (r3() - 0.5) * 0.08]; jit.set(key, j); }
      const y = sp.getY(i);
      if (y > -0.49) { sp.setX(i, sp.getX(i) * j[0]); sp.setZ(i, sp.getZ(i) * j[0]); sp.setY(i, y + (y < 0.49 ? j[1] : 0)); }
    }
    spireGeo.computeVertexNormals();
  }
  const spires = new THREE.InstancedMesh(spireGeo, MAT.rock, 34);
  for (let i = 0; i < 34; i++) {
    const a = r2() * TAU, r = 112 + r2() * 120;
    const x = Math.cos(a) * r, z = Math.sin(a) * r;
    const h = 9 + r2() * 17, w = 6 + r2() * 10;
    m4.compose(_v1.set(x, groundHeight(x, z) + h * 0.42, z), _q1.setFromEuler(new THREE.Euler((r2() - 0.5) * 0.12, r2() * TAU, (r2() - 0.5) * 0.12)), _v2.set(w, h, w * (0.7 + r2() * 0.5)));
    spires.setMatrixAt(i, m4);
  }
  spires.name = 'spires';
  scene.add(spires);

  // Glowing crystal clusters (the colony's Crystals resource).
  const shard = new THREE.OctahedronGeometry(1, 0);
  const cyan = new THREE.MeshStandardMaterial({ name: 'crystal_cyan', color: 0x0c3a40, emissive: 0x3fe0f0, emissiveIntensity: 1.4, roughness: 0.25, metalness: 0.1, flatShading: true });
  const violet = new THREE.MeshStandardMaterial({ name: 'crystal_violet', color: 0x200c40, emissive: 0x9a5cff, emissiveIntensity: 1.5, roughness: 0.25, metalness: 0.1, flatShading: true });
  const ci = new THREE.InstancedMesh(shard, cyan, 40), vi = new THREE.InstancedMesh(shard, violet, 40);
  let nc = 0, nv = 0;
  const clusters = [[27, 24], [-30, 22], [34, -6], [-33, -18], [52, 40], [-58, 34], [44, -38], [-46, -44], [70, -4], [-74, 6], [18, 46], [-20, 52]];
  for (const [cx, cz] of clusters) {
    if (Math.hypot(cx, cz) < CFG.worldRadius + 2) circleObstacles.push({ x: cx, z: cz, r: 1.6 });
    for (let k = 0; k < 6; k++) {
      const x = cx + (r2() - 0.5) * 2.4, z = cz + (r2() - 0.5) * 2.4;
      const h = 0.5 + r2() * 1.4, w = 0.14 + r2() * 0.18;
      m4.compose(_v1.set(x, groundHeight(x, z) + h * 0.55, z), _q1.setFromEuler(new THREE.Euler((r2() - 0.5) * 0.7, r2() * 3, (r2() - 0.5) * 0.7)), _v2.set(w, h, w));
      if (k % 2 ? nv < 40 : nc >= 40) vi.setMatrixAt(nv++, m4); else ci.setMatrixAt(nc++, m4);
    }
  }
  ci.count = nc; vi.count = nv; ci.name = 'crystals_cyan'; vi.name = 'crystals_violet';
  scene.add(ci, vi);
}

function buildSky() {
  const dome = new THREE.Mesh(new THREE.SphereGeometry(2000, 32, 16), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: { cHorizon: { value: new THREE.Color(CFG.fogColor) }, cZenith: { value: new THREE.Color(0x010207) }, cGlow: { value: new THREE.Color(0x2a3550) }, glowDir: { value: PLANET_DIR } },
    vertexShader: 'varying vec3 vDir; void main(){ vDir = position; vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0); gl_Position = p.xyww; }',
    fragmentShader: `uniform vec3 cHorizon, cZenith, cGlow; uniform vec3 glowDir; varying vec3 vDir;
      void main(){
        vec3 d = normalize(vDir);
        vec3 col = mix(cHorizon, cZenith, smoothstep(0.0, 0.55, d.y));
        float g = max(dot(d, glowDir), 0.0);
        col += cGlow * (pow(g, 10.0) * 0.9 + pow(g, 3.0) * 0.12);
        col = mix(cHorizon, col, smoothstep(-0.04, 0.05, d.y));
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }));
  dome.renderOrder = -10; dome.frustumCulled = false; dome.name = 'sky';
  skyGroup.add(dome);

  // Stars: three size classes, upper hemisphere.
  const r2 = mulberry32(31337);
  for (const [count, size] of [[2200, 1.2], [700, 1.9], [120, 2.8]]) {
    const p = new Float32Array(count * 3), c = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const u = r2() * 2 - 1, a = r2() * TAU;
      const y = Math.abs(u) * 0.98 + 0.02, s = Math.sqrt(1 - y * y);
      p[i * 3] = Math.cos(a) * s * 1800; p[i * 3 + 1] = y * 1800; p[i * 3 + 2] = Math.sin(a) * s * 1800;
      const t = r2(), b = 0.55 + r2() * 0.45;
      c[i * 3] = b * (t < 0.2 ? 1.0 : t < 0.6 ? 0.85 : 0.75); c[i * 3 + 1] = b * (t < 0.2 ? 0.85 : 0.9); c[i * 3 + 2] = b * (t < 0.2 ? 0.7 : 1.0);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(p, 3)); g.setAttribute('color', new THREE.BufferAttribute(c, 3));
    const pts = new THREE.Points(g, new THREE.PointsMaterial({ size, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: 0.95, depthWrite: false, fog: false, toneMapped: false }));
    pts.renderOrder = -9; pts.frustumCulled = false;
    skyGroup.add(pts);
  }

  // Ringed planet with its own sun direction (crescent lighting + atmosphere rim).
  const planet = new THREE.Group(); planet.name = 'planet';
  planet.position.copy(PLANET_DIR).multiplyScalar(1250);
  planet.rotation.set(0.32, 0.4, -0.38);
  planet.scale.setScalar(0.5);   // a backdrop, not the brightest thing in the frame
  // Sun mostly behind the planet (55 deg off the view axis, toward the upper left) so only a
  // thin crescent is lit and the planet stops competing with the colony for attention.
  const pRight = new THREE.Vector3().crossVectors(PLANET_DIR, UP).normalize();
  const pUp = new THREE.Vector3().crossVectors(pRight, PLANET_DIR).normalize();
  const sun = PLANET_DIR.clone().multiplyScalar(0.574).addScaledVector(pRight.negate().add(pUp).normalize(), 0.819).normalize();
  const body = new THREE.Mesh(new THREE.SphereGeometry(175, 64, 32), new THREE.ShaderMaterial({
    fog: false,
    uniforms: { map: { value: TEX.planet }, sunDir: { value: sun }, atmo: { value: new THREE.Color(0x5ec8e0) } },
    vertexShader: 'varying vec3 vN; varying vec2 vUv; varying vec3 vW; void main(){ vUv = uv; vN = normalize(mat3(modelMatrix) * normal); vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
    fragmentShader: `uniform sampler2D map; uniform vec3 sunDir; uniform vec3 atmo; varying vec3 vN; varying vec2 vUv; varying vec3 vW;
      void main(){
        vec3 n = normalize(vN); vec3 v = normalize(cameraPosition - vW);
        float l = dot(n, sunDir);
        float day = smoothstep(-0.08, 0.45, l);
        vec3 col = texture2D(map, vUv).rgb * (0.012 + 0.63 * day);
        float rim = pow(1.0 - max(dot(n, v), 0.0), 2.6);
        col += atmo * rim * (0.05 + 0.45 * smoothstep(-0.25, 0.5, l));
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }));
  planet.add(body);
  const ringGeo = new THREE.RingGeometry(215, 380, 160, 1);
  const ring = new THREE.Mesh(ringGeo, new THREE.ShaderMaterial({
    fog: false, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    uniforms: { map: { value: TEX.ring }, inner: { value: 215 }, outer: { value: 380 }, sunDir: { value: sun } },
    vertexShader: 'varying float vR; varying vec3 vW; void main(){ vR = length(position.xy); vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
    fragmentShader: `uniform sampler2D map; uniform float inner, outer; uniform vec3 sunDir; varying float vR; varying vec3 vW;
      void main(){
        float t = (vR - inner) / (outer - inner);
        vec4 c = texture2D(map, vec2(t, 0.5));
        gl_FragColor = vec4(c.rgb * 0.4, c.a * 0.8);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }));
  ring.rotation.x = -Math.PI / 2 + 0.12;
  planet.add(ring);
  skyGroup.add(planet);
}

// Light rig ported from tools/blender/render_previews.py (the rig behind the on-palette kit
// renders): a near-neutral moon key, a warm shadowless fill from the colony side and a dim
// hemisphere, so rusted gunmetal stays warm instead of turning blue-grey.
function buildLights() {
  hemi = new THREE.HemisphereLight(0x353a46, 0x553820, 1.0);
  scene.add(hemi);
  moon = new THREE.DirectionalLight(0xe6ebff, 1.3);
  moon.position.copy(MOON_DIR).multiplyScalar(80);
  moon.target.position.set(0, 0, 0);
  moon.castShadow = true;
  moon.shadow.mapSize.set(2048, 2048);
  const sc = moon.shadow.camera;
  sc.left = -34; sc.right = 34; sc.top = 34; sc.bottom = -34; sc.near = 20; sc.far = 150;
  sc.updateProjectionMatrix();
  moon.shadow.bias = -0.0004;
  moon.shadow.normalBias = 0.04;
  scene.add(moon, moon.target);
  fill = new THREE.DirectionalLight(0xffb878, 0.5);
  fill.position.set(0.55, 0.45, -0.32).normalize().multiplyScalar(80);
  scene.add(fill, fill.target);
  flashLight = new THREE.PointLight(0xffa040, 0, 16, 2);
  flashLight.position.set(0, -50, 0);
  scene.add(flashLight);
}

// The moon's ±34 m shadow box follows the view (centred a little ahead of the camera focus,
// where most of the visible ground is) instead of sitting on the origin, so raiders out on
// the approach still cast shadows. The centre is snapped to whole shadow-map texels in the
// light's frame so shadow edges don't shimmer as the camera moves.
const SHADOW_TEXEL = 68 / 2048;
const _shU = new THREE.Vector3().crossVectors(UP, MOON_DIR).normalize();
const _shV = new THREE.Vector3().crossVectors(MOON_DIR, _shU);
function updateShadowFrustum() {
  if (!moon) return;
  _v4.set(cam.focus.x - Math.sin(cam.yaw) * 10, 0, cam.focus.z - Math.cos(cam.yaw) * 10);
  const a = Math.round(_v4.dot(_shU) / SHADOW_TEXEL) * SHADOW_TEXEL;
  const b = Math.round(_v4.dot(_shV) / SHADOW_TEXEL) * SHADOW_TEXEL;
  const c = _v4.dot(MOON_DIR);
  moon.target.position.copy(_shU).multiplyScalar(a).addScaledVector(_shV, b).addScaledVector(MOON_DIR, c);
  moon.position.copy(moon.target.position).addScaledVector(MOON_DIR, 80);
  moon.target.updateMatrixWorld();
}

function buildWorld() {
  buildEnvironmentMap();
  buildGround();
  buildColonyDeck();
  buildColonyProps();
  buildScatter();
  buildSky();
  buildLights();
}

// =============================================================================
// 7. BUILDINGS (GLB loading, procedural stand-ins, "life" animation)
// =============================================================================
const UNIT_BOX = new THREE.BoxGeometry(1, 1, 1);
const UNIT_PLANE = new THREE.PlaneGeometry(1, 1);
const HALF_DISC = new THREE.CircleGeometry(1, 20, 0, Math.PI);
const PICK_MAT = new THREE.MeshBasicMaterial({ visible: false });
const PICK_BOX = new THREE.BoxGeometry(1, 1, 1);
const PICK_CYL = new THREE.CylinderGeometry(0.7, 0.7, 1, 10);
const buildings = [];
const buildingById = {};

function boxProjectUV(g, s) {
  const p = g.attributes.position.array, n = g.attributes.normal.array, uv = g.attributes.uv.array;
  for (let i = 0, j = 0; i < p.length; i += 3, j += 2) {
    const ax = Math.abs(n[i]), ay = Math.abs(n[i + 1]), az = Math.abs(n[i + 2]);
    if (ax >= ay && ax >= az) { uv[j] = p[i + 2] / s; uv[j + 1] = p[i + 1] / s; }
    else if (ay >= az) { uv[j] = p[i] / s; uv[j + 1] = p[i + 2] / s; }
    else { uv[j] = p[i] / s; uv[j + 1] = p[i + 1] / s; }
  }
}

// Kit: collects transformed primitives per material and merges them, so a
// stand-in building is a handful of draw calls instead of hundreds.
const _kM = new THREE.Matrix4(), _kQ = new THREE.Quaternion(), _kE = new THREE.Euler(), _kP = new THREE.Vector3(), _kS = new THREE.Vector3();
class Kit {
  constructor(matFor) { this.matFor = matFor; this.parts = new Map(); }
  add(geo, matName, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
    const mat = typeof matName === 'string' ? this.matFor(matName) : matName;
    _kE.set(rx, ry, rz); _kQ.setFromEuler(_kE); _kP.set(x, y, z); _kS.set(sx, sy, sz);
    _kM.compose(_kP, _kQ, _kS);
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    g.applyMatrix4(_kM);
    for (const key of Object.keys(g.attributes)) if (key !== 'position' && key !== 'normal' && key !== 'uv') g.deleteAttribute(key);
    if (mat.userData.uvScale) boxProjectUV(g, mat.userData.uvScale);
    let list = this.parts.get(mat);
    if (!list) this.parts.set(mat, (list = []));
    list.push(g);
    return this;
  }
  box(m, w, h, d, x, y, z, ry = 0, rx = 0, rz = 0) { return this.add(UNIT_BOX, m, x, y, z, rx, ry, rz, w, h, d); }
  plane(m, w, h, x, y, z, ry = 0, rx = 0) { return this.add(UNIT_PLANE, m, x, y, z, rx, ry, 0, w, h, 1); }
  cyl(m, r, h, x, y, z, o = {}) {
    const g = new THREE.CylinderGeometry(o.rt ?? r, r, h, o.seg ?? 14, 1, !!o.open, o.ts ?? 0, o.tl ?? TAU);
    this.add(g, m, x, y, z, o.rx ?? 0, o.ry ?? 0, o.rz ?? 0); g.dispose(); return this;
  }
  sph(m, r, x, y, z, o = {}) {
    const g = new THREE.SphereGeometry(r, o.ws ?? 12, o.hs ?? 8, 0, TAU, o.ps ?? 0, o.pl ?? Math.PI);
    this.add(g, m, x, y, z, o.rx ?? 0, o.ry ?? 0, o.rz ?? 0); g.dispose(); return this;
  }
  tor(m, R, r, x, y, z, o = {}) {
    const g = new THREE.TorusGeometry(R, r, o.rs ?? 6, o.ts ?? 16, o.arc ?? TAU);
    this.add(g, m, x, y, z, o.rx ?? 0, o.ry ?? 0, o.rz ?? 0); g.dispose(); return this;
  }
  build(parent) {
    for (const [mat, list] of this.parts) {
      const geo = mergeGeometries(list, false);
      list.forEach((g) => g.dispose());
      geo.computeBoundingSphere();
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = mat.name;
      mesh.castShadow = !mat.transparent;
      mesh.receiveShadow = !mat.name.startsWith('EMI_');
      parent.add(mesh);
    }
    this.parts.clear();
    return parent;
  }
}

function standInDeck(k) {
  k.box('steel_dark', 7.9, 0.34, 7.9, 0, 0.17, 0);
  k.box('deck_metal', 8.0, 0.06, 8.0, 0, 0.37, 0);
  k.box('hazard_yellow', 6.6, 0.012, 0.32, 0, 0.406, 3.6);
  k.box('hazard_yellow', 6.6, 0.012, 0.32, 0, 0.406, -3.6);
  for (let i = 0; i < 5; i++) {
    const t = -2.8 + i * 1.4;
    k.box('EMI_amber', 0.7, 0.07, 0.03, t, 0.27, 3.97); k.box('EMI_amber', 0.7, 0.07, 0.03, t, 0.27, -3.97);
    k.box('EMI_amber', 0.03, 0.07, 0.7, 3.97, 0.27, t); k.box('EMI_amber', 0.03, 0.07, 0.7, -3.97, 0.27, t);
  }
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    k.box('steel_rust', 0.28, 0.5, 0.28, sx * 3.72, 0.65, sz * 3.72);
    k.box('EMI_amber', 0.2, 0.07, 0.2, sx * 3.72, 0.935, sz * 3.72);
  }
}

const STANDINS = {
  command(k, root, emi) {
    standInDeck(k);
    k.box('steel_rust', 6.3, 0.5, 6.1, 0, 0.65, -0.3);
    k.box('steel_dark', 6.0, 3.0, 5.8, 0, 1.9, -0.3);
    k.box('hazard_black', 1.7, 2.3, 0.12, 0, 1.55, 2.62);
    k.box('steel_dark', 1.25, 1.95, 0.06, 0, 1.4, 2.69);
    k.box('EMI_amber', 1.3, 0.1, 0.08, 0, 2.62, 2.7);
    k.box('EMI_amber', 1.3, 0.3, 0.06, -2.15, 2.75, 2.6); k.box('EMI_amber', 1.3, 0.3, 0.06, 2.15, 2.75, 2.6);
    k.box('EMI_amber', 0.06, 0.3, 3.8, 3.01, 2.75, -0.3); k.box('EMI_amber', 0.06, 0.3, 3.8, -3.01, 2.75, -0.3);
    k.box('steel_rust', 6.4, 0.25, 6.2, 0, 3.5, -0.3);
    k.box('steel_dark', 4.6, 2.8, 4.4, 0, 5.0, -0.5);
    k.box('EMI_amber', 3.4, 0.26, 0.06, 0, 5.7, 1.72);
    k.box('EMI_amber', 0.06, 0.26, 3.4, 2.31, 5.7, -0.5); k.box('EMI_amber', 0.06, 0.26, 3.4, -2.31, 5.7, -0.5);
    for (const sx of [-1, 1]) k.box('steel_rust', 0.4, 2.8, 0.5, sx * 2.35, 5.0, 1.55);
    k.box('steel_rust', 5.0, 0.25, 4.8, 0, 6.5, -0.5);
    k.box('steel_dark', 3.4, 2.0, 3.2, 0, 7.6, -0.5);
    k.box('EMI_amber', 3.0, 0.72, 0.06, 0, 7.75, 1.12); k.box('EMI_amber', 3.0, 0.72, 0.06, 0, 7.75, -2.12);
    k.box('EMI_amber', 0.06, 0.72, 2.8, 1.72, 7.75, -0.5); k.box('EMI_amber', 0.06, 0.72, 2.8, -1.72, 7.75, -0.5);
    for (let i = -1; i <= 1; i++) { k.box('steel_dark', 0.1, 0.8, 0.12, i * 0.95, 7.75, 1.15); k.box('steel_dark', 0.12, 0.8, 0.1, 1.74, 7.75, -0.5 + i * 0.9); }
    k.box('steel_rust', 3.9, 0.3, 3.7, 0, 8.75, -0.5);
    k.box('steel_dark', 1.4, 0.5, 1.2, 0.6, 9.15, -1.0);
    k.cyl('steel_dark', 0.09, 2.9, 0.9, 10.35, -1.2, { seg: 6 });
    k.box('steel_dark', 0.7, 0.05, 0.05, 0.9, 10.6, -1.2); k.box('steel_dark', 0.5, 0.05, 0.05, 0.9, 11.1, -1.2);
    k.cyl('steel_dark', 0.05, 1.8, -1.3, 9.8, -1.7, { seg: 6 }); k.sph('EMI_red', 0.08, -1.3, 10.74, -1.7);
    k.cyl('steel_dark', 0.05, 1.2, 1.5, 9.5, 0.6, { seg: 6 }); k.sph('EMI_red', 0.07, 1.5, 10.13, 0.6);
    k.plane('plate_red', 1.05, 2.4, -1.75, 2.0, 2.7); k.plane('plate_red', 1.05, 2.4, 1.75, 2.0, 2.7);
    k.plane('plate_red', 1.2, 2.1, 0, 4.95, 1.75);
    k.cyl('steel_rust', 0.14, 3.0, -3.15, 1.9, 1.0, { seg: 8 }); k.cyl('steel_rust', 0.14, 3.0, -3.15, 1.9, 0.5, { seg: 8 });
    k.box('steel_rust', 0.8, 0.8, 0.8, 3.0, 0.8, 3.0); k.box('hazard_yellow', 0.82, 0.12, 0.82, 3.0, 0.95, 3.0); k.box('steel_dark', 0.6, 0.6, 0.6, 3.05, 1.5, 3.05, 0.4);
    k.box('steel_dark', 0.7, 1.0, 0.4, -3.0, 0.9, 3.1); k.box('EMI_cyan', 0.5, 0.3, 0.03, -3.0, 1.15, 3.31);
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.2, 14, 10), emi('EMI_red'));
    beacon.name = 'beacon'; beacon.position.set(0.9, 11.92, -1.2); root.add(beacon);
    const rp = new THREE.Group(); rp.name = 'radar_pivot'; rp.position.set(-0.85, 8.9, 0.35); root.add(rp);
    const rk = new Kit((n) => (n.startsWith('EMI_') ? emi(n) : MAT[n]));
    rk.cyl('steel_dark', 0.08, 0.7, 0, 0.35, 0, { seg: 8 });
    rk.box('steel_dark', 0.26, 0.26, 0.26, 0, 0.78, 0);
    rk.cyl('steel_dark_ds', 1.0, 0.36, 0, 1.12, 0.12, { rt: 0.12, seg: 18, open: true, rx: -Math.PI / 2 - 0.45 });
    rk.cyl('steel_dark', 0.03, 0.85, 0, 1.3, 0.45, { rx: Math.PI / 2 - 0.45, seg: 5 });
    rk.sph('EMI_amber', 0.06, 0, 1.47, 0.83);
    rk.build(rp);
  },

  reactor(k, root, emi) {
    standInDeck(k);
    k.cyl('steel_rust', 3.1, 0.6, 0, 0.7, 0, { rt: 2.9, seg: 8, ry: Math.PI / 8 });
    k.cyl('steel_dark', 2.25, 0.35, 0, 1.17, 0, { seg: 16 });
    for (let i = 0; i < 8; i++) { const a = ((i + 0.5) / 8) * TAU; k.box('steel_dark', 0.36, 4.7, 0.36, Math.sin(a) * 1.78, 3.55, Math.cos(a) * 1.78, a); }
    for (const y of [1.45, 3.4, 5.6]) k.cyl('steel_rust', 1.98, 0.3, 0, y, 0, { seg: 16, open: true });
    for (const y of [2.15, 2.6, 4.1, 4.55]) k.tor('steel_dark', 1.84, 0.045, 0, y, 0, { rx: Math.PI / 2, ts: 24 });
    k.cyl('steel_dark', 2.1, 0.9, 0, 6.2, 0, { rt: 1.35, seg: 16 });
    k.cyl('steel_rust', 1.35, 0.6, 0, 6.95, 0, { rt: 0.75, seg: 12 });
    k.cyl('EMI_orange', 0.5, 0.3, 0, 7.4, 0, { seg: 12 });
    k.cyl('steel_dark', 0.6, 0.2, 0, 7.6, 0, { rt: 0.4, seg: 12 });
    k.cyl('steel_rust', 0.45, 8.6, -2.85, 4.7, -2.85, { seg: 12 });
    for (const y of [2.2, 4.6, 7.0]) k.cyl('steel_dark', 0.52, 0.22, -2.85, y, -2.85, { seg: 12 });
    k.cyl('steel_dark', 0.5, 0.25, -2.85, 8.9, -2.85, { seg: 12 });
    k.sph('EMI_red', 0.09, -2.35, 8.95, -2.85);
    for (const dz of [-0.22, 0.22]) k.box('steel_dark', 0.05, 7.8, 0.05, -2.33, 4.4, -2.85 + dz);
    for (let y = 0.8; y < 8.2; y += 0.38) k.box('steel_dark', 0.04, 0.04, 0.44, -2.33, y, -2.85);
    k.cyl('steel_rust', 0.18, 1.6, 2.65, 1.8, 0.4, { rz: Math.PI / 2, seg: 8 });
    k.cyl('steel_rust', 0.18, 1.3, 3.4, 1.2, 0.4, { seg: 8 });
    k.cyl('steel_rust', 0.14, 1.6, 0.4, 1.6, 2.6, { rx: Math.PI / 2, seg: 8 });
    for (const tz of [-2.6, -1.25]) {
      k.cyl('steel_dark', 0.55, 2.2, 2.75, 1.5, tz, { seg: 12 });
      k.cyl('hazard_yellow', 0.57, 0.25, 2.75, 1.9, tz, { seg: 12 });
      k.sph('steel_dark', 0.55, 2.75, 2.6, tz, { pl: Math.PI / 2 });
    }
    for (let i = 0; i < 8; i++) { const a = (i / 8) * TAU + Math.PI / 8; k.box('EMI_amber', 0.9, 0.08, 0.05, Math.sin(a) * 2.88, 0.9, Math.cos(a) * 2.88, a); }
    k.box('steel_dark', 0.12, 2.6, 0.12, -2.6, 1.7, 3.0); k.box('steel_dark', 0.12, 2.6, 0.12, -1.4, 1.7, 3.0); k.box('steel_dark', 1.36, 0.1, 0.1, -2.0, 3.0, 3.0);
    k.plane('plate_red', 1.0, 1.9, -2.0, 1.95, 3.0);
    const core = new THREE.Mesh(new THREE.CylinderGeometry(1.3, 1.3, 4.6, 24, 1), emi('EMI_orange'));
    core.name = 'reactor_core'; core.position.set(0, 3.55, 0); root.add(core);
  },

  greenhouse(k) {
    standInDeck(k);
    k.box('steel_dark', 7.3, 0.9, 5.2, 0, 0.85, 0);
    k.box('steel_rust', 7.5, 0.16, 5.4, 0, 1.36, 0);
    k.cyl('glass_cyan', 2.45, 7.0, 0, 1.44, 0, { seg: 20, open: true, ts: 0, tl: Math.PI, rz: Math.PI / 2 });
    k.add(HALF_DISC, 'glass_cyan', 3.5, 1.44, 0, 0, Math.PI / 2, 0, 2.45, 2.45, 1);
    k.add(HALF_DISC, 'glass_cyan', -3.5, 1.44, 0, 0, -Math.PI / 2, 0, 2.45, 2.45, 1);
    for (let i = 0; i <= 5; i++) k.tor('steel_dark', 2.47, 0.07, -3.5 + i * 1.4, 1.44, 0, { arc: Math.PI, ry: Math.PI / 2, ts: 18, rs: 5 });
    k.box('steel_dark', 7.1, 0.14, 0.2, 0, 3.92, 0);
    k.box('steel_rust', 1.6, 0.45, 0.9, -1.2, 4.12, 0);
    k.box('EMI_cyan', 1.4, 0.06, 0.05, -1.2, 4.05, 0.46);
    k.cyl('steel_dark', 0.04, 0.9, 1.8, 4.35, 0, { seg: 5 }); k.sph('EMI_green', 0.07, 1.8, 4.85, 0);
    for (const z of [-1.1, 1.1]) {
      k.box('steel_rust', 6.2, 0.45, 1.1, 0, 1.55, z);
      for (let i = 0; i < 9; i++) {
        const x = -2.8 + i * 0.7, h = 0.5 + srng() * 0.7;
        k.cyl('plant_green', 0.24 + srng() * 0.1, h, x, 1.78 + h / 2, z + (srng() - 0.5) * 0.4, { rt: 0.05, seg: 6 });
        k.sph('plant_green', 0.22 + srng() * 0.12, x + 0.15, 1.95 + srng() * 0.35, z + (srng() - 0.5) * 0.5, { ws: 6, hs: 4 });
      }
    }
    k.box('EMI_cyan', 6.4, 0.05, 0.1, 0, 3.4, 0.9); k.box('EMI_cyan', 6.4, 0.05, 0.1, 0, 3.4, -0.9);
    k.box('steel_dark', 1.7, 2.3, 0.9, 0, 1.55, 2.95);
    k.box('hazard_black', 1.0, 1.8, 0.04, 0, 1.3, 3.41);
    k.box('EMI_cyan', 1.1, 0.07, 0.05, 0, 2.27, 3.42);
    k.box('steel_rust', 1.9, 0.2, 1.0, 0, 2.75, 2.95);
    for (const x of [-3.0, 3.0]) { k.cyl('steel_dark', 0.5, 1.8, x, 1.3, -3.2, { seg: 12 }); k.cyl('EMI_cyan', 0.51, 0.08, x, 1.6, -3.2, { seg: 12 }); }
    k.cyl('steel_rust', 0.1, 6.6, 0, 0.62, -2.75, { rz: Math.PI / 2, seg: 6 });
    k.box('steel_rust', 0.7, 0.6, 0.7, 3.2, 0.7, 3.1); k.box('hazard_yellow', 0.72, 0.1, 0.72, 3.2, 0.95, 3.1);
  },

  habitat(k) {
    standInDeck(k);
    k.box('steel_dark', 4.4, 2.6, 3.4, -1.3, 1.7, -1.6);
    k.box('steel_rust', 4.6, 0.22, 3.6, -1.3, 3.08, -1.6);
    for (const x of [-2.6, -1.6, -0.6]) { k.box('EMI_amber', 0.6, 0.42, 0.05, x, 2.2, 0.13); k.box('steel_dark', 0.7, 0.08, 0.14, x, 2.46, 0.15); }
    k.box('hazard_black', 0.9, 1.7, 0.06, 0.4, 1.25, 0.12); k.box('EMI_amber', 0.9, 0.07, 0.06, 0.4, 2.15, 0.14);
    k.box('steel_dark', 3.0, 1.8, 2.6, -1.7, 4.09, -1.9);
    for (const x of [-2.7, -1.9]) k.box('EMI_amber', 0.48, 0.36, 0.05, x, 4.25, -0.58);
    k.plane('plate_red', 0.85, 1.55, -0.8, 3.95, -0.56);
    k.box('steel_rust', 3.2, 0.18, 2.8, -1.7, 5.05, -1.9);
    k.cyl('steel_dark', 1.15, 3.4, 2.1, 1.6, 0.9, { rx: Math.PI / 2, seg: 16 });
    k.sph('steel_dark', 1.15, 2.1, 1.6, 2.6, { rx: Math.PI / 2, pl: Math.PI / 2, ws: 16, hs: 6 });
    k.cyl('steel_rust', 1.2, 0.18, 2.1, 1.6, 0.0, { rx: Math.PI / 2, seg: 16 }); k.cyl('steel_rust', 1.2, 0.18, 2.1, 1.6, 1.8, { rx: Math.PI / 2, seg: 16 });
    for (const z of [0.45, 1.35]) k.cyl('EMI_amber', 0.22, 0.06, 3.24, 1.75, z, { rz: Math.PI / 2, seg: 10 });
    k.box('steel_dark', 1.6, 0.5, 0.4, 2.1, 0.6, 0.0); k.box('steel_dark', 1.6, 0.5, 0.4, 2.1, 0.6, 1.8);
    k.box('steel_rust', 1.4, 1.3, 1.2, 0.95, 1.5, -1.0);
    k.box('steel_rust', 0.8, 0.5, 0.8, 0.2, 3.45, -2.4);
    k.cyl('steel_dark', 0.04, 0.7, -0.6, 5.5, -2.6, { seg: 5 }); k.sph('EMI_red', 0.06, -0.6, 5.88, -2.6);
    k.box('steel_rust', 0.7, 0.7, 0.7, -3.1, 0.75, 2.9); k.box('hazard_yellow', 0.72, 0.1, 0.72, -3.1, 0.92, 2.9);
    k.box('steel_dark', 0.9, 0.5, 0.6, -2.2, 0.65, 3.1);
    for (let i = 0; i < 3; i++) k.box('steel_dark', 0.9, 0.15, 0.32, 0.4, 0.47 + i * 0.15, 0.55 + (2 - i) * 0.3);
  },

  salvage(k, root, emi) {
    standInDeck(k);
    k.box('steel_dark', 3.2, 2.6, 2.8, -2.1, 1.7, -2.3);
    k.box('steel_rust', 3.4, 0.25, 3.0, -2.1, 3.12, -2.3);
    k.box('EMI_amber', 2.6, 0.12, 0.05, -2.1, 2.6, -0.88);
    k.box('hazard_black', 1.4, 1.6, 0.06, -1.6, 1.2, -0.88);
    k.cyl('steel_rust', 0.25, 1.4, -3.1, 3.9, -3.1, { seg: 8 });
    k.cyl('steel_rust_ds', 0.9, 1.5, -1.9, 2.75, 1.7, { rt: 1.65, seg: 4, ry: Math.PI / 4, open: true });
    for (const [dx, dz] of [[-0.7, -0.7], [0.7, -0.7], [0.7, 0.7], [-0.7, 0.7]]) k.box('steel_dark', 0.14, 1.6, 0.14, -1.9 + dx, 1.2, 1.7 + dz);
    for (let i = 0; i < 16; i++) k.box(srng() < 0.5 ? 'steel_rust' : 'steel_dark', 0.2 + srng() * 0.4, 0.1 + srng() * 0.25, 0.2 + srng() * 0.4, -1.9 + (srng() - 0.5) * 1.8, 3.15 + srng() * 0.3, 1.7 + (srng() - 0.5) * 1.8, srng() * 3, srng(), srng());
    k.box('hazard_black', 0.7, 0.12, 2.4, -1.9, 2.3, -0.2, 0, 0.3);
    k.box('steel_rust', 0.9, 0.9, 0.9, 1.6, 0.85, 2.8); k.box('steel_rust', 0.9, 0.9, 0.9, 2.6, 0.85, 2.8); k.box('steel_dark', 0.9, 0.9, 0.9, 2.1, 1.75, 2.85, 0.3);
    k.box('hazard_yellow', 0.92, 0.14, 0.92, 1.6, 1.05, 2.8); k.box('hazard_yellow', 0.92, 0.14, 0.92, 2.6, 1.05, 2.8);
    const mx = 2.4, mz = -2.4;
    for (const [dx, dz] of [[-0.3, -0.3], [0.3, -0.3], [0.3, 0.3], [-0.3, 0.3]]) k.box('crane_yellow', 0.12, 7.0, 0.12, mx + dx, 3.9, mz + dz);
    for (let y = 1.0; y < 7.3; y += 1.1) {
      k.box('crane_yellow', 0.66, 0.08, 0.08, mx, y, mz - 0.3); k.box('crane_yellow', 0.66, 0.08, 0.08, mx, y, mz + 0.3);
      k.box('crane_yellow', 0.08, 0.08, 0.66, mx - 0.3, y, mz); k.box('crane_yellow', 0.08, 0.08, 0.66, mx + 0.3, y, mz);
    }
    for (let y = 1.55; y < 7.0; y += 1.1) { k.box('crane_yellow', 0.06, 1.2, 0.06, mx, y, mz - 0.31, 0, 0, 0.5); k.box('crane_yellow', 0.06, 1.2, 0.06, mx + 0.31, y, mz, 0, 0.5, 0); }
    k.box('steel_dark', 1.1, 0.4, 1.1, mx, 0.6, mz);
    k.box('steel_dark', 0.12, 1.6, 0.12, 3.5, 1.2, 0.6); k.box('EMI_amber', 0.5, 0.2, 0.2, 3.35, 2.05, 0.6, -0.6);
    const cp = new THREE.Group(); cp.name = 'crane_pivot'; cp.position.set(mx, 7.4, mz); cp.rotation.y = Math.atan2(-mx, -mz); root.add(cp);
    const ck = new Kit((n) => (n.startsWith('EMI_') ? emi(n) : MAT[n]));
    ck.cyl('steel_dark', 0.55, 0.3, 0, 0.15, 0, { seg: 14 });
    ck.box('crane_yellow', 0.9, 0.8, 0.9, 0, 0.7, -0.2);
    ck.box('EMI_amber', 0.7, 0.3, 0.04, 0, 0.8, 0.27);
    ck.box('crane_yellow', 0.34, 0.34, 4.9, 0, 0.6, 2.6);
    ck.box('hazard_yellow', 0.36, 0.08, 4.9, 0, 0.8, 2.6);
    ck.box('crane_yellow', 0.3, 0.3, 1.7, 0, 0.6, -1.0);
    ck.box('steel_dark', 0.7, 0.6, 0.6, 0, 0.45, -1.75);
    ck.box('crane_yellow', 0.16, 0.9, 0.16, 0, 1.0, 0);
    ck.sph('EMI_red', 0.08, 0, 1.52, 0);
    ck.box('steel_dark', 0.025, 0.025, 5.05, 0, 1.08, 2.5, 0, 0.135);
    ck.box('steel_dark', 0.03, 2.6, 0.03, 0, -0.75, 4.6);
    ck.box('steel_dark', 0.25, 0.3, 0.2, 0, -2.1, 4.6);
    ck.box('steel_rust', 0.9, 0.7, 0.9, 0, -2.65, 4.6); ck.box('hazard_yellow', 0.92, 0.12, 0.92, 0, -2.36, 4.6);
    ck.build(cp);
  },

  turret(k, root, emi) {
    standInDeck(k);
    k.cyl('steel_dark', 2.5, 1.1, 0, 0.95, 0, { rt: 2.15, seg: 8, ry: Math.PI / 8 });
    k.cyl('hazard_yellow', 2.53, 0.22, 0, 0.62, 0, { seg: 8, ry: Math.PI / 8, open: true });
    k.cyl('steel_rust', 2.2, 0.12, 0, 1.52, 0, { seg: 8, ry: Math.PI / 8 });
    for (let i = 0; i < 6; i++) {
      const a = (-90 + i * 36) * DEG;
      k.box('steel_rust', 1.25, 0.7, 0.5, Math.sin(a) * 3.3, 0.75, Math.cos(a) * 3.3, a);
      k.box('hazard_yellow', 1.26, 0.1, 0.51, Math.sin(a) * 3.3, 1.05, Math.cos(a) * 3.3, a);
    }
    k.box('steel_dark', 0.9, 0.6, 0.6, -2.6, 0.7, -3.0); k.box('EMI_amber', 0.3, 0.08, 0.02, -2.6, 0.8, -2.69);
    k.box('steel_dark', 0.9, 0.6, 0.6, 2.6, 0.7, -3.0); k.box('EMI_amber', 0.3, 0.08, 0.02, 2.6, 0.8, -2.69);
    k.cyl('steel_dark', 0.05, 3.2, -3.4, 2.0, -3.4, { seg: 6 });
    k.box('steel_dark', 0.95, 0.05, 0.05, -3.0, 3.55, -3.4);
    k.plane('plate_red', 0.8, 1.5, -3.0, 2.75, -3.4);
    const head = new THREE.Group(); head.name = 'turret_head'; head.position.set(0, 1.58, 0); root.add(head);
    const hk = new Kit((n) => (n.startsWith('EMI_') ? emi(n) : MAT[n]));
    hk.cyl('steel_dark', 1.55, 0.35, 0, 0.17, 0, { seg: 16 });
    hk.box('steel_dark', 2.4, 1.2, 2.5, 0, 0.9, -0.2);
    hk.box('steel_rust', 2.42, 0.9, 1.1, 0, 1.0, 1.25, 0, -0.6);
    hk.box('steel_rust', 2.0, 0.22, 2.2, 0, 1.6, -0.4);
    hk.box('steel_dark', 0.7, 0.5, 0.9, -0.9, 1.9, -0.7);
    hk.cyl('steel_dark', 0.035, 0.7, -0.9, 2.45, -0.9, { seg: 5 }); hk.sph('EMI_red', 0.07, -0.9, 2.85, -0.9);
    hk.box('EMI_amber', 0.55, 0.12, 0.04, 0, 1.28, 1.66);
    for (const sx of [-1, 1]) {
      hk.box('steel_dark', 0.5, 0.5, 1.2, sx * 0.6, 0.95, 1.35);
      hk.cyl('steel_dark', 0.15, 2.5, sx * 0.6, 0.95, 2.7, { rx: Math.PI / 2, seg: 10 });
      hk.cyl('steel_rust', 0.21, 0.42, sx * 0.6, 0.95, 3.75, { rx: Math.PI / 2, seg: 10 });
      hk.cyl('hazard_yellow', 0.17, 0.15, sx * 0.6, 0.95, 2.0, { rx: Math.PI / 2, seg: 10 });
    }
    hk.build(head);
    const mL = new THREE.Object3D(); mL.name = 'muzzle_L'; mL.position.set(0.6, 0.95, 4.0); head.add(mL);
    const mR = new THREE.Object3D(); mR.name = 'muzzle_R'; mR.position.set(-0.6, 0.95, 4.0); head.add(mR);
  },
};

function makeStandIn(def) {
  const root = new THREE.Group();
  root.name = 'bld_' + def.id;
  const cache = {};
  const emi = (n) => cache[n] || (cache[n] = MAT[n].clone());
  const k = new Kit((n) => (n.startsWith('EMI_') ? emi(n) : MAT[n]));
  STANDINS[def.id](k, root, emi);
  k.build(root);
  return root;
}

function findNode(root, name) {
  let exact = null, loose = null;
  const low = name.toLowerCase();
  root.traverse((o) => {
    if (exact || !o.name) return;
    if (o.name === name) exact = o;
    else if (!loose && o.name.toLowerCase().startsWith(low)) loose = o;
  });
  return exact || loose;
}

function normalizeBuildingModel(def, model) {
  model.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(model);
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3()), c = box.getCenter(new THREE.Vector3());
  const foot = Math.max(size.x, size.z);
  let s = 1;
  if (foot > 9.2 || foot < 5) { s = 8 / foot; console.warn(`[LL] bld_${def.id}.glb footprint is ${foot.toFixed(2)} m (contract: 8 m); rescaling.`); }
  if (Math.abs(c.x) > 1.2 || Math.abs(c.z) > 1.2 || Math.abs(box.min.y) > 0.6) {
    console.warn(`[LL] bld_${def.id}.glb origin is not at the footprint centre on the ground; recentring.`);
    model.position.set(-c.x * s, -box.min.y * s, -c.z * s);
  }
  if (s !== 1) model.scale.multiplyScalar(s);
}

function isolateMaterials(node, fallbackEmissive) {
  if (!node) return null;
  const mats = [];
  node.traverse((o) => {
    if (!o.isMesh) return;
    o.material = Array.isArray(o.material) ? o.material.map((m) => m.clone()) : o.material.clone();
    for (const m of matsOf(o)) {
      if (m.emissive && m.emissive.getHex() === 0) { m.emissive.set(fallbackEmissive); m.emissiveIntensity = Math.max(m.emissiveIntensity, 2); }
      mats.push(m);
    }
  });
  return mats.length ? { mats, base: mats.map((m) => m.emissiveIntensity) } : null;
}

// Emissive gains for the kit GLBs: their EMI_ strengths (2.2-3.0) were set for Cycles and
// blow out to cream through ACES at this exposure. Scaled down, the colours survive and the
// bloom pass supplies the glow. MAT.EMI_* (stand-ins, deck lights) use the same levels.
const EMI_GAIN = { amber: 0.32, orange: 0.35, cyan: 0.3, red: 0.4, green: 0.35 };
const CORE_GAIN = 0.35, BEACON_GAIN = 0.4;
const emiGain = (m) => { const k = /^EMI_([a-z]+)/i.exec(m.name || ''); return k ? EMI_GAIN[k[1].toLowerCase()] ?? 0.35 : 1; };
const _cbm = new THREE.Box3();

// Builds the whole plot (model, practical light, halo, pick box) detached from the scene and
// adds it in one go at the end, so a failure part-way leaves nothing behind for the stand-in.
function createBuilding(def, loaded) {
  const standIn = !loaded;
  const model = loaded ? loaded.scene : makeStandIn(def);
  if (loaded) normalizeBuildingModel(def, model);
  const root = new THREE.Group();
  root.name = 'plot_' + def.id;
  root.position.set(def.x, 0, def.z);
  root.rotation.y = def.face;
  root.add(model);
  const extras = new THREE.Group();   // world-space helpers that belong to this plot
  extras.name = 'plot_extras_' + def.id;
  model.traverse((o) => {
    if (!o.isMesh) return;
    const glass = matsOf(o).some((m) => m.transparent && m.opacity < 0.95);
    o.castShadow = !glass; o.receiveShadow = true;
  });

  const b = {
    def, id: def.id, name: def.name, isBuilding: true, root, model, standIn,
    level: 1, maxHp: def.hp, hp: def.hp, disabled: false,
    nodes: {}, emi: [], core: null, beacon: null, mixer: null, light: null, halo: null, plate: null, pick: null,
    x: def.x, z: def.z, minX: def.x - 4, maxX: def.x + 4, minZ: def.z - 4, maxZ: def.z + 4,
    lastHit: -99, phase: rand(0, TAU), turretYaw: 0,
  };
  for (const n of ['turret_head', 'muzzle_L', 'muzzle_R', 'barrel_L', 'barrel_R', 'crane_pivot', 'radar_pivot', 'beacon', 'reactor_core']) b.nodes[n] = findNode(model, n);
  b.core = isolateMaterials(b.nodes.reactor_core, 0xff5c16);
  b.beacon = isolateMaterials(b.nodes.beacon, 0xff2616);
  if (loaded) {
    for (const [x, g] of [[b.core, CORE_GAIN], [b.beacon, BEACON_GAIN]]) {
      if (!x) continue;
      x.mats.forEach((m) => (m.emissiveIntensity *= g));
      x.base = x.mats.map((m) => m.emissiveIntensity);
    }
  }
  const special = new Set([...(b.core ? b.core.mats : []), ...(b.beacon ? b.beacon.mats : [])]);
  const seen = new Set();
  model.traverse((o) => {
    if (!o.isMesh) return;
    for (const m of matsOf(o)) {
      if (seen.has(m) || special.has(m)) continue;
      seen.add(m);
      if (/^EMI_/i.test(m.name || '') && m.emissive) {
        if (loaded) m.emissiveIntensity *= emiGain(m);
        b.emi.push({ mat: m, base: m.emissiveIntensity, phase: rand(0, TAU), speed: rand(1.3, 2.3) });
      }
    }
  });
  for (const key of ['turret_head', 'crane_pivot', 'radar_pivot']) { const n = b.nodes[key]; if (n) n.userData.baseQuat = n.quaternion.clone(); }
  for (const key of ['barrel_L', 'barrel_R']) { const n = b.nodes[key]; if (n) n.userData.basePos = n.position.clone(); }
  const anims = loaded ? loaded.animations || [] : [];
  const swing = anims.find((a) => /crane.?swing/i.test(a.name));
  if (swing) { b.mixer = new THREE.AnimationMixer(model); b.mixer.clipAction(swing).play(); }
  if (def.id === 'turret' && !b.nodes.turret_head) console.warn('[LL] bld_turret has no turret_head node; rotating the whole model instead.');

  // Warm practical light in front of the building (inside the colony).
  const front = def.id === 'turret' ? -1 : 1;
  _v1.set(0, 3.3, 5.3 * front).applyAxisAngle(UP, def.face).add(root.position);
  b.light = new THREE.PointLight(def.light, (def.id === 'reactor' ? 34 : 26) * (def.lightMul || 1), 22, 2);
  b.light.position.copy(_v1);
  extras.add(b.light);
  b.lightBase = b.light.intensity;
  b.halo = addHalo(_v1.x, _v1.y, _v1.z, def.light, 1.6, 0.2, extras);

  b.pick = new THREE.Mesh(PICK_BOX, PICK_MAT);
  b.pick.scale.set(8, def.height, 8); b.pick.position.set(def.x, def.height / 2, def.z);
  b.pick.userData.building = b; b.pick.name = 'pick_' + def.id;
  extras.add(b.pick);
  // Camera-collision box: the 7.2 m core of the plot, as tall as the model really is (moving
  // parts such as the crane arm and radar dish left out). The old hand-typed camH heights were
  // 1-5 m short, so a high camera passed through upper storeys.
  root.updateMatrixWorld(true);
  let top = 0;
  const skip = [b.nodes.crane_pivot, b.nodes.radar_pivot].filter(Boolean);
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    for (let q = o; q; q = q.parent) if (skip.includes(q)) return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    _cbm.copy(o.geometry.boundingBox).applyMatrix4(o.matrixWorld);
    if (_cbm.max.y > top) top = _cbm.max.y;
  });
  b.camH = top > 1 ? top : def.camH;
  b.camBox = new THREE.Box3(new THREE.Vector3(def.x - 3.6, 0, def.z - 3.6), new THREE.Vector3(def.x + 3.6, b.camH, def.z + 3.6));
  scene.add(root, extras);
  b.extras = extras;
  navBoxes.push(b);
  buildings.push(b);
  buildingById[def.id] = b;
  return b;
}

function setPivotYaw(node, yaw) {
  _q1.setFromAxisAngle(UP, yaw);
  node.quaternion.copy(_q1).multiply(node.userData.baseQuat);
}

function updateBuildingLife(b, t, dt) {
  const k = b.disabled ? 0.22 + 0.12 * Math.sin(t * 23 + b.phase) : 1;
  for (const e of b.emi) e.mat.emissiveIntensity = e.base * k * (0.86 + 0.14 * Math.sin(t * e.speed + e.phase));
  if (b.core) {
    const pulse = 0.62 + 0.55 * (0.5 + 0.5 * Math.sin(t * 2.4)) + 0.06 * Math.sin(t * 17.3);
    b.core.mats.forEach((m, i) => (m.emissiveIntensity = b.core.base[i] * k * pulse));
    if (b.light) b.light.intensity = b.lightBase * (b.disabled ? 0.3 : 0.75 + 0.35 * pulse);
  }
  if (b.beacon) {
    const on = (t * 0.85 + b.phase) % 1 < 0.2;
    b.beacon.mats.forEach((m, i) => (m.emissiveIntensity = b.beacon.base[i] * (on ? 2.4 : 0.08)));
  }
  if (b.nodes.radar_pivot) setPivotYaw(b.nodes.radar_pivot, t * 0.9);
  if (b.mixer) b.mixer.update(dt);
  else if (b.nodes.crane_pivot) setPivotYaw(b.nodes.crane_pivot, Math.sin(t * 0.32 + b.phase) * 0.6);
  if (b.light && !b.core) b.light.intensity = b.lightBase * (b.disabled ? 0.25 : 1);
}

const gltfLoader = new GLTFLoader();
{
  const draco = new DRACOLoader();
  draco.setDecoderPath(DRACO_PATH);
  gltfLoader.setDRACOLoader(draco);
}
// Hosts that can't serve .glb files (such as a claude.ai artifact) get each model
// as `<name>.glb.json`, holding {"glb": "<base64 of the .glb bytes>"}. It is
// fetched as JSON and parsed in memory, so no data: URL is ever fetched.
async function loadGLTF(url) {
  if (!/\.glb\.json$/i.test(url)) return gltfLoader.loadAsync(url);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  const { glb } = await r.json();
  if (typeof glb !== 'string') throw new Error(`${url} has no "glb" field`);
  const bin = atob(glb);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return gltfLoader.parseAsync(bytes.buffer, url.slice(0, url.lastIndexOf('/') + 1));
}

async function loadBuildingModel(def, manifest) {
  const file = (manifest.buildings && manifest.buildings[def.id]) || `bld_${def.id}.glb`;
  try {
    const gltf = await loadGLTF(ASSET_BASE + file);
    return { scene: gltf.scene, animations: gltf.animations, file };
  } catch (err) {
    console.warn(`[LL] ${file} not available (${err && err.message ? err.message.split('\n')[0] : err}); using a procedural stand-in.`);
    return null;
  }
}

// =============================================================================
// 8. NAVIGATION (visibility graph over obstacle corners + push-out collision)
// =============================================================================
let navCorners = [];
let navVis = null;

function segHitsBox(ax, az, bx, bz, x0, z0, x1, z1) {
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dz = bz - az;
  if (Math.abs(dx) < 1e-9) { if (ax <= x0 || ax >= x1) return false; }
  else { let ta = (x0 - ax) / dx, tb = (x1 - ax) / dx; if (ta > tb) { const s = ta; ta = tb; tb = s; } if (ta > t0) t0 = ta; if (tb < t1) t1 = tb; if (t0 >= t1) return false; }
  if (Math.abs(dz) < 1e-9) { if (az <= z0 || az >= z1) return false; }
  else { let ta = (z0 - az) / dz, tb = (z1 - az) / dz; if (ta > tb) { const s = ta; ta = tb; tb = s; } if (ta > t0) t0 = ta; if (tb < t1) t1 = tb; if (t0 >= t1) return false; }
  return true;
}
function segClear(ax, az, bx, bz) {
  const inf = CFG.navInflate - 0.03;
  for (const o of navBoxes) if (segHitsBox(ax, az, bx, bz, o.minX - inf, o.minZ - inf, o.maxX + inf, o.maxZ + inf)) return false;
  return true;
}
function pushOut(x, z, inf) {
  for (let pass = 0; pass < 3; pass++) {
    let moved = false;
    for (const o of navBoxes) {
      const x0 = o.minX - inf, x1 = o.maxX + inf, z0 = o.minZ - inf, z1 = o.maxZ + inf;
      if (x > x0 && x < x1 && z > z0 && z < z1) {
        const dl = x - x0, dr = x1 - x, dt = z - z0, db = z1 - z, m = Math.min(dl, dr, dt, db);
        if (m === dl) x = x0 - 0.01; else if (m === dr) x = x1 + 0.01; else if (m === dt) z = z0 - 0.01; else z = z1 + 0.01;
        moved = true;
      }
    }
    for (const c of circleObstacles) {
      const ex = x - c.x, ez = z - c.z, rr = c.r + inf, d = Math.hypot(ex, ez);
      if (d < rr) { const k = (rr + 0.01) / (d || 1e-3); x = c.x + (d ? ex : 1) * k; z = c.z + (d ? ez : 0) * k; moved = true; }
    }
    if (!moved) break;
  }
  return { x, z };
}
function navBuild() {
  const inf = CFG.navInflate;
  navCorners = [];
  for (const o of navBoxes) {
    for (const [x, z] of [[o.minX - inf, o.minZ - inf], [o.maxX + inf, o.minZ - inf], [o.maxX + inf, o.maxZ + inf], [o.minX - inf, o.maxZ + inf]]) {
      let inside = false;
      for (const p of navBoxes) if (x > p.minX - inf + 0.02 && x < p.maxX + inf - 0.02 && z > p.minZ - inf + 0.02 && z < p.maxZ + inf - 0.02) inside = true;
      if (!inside) navCorners.push({ x, z });
    }
  }
  const n = navCorners.length;
  navVis = new Uint8Array(n * n);
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    if (segClear(navCorners[i].x, navCorners[i].z, navCorners[j].x, navCorners[j].z)) navVis[i * n + j] = navVis[j * n + i] = 1;
  }
}
// Returns waypoints (excluding the start). Falls back to a straight line.
function findPath(sx, sz, gx, gz) {
  const s = pushOut(sx, sz, CFG.navInflate), g = pushOut(gx, gz, CFG.navInflate);
  if (segClear(s.x, s.z, g.x, g.z)) return [g];
  const n = navCorners.length, S = n, G = n + 1, N = n + 2;
  const pt = (i) => (i < n ? navCorners[i] : i === S ? s : g);
  const vS = new Uint8Array(n), vG = new Uint8Array(n);
  for (let i = 0; i < n; i++) { vS[i] = segClear(s.x, s.z, navCorners[i].x, navCorners[i].z) ? 1 : 0; vG[i] = segClear(g.x, g.z, navCorners[i].x, navCorners[i].z) ? 1 : 0; }
  const vis = (i, j) => {
    if (i < n && j < n) return navVis[i * n + j];
    if (i === S) return j === G ? 0 : vS[j];
    if (j === S) return i === G ? 0 : vS[i];
    if (i === G) return vG[j];
    return vG[i];
  };
  const gs = new Float64Array(N).fill(Infinity), prev = new Int32Array(N).fill(-1), closed = new Uint8Array(N);
  gs[S] = 0;
  for (;;) {
    let cur = -1, best = Infinity;
    for (let i = 0; i < N; i++) if (!closed[i] && gs[i] < Infinity) { const f = gs[i] + Math.hypot(pt(i).x - g.x, pt(i).z - g.z); if (f < best) { best = f; cur = i; } }
    if (cur < 0 || cur === G) break;
    closed[cur] = 1;
    const pc = pt(cur);
    for (let j = 0; j < N; j++) {
      if (closed[j] || j === cur || !vis(cur, j)) continue;
      const pj = pt(j), ng = gs[cur] + Math.hypot(pj.x - pc.x, pj.z - pc.z);
      if (ng < gs[j]) { gs[j] = ng; prev[j] = cur; }
    }
  }
  if (gs[G] === Infinity) return [g];
  const out = [];
  for (let i = G; i !== S && i >= 0; i = prev[i]) out.push({ x: pt(i).x, z: pt(i).z });
  return out.reverse();
}
function collideWithObstacles(p, r) {
  for (const o of navBoxes) {
    const x0 = o.minX - r, x1 = o.maxX + r, z0 = o.minZ - r, z1 = o.maxZ + r;
    if (p.x > x0 && p.x < x1 && p.z > z0 && p.z < z1) {
      const dl = p.x - x0, dr = x1 - p.x, dt = p.z - z0, db = z1 - p.z, m = Math.min(dl, dr, dt, db);
      if (m === dl) p.x = x0; else if (m === dr) p.x = x1; else if (m === dt) p.z = z0; else p.z = z1;
    }
  }
  // rocks and crystal clusters: push out radially (units slide round them)
  for (const c of circleObstacles) {
    const ex = p.x - c.x, ez = p.z - c.z, rr = c.r + r, d2 = ex * ex + ez * ez;
    if (d2 < rr * rr) { const d = Math.sqrt(d2) || 1e-3; p.x = c.x + (ex / d) * rr; p.z = c.z + (ez / d) * rr; }
  }
}
// Rocks and crystal clusters are push-out colliders, not part of the nav graph, and they lie in
// overlapping clumps. Local avoidance: when the next 1.6 m of the heading runs into one, turn in
// 15 deg steps to the nearest clear heading, and keep turning to that same side (remembered for
// a second after the way clears) so a unit follows the edge of a clump round to the far side
// instead of dithering in a pocket between two rocks.
const AVOID_LOOK = 1.6;
function headingClear(p, dx, dz, r) {
  for (const c of circleObstacles) {
    const ex = c.x - p.x, ez = c.z - p.z, rr = c.r + r + 0.05;
    const along = ex * dx + ez * dz;
    if (along <= 0 || along > AVOID_LOOK + rr) continue;      // behind, or beyond the look-ahead
    const t = Math.min(along, AVOID_LOOK), qx = dx * t - ex, qz = dz * t - ez;
    if (qx * qx + qz * qz < rr * rr) return false;
  }
  return true;
}
function turnClear(p, r, dir, side, maxSteps) {
  for (let k = 1; k <= maxSteps; k++) {
    const a = side * k * 15 * DEG, cs = Math.cos(a), sn = Math.sin(a);
    const x = dir.x * cs - dir.z * sn, z = dir.x * sn + dir.z * cs;
    if (headingClear(p, x, z, r)) return { x, z, k };
  }
  return null;
}
function steerRound(u, dir, maxSteps, dt) {
  if (headingClear(u.pos, dir.x, dir.z, u.radius)) {
    if (u.avoidSide && (u.avoidT -= dt) <= 0) u.avoidSide = 0;
    return;
  }
  let side = u.avoidSide || 0, t = side ? turnClear(u.pos, u.radius, dir, side, maxSteps) : null;
  if (!t) {   // no side yet, or that side is shut: take the smaller turn
    const a = turnClear(u.pos, u.radius, dir, 1, maxSteps), b = turnClear(u.pos, u.radius, dir, -1, maxSteps);
    if (a && (!b || a.k <= b.k)) { t = a; side = 1; } else if (b) { t = b; side = -1; }
  }
  if (!t) return;   // boxed in: the push-out keeps the unit outside the rocks
  dir.x = t.x; dir.z = t.z; u.avoidSide = side; u.avoidT = 1;
}
function distToFootprint(x, z, o) {
  const dx = Math.max(o.minX - x, 0, x - o.maxX), dz = Math.max(o.minZ - z, 0, z - o.maxZ);
  return Math.hypot(dx, dz);
}

// =============================================================================
// 9. CHARACTERS (prototype loading, fuzzy clip mapping, Unit state machine)
// =============================================================================
const protos = {};
const CLIP_RULES = {
  idle: { pats: ['idle', 'stand', 'breath'], not: ['sit', 'getup', 'standup'] },
  walk: { pats: ['walk'], not: ['jump', 'back', 'left', 'right', 'strafe', 'turn'] },
  run: { pats: ['run', 'sprint', 'jog'], not: ['jump', 'back', 'left', 'right', 'strafe', 'turn', 'stop', 'start'] },
  attack: { pats: ['attack', 'punch', 'strike', 'slash', 'shoot', 'melee', 'swing'], not: [] },
  melee: { pats: [], not: [] },   // a second, close-quarters attack (the assault trooper's hammer); manifest clips only
  death: { pats: ['death', 'die', 'dead'], not: [] },
  hit: { pats: ['hit', 'hurt', 'damage', 'impact'], not: ['attack'] },
  emote: { pats: ['wave', 'thumbsup', 'thumbs', 'yes', 'cheer', 'salute', 'victory', 'emote', 'dance'], not: [] },
};
// Clip names from DCC exports carry noise segments: Blender's FBX importer names actions
// "Armature|<take>|<layer>" (Mixamo: "Armature|mixamo.com|Layer0"), so the meaningful word can be
// in any segment. Names are split on | : / \, each segment normalized (letters and digits, trailing
// digits dropped), generic segments removed, and rules matched from the last segment to the first.
const CLIP_NOISE = /^(armature|baselayer|layer|mixamocom|take|default|animation|action|anim|clip|scene)$/;
const segCache = new Map();
function clipSegments(name) {
  let s = segCache.get(name);
  if (!s) {
    s = String(name).toLowerCase().split(/[|:/\\]/).map((p) => p.replace(/[^a-z0-9]/g, '').replace(/\d+$/, '')).filter((p) => p && !CLIP_NOISE.test(p));
    segCache.set(name, s);
  }
  return s;
}
function clipMatch(clip, pat, not) {
  const segs = clipSegments(clip.name);
  for (let i = segs.length - 1; i >= 0; i--) {
    const n = segs[i];
    if (n.includes(pat) && !not.some((x) => n.includes(x))) return n;
  }
  return null;
}

// A manifest clip name matches the raw clip name, its cleaned name, or any one of its segments.
function clipByName(clips, n) {
  const key = clipSegments(n).join('');
  return clips.find((c) => c.name === n) || clips.find((c) => clipSegments(c.name).join('') === key) || clips.find((c) => key && clipSegments(c.name).includes(key));
}
// A manifest timing or distance: one number, or per clip as { clipName: value }.
function perClip(v, clipName, fallback) {
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object' && typeof v[clipName] === 'number') return v[clipName];
  return fallback;
}
// When a strike's blows land (seconds into the clip, ascending): hitTime may be one number, a
// list (one entry per blow: the Conqueror's combo lands three), or either of those per clip.
function hitTimes(v, clipName, fallback) {
  const x = typeof v === 'number' || Array.isArray(v) ? v : v && typeof v === 'object' ? v[clipName] : undefined;
  const list = (Array.isArray(x) ? x : [x]).filter((n) => typeof n === 'number' && n >= 0).sort((a, b) => a - b);
  return list.length ? list : [fallback];
}
// Per-clip manifest values (hitTime, meleeRange, aoe) are keyed by the rig's real clip names, so
// a key written the way the clips map is ("Attack_Slam", "mixamo.com|attack_slam") still applies.
// Keys that match no clip are reported instead of silently ignored.
function normalizeClipKeys(key, def, clips) {
  const out = { ...def };
  for (const k of ['hitTime', 'meleeRange', 'aoe']) {
    const v = def[k];
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    out[k] = {};
    for (const [name, val] of Object.entries(v)) {
      const c = clipByName(clips, name);
      if (c) out[k][c.name] = val;
      else console.warn(`[LL] character ${key}: ${k} names clip "${name}", which ${def.file} does not have.`);
    }
  }
  return out;
}

// Root motion. Clips named in the manifest's rootMotion travel across the floor (the assault
// trooper's blown-back death, the Conqueror's lunging combo). Their hips' horizontal travel is
// taken out of the clip, so the rig stays over its root, and kept as a curve that Unit.update
// moves the unit by instead, where collision can stop it. The curve is in the rig's root space
// (native units, relative to the clip's first frame).
function extractRootMotion(key, root, clips, def) {
  const out = new Map();
  const names = Array.isArray(def.rootMotion) ? def.rootMotion : def.rootMotion ? [def.rootMotion] : [];
  if (!names.length) return out;
  const hips = findBone(root, [/hips$/i, /pelvis$/i]);
  if (!hips || !hips.parent) { console.warn(`[LL] character ${key}: no hips bone, so rootMotion is ignored.`); return out; }
  root.updateMatrixWorld(true);
  const M = new THREE.Matrix4().copy(root.matrixWorld).invert().multiply(hips.parent.matrixWorld), Mi = M.clone().invert();
  const v = new THREE.Vector3();
  for (const n of names) {
    const clip = clipByName(clips, n);
    const tr = clip && clip.tracks.find((t) => t.name === hips.name + '.position');
    if (!tr || tr.values.length !== tr.times.length * 3) {
      console.warn(`[LL] character ${key}: rootMotion clip "${n}" ${!clip ? 'is not in ' + def.file : 'has no linear hips position track'}; it plays in place.`);
      continue;
    }
    const vals = tr.values, K = tr.times.length;
    const dx = new Float32Array(K), dz = new Float32Array(K);
    v.fromArray(vals, 0).applyMatrix4(M);
    const x0 = v.x, z0 = v.z;
    for (let i = 0; i < K; i++) {
      v.fromArray(vals, i * 3).applyMatrix4(M);
      dx[i] = v.x - x0; dz[i] = v.z - z0;
      v.x = x0; v.z = z0;
      v.applyMatrix4(Mi).toArray(vals, i * 3);
    }
    out.set(clip, { times: Float32Array.from(tr.times), dx, dz });
    console.info(`[LL] character ${key}: ${clip.name} moves the unit ${Math.hypot(dx[K - 1], dz[K - 1]).toFixed(2)} native units (root motion).`);
  }
  return out;
}
function sampleRootMotion(rm, t, out) {
  const T = rm.times, n = T.length;
  let i = 0, f = 0;
  if (t >= T[n - 1]) i = n - 1;
  else if (t > T[0]) {
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (T[m] <= t) lo = m; else hi = m; }
    i = lo; f = (t - T[lo]) / (T[hi] - T[lo] || 1);
  }
  const j = Math.min(i + 1, n - 1);
  out.x = rm.dx[i] + (rm.dx[j] - rm.dx[i]) * f;
  out.z = rm.dz[i] + (rm.dz[j] - rm.dz[i]) * f;
  return out;
}

// State -> clip. An emote override list is kept whole (units pick one); an attack override
// list becomes attack (its first clip) plus attackPool (all of them; units throw a random one).
function mapClips(clips, overrides = {}) {
  const out = {};
  const used = new Set();
  for (const [state, rule] of Object.entries(CLIP_RULES)) {
    const ov = overrides[state];
    if (ov) {
      const list = (Array.isArray(ov) ? ov : [ov]).map((n) => clipByName(clips, n)).filter(Boolean);
      if (list.length) {
        out[state] = state === 'emote' ? list : list[0];
        if (state === 'attack' && list.length > 1) out.attackPool = list;
        list.forEach((c) => used.add(c));
        continue;
      }
    }
    if (state === 'emote') {
      const list = [];
      for (const p of rule.pats) for (const c of clips) { if (clipMatch(c, p, rule.not) && !list.includes(c) && !used.has(c)) list.push(c); }
      if (list.length) out.emote = list;
      continue;
    }
    for (const p of rule.pats) {
      const cands = [];
      for (const c of clips) { if (used.has(c)) continue; const n = clipMatch(c, p, rule.not); if (n) cands.push([c, n.length]); }
      if (cands.length) { cands.sort((a, b) => a[1] - b[1]); out[state] = cands[0][0]; used.add(cands[0][0]); break; }
    }
  }
  return out;
}
const describeClips = (map) => Object.entries(map).map(([k, v]) => `${k}:${Array.isArray(v) ? v.map((c) => c.name).join('/') : v.name}`).join(' ');

// Vertical extent of a posed rig in its root's space, per vertex and with skinning applied
// (Box3.setFromObject uses loose boxes for bone-parented parts, which made characters
// ~7% short). A vertex stride keeps large rigs, such as Meshy exports, cheap.
const _rgA = new THREE.Matrix4(), _rgInv = new THREE.Matrix4(), _rgV = new THREE.Vector3(), _rgW = new THREE.Vector3(), _rgS = new THREE.Vector3();
function rigExtentY(root, maxVerts = 6000) {
  root.updateMatrixWorld(true);
  _rgInv.copy(root.matrixWorld).invert();
  let min = Infinity, max = -Infinity;
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry || !o.geometry.attributes.position) return;
    const pos = o.geometry.attributes.position, n = pos.count, st = Math.max(1, Math.ceil(n / maxVerts));
    if (o.isSkinnedMesh && o.skeleton) {
      const sk = o.skeleton, si = o.geometry.attributes.skinIndex, sw = o.geometry.attributes.skinWeight;
      _rgA.copy(_rgInv).multiply(o.matrixWorld).multiply(o.bindMatrixInverse);
      const P = sk.bones.map((b, j) => new THREE.Matrix4().multiplyMatrices(_rgA, b.matrixWorld).multiply(sk.boneInverses[j]).multiply(o.bindMatrix));
      for (let i = 0; i < n; i += st) {
        _rgV.fromBufferAttribute(pos, i); _rgS.set(0, 0, 0);
        for (let k = 0; k < 4; k++) {
          const w = sw.getComponent(i, k);
          if (w) _rgS.addScaledVector(_rgW.copy(_rgV).applyMatrix4(P[si.getComponent(i, k)]), w);
        }
        if (_rgS.y < min) min = _rgS.y;
        if (_rgS.y > max) max = _rgS.y;
      }
    } else {
      _rgA.copy(_rgInv).multiply(o.matrixWorld);
      for (let i = 0; i < n; i += st) {
        const y = _rgV.fromBufferAttribute(pos, i).applyMatrix4(_rgA).y;
        if (y < min) min = y;
        if (y > max) max = y;
      }
    }
  });
  return { min, max };
}

// The bones that touch the deck while a foot is planted: the toe bases when the rig has them
// (a runner lands on the forefoot, and the ankle under-reads a run's stride by about 8%, which
// showed as planted feet slipping), else the feet.
function findFeet(root) {
  const bones = [];
  root.traverse((o) => { if (o.isBone) bones.push(o); });
  const pick = (pats) => { for (const p of pats) { const b = bones.find((o) => p.test(o.name)); if (b) return b; } return null; };
  const LT = pick([/left[._ ]?toe[._ ]?base$/i, /^toe[._ ]?base[._ ]?l$/i]), RT = pick([/right[._ ]?toe[._ ]?base$/i, /^toe[._ ]?base[._ ]?r$/i]);
  if (LT && RT && LT !== RT) return [LT, RT];
  const L = pick([/^foot[._ ]?l$/i, /left[._ ]?foot$/i, /^l[._ ]?foot$/i, /foot[._ ]?left$/i, /left[._ ]?ankle$/i, /left[._ ]?toe/i]);
  const R = pick([/^foot[._ ]?r$/i, /right[._ ]?foot$/i, /^r[._ ]?foot$/i, /foot[._ ]?right$/i, /right[._ ]?ankle$/i, /right[._ ]?toe/i]);
  return L && R && L !== R ? [L, R] : null;
}

// Stride speed of an in-place walk/run clip (native units per second at timeScale 1): the
// median backward speed of whichever foot is planted. Moving the body at this speed keeps
// planted feet still, so units scale clip playback by speed / (stride * scale).
function strideSpeed(feetTrack, dt, H, fwd) {
  const vs = [];
  for (let f = 0; f < 2; f++) {
    let lo = Infinity;
    for (const s of feetTrack) lo = Math.min(lo, s[f].y);
    for (let k = 1; k < feetTrack.length - 1; k++) {
      if (feetTrack[k][f].y > lo + 0.015 * H) continue;
      const a = feetTrack[k - 1][f], b = feetTrack[k + 1][f];
      vs.push(-((b.x - a.x) * fwd.x + (b.z - a.z) * fwd.z) / (2 * dt));
    }
  }
  if (vs.length < 3) return 0;
  vs.sort((a, b) => a - b);
  const v = vs[vs.length >> 1];
  return v > 0.05 * H && v < 6 * H ? v : 0;
}

// Per-clip "lowest point" curves, so units can plant the blended pose on the ground every
// frame (no feet sinking into the deck or hovering over it). Run clips keep part of their
// bounce so the flight phase still reads. Walk/run clips also get a measured stride speed.
function bakeClipData(root, map, def, H) {
  const mixer = new THREE.AnimationMixer(root);
  const curves = new Map(), stride = {};
  const feet = findFeet(root);
  const yo = (def.yawOffsetDeg || 0) * DEG, fwd = { x: -Math.sin(yo), z: Math.cos(yo) };
  const inv = new THREE.Matrix4();
  for (const v of Object.values(map)) {
    for (const clip of Array.isArray(v) ? v : [v]) {
      if (curves.has(clip) || !(clip.duration > 0)) continue;
      const locomotion = clip === map.walk ? 'walk' : clip === map.run ? 'run' : null;
      const a = mixer.clipAction(clip);
      a.reset(); a.play();
      const K = clamp(Math.round(clip.duration * (locomotion ? 60 : 24)) + 1, 8, 121);
      const ys = new Float32Array(K), track = [];
      for (let k = 0; k < K; k++) {
        a.time = Math.min((clip.duration * k) / (K - 1), clip.duration - 1e-4);
        mixer.update(0);
        ys[k] = rigExtentY(root).min;   // also refreshes world matrices
        if (locomotion && feet) { inv.copy(root.matrixWorld).invert(); track.push(feet.map((b) => b.getWorldPosition(new THREE.Vector3()).applyMatrix4(inv))); }
      }
      a.stop();
      let lo = Infinity;
      for (const y of ys) lo = Math.min(lo, y);
      curves.set(clip, { ys, min: lo, bounce: locomotion === 'run' ? def.runBounce ?? 0.35 : 0 });
      if (locomotion && feet) stride[locomotion] = strideSpeed(track, clip.duration / (K - 1), H, fwd);
    }
  }
  mixer.stopAllAction();
  mixer.uncacheRoot(root);
  return { ground: curves, stride, feet: feet ? feet.map((b) => b.name) : null };
}

// A held pose as a looping clip: every track sampled at time t and keyed at 0 s and 1 s.
// Stands in for a missing idle clip (frame 0 of walk) on rigs that ship only locomotion,
// so a stopped unit stands still instead of treadmilling.
function staticClip(src, name, t = 0) {
  const tracks = src.tracks.map((tr) => {
    const v = tr.createInterpolant().evaluate(t), n = v.length;
    const values = new tr.ValueBufferType(n * 2);
    for (let i = 0; i < n; i++) { values[i] = v[i]; values[i + n] = v[i]; }
    return new tr.constructor(tr.name, [0, 1], values);
  });
  return new THREE.AnimationClip(name, 1, tracks);
}

const HAND_PATTERNS = [/palm2r$/i, /righthand$/i, /hand_?r$/i, /lowerarmr$/i, /right.*hand/i];
// Time in the attack clip at which the hand reaches furthest forward: the gunner holds this
// frame as his aim pose, and the rifle is fitted to the hand in it.
function attackPeakTime(root, clip, def) {
  const hand = findBone(root, HAND_PATTERNS);
  if (!hand || !(clip.duration > 0)) return 0;
  const yo = (def.yawOffsetDeg || 0) * DEG, fx = -Math.sin(yo), fz = Math.cos(yo);
  const mixer = new THREE.AnimationMixer(root), a = mixer.clipAction(clip);
  a.play();
  const inv = new THREE.Matrix4(), hp = new THREE.Vector3();
  let best = -Infinity, bestT = 0;
  for (let k = 0; k <= 40; k++) {
    a.time = Math.min((clip.duration * k) / 40, clip.duration - 1e-4);
    mixer.update(0);
    root.updateMatrixWorld(true);
    inv.copy(root.matrixWorld).invert();
    hand.getWorldPosition(hp).applyMatrix4(inv);
    const reach = hp.x * fx + hp.z * fz;
    if (reach > best) { best = reach; bestT = a.time; }
  }
  mixer.stopAllAction(); mixer.uncacheRoot(root);
  return bestT;
}

async function loadCharacterProto(key, def) {
  const gltf = await loadGLTF(ASSET_BASE + def.file);
  const root = gltf.scene;
  const clips = gltf.animations || [];
  def = normalizeClipKeys(key, def, clips);
  const map = mapClips(clips, def.clips || {});
  // the standing pose the rig is measured in (first frame): the manifest's heightPose clip (a rig
  // whose idle kneels, such as the sniper's, is measured standing in its walk), else its idle,
  // else its walk
  const stand = (def.heightPose && clipByName(clips, def.heightPose)) || map.idle || map.walk || map.run;
  if (!map.idle) {
    // idlePose: the clip whose first frame a rig without an idle clip stands in (default: walk)
    const src = (def.idlePose && clipByName(clips, def.idlePose)) || map.walk || map.run;
    if (src) {
      map.idle = staticClip(src, `idle (held first frame of ${src.name})`, 0);
      console.info(`[LL] character ${key} has no idle clip; holding the first frame of ${src.name} instead.`);
    }
  }
  // measure standing upright (not in a crouched held pose): the game scales the rig to a target height from this
  const mixer = new THREE.AnimationMixer(root);
  if (stand) { mixer.clipAction(stand).play(); mixer.update(0); }
  const ext = rigExtentY(root);
  mixer.stopAllAction(); mixer.uncacheRoot(root);
  const nativeHeight = Math.max(0.01, ext.max - ext.min);
  const baked = bakeClipData(root, map, def, nativeHeight);
  // the frame the gunner holds while aiming: the manifest's aimTime, else the hand's full reach
  const attackPeak = !map.attack ? 0 : def.aimTime > 0 ? Math.min(def.aimTime, map.attack.duration) : attackPeakTime(root, map.attack, def);
  const rootMotion = extractRootMotion(key, root, clips, def);
  // aimYawDeg: how far the aim clip turns the body to its left (the sniper's side shot turns 90 deg),
  // so the unit faces that much right of its target and the held aim points at it
  const proto = { key, def, scene: root, clips, map, ground: baked.ground, stride: baked.stride, nativeHeight, minY: ext.min, attackPeak, rootMotion, aimYaw: (def.aimYawDeg || 0) * DEG };
  const sm = (v) => (v ? (v * (def.height || 1.8) / nativeHeight).toFixed(2) : 'n/a');
  console.info(`[LL] character ${key}: native height ${nativeHeight.toFixed(2)}, clips ${describeClips(map)}, stride walk ${sm(baked.stride.walk)} / run ${sm(baked.stride.run)} m/s at ${def.height || 1.8} m (contact ${baked.feet ? baked.feet.join('+') : 'not found'})`);
  const missing = ['walk', 'death'].filter((k) => !map[k]);
  if (missing.length) console.warn(`[LL] character ${key} has no ${missing.join('/')} clip; using procedural fallbacks (death: tip over).`);
  if (!map.attack) console.info(`[LL] character ${key} has no attack clip; if it fights, its hits land on a timer.`);
  return proto;
}

function findBone(model, patterns) {
  const bones = [];
  model.traverse((o) => { if (o.isBone) bones.push(o); });
  for (const p of patterns) { const b = bones.find((o) => p.test(o.name)); if (b) return b; }
  return null;
}

let unitSeq = 0;
const _steer = { x: 0, z: 0 }, _rm0 = { x: 0, z: 0 }, _rm1 = { x: 0, z: 0 };
class Unit {
  constructor(spec) {
    this.id = spec.id || `${spec.role}-${++unitSeq}`;
    this.kind = spec.kind; this.role = spec.role; this.name = spec.name;
    const proto = protos[spec.model] || protos.crew_robot;
    this.proto = proto;
    this.height = spec.height || proto.def.height || 1.8;
    const s = this.height / proto.nativeHeight;
    this.scale = s;
    this.root = new THREE.Group(); this.root.name = 'unit_' + this.id;
    this.model = SkeletonUtils.clone(proto.scene);
    this.model.scale.setScalar(s);
    this.model.position.y = -proto.minY * s;
    this.model.rotation.y = (proto.def.yawOffsetDeg || 0) * DEG;
    this.root.add(this.model);
    this.mats = [];
    this.applyLook(spec);
    this.model.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; if (o.isSkinnedMesh) o.frustumCulled = false; } });

    this.mixer = new THREE.AnimationMixer(this.model);
    this.actions = {};
    this.emotes = [];
    this.attackPool = [];
    for (const [k, clip] of Object.entries(proto.map)) {
      if (k === 'emote') this.emotes = clip.map((c) => this.mixer.clipAction(c));
      else if (k === 'attackPool') this.attackPool = clip.map((c) => this.mixer.clipAction(c));
      else this.actions[k] = this.mixer.clipAction(clip);
    }
    this.allActions = [...new Set([...Object.values(this.actions), ...this.emotes, ...this.attackPool])];
    this.nextAttack = null;
    this.pickAttack();
    this.mixer.addEventListener('finished', (e) => this.onFinished(e.action));

    // playback reference speeds: a manifest refSpeed override, else the stride measured from the clips
    const hs = this.height / (proto.def.height || 1.8);
    const ref = proto.def.refSpeed || {}, st = proto.stride || {};
    this.refWalk = ref.walk ? ref.walk * hs : st.walk ? st.walk * s : 1.2 * hs;
    this.refRun = ref.run ? ref.run * hs : st.run ? st.run * s : 3.0 * hs;
    this.walkSpeed = spec.walk; this.runSpeed = spec.run;
    this.radius = spec.radius || 0.44 * hs;
    // stats: the CFG block a raider fights by (CFG.raider, CFG.boss); mass: how hard it is to
    // shove (knockback and crowd separation; the Conqueror outweighs a soldier six to one)
    this.stats = spec.stats || null; this.mass = spec.mass || 1; this.isBoss = !!spec.boss;
    this.aimYaw = proto.aimYaw || 0; this.rmT = 0; this.rifle = null; this.sidearm = null;
    this.maxHp = this.hp = spec.hp;
    this.alive = true; this.active = true;
    this.deadT = 0; this.respawnT = 0; this.fade = 1;
    this.yaw = 0; this.yawT = 0; this.speed = 0; this.dirX = 0; this.dirZ = 1;
    this.path = []; this.pathI = 0; this.mode = 'walk'; this.input = null;
    this.state = ''; this.cur = null; this.oneShot = null; this.oneShotT = 0; this.curClip = '';
    this.cd = 0; this.pendingHit = null; this.flash = 0; this.lastFlashT = -99; this.repath = 0; this.retarget = 0;
    this.engage = null; this.target = null; this.lastDamaged = -99;
    this.job = 'idle'; this.spotI = 0; this.workT = 0; this.emoteAt = -1;
    // hit reactions: knockback velocity, hitstop, torso flinch, tip-over (rigs without Death)
    this.knockX = 0; this.knockZ = 0; this.hitstop = 0;
    this.flinchT = -1; this.flinchOn = false; this.flinchAxis = new THREE.Vector3(); this.flinchD = new THREE.Quaternion();
    this.tipT = -1; this.aimPeak = 0; this.muzzle = null; this.ring = null;
    this.cloth = []; this.clothT = (unitSeq * 1.37) % TAU; this.clothLean = 0;
    this.torso = findBone(this.model, [/^torso$/i, /spine2$/i, /upperchest/i, /chest/i, /spine1$/i, /spine$/i]);
    this.pick = new THREE.Mesh(PICK_CYL, PICK_MAT);
    const rs = Math.max(1, this.radius / 0.44);   // a wider body (the Conqueror) gets a wider click target
    this.pick.scale.set(rs, this.height, rs); this.pick.position.y = this.height / 2;
    this.pick.userData.unit = this; this.pick.name = 'pick_' + this.id;
    this.root.add(this.pick);
    this.play('idle', 0);
    this.mixer.update(0);
    this.hand = findBone(this.model, HAND_PATTERNS);
    scene.add(this.root);
  }

  get pos() { return this.root.position; }

  // Body in dark gunmetal armour (art bible); the role colour goes on small parts (the accent
  // material: shoulder pads, see dressUnit) instead of painting the whole model.
  applyLook(spec) {
    const def = this.proto.def;
    const tintNames = def.tintMaterials || [], armorNames = def.armorMaterials || [];
    const tint = new THREE.Color(spec.tint || '#2e3136');
    const armor = spec.armor ? new THREE.Color(spec.armor) : null;
    const emi = spec.emissive ? new THREE.Color(spec.emissive) : null;
    const raider = spec.kind === 'raider';
    const keep = !!def.keepMaterials;   // authored PBR textures (Meshy rigs) keep their own colours
    const cache = new Map();
    this.flashMats = [];
    const conv = (m) => {
      let c = cache.get(m);
      if (c) return c;
      c = m.clone();
      if (tintNames.includes(m.name) || (!tintNames.length && c.emissive)) this.flashMats.push(c);
      if (keep) {
        // no recolouring: per-unit clones only, so hit flashes and fades stay per unit
      } else if (tintNames.includes(m.name)) {
        c.color.copy(tint); c.metalness = 0.5; c.roughness = 0.46;
        if (emi) { c.emissive.copy(emi); c.emissiveIntensity = 0.05; }
      } else if (armorNames.includes(m.name)) {
        if (armor) c.color.copy(armor);
        c.metalness = 0.55; c.roughness = 0.45;
      } else if (c.map) {
        c.color.lerp(tint, 0.3);
      } else if (!tintNames.length) {
        c.color.lerp(tint, 0.5);
      } else {
        c.metalness = Math.max(c.metalness, 0.3); c.roughness = Math.min(c.roughness, 0.6);
      }
      if (emi && /black|eye|visor/i.test(m.name)) { c.emissive.copy(emi); c.emissiveIntensity = 1.3; }
      if (raider) { c.transparent = true; c.opacity = 1; }
      // A Meshy rig is one textured material, so a flat glow would blank the whole body into a
      // pale silhouette. Its flash glows through its own colour texture instead (black at rest,
      // set here so the shader compiles once at load rather than on the first hit).
      if (keep && c.map && !c.emissiveMap && c.emissive && c.emissive.getHex() === 0) { c.emissiveMap = c.map; c.userData.texFlash = true; }
      c.userData.baseEmissive = c.emissive ? c.emissive.clone() : null;
      c.userData.baseEI = c.emissiveIntensity;
      cache.set(m, c);
      this.mats.push(c);
      return c;
    };
    this.model.traverse((o) => { if (o.isMesh) o.material = Array.isArray(o.material) ? o.material.map(conv) : conv(o.material); });
    this.accentMat = new THREE.MeshStandardMaterial({ name: 'accent_' + this.role, color: new THREE.Color(spec.accent || spec.tint || '#c9782a'), metalness: 0.35, roughness: 0.5, transparent: raider });
    this.accentMat.userData.baseEmissive = this.accentMat.emissive.clone();
    this.accentMat.userData.baseEI = this.accentMat.emissiveIntensity;
    this.mats.push(this.accentMat);
  }

  // ---- animation state machine -------------------------------------------
  // Returns false when the rig has no clip for the state. Shared idle/walk actions are never
  // borrowed for one-shots (attack, death, hit): left in play-once mode they freeze.
  play(state, fade = 0.25, { once = false, timeScale = 1, action = null } = {}) {
    let a = action || this.actions[state];
    if (!a && state === 'run') a = this.actions.walk;
    if (!a) return false;
    if (this.cur === a && !once && a.loop === THREE.LoopRepeat && a.isRunning()) { this.state = state; return true; }
    a.enabled = true;
    a.reset();
    this.rmT = 0;   // root motion is measured from the clip's start
    a.setEffectiveTimeScale(timeScale);
    a.setEffectiveWeight(1);
    if (once) { a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; }
    else { a.setLoop(THREE.LoopRepeat, Infinity); a.clampWhenFinished = false; }
    a.play();
    if (this.cur && this.cur !== a) {
      if (fade > 0) { this.cur.fadeOut(fade); a.fadeIn(fade); } else this.cur.stop();
    }
    this.cur = a; this.state = state; this.curClip = a.getClip().name;
    return true;
  }
  onFinished(action) {
    if (action !== this.cur || !this.alive) return;
    if (this.oneShot === 'attack' || this.oneShot === 'emote' || this.oneShot === 'hit') {
      this.oneShot = null;
      this.play(this.speed > 0.15 ? (this.mode === 'run' ? 'run' : 'walk') : 'idle', 0.24);
    }
  }
  // The attack the unit throws next: a random clip from its pool (raiders kick or smash), else
  // its one attack clip. Chosen ahead so the approach can stop at that strike's reach.
  pickAttack() {
    const pool = this.attackPool;
    this.nextAttack = pool.length > 1 ? pool[Math.floor(rng() * pool.length)] : pool[0] || this.actions.attack || null;
  }
  // How close (edge to edge, m) the unit stands to throw its next strike: the manifest's
  // meleeRange (one value, or per attack clip), else the caller's default.
  meleeRange(fallback) {
    const v = perClip(this.proto.def.meleeRange, this.nextAttack ? this.nextAttack.getClip().name : '', null);
    return v == null ? fallback : v * this.height / (this.proto.def.height || 1.8);
  }
  // The unit is rooted for the clip's length only (no tail). The hit lands at the manifest's
  // hitTime for that clip (one value or per clip), else at hitDelay; a list of times lands one
  // blow at each (pendingHit.next holds the gaps). aoe (manifest, metres, per clip) makes the
  // blow a ground slam; opts.cleave (degrees) makes each blow strike everyone in that arc.
  // Without an attack clip the hit still lands on a timer and the unit keeps its animation.
  attack(target, dmg, hitDelay, opts = {}) {
    const ts = opts.ts || 1;
    const a = this.nextAttack;
    const range = this.meleeRange(null);
    let times = [hitDelay], aoe = 0, clip = '';
    if (a) {
      const def = this.proto.def;
      clip = a.getClip().name;
      times = hitTimes(def.hitTime, clip, hitDelay);
      aoe = perClip(def.aoe, clip, 0) * this.height / (def.height || 1.8);
      this.play('attack', 0.12, { once: true, timeScale: ts, action: a });
      this.oneShotT = a.getClip().duration / ts;
    } else this.oneShotT = hitDelay / ts + 0.25;
    this.oneShot = 'attack';
    this.pendingHit = { t: times[0] / ts, target, dmg, ranged: !!opts.ranged, bolt: opts.bolt, range, aoe, cleave: opts.cleave || 0, clip,
      next: times.slice(1).map((x, i) => (x - times[i]) / ts) };
    this.pickAttack();
  }
  // Ranged attack: raise the arm to the attack clip's full-reach frame and hold it there while
  // firing (the clip is a punch: played through, it read as punching the air). Follow-up shots
  // while the pose is held just extend the hold. bolt: the tracer style (fireBolt).
  aimShot(target, dmg, hold, bolt) {
    const a = this.actions.attack, peak = this.proto.attackPeak;
    if (!a || !(peak > 0)) { this.attack(target, dmg, 0.3, { ranged: true, ts: 1.4, bolt }); return; }
    if (this.oneShot === 'aim' && this.cur === a) {
      this.oneShotT = hold;
      this.pendingHit = { t: 0.04, target, dmg, ranged: true, bolt };
      return;
    }
    const ts = 1.6;
    this.play('attack', 0.12, { once: true, timeScale: ts });
    this.aimPeak = peak;
    this.oneShot = 'aim'; this.oneShotT = peak / ts + hold;
    // the first shot waits for the arm to come up: an aim frame early in the clip (the gunner's
    // is 0.1 s) would otherwise fire inside the 0.12 s blend, from a gun still pointing down
    this.pendingHit = { t: Math.max(peak / ts, 0.17), target, dmg, ranged: true, bolt };
  }
  emote(i = -1) {
    if (!this.emotes.length || !this.alive) return;
    const a = this.emotes[i >= 0 ? i % this.emotes.length : Math.floor(rng() * this.emotes.length)];
    this.play('emote', 0.25, { once: true, action: a });
    this.oneShot = 'emote';
    this.oneShotT = a.getClip().duration + 0.1;
  }
  die() {
    this.alive = false; this.hp = 0; this.path.length = 0; this.pathI = 0; this.input = null; this.engage = null;
    this.speed = 0; this.oneShot = null; this.pendingHit = null; this.deadT = 0;
    if (!this.play('death', 0.2, { once: true })) { this.tipT = 0; this.play('idle', 0.2); }   // no death clip: tip over
  }
  revive(x, z) {
    this.alive = true; this.hp = this.maxHp; this.deadT = 0; this.fade = 1; this.setOpacity(1);
    this.root.position.set(x, standY(x, z), z);
    this.path.length = 0; this.pathI = 0; this.oneShot = null; this.job = 'idle'; this.cd = 0;
    this.knockX = this.knockZ = 0; this.hitstop = 0; this.flinchT = -1; this.tipT = -1; this.model.rotation.x = 0;
    if (this.cur && this.cur !== this.actions.idle) this.cur.stop();
    this.cur = null;
    this.play('idle', 0.3);
    // pose now: this frame's mixer update already ran, and the death pose would otherwise be
    // drawn for a frame at the respawn point
    this.mixer.update(0);
    this.plantFeet();
  }
  // Seconds the death clip takes (0 without one): corpses stay down at least this long.
  deathTime() { return this.actions.death ? this.actions.death.getClip().duration : 0; }
  // Raider materials are always transparent (they fade out when dead); everyone else's only
  // while faded (the hero fades when the camera is pulled in tight).
  setOpacity(o) {
    const tr = this.kind === 'raider' || o < 0.999;
    for (const m of this.mats) {
      m.opacity = o;
      // .transparent selects the shader variant (opaque materials force alpha to 1), so a
      // change needs a program switch; programs are cached, so this costs one lookup
      if (m.transparent !== tr) { m.transparent = tr; m.needsUpdate = true; }
    }
  }
  // Hit reaction: a short knockback along the hit (knock scales it: a ground slam throws harder;
  // mass resists it), plus the rig's hit clip when it has one or a procedural torso flinch when
  // it doesn't.
  react(hx, hz, knock = 1) {
    const k = 1.8 * knock / this.mass;
    this.knockX = hx * k; this.knockZ = hz * k;
    if (this.actions.hit && this.oneShot !== 'attack' && this.oneShot !== 'aim') {
      this.play('hit', 0.08, { once: true });
      this.oneShot = 'hit'; this.oneShotT = this.actions.hit.getClip().duration;
    } else if (this.torso) {
      this.flinchT = 0; this.flinchAxis.set(hz, 0, -hx);   // tips the torso along the hit
    }
  }
  // ---- movement ------------------------------------------------------------
  goTo(x, z, mode = 'walk') {
    this.path = findPath(this.pos.x, this.pos.z, x, z);
    this.pathI = 0; this.mode = mode;
    return this.path;
  }
  stop() { this.path.length = 0; this.pathI = 0; }
  faceTo(x, z) { const dx = x - this.pos.x, dz = z - this.pos.z; if (dx * dx + dz * dz > 1e-4) this.yawT = Math.atan2(dx, dz); }
  arrived() { return this.pathI >= this.path.length; }
  chest(out) { return out.set(this.pos.x, this.pos.y + this.height * 0.62, this.pos.z); }
  handPos(out) {
    if (this.muzzle) return this.muzzle.getWorldPosition(out);
    if (this.hand) return this.hand.getWorldPosition(out);
    return out.set(this.pos.x + Math.sin(this.yaw) * 0.5, this.pos.y + this.height * 0.6, this.pos.z + Math.cos(this.yaw) * 0.5);
  }

  update(dt) {
    let want = 0, dx = 0, dz = 0;
    const p = this.pos;
    // steering input cancels a melee swing (the pending hit still lands); otherwise attacking
    // and aiming root the unit for the clip's length
    if (this.input && this.oneShot === 'attack') this.oneShot = null;
    const rooted = this.oneShot === 'attack' || this.oneShot === 'aim';
    if (this.alive && !rooted) {
      if (this.input) { dx = this.input.x; dz = this.input.z; want = this.mode === 'run' ? this.runSpeed : this.walkSpeed; }
      else if (this.pathI < this.path.length) {
        let wp = this.path[this.pathI];
        let ex = wp.x - p.x, ez = wp.z - p.z, d = Math.hypot(ex, ez);
        const last = this.pathI === this.path.length - 1;
        if (!last && d < 0.55) { this.pathI++; wp = this.path[this.pathI]; ex = wp.x - p.x; ez = wp.z - p.z; d = Math.hypot(ex, ez); }
        if (this.pathI === this.path.length - 1 && d < 0.12) { this.pathI = this.path.length; }
        else if (d > 1e-6) {
          dx = ex / d; dz = ez / d;
          want = this.mode === 'run' ? this.runSpeed : this.walkSpeed;
          if (this.pathI === this.path.length - 1) want = Math.min(want, 0.5 + d * 2.4);
        }
      }
    }
    // round rocks: a path may turn right back (11 steps = 165 deg); keyboard input only slides
    if (want > 0 && circleObstacles.length) { _steer.x = dx; _steer.z = dz; steerRound(this, _steer, this.input ? 5 : 11, dt); dx = _steer.x; dz = _steer.z; }
    this.speed = damp(this.speed, want, want > this.speed ? 7 : 11, dt);
    if (want > 0) { this.dirX = dx; this.dirZ = dz; this.yawT = Math.atan2(dx, dz); }
    if (this.speed > 0.005) { p.x += this.dirX * this.speed * dt; p.z += this.dirZ * this.speed * dt; }
    if (this.knockX || this.knockZ) {   // knockback: ~0.15 m, gone in a quarter second
      p.x += this.knockX * dt; p.z += this.knockZ * dt;
      const k = Math.exp(-12 * dt); this.knockX *= k; this.knockZ *= k;
      if (Math.abs(this.knockX) + Math.abs(this.knockZ) < 0.02) this.knockX = this.knockZ = 0;
    }
    clampToWorld(p);
    // moving: quick damped turn; standing: turn in place at a readable rate (with a foot shuffle below)
    if (this.speed < 0.15 && !rooted) this.yaw = approachAngle(this.yaw, this.yawT, 6.5 * dt);
    else this.yaw = dampAngle(this.yaw, this.yawT, 11, dt);
    this.root.rotation.y = this.yaw;
    p.y = damp(p.y, standY(p.x, p.z), 20, dt);

    if (this.cd > 0) this.cd -= dt;
    // hitstop all but freezes the pose for a beat; the strike's hit and the rooted time run on
    // the same slowed clock, so a struck raider's swing still lands when its weapon comes down
    const adt = this.hitstop > 0 ? dt * 0.05 : dt;
    if (this.hitstop > 0) this.hitstop -= dt;   // one set by this frame's hit starts next frame
    if (this.pendingHit) {
      this.pendingHit.t -= adt;
      if (this.pendingHit.t <= 0) {
        const h = this.pendingHit;
        // a multi-blow strike queues its next blow (carrying this frame's overshoot) before this one resolves
        this.pendingHit = h.next && h.next.length ? { ...h, t: h.t + h.next[0], next: h.next.slice(1) } : null;
        if (this.alive) resolveHit(this, h);
      }
    }

    // locomotion / one-shot animation selection
    if (this.alive) {
      if (this.oneShot) { this.oneShotT -= adt; if (this.oneShotT <= 0) this.oneShot = null; }
      if (this.oneShot === 'emote' && this.speed > 0.3) this.oneShot = null;
      if (!this.oneShot) {
        if (this.speed > 0.15) {
          const run = this.mode === 'run' && this.speed > this.walkSpeed * 1.15;
          this.play(run ? 'run' : 'walk', 0.22);
          if (this.cur) this.cur.setEffectiveTimeScale(clamp(this.speed / (run ? this.refRun : this.refWalk), 0.55, 2.0));
        } else if (this.actions.walk && Math.abs(wrapPi(this.yawT - this.yaw)) > 0.22) {
          this.play('turn', 0.15, { action: this.actions.walk });   // turn-in-place shuffle
          if (this.cur) this.cur.setEffectiveTimeScale(0.95);
        } else this.play('idle', 0.28);
      }
    }
    // hit flash: a short warm glow on the body material only (armour, cloth and accents keep
    // their colours), so the unit keeps its silhouette instead of strobing pale; on a textured
    // Meshy rig the glow follows the texture (see applyLook)
    if (this.flash > 0) {
      this.flash = Math.max(0, this.flash - dt);
      const f = this.flash / HIT_FLASH;
      for (const m of this.flashMats) {
        if (f > 0) { m.emissive.copy(m.userData.baseEmissive).multiplyScalar(m.userData.baseEI).lerp(m.userData.texFlash ? HIT_GLOW_TEX : HIT_GLOW, f); m.emissiveIntensity = 1; }
        else { m.emissive.copy(m.userData.baseEmissive); m.emissiveIntensity = m.userData.baseEI; }
      }
    }
    // undo last frame's procedural flinch before the mixer writes this frame's pose
    if (this.flinchOn) { this.torso.quaternion.premultiply(_q1.copy(this.flinchD).invert()); this.flinchOn = false; }
    this.mixer.update(adt);
    const a = this.cur;
    if (this.oneShot === 'aim' && a && a === this.actions.attack && a.timeScale !== 0 && a.time >= this.aimPeak) {
      a.time = this.aimPeak; a.setEffectiveTimeScale(0); this.mixer.update(0);   // hold the aim
    }
    // root motion (manifest rootMotion clips): the clip's travel since last frame moves the unit
    const rm = a && this.proto.rootMotion.size ? this.proto.rootMotion.get(a.getClip()) : null;
    if (rm) {
      const t = a.time;
      if (t > this.rmT) {
        sampleRootMotion(rm, this.rmT, _rm0); sampleRootMotion(rm, t, _rm1);
        const lx = (_rm1.x - _rm0.x) * this.scale, lz = (_rm1.z - _rm0.z) * this.scale;
        const th = this.yaw + this.model.rotation.y, c = Math.cos(th), sn = Math.sin(th);
        p.x += lx * c + lz * sn; p.z += -lx * sn + lz * c;
        // the living are kept out of walls by separateUnits; a body thrown back stops at them here
        if (!this.alive) { collideWithObstacles(p, this.radius * 0.5); if (tank) tank.pushOut(p, this.radius * 0.5); clampToWorld(p); }
      }
      this.rmT = t;
    }
    // the assault trooper's hammer is in his hand only while he swings it; his rifle the rest of the time
    if (this.sidearm) {
      const melee = this.alive && this.oneShot === 'attack' && a === this.actions.melee;
      this.sidearm.visible = melee;
      if (this.rifle) this.rifle.visible = !melee;
    }
    if (this.flinchT >= 0) this.applyFlinch(dt);
    if (this.tipT >= 0) { this.tipT += dt; this.model.rotation.x = -Math.PI / 2 * smoothstep(0, 0.55, this.tipT); }
    this.plantFeet();
    if (this.cloth.length && this.root.visible) this.updateCloth(dt);
  }
  // Torso flinch: a world-space tilt along the hit (12 deg, 60 ms in, 240 ms back), applied on top
  // of the animated pose as D = P^-1 R P in the torso's parent frame.
  applyFlinch(dt) {
    this.flinchT += dt;
    const t = this.flinchT;
    if (t > 0.3) { this.flinchT = -1; return; }
    const k = t < 0.06 ? t / 0.06 : 1 - (t - 0.06) / 0.24;
    this.torso.parent.getWorldQuaternion(_q2);
    _q3.setFromAxisAngle(this.flinchAxis, 12 * DEG * k);
    this.flinchD.copy(_q2).invert().multiply(_q3).multiply(_q2);
    this.torso.quaternion.premultiply(this.flinchD);
    this.flinchOn = true;
  }
  // Cloth (raider cloak, commander cape): the hem trails back and lifts with speed and flutters;
  // vertices are displaced on the CPU from the rest shape and normals recomputed.
  updateCloth(dt) {
    this.clothT += dt;
    this.clothLean = damp(this.clothLean, this.alive ? clamp(this.speed / 4, 0, 1) : 0, 4, dt);
    const L = this.clothLean, w = this.clothT * (2.6 + 4 * L);
    for (const c of this.cloth) {
      const pa = c.mesh.geometry.attributes.position, a = pa.array, b = c.base;
      for (let i = 0; i < a.length; i += 3) {
        const x = b[i], y = b[i + 1], t = clamp(-y / c.h, 0, 1), u = x / c.w;
        const wave = Math.sin(w + t * 4.2 + u * 2.6 + c.phase);
        a[i] = x + t * 0.05 * c.w * wave * u;
        a[i + 1] = y + t * t * 0.22 * L * c.h;
        a[i + 2] = b[i + 2] - (t * t * (0.34 * L + 0.03) * c.h + t * (0.035 + 0.07 * L) * c.h * wave);
      }
      pa.needsUpdate = true;
      c.mesh.geometry.computeVertexNormals();
    }
  }
  // Keep the blended pose's lowest point on the surface (see bakeGroundCurves).
  plantFeet() {
    const g = this.proto.ground;
    if (!g || !g.size) return;
    let sw = 0, sy = 0;
    for (const a of this.allActions) {
      if (!a.enabled || !a.isScheduled()) continue;
      const w = a.getEffectiveWeight();
      if (w <= 1e-3) continue;
      const clip = a.getClip(), c = g.get(clip);
      if (!c) continue;
      const u = clamp(a.time / clip.duration, 0, 1) * (c.ys.length - 1);
      const i = Math.min(Math.floor(u), c.ys.length - 2), f = u - i;
      const y = c.ys[i] + (c.ys[i + 1] - c.ys[i]) * f;
      sy += w * (y - c.bounce * (y - c.min)); sw += w;
    }
    if (sw > 1e-3) this.model.position.y = -(sy / sw) * this.scale;
  }
}
const HIT_GLOW = new THREE.Color(1, 0.45, 0.3).multiplyScalar(0.35);   // peak emissive added by a hit
const HIT_GLOW_TEX = new THREE.Color(1, 0.45, 0.3).multiplyScalar(2);   // the same, times the colour texture
const HIT_FLASH = 0.09;   // seconds

// Accessories (attached to bones so they follow the animation).
function attachToBone(unit, bone, obj) {
  if (!bone) { unit.root.add(obj); return; }
  unit.root.add(obj);
  unit.root.updateMatrixWorld(true);
  bone.attach(obj);
}
function dressUnit(u) {
  const m = u.model, H = u.height;
  const torso = u.torso;
  // A modelled character (accessories: false) already wears its armour, lamp and pack: it gets
  // no stand-in pads, spikes, cloaks or lamps, only the gameplay parts (hero ring, gunner rifle).
  const bare = u.proto.def.accessories === false;
  const head = findBone(m, [/^head$/i, /head$/i]);
  const shL = findBone(m, [/^shoulderl$/i, /leftshoulder/i, /shoulder.?l$/i, /upperarm.?l$/i]);
  const shR = findBone(m, [/^shoulderr$/i, /rightshoulder/i, /shoulder.?r$/i, /upperarm.?r$/i]);
  u.model.updateMatrixWorld(true);
  const hp = head ? head.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3(0, H * 0.8, 0);
  const tp = torso ? torso.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3(0, H * 0.55, 0);
  const own = (mat) => { const c = mat.clone(); u.mats.push(c); return c; };   // fades with the unit
  // Role colour on shoulder pads (the body itself is dark armour).
  const pad = new THREE.BoxGeometry(0.18 * H, 0.06 * H, 0.17 * H);
  for (const [bone, side] of bare ? [] : [[shL, 1], [shR, -1]]) {
    const bp = bone ? bone.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3(side * 0.3 * H, H * 0.62, 0);
    const p = new THREE.Mesh(pad, u.accentMat);
    p.position.set(bp.x + side * 0.03 * H, bp.y + 0.075 * H, bp.z); p.rotation.z = -side * 0.32; p.castShadow = true;
    attachToBone(u, bone, p);
  }
  if (u.kind === 'raider' && !bare) {
    // Bone-coloured spikes, long enough to break the silhouette against the dark body.
    const spikeMat = new THREE.MeshStandardMaterial({ name: 'raider_spike', color: 0x9a8f80, metalness: 0.3, roughness: 0.5, transparent: true });
    u.mats.push(spikeMat);
    const cone = new THREE.ConeGeometry(0.06 * H, 0.48 * H, 6).translate(0, 0.08 * H, 0);
    for (const [bone, side] of [[shL, 1], [shR, -1]]) {
      const bp = bone ? bone.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3(side * 0.3 * H, H * 0.62, 0);
      for (let i = 0; i < 3; i++) {
        const s = new THREE.Mesh(cone, spikeMat);
        s.position.set(bp.x + side * (0.06 + i * 0.05) * H, bp.y + 0.1 * H - i * 0.02 * H, bp.z + (i - 1) * 0.07 * H);
        s.rotation.set((i - 1) * 0.35, 0, -side * (0.5 + i * 0.12));
        s.castShadow = true;
        attachToBone(u, bone, s);
      }
    }
    for (let i = 0; i < 4; i++) {
      const s = new THREE.Mesh(cone, spikeMat);
      s.position.set(0, hp.y + 0.2 * H, hp.z - 0.02 * H - i * 0.07 * H);
      s.rotation.set(-0.35 - i * 0.3, 0, 0); s.scale.setScalar(0.8 - i * 0.1);
      attachToBone(u, head, s);
    }
    // Torn red cloak on a 6 x 8 grid so it can sway (Unit.updateCloth).
    const cw = 0.62 * H, ch = 0.62 * H;
    const cloakGeo = new THREE.PlaneGeometry(cw, ch, 6, 8);
    cloakGeo.translate(0, -ch / 2, 0);
    const pa = cloakGeo.attributes.position;
    for (let i = 0; i < pa.count; i++) { const x = pa.getX(i), y = pa.getY(i); pa.setZ(i, -0.1 * H * (x / (cw / 2)) ** 2 - 0.08 * H * (-y / ch)); }
    cloakGeo.computeVertexNormals();
    const cm = own(MAT.cloak); cm.transparent = true;
    const cloak = new THREE.Mesh(cloakGeo, cm);
    cloak.position.set(0, tp.y + 0.15 * H, tp.z - 0.17 * H);
    cloak.castShadow = true; cloak.frustumCulled = false;
    attachToBone(u, torso, cloak);
    u.cloth.push({ mesh: cloak, base: pa.array.slice(), w: cw, h: ch, phase: u.clothT });
  } else if (u.kind === 'hero') {
    if (!bare) {
      const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.035 * H, 10, 8), own(MAT.EMI_amber));
      lamp.position.set(0.12 * H, hp.y + 0.12 * H, hp.z + 0.17 * H);
      attachToBone(u, head, lamp);
      // A slim rusted pack (the old one hid her torso from the follow camera) with a wide strip light.
      const pack = new THREE.Mesh(new THREE.BoxGeometry(0.22 * H, 0.2 * H, 0.1 * H), own(MAT.steel_rust));
      pack.position.set(0, tp.y + 0.06 * H, tp.z - 0.17 * H); pack.castShadow = true;
      attachToBone(u, torso, pack);
      const stripMat = own(MAT.EMI_amber); stripMat.emissiveIntensity = 1.2;
      const strip = new THREE.Mesh(new THREE.BoxGeometry(0.2 * H, 0.05 * H, 0.01 * H), stripMat);
      strip.position.set(0, tp.y + 0.1 * H, tp.z - 0.225 * H);
      attachToBone(u, torso, strip);
    }
    // Faint amber ground ring that marks Vara in a scrum (distinct from the red target ring).
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.5, 0.64, 40).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xffa040, transparent: true, opacity: 0.25, blending: THREE.AdditiveBlending, depthWrite: false, fog: false }));
    ring.position.y = 0.03; ring.renderOrder = 1; ring.name = 'hero_ring';
    u.root.add(ring); u.ring = ring;
  } else if (u.role === 'commander' && !bare) {
    const cw = 0.55 * H, ch = 0.66 * H;
    const g = new THREE.PlaneGeometry(cw, ch, 5, 7);
    g.translate(0, -ch / 2, 0);
    const pa = g.attributes.position;
    for (let i = 0; i < pa.count; i++) { const x = pa.getX(i), y = pa.getY(i); pa.setZ(i, -0.08 * H * (x / (cw / 2)) ** 2 - 0.06 * H * (-y / ch)); }
    g.computeVertexNormals();
    const cape = new THREE.Mesh(g, own(MAT.cape_cmd));
    cape.position.set(0, tp.y + 0.15 * H, tp.z - 0.17 * H); cape.castShadow = true; cape.frustumCulled = false;
    attachToBone(u, torso, cape);
    u.cloth.push({ mesh: cape, base: pa.array.slice(), w: cw, h: ch, phase: u.clothT + 1.1 });
  } else if (u.role === 'medic' && !bare) {
    const cross = new THREE.Group();
    const cm = MAT.EMI_green;
    const a = new THREE.Mesh(new THREE.BoxGeometry(0.1 * H, 0.03 * H, 0.012 * H), cm);
    const b = new THREE.Mesh(new THREE.BoxGeometry(0.03 * H, 0.1 * H, 0.012 * H), cm);
    cross.add(a, b);
    cross.position.set(0.0, tp.y + 0.1 * H, tp.z + 0.2 * H);
    attachToBone(u, torso, cross);
  } else if (u.role === 'engineer' && !bare) {
    const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.08 * H, 0.04 * H, 0.04 * H), MAT.EMI_amber);
    lamp.position.set(-0.13 * H, hp.y + 0.1 * H, hp.z + 0.16 * H);
    attachToBone(u, head, lamp);
  }
  // weapons (manifest weapon / sidearm); a defender on the stand-in rig still gets his rifle
  const def = u.proto.def;
  if (def.weapon === 'rifle' || (!def.weapon && CFG.defense[u.role])) attachRifle(u, def.rifleLength);
  if (def.weapon === 'maul') u.weapon = attachMaul(u);
  if (def.sidearm === 'hammer' && u.actions.melee) {
    const h = attachMaul(u, 'hammer');
    if (h) { h.visible = false; u.sidearm = h; }
  }
}

// A raider's maul (manifest weapon: "maul"), so the overhead smash reaches a target: gripped
// in the right fist with the haft out of the thumb side, as a hammer is held. The grip is
// fitted in the rig's bind pose, a T-pose with the palms down, where that axis points straight
// ahead; from there it follows the hand through every clip. Its materials are the unit's own,
// so it fades with the body.
function bindWorld(model, bone) {   // a bone's bind-pose (T-pose) world matrix, in the model's current placement
  let out = null;
  model.traverse((o) => {
    if (out || !o.isSkinnedMesh) return;
    const j = o.skeleton.bones.indexOf(bone);
    if (j < 0) return;
    out = new THREE.Matrix4().copy(o.bindMatrix).invert().premultiply(o.matrixWorld)
      .multiply(new THREE.Matrix4().copy(o.skeleton.boneInverses[j]).invert());
  });
  return out;
}
function attachMaul(u, name = 'maul') {
  const hand = u.hand, m = u.model;
  if (!hand) return null;
  const H = u.height;
  u.root.updateMatrixWorld(true);
  const hb = bindWorld(m, hand);
  if (!hb) return null;
  const tip = findBone(m, [/righthandmiddle\d$/i, /right.*middle/i]);
  const tb = tip && bindWorld(m, tip);
  const hp = new THREE.Vector3().setFromMatrixPosition(hb);
  const along = tb ? new THREE.Vector3().setFromMatrixPosition(tb).sub(hp) : new THREE.Vector3(-0.09 * H, 0, 0);
  const grip = hp.clone().addScaledVector(along, 0.45);   // the middle of the fist
  grip.y -= 0.015 * H;                                       // the palm side
  const own = new Map();
  const k = new Kit((n) => {
    let c = own.get(n);
    if (!c) { c = MAT[n].clone(); c.transparent = u.kind === 'raider'; u.mats.push(c); own.set(n, c); }
    return c;
  });
  k.cyl('steel_dark', 0.016 * H, 0.5 * H, 0, 0, 0.16 * H, { rx: Math.PI / 2, seg: 8 });          // haft
  k.box('steel_rust', 0.085 * H, 0.17 * H, 0.1 * H, 0, 0, 0.4 * H);                                 // head
  k.box('hazard_yellow', 0.09 * H, 0.025 * H, 0.105 * H, 0, 0.045 * H, 0.4 * H);                   // bands
  k.box('hazard_yellow', 0.09 * H, 0.025 * H, 0.105 * H, 0, -0.045 * H, 0.4 * H);
  k.box('steel_dark', 0.035 * H, 0.035 * H, 0.06 * H, 0, 0, -0.1 * H);                              // pommel
  const maul = new THREE.Group(); maul.name = name;
  k.build(maul);
  maul.traverse((o) => { if (o.isMesh) o.castShadow = true; });
  // haft along +Z (the unit's forward) through the fist, expressed in the hand's bind frame
  new THREE.Matrix4().copy(hb).invert().multiply(new THREE.Matrix4().makeTranslation(grip.x, grip.y, grip.z))
    .decompose(maul.position, maul.quaternion, maul.scale);
  hand.add(maul);
  return maul;
}

// A rifle (manifest weapon: "rifle"): fitted to the hand while the rig is posed at the attack
// clip's aim frame, pointing at the target, so whenever the unit holds that pose (Unit.aimShot) it
// aims true: straight ahead, or aimYawDeg to the left for a clip that turns the body (the sniper's
// side shot). length: overall length as a fraction of the unit's height (manifest rifleLength;
// 0.62 by default); a long rifle (the sniper's) gets a scope. Bolts leave from its muzzle.
function attachRifle(u, length) {
  const a = u.actions.attack, peak = u.proto.attackPeak;
  if (!u.hand || !a || !(peak > 0)) return;
  const H = u.height;
  u.mixer.stopAllAction();
  a.reset(); a.setLoop(THREE.LoopOnce, 1); a.setEffectiveTimeScale(1); a.setEffectiveWeight(1); a.play();
  a.time = peak;
  u.mixer.update(0);
  u.root.updateMatrixWorld(true);
  const hp = u.hand.getWorldPosition(new THREE.Vector3());
  const k = new Kit((n) => MAT[n]);
  const L = (length > 0 ? length : 0.62) * H;
  k.box('steel_dark', 0.06 * H, 0.08 * H, L * 0.62, 0, 0, L * 0.12);                 // receiver
  k.box('steel_rust', 0.05 * H, 0.07 * H, L * 0.22, 0, -0.01 * H, -L * 0.24);      // stock
  k.box('steel_dark', 0.035 * H, 0.1 * H, 0.05 * H, 0, -0.07 * H, L * 0.02);        // grip / magazine
  k.cyl('steel_dark', 0.016 * H, L * 0.4, 0, 0.012 * H, L * 0.6, { rx: Math.PI / 2, seg: 8 });   // barrel
  k.box('EMI_amber', 0.012 * H, 0.012 * H, L * 0.2, 0.032 * H, 0.02 * H, L * 0.1);  // sight strip
  if (L > 0.75 * H) {   // marksman's rifle: a scope over the receiver, a cyan lens at its rear
    k.cyl('steel_dark', 0.022 * H, L * 0.26, 0, 0.068 * H, L * 0.14, { rx: Math.PI / 2, seg: 10 });
    k.cyl('EMI_cyan', 0.017 * H, 0.008 * H, 0, 0.068 * H, L * 0.008, { rx: Math.PI / 2, seg: 10 });
    k.box('steel_dark', 0.02 * H, 0.04 * H, 0.03 * H, 0, 0.044 * H, L * 0.14);
  }
  const rifle = new THREE.Group(); rifle.name = 'rifle';
  k.build(rifle);
  rifle.position.set(hp.x, hp.y + 0.01 * H, hp.z);
  rifle.rotation.y = u.aimYaw;   // dressUnit runs with the unit unturned, so this is its own frame
  const muzzle = new THREE.Object3D(); muzzle.name = 'rifle_muzzle'; muzzle.position.set(0, 0.012 * H, L * 0.81);
  rifle.add(muzzle);
  attachToBone(u, u.hand, rifle);
  u.muzzle = muzzle; u.rifle = rifle;
  a.stop();
  u.cur = null;
  u.play('idle', 0);
  u.mixer.update(0);
}

// =============================================================================
// 10. EFFECTS (tracer bolts, flashes, sparks, ground rings)
// =============================================================================
// Tracer styles, sized to read at 15-25 m (the old 7 cm bolts were 1-2 px wide), each with a glow
// sprite at its head: size (m), core and glow colours, glow position and size, speed (m/s), the
// muzzle flash [colour, start size, end size, seconds], the muzzle light, and impact (flash scale).
const BOLT = {
  turret: { size: [0.2, 0.2, 2.4], color: 0xffb35a, glow: 0xffa040, glowZ: 1.15, glowS: 1.2, speed: 72, flash: [0xffb050, 0.9, 2.4, 0.15], light: 26, impact: 1 },
  gunner: { size: [0.09, 0.09, 1.5], color: 0xfff0a8, glow: 0xfff0b0, glowZ: 0.7, glowS: 0.55, speed: 60, flash: [0xfff0b0, 0.45, 0.8, 0.08], light: 8, impact: 1 },
  // the sniper's round: a thin, fast, white-hot streak with a cold cyan glow
  sniper: { size: [0.05, 0.05, 3.2], color: 0xeefcff, glow: 0xa8ecff, glowZ: 1.55, glowS: 0.6, speed: 130, flash: [0xe0f8ff, 0.5, 1.6, 0.1], light: 12, impact: 1.1 },
  // the tank's shell: short, fat and slow, with a big flash at both ends
  tank: { size: [0.3, 0.3, 2.0], color: 0xff9a48, glow: 0xff7a30, glowZ: 0.95, glowS: 1.6, speed: 62, flash: [0xffa050, 1.3, 3.4, 0.18], light: 34, impact: 2 },
};
const fx = { bolts: [], flashes: [], sparks: [], smoke: [], pings: [], shocks: [], pingT: -1, moveRing: null, targetRing: null, bldFrame: null, moveRingT: 0, flashLightT: 0 };
const frng = mulberry32(555);   // cosmetic randomness (smoke, steam), kept off the gameplay stream

function makeFx() {
  const glow = (color) => new THREE.SpriteMaterial({ map: TEX.glow, color, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
  for (const s of Object.values(BOLT)) {
    s.geo = new THREE.BoxGeometry(...s.size);
    s.mat = new THREE.MeshBasicMaterial({ color: s.color, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    s.glowMat = glow(s.glow);
  }
  for (let i = 0; i < 40; i++) {
    const mesh = new THREE.Mesh(BOLT.turret.geo, BOLT.turret.mat);
    mesh.visible = false; mesh.frustumCulled = false; mesh.name = 'bolt';
    const head = new THREE.Sprite(BOLT.turret.glowMat);
    head.position.z = 1.15; head.scale.setScalar(1.2); head.renderOrder = 3;
    mesh.add(head);
    scene.add(mesh);
    fx.bolts.push({ mesh, glow: head, active: false, pos: new THREE.Vector3(), from: new THREE.Vector3(), aim: new THREE.Vector3(), target: null, dmg: 0, speed: 70, life: 0, src: null, style: BOLT.turret, splash: 0 });
  }
  for (let i = 0; i < 64; i++) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: TEX.smoke, color: 0x888888, transparent: true, depthWrite: false, opacity: 0 }));
    s.visible = false; s.renderOrder = 2; s.name = 'smoke'; scene.add(s);
    fx.smoke.push({ s, active: false, t: 0, dur: 1, s0: 1, s1: 2, op: 0.5, vel: new THREE.Vector3() });
  }
  for (let i = 0; i < 28; i++) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: TEX.glow, color: 0xffb060, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
    s.visible = false; s.renderOrder = 3; scene.add(s);
    fx.flashes.push({ s, active: false, t: 0, dur: 0.2, s0: 0.5, s1: 1.5, op: 1 });
  }
  for (let i = 0; i < 70; i++) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: TEX.glow, color: 0xffc070, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
    s.visible = false; s.scale.setScalar(0.12); s.renderOrder = 3; scene.add(s);
    fx.sparks.push({ s, active: false, t: 0, dur: 0.4, vel: new THREE.Vector3() });
  }
  const ringMat = (color, op) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity: op, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, side: THREE.DoubleSide });
  fx.moveRing = new THREE.Group();
  const r1 = new THREE.Mesh(new THREE.RingGeometry(0.42, 0.56, 40), ringMat(0xffb050, 0.9));
  const r2 = new THREE.Mesh(new THREE.RingGeometry(0.08, 0.16, 20), ringMat(0xffd090, 0.9));
  r1.rotation.x = r2.rotation.x = -Math.PI / 2;
  fx.moveRing.add(r1, r2); fx.moveRing.visible = false; fx.moveRing.renderOrder = 4; scene.add(fx.moveRing);
  fx.targetRing = new THREE.Group();
  const t1 = new THREE.Mesh(new THREE.RingGeometry(0.78, 0.94, 48), ringMat(0xff3a22, 0.95));
  t1.rotation.x = -Math.PI / 2; fx.targetRing.add(t1);
  for (let i = 0; i < 4; i++) {
    const tick = new THREE.Mesh(new THREE.PlaneGeometry(0.12, 0.32), ringMat(0xff5a3a, 0.95));
    tick.rotation.x = -Math.PI / 2; tick.rotation.z = (i * Math.PI) / 2;
    tick.position.set(Math.sin((i * Math.PI) / 2) * 1.1, 0, Math.cos((i * Math.PI) / 2) * 1.1);
    fx.targetRing.add(tick);
  }
  fx.targetRing.visible = false; scene.add(fx.targetRing);
  const sq = new THREE.Shape(); sq.moveTo(-4.45, -4.45); sq.lineTo(4.45, -4.45); sq.lineTo(4.45, 4.45); sq.lineTo(-4.45, 4.45); sq.closePath();
  const hole = new THREE.Path(); hole.moveTo(-4.15, -4.15); hole.lineTo(-4.15, 4.15); hole.lineTo(4.15, 4.15); hole.lineTo(4.15, -4.15); hole.closePath();
  sq.holes.push(hole);
  fx.bldFrame = new THREE.Mesh(new THREE.ShapeGeometry(sq), ringMat(0xffa94d, 0.8));
  fx.bldFrame.rotation.x = -Math.PI / 2; fx.bldFrame.visible = false; scene.add(fx.bldFrame);
  // Raid spawn ping: three red rings expanding over the spawn point.
  const pingGeo = new THREE.RingGeometry(0.88, 1, 56).rotateX(-Math.PI / 2);
  for (let i = 0; i < 3; i++) {
    const m = new THREE.Mesh(pingGeo, ringMat(0xff3a22, 0));
    m.visible = false; m.renderOrder = 4; m.name = 'raid_ping'; scene.add(m); fx.pings.push(m);
  }
  // Shock rings: the Conqueror's ground slam, racing out over the deck to the edge of its reach.
  const shockGeo = new THREE.RingGeometry(0.8, 1, 56).rotateX(-Math.PI / 2);
  for (let i = 0; i < 4; i++) {
    const m = new THREE.Mesh(shockGeo, ringMat(0xff6a30, 0));
    m.visible = false; m.renderOrder = 4; m.name = 'shock_ring'; scene.add(m);
    fx.shocks.push({ m, active: false, t: 0, dur: 0.5, r: 2.6 });
  }
}
function spawnShock(x, z, r, dur = 0.5) {
  const s = fx.shocks.find((o) => !o.active) || fx.shocks[0];
  s.active = true; s.t = 0; s.dur = dur; s.r = r;
  s.m.position.set(x, standY(x, z) + 0.08, z); s.m.scale.setScalar(0.3); s.m.visible = true;
}

function spawnSmoke(pos, n, color, s0, s1, dur, rise, spread = 0.7, opacity = 0.5) {
  for (let i = 0; i < n; i++) {
    const p = fx.smoke.find((o) => !o.active);
    if (!p) return;
    p.active = true; p.t = 0; p.dur = dur * (0.8 + frng() * 0.4); p.s0 = s0; p.s1 = s1 * (0.8 + frng() * 0.4); p.op = opacity;
    p.vel.set((frng() - 0.5) * spread, rise * (0.7 + frng() * 0.6), (frng() - 0.5) * spread);
    p.s.position.set(pos.x + (frng() - 0.5) * 0.3, pos.y, pos.z + (frng() - 0.5) * 0.3);
    p.s.material.color.set(color); p.s.material.rotation = frng() * TAU; p.s.material.opacity = 0;
    p.s.scale.setScalar(s0); p.s.visible = true;
  }
}
function raidPing(x, z) { fx.pingT = 0; for (const m of fx.pings) m.position.set(x, standY(x, z) + 0.06, z); }

function spawnFlash(pos, color, s0, s1, dur, op = 1) {
  const f = fx.flashes.find((o) => !o.active) || fx.flashes[0];
  f.active = true; f.t = 0; f.dur = dur; f.s0 = s0; f.s1 = s1; f.op = op;
  f.s.material.color.set(color); f.s.position.copy(pos); f.s.visible = true; f.s.scale.setScalar(s0);
}
function spawnSparks(pos, n, color, speed = 4) {
  for (let i = 0; i < n; i++) {
    const p = fx.sparks.find((o) => !o.active);
    if (!p) return;
    p.active = true; p.t = 0; p.dur = rand(0.25, 0.5);
    p.vel.set(rand(-1, 1), rand(0.3, 1.4), rand(-1, 1)).normalize().multiplyScalar(speed * rand(0.5, 1.2));
    p.s.position.copy(pos); p.s.material.color.set(color); p.s.visible = true; p.s.scale.setScalar(rand(0.08, 0.16));
  }
}
function pulseLight(pos, color, intensity) {
  flashLight.position.copy(pos); flashLight.color.set(color);
  flashLight.intensity = Math.max(flashLight.intensity, intensity);
}
// style: a BOLT key (the turret's, the squad's rifles, the sniper's, the tank's). splash: metres
// round the impact in which other raiders take half the damage (the tank's shell).
function fireBolt(from, target, dmg, style = 'gunner', splash = 0) {
  const b = fx.bolts.find((o) => !o.active);
  if (!b) return;
  const S = BOLT[style] || BOLT.gunner;
  b.active = true; b.pos.copy(from); b.from.copy(from); b.target = target; b.dmg = dmg; b.src = style; b.style = S; b.splash = splash; b.life = 1.6;
  b.speed = S.speed;
  target.chest(b.aim);
  b.mesh.geometry = S.geo; b.mesh.material = S.mat; b.glow.material = S.glowMat;
  b.glow.position.z = S.glowZ; b.glow.scale.setScalar(S.glowS);
  b.mesh.visible = true; b.mesh.position.copy(from);
  _v1.subVectors(b.aim, from);
  if (_v1.lengthSq() > 1e-8) b.mesh.quaternion.setFromUnitVectors(ZAXIS, _v1.normalize());
  // turret: a 2.4 m muzzle flash held for 0.15 s (the old 0.08 s flash was gone in two frames)
  spawnFlash(b.from, S.flash[0], S.flash[1], S.flash[2], S.flash[3]);   // not `from`: it may be _v1, reused above
  pulseLight(b.from, 0xffa040, S.light);
}
function updateFx(dt) {
  for (const b of fx.bolts) {
    if (!b.active) continue;
    if (b.target && b.target.alive && b.target.active) b.target.chest(b.aim);
    _v1.subVectors(b.aim, b.pos);
    const d = _v1.length(), step = b.speed * dt;
    b.life -= dt;
    if (d <= step || b.life <= 0) {
      if (d <= step) {
        const im = b.style.impact;
        spawnFlash(b.aim, 0xffa050, 0.4 * im, 1.7 * im, 0.22);
        spawnSparks(b.aim, Math.round(4 * im), 0xffc070, 4.5);
        // the impact light sits 0.8 m back along the bolt so it warms the target's front
        // instead of blowing its dome out to white at point-blank range
        _v2.subVectors(b.from, b.aim).setY(0).normalize();
        pulseLight(_v2.multiplyScalar(0.8).add(b.aim), 0xff9a40, 6 * im);
        if (b.target && b.target.alive) damageUnit(b.target, b.dmg, b.src, b.from.x, b.from.z);
        if (b.splash > 0) {
          spawnSmoke(b.aim, 3, 0x4a423c, 0.5, 2.2, 1.1, 0.6, 1.4, 0.45);
          for (const r of raiders) {
            if (r === b.target || !r.active || !r.alive) continue;
            if (Math.hypot(r.pos.x - b.aim.x, r.pos.z - b.aim.z) - r.radius <= b.splash) damageUnit(r, b.dmg * 0.5, b.src, b.aim.x, b.aim.z);
          }
        }
      }
      b.active = false; b.mesh.visible = false; b.target = null;
      continue;
    }
    _v1.multiplyScalar(1 / d);
    b.pos.addScaledVector(_v1, step);
    b.mesh.position.copy(b.pos);
    b.mesh.quaternion.setFromUnitVectors(ZAXIS, _v1);
  }
  for (const f of fx.flashes) {
    if (!f.active) continue;
    f.t += dt;
    const k = f.t / f.dur;
    if (k >= 1) { f.active = false; f.s.visible = false; continue; }
    f.s.scale.setScalar(lerp(f.s0, f.s1, Math.sqrt(k)));
    f.s.material.opacity = f.op * (1 - k);
  }
  for (const p of fx.sparks) {
    if (!p.active) continue;
    p.t += dt;
    if (p.t >= p.dur) { p.active = false; p.s.visible = false; continue; }
    p.vel.y -= 9.8 * dt;
    p.s.position.addScaledVector(p.vel, dt);
    p.s.material.opacity = 1 - p.t / p.dur;
  }
  // steam from the reactor stack and habitat chimney, then every smoke puff
  for (const v of steamVents) {
    v.acc = (v.acc || 0) + v.rate * dt;
    while (v.acc >= 1) { v.acc -= 1; spawnSmoke(v, 1, 0xb9b3ab, v.size * 0.5, v.size * 2.3, 3.2, 0.9, 0.35, 0.26); }
  }
  for (const p of fx.smoke) {
    if (!p.active) continue;
    p.t += dt;
    const k = p.t / p.dur;
    if (k >= 1) { p.active = false; p.s.visible = false; continue; }
    p.vel.multiplyScalar(Math.exp(-0.5 * dt));
    p.s.position.addScaledVector(p.vel, dt); p.s.position.x += 0.35 * dt;   // light breeze
    p.s.scale.setScalar(lerp(p.s0, p.s1, Math.sqrt(k)));
    p.s.material.opacity = p.op * smoothstep(0, 0.12, k) * (1 - k);
  }
  if (fx.pingT >= 0) {
    fx.pingT += dt;
    const T = fx.pingT, end = T > 4;
    fx.pings.forEach((m, i) => {
      const lt = T - i * 0.45;
      m.visible = !end && lt >= 0;
      if (!m.visible) return;
      const f = (lt % 1.4) / 1.4;
      m.scale.setScalar(1 + 9 * f);
      m.material.opacity = 0.85 * (1 - f) * clamp((4 - T) / 0.8, 0, 1);
    });
    if (end) fx.pingT = -1;
  }
  for (const s of fx.shocks) {
    if (!s.active) continue;
    s.t += dt;
    const k = s.t / s.dur;
    if (k >= 1) { s.active = false; s.m.visible = false; continue; }
    s.m.scale.setScalar(0.3 + (s.r - 0.3) * Math.sqrt(k));
    s.m.material.opacity = 0.95 * (1 - k);
  }
  flashLight.intensity = Math.max(0, flashLight.intensity - dt * 160);
  if (fx.moveRing.visible) {
    fx.moveRingT += dt;
    const k = fx.moveRingT;
    const s = 1 + 0.18 * Math.sin(k * 8);
    fx.moveRing.scale.set(s, 1, s);
    fx.moveRing.children[0].material.opacity = 0.9 * clamp(1.5 - k * 0.35, 0.35, 1);
    if (hero && (hero.arrived() && hero.speed < 0.1)) fx.moveRing.visible = false;
  }
  if (fx.targetRing.visible && selectedRaider) {
    fx.targetRing.position.set(selectedRaider.pos.x, selectedRaider.pos.y + 0.03, selectedRaider.pos.z);
    fx.targetRing.scale.setScalar(Math.max(1, selectedRaider.radius / 0.44));   // round the Conqueror's wider stance
    fx.targetRing.rotation.y += dt * 1.4;
  }
  if (fx.bldFrame.visible) fx.bldFrame.material.opacity = 0.55 + 0.3 * Math.sin(simTime * 4);
}
function showMoveRing(x, z) {
  fx.moveRing.position.set(x, standY(x, z) + 0.02, z);
  fx.moveRing.visible = true; fx.moveRingT = 0;
}

// =============================================================================
// 11. HUD (DOM overlay: bar, frames, nameplates, floaters, alerts, card)
// =============================================================================
const $ = (id) => document.getElementById(id);
const ui = {};
const RES_KEYS = ['scrap', 'fuel', 'rations', 'crystals'];
const hudCache = new Map();
function setText(el, text) { if (hudCache.get(el) !== text) { hudCache.set(el, text); el.textContent = text; } }
function setStyle(el, prop, value) { const key = el.id + prop; if (hudCache.get(key) !== value) { hudCache.set(key, value); el.style[prop] = value; } }
const floaters = [];
let alertT = 0, floatSeq = 0;
let hudTop = 56, framesRect = null, hudRectsDirty = true;
const edgeArrows = [];

function uiInit() {
  for (const k of RES_KEYS) { ui[k] = $('r-' + k); ui['rate_' + k] = $('rr-' + k); ui['pill_' + k] = $('p-' + k); }
  Object.assign(ui, {
    cycle: $('clock-cycle'), raidClock: $('clock-raid'), plates: $('plates'), floaters: $('floaters'),
    alert: $('alert'), alertT: $('alert-t'), alertS: $('alert-s'),
    card: $('card'), cardName: $('card-name'), cardLvl: $('card-lvl'), cardFill: $('card-hpfill'), cardHp: $('card-hptxt'),
    cardDesc: $('card-desc'), cardStats: $('card-stats'), cardUp: $('card-up'),
    heroFill: $('f-hero-fill'), heroTxt: $('f-hero-txt'), heroTag: $('f-hero-tag'), heroName: $('f-hero-name'),
    tFrame: $('f-target'), tName: $('f-target-name'), tFill: $('f-target-fill'), tTxt: $('f-target-txt'), tTag: $('f-target-tag'),
    runMode: $('run-mode'), hint: $('hint'), hintToggle: $('hint-toggle'), raidBtn: $('raid-btn'),
    loading: $('loading'), loadingMsg: $('loading-msg'), loadingBar: $('loading-bar'),
    edge: $('edge-arrows'), chip: $('raid-chip'), chipT: $('raid-chip-t'), frames: $('frames'), heroFrame: $('f-hero'),
  });
  // Publish the top bar's bottom edge as --hud-top: the CSS keeps the unit frames, building card and
  // alert below it whatever the bar's height (it wraps on narrow windows). Nameplates avoid it too.
  const topbar = $('topbar');
  const syncHudTop = () => {
    hudTop = Math.ceil(topbar.getBoundingClientRect().bottom);
    document.documentElement.style.setProperty('--hud-top', hudTop + 'px');
    hudRectsDirty = true;
  };
  syncHudTop();
  if (window.ResizeObserver) new ResizeObserver(syncHudTop).observe(topbar);
  window.addEventListener('resize', syncHudTop);
  for (let i = 0; i < 12; i++) { const el = document.createElement('div'); el.className = 'ea'; ui.edge.appendChild(el); edgeArrows.push({ el, on: false, tf: '' }); }
  const touch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  if (touch) document.body.classList.add('touch');
  if (touch || window.innerWidth < 760) { ui.hint.classList.add('collapsed'); ui.hintToggle.setAttribute('aria-expanded', 'false'); }
  // A pointer click hands keyboard focus back to the canvas, so a later Space/Enter doesn't
  // re-fire the button (keyboard activation, e.detail === 0, keeps focus where it is).
  const refocus = (e) => { if (e.detail > 0) canvas.focus({ preventScroll: true }); };
  ui.hintToggle.addEventListener('click', (e) => {
    const c = ui.hint.classList.toggle('collapsed');
    ui.hintToggle.setAttribute('aria-expanded', String(!c));
    refocus(e);
  });
  ui.raidBtn.addEventListener('click', (e) => { if (ready) startRaid('button'); refocus(e); });
  $('card-close').addEventListener('click', (e) => { closeCard(); refocus(e); });
  ui.cardUp.addEventListener('click', (e) => { if (cardBuilding) upgradeBuilding(cardBuilding); refocus(e); });
  // Unit frames: the hero frame swings the camera behind Vara; the target frame re-engages.
  ui.heroFrame.addEventListener('click', () => { if (ready && hero) { cam.yawT = cam.yaw + wrapPi(hero.yaw + Math.PI - cam.yaw); cam.lastDrag = simTime; } });
  ui.tFrame.addEventListener('click', () => {
    if (!ready) return;
    if (selectedRaider && selectedRaider.alive) targetRaider(selectedRaider);
    else if (cardBuilding) openCard(cardBuilding);
  });
  for (let i = 0; i < 26; i++) {
    const el = document.createElement('div'); el.className = 'ft'; el.style.display = 'none';
    ui.floaters.appendChild(el);
    floaters.push({ el, active: false, t: 0, dur: 1.2, pos: new THREE.Vector3(), cls: '' });
  }
}
function setLoading(msg, frac) {
  if (!ui.loading) return;
  ui.loadingMsg.textContent = msg;
  ui.loadingBar.style.width = `${Math.round(frac * 100)}%`;
}

function makePlate(label, cls) {
  const el = document.createElement('div');
  el.className = 'np ' + cls;
  el.innerHTML = '<div class="nm"></div><div class="bar"><div class="fill"></div></div>';
  el.firstChild.textContent = label;
  el.style.display = 'none';
  ui.plates.appendChild(el);
  return { el, fill: el.querySelector('.fill'), shown: false, frac: -1, tf: '', op: '', cls: '' };
}
// Nameplates are projected first (queuePlate), then laid out together (layoutPlates).
const plateQ = [], placed = [];
function queuePlate(p, x, y, z, frac, extraCls, maxDist) {
  _v4.set(x, y, z);
  const dist = _v4.distanceTo(camera.position);
  _v4.project(camera);
  if (!(dist < maxDist && _v4.z < 1 && _v4.z > -1 && Math.abs(_v4.x) < 1.15 && Math.abs(_v4.y) < 1.15)) { hidePlate(p); return; }
  if (!p.shown) { p.shown = true; p.el.style.display = ''; }
  if (extraCls !== p.cls) {
    if (p.cls) p.cls.split(' ').forEach((c) => c && p.el.classList.remove(c));
    if (extraCls) extraCls.split(' ').forEach((c) => c && p.el.classList.add(c));
    p.cls = extraCls; p.w = 0;
  }
  if (!p.w) { p.w = p.el.offsetWidth; p.h = p.el.offsetHeight; }   // unscaled size, cached
  const f = Math.round(clamp(frac, 0, 1) * 200) / 200;
  if (f !== p.frac) { p.frac = f; p.fill.style.transform = `scaleX(${f})`; }
  p.sx = (_v4.x * 0.5 + 0.5) * viewW; p.sy = (-_v4.y * 0.5 + 0.5) * viewH;
  p.sc = clamp(1.25 - dist / 50, 0.85, 1.05);   // never below ~9 px text
  p.dist = dist; p.alpha = clamp(1.4 - dist / maxDist, 0.25, 1);
  plateQ.push(p);
}
// Screen-space declutter: nearest plates claim their spot first; a plate overlapping one already
// placed moves up above it. Plates that would end up under the top bar or the unit frames are hidden.
function layoutPlates() {
  plateQ.sort((a, b) => a.dist - b.dist);
  placed.length = 0;
  const top = hudTop + 2, fr = framesRect;
  for (const p of plateQ) {
    const w = p.w * p.sc, h = p.h * p.sc, x0 = p.sx - w / 2, x1 = p.sx + w / 2;
    let y1 = p.sy;
    for (let it = 0; it < 8; it++) {
      let moved = false;
      for (let i = 0; i < placed.length; i += 4) {
        if (x0 < placed[i + 1] && x1 > placed[i] && y1 - h < placed[i + 3] && y1 > placed[i + 2]) { y1 = placed[i + 2] - 1; moved = true; }
      }
      if (!moved) break;
    }
    const y0 = y1 - h;
    const blocked = y0 < top || (fr && fr.width > 0 && x0 < fr.right && x1 > fr.left && y0 < fr.bottom && y1 > fr.top);
    const op = blocked ? '0' : p.alpha.toFixed(2);
    if (op !== p.op) { p.op = op; p.el.style.opacity = op; }
    if (blocked) continue;
    placed.push(x0, x1, y0, y1);
    const tf = `translate3d(${p.sx.toFixed(1)}px,${y1.toFixed(1)}px,0) translate(-50%,-100%) scale(${p.sc.toFixed(2)})`;
    if (tf !== p.tf) { p.tf = tf; p.el.style.transform = tf; }
  }
  plateQ.length = 0;
}
// Red chevrons on the screen edge pointing at raiders that are off screen (or behind the camera).
function renderEdgeArrows() {
  let n = 0;
  if (raid.active) {
    const m = 24, top = hudTop + 16, cx = viewW / 2, cy = viewH / 2;
    for (const r of raiders) {
      if (n >= edgeArrows.length) break;
      if (!r.active || !r.alive) continue;
      r.chest(_v4).project(camera);
      const behind = _v4.z > 1;
      if (!behind && Math.abs(_v4.x) <= 1 && Math.abs(_v4.y) <= 1) continue;
      let px = _v4.x * cx, py = -_v4.y * cy;
      if (behind) { px = -px; py = -py; if (Math.abs(px) + Math.abs(py) < 1) py = 1; }
      const kx = Math.abs(px) > 1e-6 ? (cx - m) / Math.abs(px) : Infinity;
      const ky = py < 0 ? (cy - top) / -py : py > 0 ? (cy - m) / py : Infinity;
      const k = Math.min(kx, ky);
      if (!Number.isFinite(k)) continue;
      const a = edgeArrows[n++];
      const tf = `translate3d(${(cx + px * k).toFixed(0)}px,${(cy + py * k).toFixed(0)}px,0) translate(-9px,-7.5px) rotate(${(Math.atan2(py, px) + Math.PI / 2).toFixed(2)}rad)`;
      if (tf !== a.tf) { a.tf = tf; a.el.style.transform = tf; }
      if (!a.on) { a.on = true; a.el.style.display = 'block'; }
    }
  }
  for (let i = n; i < edgeArrows.length; i++) { const a = edgeArrows[i]; if (a.on) { a.on = false; a.el.style.display = 'none'; } }
}
function hidePlate(p) { if (p.shown) { p.shown = false; p.el.style.display = 'none'; } }

// above: a damage number anchored at a nameplate; it starts just above the plate with a
// deterministic sideways jitter and fans out as it rises, so hits don't stack on the bar.
function floatText(text, pos, cls = '', dur = 1.2, above = false) {
  const f = floaters.find((o) => !o.active) || floaters.reduce((a, b) => (a.t > b.t ? a : b));
  f.active = true; f.t = 0; f.dur = dur; f.pos.copy(pos);
  if (above) { const n = floatSeq++; f.ox = ((n * 13) % 41) - 20; f.oy = -30; f.fan = (n % 2 ? 1 : -1) * (10 + ((n * 7) % 12)); }
  else { f.ox = 0; f.oy = 0; f.fan = 0; }
  if (f.cls !== cls) { f.el.className = 'ft ' + cls; f.cls = cls; }
  f.el.textContent = text; f.el.style.display = '';
}
function showAlert(title, sub, kind = 'danger', dur = 3.6) {
  ui.alertT.textContent = title; ui.alertS.textContent = sub;
  ui.alert.classList.remove('danger', 'good', 'shrink');
  ui.alert.classList.add('show', kind);
  alertT = dur;
}
function bumpPill(key) {
  const el = ui['pill_' + key];
  if (!el) return;
  el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump');
}
const fmtTime = (s) => { s = Math.max(0, Math.ceil(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

function tickHud(dt) {
  if (alertT > 0) {
    alertT -= dt;
    // during a raid the banner shrinks away into the persistent raid chip
    if (alertT <= 0) { ui.alert.classList.remove('show'); if (raid.active) ui.alert.classList.add('shrink'); }
  }
  for (const f of floaters) { if (!f.active) continue; f.t += dt; if (f.t >= f.dur) { f.active = false; f.el.style.display = 'none'; } }
}

function renderHud() {
  for (const k of RES_KEYS) {
    setText(ui[k], String(Math.floor(res[k])));
    const r = rates[k];
    setText(ui['rate_' + k], r > 0 ? `+${r < 0.1 ? r.toFixed(2) : r.toFixed(1)}/s` : '');
  }
  const mins = 22 * 60 + simTime * 2;
  const cyc = 1 + Math.floor(mins / 1440), mm = Math.floor(mins % 1440);
  setText(ui.cycle, `CYCLE ${String(cyc).padStart(2, '0')} · ${String(Math.floor(mm / 60)).padStart(2, '0')}:${String(mm % 60).padStart(2, '0')}`);
  const alive = raidersAlive();
  if (raid.active) { setText(ui.raidClock, `RAID ACTIVE · ${alive} HOSTILE${alive === 1 ? '' : 'S'}`); ui.raidClock.classList.add('warn'); }
  else { setText(ui.raidClock, `NEXT RAID ${fmtTime(raid.timer)}`); ui.raidClock.classList.toggle('warn', raid.timer < 10); }
  setText(ui.runMode, runToggle ? 'ON' : 'OFF');
  const chipOn = raid.active && alertT <= 0;
  if (ui.chip.classList.contains('on') !== chipOn) ui.chip.classList.toggle('on', chipOn);
  if (chipOn) setText(ui.chipT, `Raid · ${alive} hostile${alive === 1 ? '' : 's'}`);
  const capped = alive >= CFG.raid.maxAlive;
  if (ui.raidBtn.disabled !== capped) { ui.raidBtn.disabled = capped; ui.raidBtn.title = capped ? `At most ${CFG.raid.maxAlive} raiders at once` : ''; }

  if (hero) {
    if (hero.ring) hero.ring.visible = hero.alive;
    setStyle(ui.heroFill, 'transform', `scaleX(${(hero.hp / hero.maxHp).toFixed(3)})`);
    setText(ui.heroTxt, `${Math.ceil(hero.hp)} / ${hero.maxHp}`);
    setText(ui.heroTag, !hero.alive ? 'down' : hero.engage ? 'attacking' : runToggle ? 'run' : 'walk');
  }
  const tgt = selectedRaider && selectedRaider.active ? selectedRaider : null;
  const tHidden = !tgt && !cardBuilding;
  if (ui.tFrame.hidden !== tHidden) hudRectsDirty = true;
  if (tgt) {
    ui.tFrame.hidden = false; ui.tFrame.classList.add('target'); ui.tFrame.classList.remove('building');
    setText(ui.tName, tgt.name.toUpperCase()); setText(ui.tTag, tgt.alive ? 'hostile' : 'dead');
    setStyle(ui.tFill, 'transform', `scaleX(${(tgt.hp / tgt.maxHp).toFixed(3)})`);
    setText(ui.tTxt, `${Math.ceil(tgt.hp)} / ${tgt.maxHp}`);
  } else if (cardBuilding) {
    ui.tFrame.hidden = false; ui.tFrame.classList.remove('target'); ui.tFrame.classList.add('building');
    setText(ui.tName, cardBuilding.name.toUpperCase()); setText(ui.tTag, `lv ${cardBuilding.level}`);
    setStyle(ui.tFill, 'transform', `scaleX(${(cardBuilding.hp / cardBuilding.maxHp).toFixed(3)})`);
    setText(ui.tTxt, `${Math.ceil(cardBuilding.hp)} / ${cardBuilding.maxHp}`);
  } else ui.tFrame.hidden = true;

  if (hudRectsDirty) { hudRectsDirty = false; framesRect = ui.frames.getBoundingClientRect(); }
  // Nameplates: dead units have none; crew names only within 25 m; building plates only while
  // damaged, selected or under attack, just above the roof.
  for (const u of allUnits) {
    if (!u.active || !u.alive) { hidePlate(u.plate); continue; }
    queuePlate(u.plate, u.pos.x, u.pos.y + u.height + 0.32, u.pos.z, u.hp / u.maxHp, u === selectedRaider ? 'sel' : '', u.isBoss ? 80 : u.kind === 'crew' ? 25 : 46);
  }
  if (tank) {
    if (!tank.alive) hidePlate(tank.plate);
    else queuePlate(tank.plate, tank.pos.x, tank.pos.y + tank.height + 0.35, tank.pos.z, tank.hp / tank.maxHp, '', 46);
  }
  for (const b of buildings) {
    const show = b.hp < b.maxHp || b === cardBuilding || simTime - b.lastHit < 4;
    if (!show) { hidePlate(b.plate); continue; }
    queuePlate(b.plate, b.x, b.def.height + 0.3, b.z, b.hp / b.maxHp, b.disabled ? 'down' : '', 70);
  }
  layoutPlates();
  renderEdgeArrows();
  for (const f of floaters) {
    if (!f.active) continue;
    const k = f.t / f.dur;
    _v4.copy(f.pos); _v4.y += k * 1.3;
    _v4.project(camera);
    if (_v4.z > 1) { f.el.style.opacity = '0'; continue; }
    const sx = (_v4.x * 0.5 + 0.5) * viewW + f.ox + f.fan * k, sy = (-_v4.y * 0.5 + 0.5) * viewH + f.oy;
    f.el.style.transform = `translate3d(${sx.toFixed(1)}px,${sy.toFixed(1)}px,0) translate(-50%,-50%) scale(${(1 + 0.25 * (1 - k)).toFixed(2)})`;
    f.el.style.opacity = (1 - k * k).toFixed(2);
  }
  if (cardBuilding) renderCard();
}

function cardStatsHtml(b) {
  const rows = [];
  rows.push(['Status', b.disabled ? '<span class="status-off">OFFLINE</span>' : 'Online']);
  const prod = Object.entries(b.def.prod);
  if (prod.length) for (const [k, v] of prod) rows.push(['Output', `<b>+${(v * prodMul(b)).toFixed(2)}</b> ${k}/s`]);
  if (b.id === 'turret') rows.push(['Cannons', `<b>${turretDamage().toFixed(1)}</b> dmg/bolt &middot; ${CFG.turret.range} m`]);
  if (b.id === 'habitat') rows.push(['Role', 'Crew respawn point']);
  if (b.id === 'command') rows.push(['Scanner', 'Raid warning: north']);
  rows.push(['Level', `<b>${b.level}</b> / 5`]);
  if (DEBUG) rows.push(['Asset', b.standIn ? 'procedural stand-in' : `bld_${b.id}.glb`]);
  return rows.map(([a, c]) => `<span>${a}</span><span>${c}</span>`).join('');
}
function renderCard() {
  const b = cardBuilding;
  setText(ui.cardName, b.name); setText(ui.cardLvl, `LV ${b.level}`);
  setStyle(ui.cardFill, 'transform', `scaleX(${(b.hp / b.maxHp).toFixed(3)})`);
  setText(ui.cardHp, `${Math.ceil(b.hp)} / ${b.maxHp} HP`);
  setText(ui.cardDesc, b.def.desc);
  const html = cardStatsHtml(b);
  if (hudCache.get('cardStats') !== html) { hudCache.set('cardStats', html); ui.cardStats.innerHTML = html; }
  const cost = upgradeCost(b);
  const maxed = b.level >= 5;
  const label = maxed ? 'Max level' : `Upgrade · ${cost} scrap`;
  setText(ui.cardUp, label);
  ui.cardUp.disabled = maxed || res.scrap < cost;
}
function openCard(b) {
  cardBuilding = b;
  ui.card.classList.add('open'); ui.card.setAttribute('aria-hidden', 'false');
  fx.bldFrame.position.set(b.x, 0.43, b.z); fx.bldFrame.visible = true;
  renderCard();
}
function closeCard() {
  cardBuilding = null;
  ui.card.classList.remove('open'); ui.card.setAttribute('aria-hidden', 'true');
  fx.bldFrame.visible = false;
}

// =============================================================================
// 12. INPUT & WOW-STYLE CAMERA
// =============================================================================
const cam = {
  yaw: CFG.cam.yaw * DEG, pitch: CFG.cam.pitch * DEG, dist: CFG.cam.dist,
  yawT: CFG.cam.yaw * DEG, pitchT: CFG.cam.pitch * DEG, distT: CFG.cam.dist,
  focus: new THREE.Vector3(), eff: CFG.cam.dist,
  lastDrag: -99,   // simTime of the last manual orbit (auto-framing waits for the player)
  engageSide: 1,   // auto-framing: which side of the hero-target line the camera takes
  shake: 0,        // seconds of camera shake left
};
const keys = new Set();
let shiftDown = false, shiftClean = false;   // Shift toggles run on release, unless used as a modifier
const pointers = new Map();
let gesture = null;     // { id, x0, y0, x, y, dragging, touch } or { pinch: true, d0, dist0 }
let hoverT = 0, lastHover = null;
const raycaster = new THREE.Raycaster();
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -CFG.deckTop);
const _ndc = new THREE.Vector2();
const pickUnits = [], pickBuildings = [];

function pickAt(clientX, clientY) {
  const r = canvas.getBoundingClientRect();
  _ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(_ndc, camera);
  pickUnits.length = 0;
  for (const u of raiders) if (u.active && u.alive) pickUnits.push(u.pick);
  const hu = raycaster.intersectObjects(pickUnits, false);
  if (hu.length) return { type: 'raider', unit: hu[0].object.userData.unit };
  const hb = raycaster.intersectObjects(pickBuildings, false);
  const hp = raycaster.ray.intersectPlane(groundPlane, _v3);
  if (hb.length && (!hp || hb[0].distance < raycaster.ray.origin.distanceTo(_v3) + 0.5)) return { type: 'building', building: hb[0].object.userData.building };
  if (hp) { clampToWorld(_v3); return { type: 'ground', x: _v3.x, z: _v3.z }; }   // a click near the horizon stops at the edge of the flat
  return { type: 'none' };
}

function handleTap(clientX, clientY) {
  if (!ready) return;
  const hit = pickAt(clientX, clientY);
  if (hit.type === 'raider') targetRaider(hit.unit);
  else if (hit.type === 'building') openCard(hit.building);
  else if (hit.type === 'ground') { closeCard(); clearTarget(); commandMove(hit.x, hit.z, true); }
}

function onPointerDown(e) {
  if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 2) return;
  shiftClean = false;   // Shift+click is not a run toggle
  canvas.focus({ preventScroll: true });
  try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* not capturable */ }
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 1) {
    gesture = { id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, dragging: false, touch: e.pointerType !== 'mouse', button: e.button };
  } else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    gesture = { pinch: true, d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, dist0: cam.distT };
  }
  e.preventDefault();
}
function onPointerMove(e) {
  if (!pointers.has(e.pointerId)) {
    if (e.pointerType === 'mouse' && ready) hoverT = 0.0001, lastHover = { x: e.clientX, y: e.clientY };
    return;
  }
  // the up event was lost (app switch mid-drag, capture dropped): end the gesture instead of orbiting on hover
  if (e.pointerType === 'mouse' && (e.buttons & 3) === 0) { onPointerUp(e); return; }
  const p = pointers.get(e.pointerId);
  p.x = e.clientX; p.y = e.clientY;
  if (gesture && gesture.pinch && pointers.size >= 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    cam.distT = clamp(gesture.dist0 * (gesture.d0 / d), CFG.cam.minDist, CFG.cam.maxDist);
    return;
  }
  if (!gesture || gesture.id !== e.pointerId) return;
  const thr = gesture.touch ? 10 : 5;
  if (!gesture.dragging && Math.hypot(e.clientX - gesture.x0, e.clientY - gesture.y0) > thr) gesture.dragging = true;
  if (gesture.dragging) {
    cam.lastDrag = simTime;
    const dx = e.clientX - gesture.x, dy = e.clientY - gesture.y;
    const k = gesture.touch ? 0.0065 : 0.0055;
    cam.yawT -= dx * k;
    cam.pitchT = clamp(cam.pitchT + dy * k * 0.8, CFG.cam.minPitch * DEG, CFG.cam.maxPitch * DEG);
  }
  gesture.x = e.clientX; gesture.y = e.clientY;
}
function onPointerUp(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  try { canvas.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
  if (gesture && !gesture.pinch && gesture.id === e.pointerId && !gesture.dragging && e.type === 'pointerup' && gesture.button === 0) handleTap(e.clientX, e.clientY);
  if (pointers.size === 0) gesture = null;
  else if (gesture && gesture.pinch && pointers.size === 1) gesture = { id: [...pointers.keys()][0], x0: 0, y0: 0, x: [...pointers.values()][0].x, y: [...pointers.values()][0].y, dragging: true, touch: true, button: 0 };
}
function bindInput() {
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('lostpointercapture', onPointerUp);   // safe: ids already removed return early
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY;
    cam.distT = clamp(cam.distT * Math.exp(dy * 0.0012), CFG.cam.minDist, CFG.cam.maxDist);
  }, { passive: false });
  const isShift = (e) => e.code === 'ShiftLeft' || e.code === 'ShiftRight';
  window.addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    if (e.metaKey || e.ctrlKey || e.altKey) { shiftClean = false; return; }   // browser/OS shortcuts are not movement
    if (isShift(e)) { if (!e.repeat) { shiftDown = true; shiftClean = true; } return; }
    shiftClean = false;
    if (e.code === 'Escape') { clearTarget(); closeCard(); }
    else if (/^(Key[WASD]|Arrow(Up|Down|Left|Right))$/.test(e.code)) { keys.add(e.code); e.preventDefault(); }
  });
  window.addEventListener('keyup', (e) => {
    if (e.key === 'Meta') keys.clear();   // macOS sends no keyup for letters released while Cmd is held
    if (isShift(e)) {
      if (shiftDown && shiftClean) { runToggle = !runToggle; if (hero && hero.path.length && hero.alive) hero.mode = runToggle ? 'run' : hero.mode; }
      shiftDown = false; shiftClean = false;
      return;
    }
    keys.delete(e.code);
  });
  window.addEventListener('blur', () => { keys.clear(); pointers.clear(); gesture = null; shiftDown = false; });
  window.addEventListener('resize', () => { fitViewport(); if (ready && paused) renderFrame(); });
}
function updateHover(dt) {
  if (!lastHover || hoverT <= 0) return;
  hoverT += dt;
  if (hoverT < 0.06) return;
  hoverT = 0;
  const h = pickAt(lastHover.x, lastHover.y);
  canvas.style.cursor = h.type === 'raider' ? 'crosshair' : h.type === 'building' ? 'pointer' : 'default';
}

// How far the camera can sit from the focus along (yaw, pitch) before a building blocks it.
function camClearDist(yaw, pitch, dist) {
  const cp = Math.cos(pitch);
  _ray.origin.copy(cam.focus); _ray.direction.set(Math.sin(yaw) * cp, Math.sin(pitch), Math.cos(yaw) * cp);
  let d = dist;
  for (const b of buildings) {
    if (b.camBox.containsPoint(cam.focus)) continue;
    if (_ray.intersectBox(b.camBox, _v3)) d = Math.min(d, _v3.distanceTo(cam.focus) - 0.4);
  }
  return d;
}
function updateCamera(dt, snap = false) {
  // WoW-style auto-framing: while Vara fights and the player hasn't orbited for a moment, ease the
  // camera round so she stands between it and her target (a three-quarter view, 25 deg off axis).
  // It takes the side (+-25 deg, else +-55 deg, else straight behind) whose view is not blocked by
  // a building, keeping the side it had while that stays clear.
  if (!snap && hero && hero.alive && hero.engage && hero.engage.alive && simTime - cam.lastDrag > CFG.cam.engageDelay) {
    const t = hero.engage;
    if (dist2D(hero.pos, t.pos) > 0.3) {
      const base = Math.atan2(hero.pos.x - t.pos.x, hero.pos.z - t.pos.z), o = CFG.cam.engageOffset * DEG, sd = cam.engageSide;
      let pick = null, bestD = -1;
      for (const off of [sd * o, -sd * o, sd * 2.2 * o, -sd * 2.2 * o, 0]) {
        const d = camClearDist(base + off, cam.pitch, cam.distT);
        if (d >= cam.distT * 0.97) { pick = off; break; }
        if (d > bestD) { bestD = d; pick = off; }
      }
      if (pick) cam.engageSide = Math.sign(pick);
      cam.yawT = dampAngle(cam.yawT, base + pick, 2.2, dt);
    }
  }
  if (snap) { cam.yaw = cam.yawT; cam.pitch = cam.pitchT; cam.dist = cam.distT; }
  else {
    cam.yaw = damp(cam.yaw, cam.yawT, 14, dt);
    cam.pitch = damp(cam.pitch, cam.pitchT, 14, dt);
    cam.dist = damp(cam.dist, cam.distT, 10, dt);
  }
  if (hero) {
    _v1.set(hero.pos.x, hero.pos.y + CFG.cam.focusHeight, hero.pos.z);
    if (snap) cam.focus.copy(_v1);
    else { const k = 1 - Math.exp(-10 * dt); cam.focus.lerp(_v1, k); }
  }
  const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
  _v2.set(Math.sin(cam.yaw) * cp, sp, Math.cos(cam.yaw) * cp);   // direction from focus to camera
  // WoW-style collision: pull the camera in front of buildings that block it.
  let want = cam.dist;
  _ray.origin.copy(cam.focus); _ray.direction.copy(_v2);
  for (const b of buildings) {
    if (b.camBox.containsPoint(cam.focus)) continue;
    const hit = _ray.intersectBox(b.camBox, _v3);
    // the camera may come right up to Vara (she fades out below) rather than sit inside a wall
    if (hit) { const d = hit.distanceTo(cam.focus) - 0.4; if (d < want) want = Math.max(0.5, d); }
  }
  cam.eff = snap ? want : want < cam.eff ? damp(cam.eff, want, 22, dt) : damp(cam.eff, want, 3.5, dt);
  camera.position.copy(cam.focus).addScaledVector(_v2, cam.eff);
  const floor = groundHeight(camera.position.x, camera.position.z) + 0.6;
  if (camera.position.y < floor) camera.position.y = floor;
  if (cam.shake > 0) {   // small hit shake (deterministic: driven by simTime)
    const k = cam.shake / 0.12;
    camera.position.x += Math.sin(simTime * 97) * 0.05 * k;
    camera.position.y += Math.sin(simTime * 83 + 1.7) * 0.05 * k;
    cam.shake = Math.max(0, cam.shake - dt);
  }
  // look slightly above the focus so the horizon (and the sky) stays in view
  const lift = 0.1 * cam.eff * cp;
  camera.lookAt(cam.focus.x, cam.focus.y + lift, cam.focus.z);
  if (hero) {   // fade Vara out when the camera is pulled in tight behind her
    const o = clamp((cam.eff - 0.6) / 0.8, 0.25, 1);
    if (Math.abs(o - (hero.camFade ?? 1)) > 0.01 || (o === 1 && hero.camFade !== 1)) { hero.camFade = o; if (hero.alive) hero.setOpacity(o); }
  }
  updateLampFade(dt, snap);
}

// Lamp posts are thin props the camera does not collide with. Fade out any that crowd the lens
// (within 8 m, or taller on screen than 45% of the view) or stand on the sightline to Vara,
// and fade them back once the view is clear. Their light pools on the deck stay.
function updateLampFade(dt, snap) {
  const c = camera.position, f = cam.focus;
  const dx = f.x - c.x, dz = f.z - c.z, len = Math.hypot(dx, dz) || 1e-6;
  for (const p of lampPosts) {
    const top = p.top || 4.45;
    const px = p.x - c.x, pz = p.z - c.z;
    const along = (px * dx + pz * dz) / len;                   // metres along the sightline (XZ)
    const off = Math.abs(px * dz - pz * dx) / len;             // metres off it
    const near = Math.hypot(px, pz, Math.max(0, c.y - top));
    let tall = false;
    if (along > 0) {
      _v4.set(p.x, CFG.deckTop, p.z).project(camera); const yb = _v4.y;
      _v4.set(p.x, top, p.z).project(camera);
      tall = (_v4.y - yb) * 0.5 > 0.45;                         // projected height over 45% of the view
    }
    const crowd = (near < 8 && along > -0.5) || tall;
    const lineY = c.y + (f.y - c.y) * clamp(along / len, 0, 1);
    const block = along > 0 && along < len - 0.6 && off < 0.9 && lineY < top + 0.2;
    const want = crowd || block ? 0 : 1;
    const a = snap || Math.abs(p.a - want) < 0.01 ? want : damp(p.a, want, 9, dt);
    if (a === p.a) continue;
    p.a = a;
    for (const part of p.parts) {
      if (a >= 1) { part.mesh.material = part.base; part.mesh.visible = true; continue; }
      if (!part.fade) { part.fade = part.base.clone(); part.fade.transparent = true; }
      part.fade.opacity = a;
      part.mesh.material = part.fade;
      part.mesh.visible = a > 0.02;
    }
    p.halo.material.opacity = p.haloOpacity * a;
  }
}

// =============================================================================
// 13. GAMEPLAY (hero, crew AI, raids, turret, combat, economy)
// =============================================================================
const res = { scrap: 140, fuel: 60, rations: 80, crystals: 12 };
const rates = { scrap: 0, fuel: 0, rations: 0, crystals: 0 };
const raid = { active: false, wave: 0, timer: CFG.raid.interval, loot: 0, kills: 0, startT: 0 };
let hero = null;
const crew = [], raiders = [], allUnits = [], friendlies = [];
let runToggle = false;
let selectedRaider = null;
let cardBuilding = null;
const heroInput = { x: 0, z: 0 };

const prodMul = (b) => 1 + 0.5 * (b.level - 1);
const turretDamage = () => { const t = buildingById.turret; return CFG.turret.damage * Math.pow(1.3, t ? t.level - 1 : 0); };
const upgradeCost = (b) => Math.round(60 * Math.pow(1.75, b.level - 1));
const raidersAlive = () => { let n = 0; for (const r of raiders) if (r.active && r.alive) n++; return n; };

function spotPos(spot) {
  if (spot.b) {
    const b = buildingById[spot.b];
    const side = { front: 0, right: -Math.PI / 2, back: Math.PI, left: Math.PI / 2 }[spot.side] || 0;
    const a = b.def.face + side;
    const fx_ = Math.sin(a), fz_ = Math.cos(a);
    const off = spot.off || 0;
    return { x: b.x + fx_ * 4.95 + fz_ * off, z: b.z + fz_ * 4.95 - fx_ * off, lx: b.x, lz: b.z };
  }
  return { x: spot.x, z: spot.z, lx: spot.lx ?? spot.x, lz: spot.lz ?? spot.z - 1 };
}

function commandMove(x, z, marker = false) {
  if (!hero || !hero.alive) return { ok: false };
  ({ x, z } = clampToWorld({ x, z }));
  hero.engage = null;
  if (hero.oneShot === 'attack') hero.oneShot = null;   // a move order cancels the swing (its hit still lands)
  const far = Math.hypot(x - hero.pos.x, z - hero.pos.z) > CFG.hero.autoRunDist;
  const path = hero.goTo(x, z, runToggle || far ? 'run' : 'walk');
  const end = path[path.length - 1];
  if (marker && end) showMoveRing(end.x, end.z);
  return { ok: true, mode: hero.mode, waypoints: path.map((p) => [+p.x.toFixed(2), +p.z.toFixed(2)]) };
}
function targetRaider(r) {
  if (!r || !r.alive) return false;
  selectedRaider = r;
  fx.targetRing.visible = true;
  if (hero && hero.alive) { hero.engage = r; hero.repath = 0; }
  return true;
}
function clearTarget() {
  selectedRaider = null; fx.targetRing.visible = false;
  if (hero) hero.engage = null;
}

function updateHero(dt) {
  if (!hero.alive) return;
  const ix = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);
  const iz = (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0);
  if (ix || iz) {
    const fx_ = -Math.sin(cam.yaw), fz_ = -Math.cos(cam.yaw), rx = Math.cos(cam.yaw), rz = -Math.sin(cam.yaw);
    let dx = fx_ * iz + rx * ix, dz = fz_ * iz + rz * ix;
    const l = Math.hypot(dx, dz) || 1;
    heroInput.x = dx / l; heroInput.z = dz / l;
    hero.input = heroInput; hero.mode = runToggle ? 'run' : 'walk';
    hero.stop(); hero.engage = null; fx.moveRing.visible = false;
  } else hero.input = null;

  const t = hero.engage;
  if (t) {
    if (!t.alive || !t.active) hero.engage = null;
    else {
      const d = dist2D(hero.pos, t.pos) - t.radius - hero.radius;
      if (d > hero.meleeRange(CFG.hero.range)) {   // meleeRange: the rig's own reach (edge to edge, m)
        hero.repath -= dt;
        if (hero.repath <= 0 || hero.arrived()) { hero.goTo(t.pos.x, t.pos.z, 'run'); hero.repath = 0.35; }
      } else {
        hero.stop(); hero.faceTo(t.pos.x, t.pos.z);
        if (hero.cd <= 0 && !hero.oneShot && Math.abs(wrapPi(hero.yawT - hero.yaw)) < 0.6) {
          hero.attack(t, CFG.hero.damage, 0.34);   // the manifest's hitTime, when set, says when the rig's strike lands
          hero.cd = CFG.hero.cooldown;
        }
      }
    }
  }
  if (simTime - hero.lastDamaged > 6 && hero.hp < hero.maxHp) hero.hp = Math.min(hero.maxHp, hero.hp + CFG.hero.regen * dt);
}

function nearestRaider(x, z, maxD) {
  let best = null, bd = maxD;
  for (const r of raiders) { if (!r.active || !r.alive) continue; const d = Math.hypot(r.pos.x - x, r.pos.z - z); if (d < bd) { bd = d; best = r; } }
  return best;
}

// The raider nearest to u among those within `leash` of the anchor (a soldier's post, the turret).
function defenderTarget(u, ax, az, leash) {
  let best = null, bd = Infinity;
  for (const r of raiders) {
    if (!r.active || !r.alive || Math.hypot(r.pos.x - ax, r.pos.z - az) > leash) continue;
    const d = dist2D(u.pos, r.pos);
    if (d < bd) { bd = d; best = r; }
  }
  return best;
}
// A soldier in a raid (CFG.defense, per role). He takes the nearest raider within `leash` of his
// post (the gunner, who has none: of the turret), closes to his range and fires from his held aim
// pose; the assault trooper switches to his hammer for a raider inside `close`. With no raider in
// reach a soldier with a post runs to it and holds it facing out; returns false (no post, no
// target) to send the gunner back to his rounds.
function defend(u, dt) {
  const D = CFG.defense[u.role];
  const post = u.def.post ? spotPos(u.def.post) : null, tb = buildingById.turret;
  const ax = post ? post.x : tb ? tb.x : u.pos.x, az = post ? post.z : tb ? tb.z : u.pos.z;
  const r = defenderTarget(u, ax, az, D.leash);
  if (!r) {
    if (!post) return false;
    if (u.oneShot === 'aim') u.oneShot = null;
    if (u.job !== 'post') { u.job = 'post'; u.goTo(post.x, post.z, 'run'); }
    else if (u.arrived() && u.speed < 0.1) u.faceTo(post.lx, post.lz);
    return true;
  }
  u.job = 'engage';
  const gap = dist2D(u.pos, r.pos) - u.radius - r.radius;   // edge to edge
  if (D.close && u.actions.melee && gap <= D.close) {
    if (u.oneShot === 'aim') u.oneShot = null;
    u.nextAttack = u.actions.melee;   // so meleeRange and attack use the hammer swing
    if (u.oneShot === 'attack') return true;   // mid-swing
    if (gap > u.meleeRange(0.5)) {
      u.repath -= dt;
      if (u.repath <= 0 || u.arrived()) { u.goTo(r.pos.x, r.pos.z, 'run'); u.repath = 0.35; }
    } else {
      u.stop(); u.faceTo(r.pos.x, r.pos.z);
      if (u.cd <= 0 && !u.oneShot && Math.abs(wrapPi(u.yawT - u.yaw)) < 0.6) { u.attack(r, D.hammer, 0.6); u.cd = D.hammerCooldown; }
    }
    return true;
  }
  const d = dist2D(u.pos, r.pos);
  if (d > D.range) {
    if (u.oneShot === 'aim') u.oneShot = null;
    u.repath -= dt;
    if (u.repath <= 0 || u.arrived()) {
      const k = (d - D.range + 2) / d;
      const gx = clamp(u.pos.x + (r.pos.x - u.pos.x) * k, -21, 21), gz = clamp(u.pos.z + (r.pos.z - u.pos.z) * k, -21, 21);
      u.goTo(gx, gz, 'run'); u.repath = 0.6;
    }
  } else {
    u.stop(); u.faceTo(r.pos.x, r.pos.z);
    u.yawT -= u.aimYaw;   // an aim clip that turns the body (the sniper's side shot) starts that far off the target
    const aiming = u.oneShot === 'aim';
    if (u.cd <= 0 && (!u.oneShot || aiming) && Math.abs(wrapPi(u.yawT - u.yaw)) < 0.5) { u.aimShot(r, D.damage, D.cooldown + 0.35, D.bolt); u.cd = D.cooldown; }
  }
  return true;
}

function updateCrewMember(u, dt) {
  if (!u.alive) return;
  if (raid.active && CFG.defense[u.role] && defend(u, dt)) return;
  if (raid.active && (u.role === 'engineer' || u.role === 'medic')) {
    if (u.job !== 'cover') {
      const c = COVER_SPOTS[u.role === 'engineer' ? 0 : 1];
      u.job = 'cover'; u.goTo(c.x, c.z, 'run');
    } else if (u.arrived() && u.speed < 0.1) u.faceTo(0, -14);
    return;
  }
  if (raid.active && u.role === 'commander') {
    if (u.job !== 'rally') { u.job = 'rally'; u.goTo(1.8, -2.8, 'run'); u.emoteAt = 1.5; }
    else if (u.arrived() && u.speed < 0.1) {
      u.faceTo(0, -30);
      if (u.emoteAt > 0 && (u.emoteAt -= dt) <= 0) { u.emote(0); u.emoteAt = rand(6, 9); }
    }
    return;
  }
  const spots = u.def.spots;
  if (u.job === 'cover' || u.job === 'rally' || u.job === 'engage' || u.job === 'post' || u.job === 'idle') {
    u.job = 'travel';
    const s = spotPos(spots[u.spotI % spots.length]);
    u.goTo(s.x, s.z, 'walk');
  }
  if (u.job === 'travel') {
    if (u.arrived() && u.speed < 0.2) {
      const s = spotPos(spots[u.spotI % spots.length]);
      u.job = 'work'; u.workT = rand(6, 10); u.emoteAt = rand(1.5, u.workT - 2); u.faceTo(s.lx, s.lz);
    }
  } else if (u.job === 'work') {
    u.workT -= dt;
    if (u.emoteAt > 0 && (u.emoteAt -= dt) <= 0) u.emote();
    if (u.workT <= 0 && !u.oneShot) {
      u.spotI = (u.spotI + 1) % spots.length;
      const s = spotPos(spots[u.spotI]);
      u.job = 'travel'; u.goTo(s.x, s.z, 'walk');
    }
  }
}

// The nearest friendly, building or (while it runs) the tank. Units count from their centre,
// structures from their nearest edge.
function raiderTarget(r) {
  let best = null, bd = Infinity;
  for (const u of friendlies) { if (!u.alive) continue; const d = dist2D(r.pos, u.pos); if (d < bd) { bd = d; best = u; } }
  if (tank && tank.alive && tank.active) { const d = tank.edgeDist(r.pos.x, r.pos.z); if (d < bd) { bd = d; best = tank; } }
  for (const b of buildings) { if (b.hp <= 0) continue; const d = distToFootprint(r.pos.x, r.pos.z, b); if (d < bd) { bd = d; best = b; } }
  return best;
}
const WALL_MARGIN = 0.3;   // m: how much further from a wall than from a unit's collision edge a strike is thrown
const _cp = { x: 0, z: 0 };
// A raider (CFG.raider) or the Conqueror (CFG.boss: r.stats) closes on its target and strikes. A
// structure takes the stats' bdamage, a unit the strike clip's clipDamage (else damage).
function updateRaider(r, dt) {
  if (!r.alive) return;
  const st = r.stats || CFG.raider;
  if (r.roarPending && !r.oneShot) { r.roarPending = false; roar(r); }
  if (r.roarT > 0) { r.roarT -= dt; r.stop(); return; }   // stands its ground while it roars
  r.retarget -= dt;
  // a strike in progress keeps its target (the Conqueror's combo would otherwise swing round to
  // whatever came nearer between its blows)
  if (r.oneShot !== 'attack' && (r.retarget <= 0 || !r.target || (r.target.isBuilding ? r.target.hp <= 0 : !r.target.alive))) {
    const nt = raiderTarget(r);
    if (nt !== r.target) r.repath = 0;
    r.target = nt; r.retarget = 0.8;
  }
  const t = r.target;
  if (!t) { r.stop(); return; }
  // the next strike's reach (manifest meleeRange, edge to edge to a unit) when the rig has one.
  // A unit's body lies ~0.3 m inside its collision edge; a wall is its own edge, so the raider
  // stands that much further back from one (and from the tank's hull).
  const mr = r.meleeRange(null);
  const structure = t.isBuilding || t.isVehicle;
  let inRange, gx, gz;
  if (structure) {
    const d = t.isBuilding ? distToFootprint(r.pos.x, r.pos.z, t) : t.edgeDist(r.pos.x, r.pos.z);
    inRange = d <= (mr == null ? st.brange : mr + r.radius + WALL_MARGIN);
    if (t.isBuilding) { gx = clamp(r.pos.x, t.minX, t.maxX); gz = clamp(r.pos.z, t.minZ, t.maxZ); }
    else { t.closestPoint(r.pos.x, r.pos.z, _cp); gx = _cp.x; gz = _cp.z; }
  } else {
    inRange = dist2D(r.pos, t.pos) <= (mr == null ? st.range : mr + r.radius) + t.radius;
    gx = t.pos.x; gz = t.pos.z;
  }
  if (!inRange) {
    r.repath -= dt;
    if (r.repath <= 0 || r.arrived()) { r.goTo(gx, gz, 'run'); r.repath = 0.5; }
  } else {
    r.stop(); r.faceTo(gx, gz);
    if (r.cd <= 0 && !r.oneShot && Math.abs(wrapPi(r.yawT - r.yaw)) < 0.7) {
      const clip = r.nextAttack ? r.nextAttack.getClip().name : '';
      r.attack(t, structure ? st.bdamage : perClip(st.clipDamage, clip, st.damage), 0.36, { cleave: st.cleave || 0, ts: r.enraged ? 1.4 : 1 });
      r.cd = st.cooldown + rand(-0.15, 0.25);   // the boss's long clips outlast it: they set its pace
    }
  }
}
// The Conqueror's war cry (when it arrives, and again when it enrages): it stops and roars (its
// emote clip), a red flash bursts from it, and the camera shakes when Vara is near.
function roar(r) {
  r.stop(); r.speed = 0;   // a moving unit's emote is cut short (Unit.update)
  r.emote(0);
  r.roarT = r.emotes.length ? r.emotes[0].getClip().duration : 1.2;
  r.chest(_v3);
  spawnFlash(_v3, 0xff3a1a, 1.2, 4.6, 0.5, 0.9);
  pulseLight(_v3, 0xff4020, 30);
  if (hero && dist2D(hero.pos, r.pos) < 30) cam.shake = Math.max(cam.shake, 0.3);
}

function resolveHit(attacker, h) {
  const t = h.target;
  if (h.ranged) {
    if (t && t.alive && t.active) fireBolt(attacker.handPos(_v1), t, h.dmg, h.bolt || 'gunner');
    return;
  }
  if (h.aoe > 0) { groundSlam(attacker, h); return; }
  const st = attacker.stats || CFG.raider;
  // h.range: the edge-to-edge reach the strike was thrown at (null = the CFG ranges); the hit
  // still lands if the target stepped up to ~0.6-0.9 m further away meanwhile
  const reach = h.range == null ? 0 : h.range + attacker.radius;
  if (h.cleave) cleave(attacker, h, reach);
  if (!t) return;
  if (t.isBuilding || t.isVehicle) {
    if (t.isBuilding ? t.hp <= 0 : !t.alive) return;
    const d = t.isBuilding ? distToFootprint(attacker.pos.x, attacker.pos.z, t) : t.edgeDist(attacker.pos.x, attacker.pos.z);
    if (d > Math.max(st.brange, reach && reach + WALL_MARGIN) + 0.6) return;
    if (t.isBuilding) {
      _v1.set(clamp(attacker.pos.x, t.minX, t.maxX), 1.2, clamp(attacker.pos.z, t.minZ, t.maxZ));
      damageBuilding(t, h.dmg, _v1);
    } else {
      t.closestPoint(attacker.pos.x, attacker.pos.z, _cp);
      _v1.set(_cp.x, t.pos.y + t.height * 0.45, _cp.z);
      damageVehicle(t, h.dmg, _v1);
    }
    spawnSparks(_v1, 5, 0xffb060, 3.5); spawnFlash(_v1, 0xff9040, 0.3, 1.1, 0.16);
    return;
  }
  if (h.cleave) return;   // the cleave struck every unit in its arc, the target among them
  if (!t.alive || dist2D(attacker.pos, t.pos) > Math.max(st.range, reach) + t.radius + 0.9) return;
  damageUnit(t, h.dmg, attacker.kind, attacker.pos.x, attacker.pos.z);
  if (attacker === hero) { attacker.hitstop = t.hitstop = 0.06; cam.shake = Math.max(cam.shake, 0.12); }
  t.chest(_v1);
  _v1.x = lerp(_v1.x, attacker.pos.x, 0.35); _v1.z = lerp(_v1.z, attacker.pos.z, 0.35);
  spawnSparks(_v1, 5, attacker.kind === 'raider' ? 0xff7050 : 0xffd080, 3.2);
  spawnFlash(_v1, attacker.kind === 'raider' ? 0xff5030 : 0xffc070, 0.3, 1.0, 0.14);
}
// A ground slam (a strike with a manifest aoe, in metres): the blow lands just ahead of the attacker
// and hits everything round that point. Units take the clip's damage, in full out to 45% of the
// radius and down to half at its edge, and are thrown back hard; buildings and the tank in reach
// take the structure damage. A shock ring races out to the edge of the blast.
function groundSlam(a, h) {
  const st = a.stats || CFG.raider, R = h.aoe;
  const fwd = a.radius + 0.5 * (h.range || 0);
  const ix = a.pos.x + Math.sin(a.yaw) * fwd, iz = a.pos.z + Math.cos(a.yaw) * fwd;
  const dmg = perClip(st.clipDamage, h.clip, st.damage);
  for (const u of a.kind === 'raider' ? friendlies : raiders) {
    if (!u.active || !u.alive) continue;
    const d = Math.hypot(u.pos.x - ix, u.pos.z - iz) - u.radius;
    if (d <= R) damageUnit(u, dmg * (1 - 0.5 * smoothstep(0.45 * R, R, d)), a.kind, ix, iz, 4);
  }
  if (a.kind === 'raider') {
    for (const b of buildings) {
      if (b.hp <= 0 || distToFootprint(ix, iz, b) > R) continue;
      _v1.set(clamp(ix, b.minX, b.maxX), 1.2, clamp(iz, b.minZ, b.maxZ));
      damageBuilding(b, st.bdamage, _v1);
    }
    if (tank && tank.alive && tank.edgeDist(ix, iz) <= R) {
      tank.closestPoint(ix, iz, _cp);
      damageVehicle(tank, st.bdamage, _v1.set(_cp.x, tank.pos.y + tank.height * 0.45, _cp.z));
    }
  }
  _v3.set(ix, standY(ix, iz) + 0.25, iz);
  spawnShock(ix, iz, R + 0.4, 0.55);
  spawnSparks(_v3, 14, 0xffa050, 6);
  spawnSmoke(_v3, 8, 0x4a423c, 0.8, 3.2, 1.4, 0.5, 2.4, 0.5);
  spawnFlash(_v3, 0xff7a30, 1.4, 4.2, 0.3, 0.9);
  pulseLight(_v3, 0xff6a30, 46);
  if (hero && dist2D(hero.pos, _v3) < 26) cam.shake = Math.max(cam.shake, 0.32);
}
// A cleaving blow (stats cleave, in degrees either side of the attacker's front): every foe within
// the blow's reach inside that arc is hit, not only the target.
function cleave(a, h, reach) {
  const st = a.stats || CFG.raider;
  const R = Math.max(st.range, reach) + 0.6, cosA = Math.cos(h.cleave * DEG);
  const fx_ = Math.sin(a.yaw), fz_ = Math.cos(a.yaw);
  const dmg = perClip(st.clipDamage, h.clip, st.damage);
  let n = 0;
  for (const u of a.kind === 'raider' ? friendlies : raiders) {
    if (!u.active || !u.alive) continue;
    const ex = u.pos.x - a.pos.x, ez = u.pos.z - a.pos.z, d = Math.hypot(ex, ez);
    if (d - u.radius > R || (d > 1e-3 && (ex * fx_ + ez * fz_) / d < cosA)) continue;
    damageUnit(u, dmg, a.kind, a.pos.x, a.pos.z, 2);
    u.chest(_v1); _v1.x = lerp(_v1.x, a.pos.x, 0.3); _v1.z = lerp(_v1.z, a.pos.z, 0.3);
    spawnSparks(_v1, 6, 0xff7050, 3.8); spawnFlash(_v1, 0xff5030, 0.4, 1.3, 0.15);
    n++;
  }
  if (n && hero && dist2D(hero.pos, a.pos) < 20) cam.shake = Math.max(cam.shake, 0.14);
}

// (fromX, fromZ): where the hit came from (attacker or bolt); omitted = from in front. knock scales
// the knockback (a slam throws harder).
function damageUnit(u, dmg, src, fromX, fromZ, knock = 1) {
  if (!u.alive) return;
  u.hp -= dmg; u.lastDamaged = simTime;
  if (simTime - u.lastFlashT >= 0.25) { u.flash = HIT_FLASH; u.lastFlashT = simTime; }
  let hx = Math.sin(u.yaw + Math.PI), hz = Math.cos(u.yaw + Math.PI);
  if (Number.isFinite(fromX)) { const ex = u.pos.x - fromX, ez = u.pos.z - fromZ, l = Math.hypot(ex, ez); if (l > 1e-4) { hx = ex / l; hz = ez / l; } }
  if (u.hp > 0) u.react(hx, hz, knock);
  if (u === hero) cam.shake = Math.max(cam.shake, 0.12);
  // damage numbers start above the nameplate, jittered and fanned so they don't stack on it
  _v2.set(u.pos.x, u.pos.y + u.height + 0.32, u.pos.z);
  floatText(`-${Math.round(dmg)}`, _v2, u.kind === 'raider' ? 'dmg' : 'hdmg', 0.9, true);
  // the Conqueror enrages below `enrage` of its HP: it roars again, then moves 25% faster and
  // its strikes play 40% faster (updateRaider)
  const st = u.stats;
  if (u.isBoss && st && !u.enraged && u.hp > 0 && u.hp <= u.maxHp * st.enrage) {
    u.enraged = true; u.roarPending = true;
    u.walkSpeed = st.walk * 1.25; u.runSpeed = st.run * 1.25;
    _v2.y += 0.5; floatText('ENRAGED', _v2, 'dmg', 1.8);
  }
  if (u.hp <= 0) killUnit(u);
}
function killUnit(u) {
  u.die();
  u.chest(_v3);
  spawnSparks(_v3, 10, u.kind === 'raider' ? 0xffb070 : 0xffd090, 5);
  spawnSmoke(_v3, 6, 0x3b3633, 0.5, 1.7, 1.4, 1.2);
  if (u.kind === 'raider') {
    const st = u.stats || CFG.raider;
    raid.kills++;
    const s = randInt(st.scrap[0], st.scrap[1]);
    res.scrap += s; raid.loot += s; bumpPill('scrap');
    u.chest(_v2); _v2.y += 0.6;
    floatText(`+${s} scrap`, _v2, 'loot', 1.6);
    if (rng() < st.crystalChance) { const c = randInt(st.crystals[0], st.crystals[1]); res.crystals += c; bumpPill('crystals'); _v2.y += 0.4; floatText(`+${c} crystal${c > 1 ? 's' : ''}`, _v2, 'loot', 1.6); }
    if (selectedRaider === u) clearTarget();
    for (const f of friendlies) if (f.engage === u) f.engage = null;
    if (u.isBoss) {
      spawnFlash(_v3, 0xff6a30, 1.5, 5.5, 0.6, 0.9);
      spawnSmoke(_v3, 10, 0x2e2a27, 0.9, 3.4, 2.2, 1.0, 2.2, 0.55);
      if (hero && dist2D(hero.pos, u.pos) < 30) cam.shake = Math.max(cam.shake, 0.3);
    }
    if (raid.active && raidersAlive() === 0) {
      raid.active = false; raid.timer = CFG.raid.interval;
      if (u.isBoss) showAlert('THE CONQUEROR FALLS', `Wave ${raid.wave} repelled · +${raid.loot} scrap salvaged`, 'good', 4.2);
      else showAlert('RAID REPELLED', `${raid.kills} raiders down · +${raid.loot} scrap salvaged`, 'good', 4.2);
    } else if (u.isBoss) showAlert('THE CONQUEROR FALLS', 'Its warband fights on', 'good', 3);
  } else {
    u.respawnT = Math.max(CFG.respawn, u.deathTime() + 1);   // a long death clip plays out first
    u.chest(_v2); _v2.y += 0.8;
    floatText(u === hero ? 'Vara is down' : `${u.name} down`, _v2, 'dmg', 1.8);
    if (u === hero) { clearTarget(); fx.moveRing.visible = false; }
  }
}
function updateDeadUnit(u, dt) {
  u.deadT += dt;
  if (u.kind === 'raider') {
    const hold = Math.max((u.stats || CFG.raider).corpse, u.deathTime() + 0.3);   // the body settles before it fades
    if (u.deadT > hold) {
      u.fade = clamp(1 - (u.deadT - hold) / 1.2, 0, 1);
      u.setOpacity(u.fade);
      if (u.fade <= 0) { u.active = false; u.root.visible = false; }
    }
  } else {
    u.respawnT -= dt;
    if (u.respawnT <= 0) {
      const h = buildingById.habitat;
      const s = spotPos({ b: 'habitat', side: 'front', off: rand(-2, 2) });
      u.revive(s.x + 0.6, s.z);
      u.yaw = u.yawT = h ? Math.atan2(1, 0) : 0;
      u.chest(_v2); _v2.y += 0.8;
      floatText(u === hero ? 'Vara redeployed' : `${u.name} redeployed`, _v2, 'good', 1.6);
    }
  }
}
function damageBuilding(b, dmg, at) {
  if (b.hp <= 0) return;
  b.hp = Math.max(0, b.hp - dmg); b.lastHit = simTime;
  _v2.copy(at); _v2.y += 1.5;
  floatText(`-${Math.round(dmg)}`, _v2, 'hdmg', 0.9);
  if (b.hp <= 0 && !b.disabled) {
    b.disabled = true;
    showAlert(`${b.name.toUpperCase()} OFFLINE`, 'Repairs start once the raid is repelled', 'danger', 3.2);
  }
}

// A raider of the given role (raider, conqueror) from the pool, or a new one.
function spawnRaider(x, z, role = 'raider') {
  let r = raiders.find((u) => !u.active && u.role === role);
  if (!r) { r = createUnit(role, 'raider'); raiders.push(r); allUnits.push(r); }
  r.active = true; r.root.visible = true;
  r.revive(x, z);
  r.yaw = r.yawT = 0;
  r.target = null; r.retarget = rand(0, 0.4); r.repath = 0; r.cd = rand(0.2, 0.8);
  const st = r.stats || CFG.raider;
  r.walkSpeed = st.walk; r.runSpeed = st.run;   // an enraged Conqueror's speed-up ends with it
  r.enraged = false; r.roarT = 0; r.roarPending = false;
  return r;
}
const bossAlive = () => raiders.some((r) => r.isBoss && r.active && r.alive);
// The Conqueror joins the fight: one at a time, walking in from `dist` m north, roaring as it
// arrives. Starts a raid when none is on (the __LL.spawnBoss hook); startRaid brings it with every
// CFG.boss.every-th wave.
function spawnBoss(dist = CFG.boss.spawnDist, x = rand(-1.5, 1.5), alert = true) {
  if (!ready || bossAlive()) return null;
  if (!raid.active) { raid.active = true; raid.wave++; raid.loot = 0; raid.kills = 0; raid.startT = simTime; }
  const z = -Math.abs(dist);
  const b = spawnRaider(x, z, 'conqueror');
  roar(b);
  raidPing(x, z);
  if (alert) showAlert('THE CONQUEROR', 'An alien warlord is closing from the north', 'danger', 3);
  return b;
}
// Spawns a wave (or reinforcements) on the north approach. Live raiders are capped at
// CFG.raid.maxAlive, so repeated triggers can't grow the pool without bound; the Conqueror, when
// its wave comes, walks in behind them on top of that.
function startRaid(source = 'api') {
  if (!ready) return 0;
  const reinforce = raid.active;
  const n = Math.min(CFG.raid.count + (reinforce ? 0 : CFG.raid.grow * raid.wave), CFG.raid.maxAlive - raidersAlive());
  if (n <= 0) return 0;
  if (!raid.active) { raid.active = true; raid.wave++; raid.loot = 0; raid.kills = 0; raid.startT = simTime; }
  const boss = !reinforce && raid.wave % CFG.boss.every === 0 && !bossAlive();
  let cx = 0, cz = 0;
  for (let i = 0; i < n; i++) {
    const x = (i - (n - 1) / 2) * 4.6 + rand(-1.2, 1.2);
    const z = -CFG.raid.spawnDist - rand(0, 4);
    spawnRaider(x, z);
    cx += x / n; cz += z / n;
  }
  if (boss) spawnBoss(CFG.boss.spawnDist, rand(-1.5, 1.5), false);
  raidPing(cx, cz);
  if (boss) showAlert('THE CONQUEROR', `Wave ${raid.wave} · ${n} raiders and their warlord closing from the north`, 'danger', 3.2);
  else showAlert(reinforce ? 'REINFORCEMENTS' : 'HOSTILES INBOUND', reinforce ? `${n} more raiders closing from the north` : `Wave ${raid.wave} · ${n} raiders closing from the north`, 'danger', 2.5);
  raid.source = source;
  return n;
}
function updateRaidClock(dt) {
  if (!raid.active) { raid.timer -= dt; if (raid.timer <= 0) startRaid('timer'); }
}

const turretState = { yaw: 0, cd: 0, barrel: 0, target: null, firing: 0, scan: 0, kick: [9, 9] };
function updateTurret(dt) {
  const b = buildingById.turret;
  if (!b) return;
  const head = b.nodes.turret_head || b.model;
  if (!head.userData.baseQuat) head.userData.baseQuat = head.quaternion.clone();
  turretState.cd -= dt; turretState.firing = Math.max(0, turretState.firing - dt);
  head.getWorldPosition(_v1);
  const tgt = b.disabled ? null : nearestRaider(_v1.x, _v1.z, CFG.turret.range);
  turretState.target = tgt;
  let yawT;
  if (tgt) {
    tgt.chest(_v2);
    head.parent.worldToLocal(_v2);
    yawT = Math.atan2(_v2.x - head.position.x, _v2.z - head.position.z);
  } else {
    turretState.scan += dt;
    yawT = Math.sin(turretState.scan * 0.35) * 0.7;
  }
  turretState.yaw = approachAngle(turretState.yaw, yawT, CFG.turret.turnRate * dt * (tgt ? 1 : 0.25));
  setPivotYaw(head, turretState.yaw);
  // fire only once the barrels are on target (yaw error under ~3 degrees)
  if (tgt && turretState.cd <= 0 && Math.abs(wrapPi(yawT - turretState.yaw)) < 0.05) {
    const m = turretState.barrel ? b.nodes.muzzle_R : b.nodes.muzzle_L;
    head.updateMatrixWorld(true);
    if (m) m.getWorldPosition(_v3);
    else { _v3.set(0, 1, 3.6); head.localToWorld(_v3); }
    fireBolt(_v3, tgt, turretDamage(), 'turret');
    turretState.kick[turretState.barrel] = 0;
    turretState.barrel ^= 1; turretState.cd = CFG.turret.interval; turretState.firing = 0.3;
  }
  // recoil: the firing barrel kicks back 0.25 m along its own axis (60 ms out, 250 ms back)
  for (let i = 0; i < 2; i++) {
    turretState.kick[i] += dt;
    const n = b.nodes[i ? 'barrel_R' : 'barrel_L'];
    if (!n || !n.userData.basePos) continue;
    const t = turretState.kick[i];
    const off = t < 0.06 ? t / 0.06 : Math.max(0, 1 - (t - 0.06) / 0.25);
    _v4.set(0, 0, -0.25 * off).applyQuaternion(n.quaternion);
    n.position.copy(n.userData.basePos).add(_v4);
  }
}

function updateEconomy(dt) {
  rates.scrap = rates.fuel = rates.rations = rates.crystals = 0;
  for (const b of buildings) {
    if (b.disabled) continue;
    for (const [k, v] of Object.entries(b.def.prod)) rates[k] += v * prodMul(b);
  }
  for (const k of RES_KEYS) res[k] += rates[k] * dt;
  if (!raid.active) {
    for (const b of buildings) {
      if (b.hp < b.maxHp && simTime - b.lastHit > 3) {
        b.hp = Math.min(b.maxHp, b.hp + b.maxHp * 0.02 * dt);
        if (b.disabled && b.hp >= b.maxHp * 0.35) {
          b.disabled = false;
          _v2.set(b.x, b.def.height + 0.5, b.z);
          floatText(`${b.name} back online`, _v2, 'good', 1.8);
          if (cardBuilding === b) renderCard();
        }
      }
    }
  }
}
function upgradeBuilding(b) {
  if (!b || b.level >= 5) return false;
  const c = upgradeCost(b);
  if (res.scrap < c) return false;
  res.scrap -= c; b.level++;
  b.maxHp = Math.round(b.def.hp * Math.pow(1.25, b.level - 1)); b.hp = b.maxHp; b.disabled = false;
  _v2.set(b.x, b.def.height + 0.5, b.z);
  floatText(`${b.name} → level ${b.level}`, _v2, 'good', 1.8);
  spawnFlash(_v2, 0xffc070, 1, 5, 0.5, 0.8);
  if (cardBuilding === b) renderCard();
  return true;
}

function separateUnits() {
  for (let i = 0; i < allUnits.length; i++) {
    const a = allUnits[i];
    if (!a.active || !a.alive) continue;
    for (let j = i + 1; j < allUnits.length; j++) {
      const b = allUnits[j];
      if (!b.active || !b.alive) continue;
      const dx = b.pos.x - a.pos.x, dz = b.pos.z - a.pos.z, rr = a.radius + b.radius;
      const d2 = dx * dx + dz * dz;
      if (d2 < rr * rr && d2 > 1e-8) {
        // the overlap is split by mass: a soldier gives way to the Conqueror, not the other way round
        const d = Math.sqrt(d2), over = rr - d, nx = dx / d, nz = dz / d, ka = b.mass / (a.mass + b.mass), kb = 1 - ka;
        a.pos.x -= nx * over * ka; a.pos.z -= nz * over * ka; b.pos.x += nx * over * kb; b.pos.z += nz * over * kb;
      }
    }
  }
  for (const u of allUnits) {
    if (!u.active || !u.alive) continue;
    if (tank) tank.pushOut(u.pos, u.radius);
    collideWithObstacles(u.pos, u.radius);
  }
}

function createUnit(role, kind, manifest = activeManifest) {
  const spec = (manifest.units && manifest.units[role]) || DEFAULT_MANIFEST.units[role];
  let model = spec.model || 'crew_robot';
  if (!protos[model]) { console.warn(`[LL] character model "${model}" for ${role} is not loaded; using crew_robot.`); model = 'crew_robot'; }
  // raiders fight by a stats block (CFG.raider; the Conqueror, CFG.boss) that also sets their speeds
  const stats = kind === 'raider' ? (role === 'conqueror' ? CFG.boss : CFG.raider) : null;
  const speeds = kind === 'hero' ? CFG.hero : stats || CFG.crew;
  const id = kind === 'raider' ? `${role}-${raiders.filter((r) => r.role === role).length + 1}` : role;
  const u = new Unit({ role, kind, name: spec.name || role, model, height: spec.height, tint: spec.tint, accent: spec.accent, armor: spec.armor, emissive: spec.emissive, hp: spec.hp || 100, walk: speeds.walk, run: speeds.run, id,
    radius: spec.radius, stats, mass: stats && stats.mass, boss: role === 'conqueror' });
  dressUnit(u);
  u.plate = makePlate(u.name, kind === 'hero' ? 'hero' : kind === 'raider' ? (u.isBoss ? 'raider boss' : 'raider') : 'crew');
  if (kind === 'raider') { u.active = false; u.root.visible = false; u.alive = false; }
  return u;
}

function createUnits() {
  hero = createUnit('hero', 'hero');
  hero.root.position.set(HERO_SPAWN.x, CFG.deckTop, HERO_SPAWN.z);
  hero.yaw = hero.yawT = Math.PI;
  allUnits.push(hero); friendlies.push(hero);
  for (const def of CREW_DEFS) {
    const u = createUnit(def.role, 'crew');
    u.def = def;
    const s = spotPos(def.spots[0]);
    u.root.position.set(s.x, CFG.deckTop, s.z);
    u.faceTo(s.lx, s.lz); u.yaw = u.yawT;
    u.job = 'work'; u.workT = rand(2, 6); u.emoteAt = rand(0.5, 3);
    crew.push(u); allUnits.push(u); friendlies.push(u);
  }
  for (let i = 0; i < 8; i++) { const r = createUnit('raider', 'raider'); raiders.push(r); allUnits.push(r); }
  { const b = createUnit('conqueror', 'raider'); raiders.push(b); allUnits.push(b); }   // pooled, so the boss wave doesn't stall on a clone
  for (const b of buildings) { b.plate = makePlate(b.name, 'bld'); pickBuildings.push(b.pick); }
}

// =============================================================================
// 13b. VEHICLES (the battle tank)
// =============================================================================
// The tank (manifest vehicles.tank, split by tools/blender/split_turret.py into a hull and a
// turret_head pivot that holds the turret and the muzzle_upper / muzzle_lower empties at the barrel
// tips). Between raids it parks in its bay on the free plot south of the plaza; when a raid starts it
// drives up the east walkway to hold the gap in the north barricade (TANK_LANE), and its turret
// engages raiders within CFG.tank.range, the two barrels firing in turn. Raiders strike it like a
// building; a wreck smokes where it stopped until it is repaired in the bay CFG.tank.respawn s later.
const TANK_LANE = [{ x: 0, z: 11.5 }, { x: 6, z: 9 }, { x: 5.6, z: -19.2 }, { x: 0, z: -22.4 }];   // bay ... hold
const TANK_FACE = Math.PI;   // parked and holding, it faces north (-Z), where raids come from
let tank = null;
const _lp = { x: 0, z: 0 };

class Vehicle {
  constructor(key, spec, gltf) {
    this.key = key; this.id = key; this.name = spec.name || key; this.isVehicle = true;
    this.maxHp = this.hp = spec.hp || 600;
    this.alive = true; this.active = true;
    this.root = new THREE.Group(); this.root.name = 'vehicle_' + key;
    this.body = new THREE.Group(); this.body.name = 'vehicle_body';   // bob, recoil rock
    this.model = gltf.scene;
    this.root.add(this.body); this.body.add(this.model);
    // scale to the manifest length (barrels included) and stand on the ground; the GLB's origin is
    // the hull's footprint centre, so that stays the pivot
    this.model.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.model), size = box.getSize(new THREE.Vector3());
    const s = spec.length > 0 && size.z > 1e-3 ? spec.length / size.z : 1;
    if (Math.abs(s - 1) > 0.02) console.info(`[LL] vehicle ${key}: ${size.z.toFixed(2)} m long, scaled to ${spec.length} m.`);
    this.s = s;
    this.model.scale.multiplyScalar(s);
    this.model.position.y = -box.min.y * s;
    this.hull = findNode(this.model, 'tank_hull');
    this.head = findNode(this.model, 'turret_head');
    this.muzzles = ['muzzle_upper', 'muzzle_lower'].map((n) => findNode(this.model, n)).filter(Boolean);
    if (!this.head) console.warn(`[LL] vehicle ${key} has no turret_head node; its turret won't turn.`);
    if (this.head) { this.head.userData.baseQuat = this.head.quaternion.clone(); this.headBase = this.head.position.clone(); }
    // the hull's footprint (barrels left out) is the collision box: centre (cx, cz) and half sizes,
    // in the vehicle's own frame
    this.root.updateMatrixWorld(true);
    const hb = new THREE.Box3().setFromObject(this.hull || this.model);
    this.cx = (hb.min.x + hb.max.x) / 2; this.cz = (hb.min.z + hb.max.z) / 2;
    this.hx = (hb.max.x - hb.min.x) / 2; this.hz = (hb.max.z - hb.min.z) / 2;
    this.height = new THREE.Box3().setFromObject(this.model).max.y;
    this.radius = Math.min(this.hx, this.hz);
    // its own materials, so the hit flash glows through the texture (as on a Meshy rig) and a wreck
    // can darken
    this.mats = [];
    const own = new Map();
    const conv = (m) => {
      let c = own.get(m);
      if (c) return c;
      c = m.clone();
      if (c.map && !c.emissiveMap && c.emissive && c.emissive.getHex() === 0) { c.emissiveMap = c.map; c.userData.texFlash = true; }
      c.userData.baseColor = c.color.clone();
      c.userData.baseEmissive = c.emissive ? c.emissive.clone() : new THREE.Color(0);
      c.userData.baseEI = c.emissiveIntensity;
      own.set(m, c); this.mats.push(c);
      return c;
    };
    this.model.traverse((o) => {
      if (!o.isMesh) return;
      o.castShadow = true; o.receiveShadow = true;
      o.material = Array.isArray(o.material) ? o.material.map(conv) : conv(o.material);
    });
    this.yaw = TANK_FACE; this.speed = 0; this.goal = null; this.route = [];
    this.turretYaw = 0; this.target = null; this.cd = 0; this.barrel = 0; this.kick = 9;
    this.flash = 0; this.lastFlashT = -99; this.lastHit = -99; this.respawnT = 0; this.smokeT = 0; this.dustT = 0; this.dustSide = 0;
    this.navBox = null;   // set while the hull stands still (setNavBlock)
    this.place(TANK_LANE[0].x, TANK_LANE[0].z, TANK_FACE);
    this.plate = makePlate(this.name, 'crew');
    scene.add(this.root);
  }
  get pos() { return this.root.position; }
  chest(out) { return out.set(this.pos.x, this.pos.y + this.height * 0.45, this.pos.z); }
  place(x, z, yaw) {
    this.root.position.set(x, standY(x, z), z);
    this.yaw = yaw; this.root.rotation.y = yaw;
    this.root.updateMatrixWorld(true);
  }
  // a world point in the hull box's frame (relative to the box centre)
  toLocal(x, z, out) {
    const ex = x - this.pos.x, ez = z - this.pos.z, c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    out.x = ex * c - ez * s - this.cx; out.z = ex * s + ez * c - this.cz;
    return out;
  }
  // distance from a point to the hull's edge (0 inside)
  edgeDist(x, z) {
    this.toLocal(x, z, _lp);
    return Math.hypot(Math.max(Math.abs(_lp.x) - this.hx, 0), Math.max(Math.abs(_lp.z) - this.hz, 0));
  }
  closestPoint(x, z, out) {
    this.toLocal(x, z, _lp);
    const lx = clamp(_lp.x, -this.hx, this.hx) + this.cx, lz = clamp(_lp.z, -this.hz, this.hz) + this.cz;
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    out.x = this.pos.x + lx * c + lz * s; out.z = this.pos.z - lx * s + lz * c;
    return out;
  }
  // pushes a body (centre p, radius r) out of the hull box, its corners rounded
  pushOut(p, r) {
    this.toLocal(p.x, p.z, _lp);
    const ax = Math.abs(_lp.x), az = Math.abs(_lp.z);
    if (ax >= this.hx + r || az >= this.hz + r) return false;
    const qx = ax - this.hx, qz = az - this.hz;
    let nx = 0, nz = 0;
    if (qx > 0 && qz > 0) {   // off a corner
      const d = Math.hypot(qx, qz);
      if (d >= r) return false;
      const k = (r - d) / d;
      nx = Math.sign(_lp.x) * qx * k; nz = Math.sign(_lp.z) * qz * k;
    } else if (this.hx + r - ax < this.hz + r - az) nx = (_lp.x < 0 ? -1 : 1) * (this.hx + r - ax);
    else nz = (_lp.z < 0 ? -1 : 1) * (this.hz + r - az);
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    p.x += nx * c + nz * s; p.z += -nx * s + nz * c;
    return true;
  }
  // While it stands (parked, holding the gap, or a wreck) the hull is a nav obstacle like a building:
  // paths go round it and a goal on it moves to its edge. It leaves the nav graph to drive.
  setNavBlock(on) {
    if (!!this.navBox === on) return;
    if (this.navBox) navBoxes.splice(navBoxes.indexOf(this.navBox), 1);
    this.navBox = null;
    if (on) {
      const c = Math.cos(this.yaw), s = Math.sin(this.yaw), ac = Math.abs(c), as = Math.abs(s);
      const x = this.pos.x + this.cx * c + this.cz * s, z = this.pos.z - this.cx * s + this.cz * c;
      const ex = this.hx * ac + this.hz * as, ez = this.hx * as + this.hz * ac;   // axis-aligned bounds of the hull
      this.navBox = { minX: x - ex, minZ: z - ez, maxX: x + ex, maxZ: z + ez, vehicle: true };
      navBoxes.push(this.navBox);
    }
    navBuild();
    // units already on their way re-plan to the same goal
    for (const u of allUnits) if (u.active && u.alive && u.pathI < u.path.length) { const g = u.path[u.path.length - 1]; u.goTo(g.x, g.z, u.mode); }
  }
  // The waypoints from the nearest point of the lane on to its hold end (toHold) or back to the bay.
  goLane(toHold) {
    const L = TANK_LANE, p = this.pos;
    let bi = 0, bd = Infinity;
    for (let i = 0; i < L.length - 1; i++) {
      const a = L[i], b = L[i + 1], vx = b.x - a.x, vz = b.z - a.z;
      const t = clamp(((p.x - a.x) * vx + (p.z - a.z) * vz) / (vx * vx + vz * vz), 0, 1);
      const d = Math.hypot(a.x + vx * t - p.x, a.z + vz * t - p.z);
      if (d < bd) { bd = d; bi = i; }
    }
    return (toHold ? L.slice(bi + 1) : L.slice(0, bi + 1).reverse()).map((w) => ({ x: w.x, z: w.z }));
  }
  update(dt) {
    if (!this.alive) { this.updateWreck(dt); return; }
    const C = CFG.tank, p = this.pos;
    // orders: hold the barricade gap while a raid is on, park in the bay otherwise
    const goal = raid.active ? 'hold' : 'park';
    if (goal !== this.goal) { this.goal = goal; this.route = this.goLane(goal === 'hold'); this.setNavBlock(false); }
    // drive the route: turn on the spot toward a waypoint well off the nose, else drive on with a
    // gentle steer, easing off into the last one; at the end square up to face north
    let want = 0;
    if (this.route.length) {
      const wp = this.route[0], last = this.route.length === 1;
      const ex = wp.x - p.x, ez = wp.z - p.z, d = Math.hypot(ex, ez);
      if (d < (last ? 0.2 : 1.0)) this.route.shift();
      else {
        const head = Math.atan2(ex, ez), err = Math.abs(wrapPi(head - this.yaw));
        this.yaw = approachAngle(this.yaw, head, C.turn * dt);
        if (err < 0.45) want = C.speed * (1 - err / 0.9) * (last ? clamp(d / 3, 0.12, 1) : 1);
      }
    } else this.yaw = approachAngle(this.yaw, TANK_FACE, C.turn * 0.6 * dt);
    this.yaw = wrapPi(this.yaw);
    // give way: a friendly just ahead of the nose stops the tank, which nudges it aside at a walk
    // (toward the nearer track unless a wall stands there) instead of carrying it along the lane
    if (want > 0) {
      const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
      for (const u of friendlies) {
        if (!u.alive) continue;
        this.toLocal(u.pos.x, u.pos.z, _lp);
        const r = u.radius, lz = _lp.z + this.cz;
        if (Math.abs(_lp.x) >= this.hx + r || _lp.z <= this.hz - 0.3 || _lp.z >= this.hz + r + 1.0) continue;
        want = 0;
        let side = _lp.x < 0 ? -1 : 1;
        const lx = this.cx + side * (this.hx + r + 0.05);
        _cp.x = p.x + lx * c + lz * s; _cp.z = p.z - lx * s + lz * c;
        const qx = _cp.x, qz = _cp.z;
        collideWithObstacles(_cp, r);
        if (Math.abs(_cp.x - qx) + Math.abs(_cp.z - qz) > 1e-4) side = -side;   // a wall that side (turret, lamps)
        u.pos.x += side * 2.4 * dt * c; u.pos.z -= side * 2.4 * dt * s;
      }
    }
    this.speed = damp(this.speed, want, want > this.speed ? 1.6 : 4, dt);
    if (this.speed > 0.005) { p.x += Math.sin(this.yaw) * this.speed * dt; p.z += Math.cos(this.yaw) * this.speed * dt; }
    if (!this.navBox) collideWithObstacles(p, 1.0);
    clampToWorld(p);
    p.y = standY(p.x, p.z);
    this.root.rotation.y = this.yaw;
    // standing still and squared up (parked or holding): the hull joins the nav graph
    this.setNavBlock(!this.route.length && this.speed <= 0.005 && Math.abs(wrapPi(this.yaw - TANK_FACE)) < 1e-3);
    // the hull bobs on its tracks while it moves, and kicks up dust at the rear
    const mv = clamp(this.speed / C.speed, 0, 1);
    this.body.position.y = 0.015 * Math.sin(simTime * 17) * mv;
    if (this.speed > 0.6 && (this.dustT -= dt) <= 0) {
      this.dustT = 0.14;
      const side = (this.dustSide ^= 1) ? 1 : -1;
      const lx = this.cx + side * this.hx * 0.85, lz = this.cz - this.hz * 0.92, c = Math.cos(this.yaw), s = Math.sin(this.yaw);
      _v3.set(p.x + lx * c + lz * s, p.y + 0.25, p.z - lx * s + lz * c);
      spawnSmoke(_v3, 1, 0x6b6052, 0.35, 1.5, 1.1, 0.35, 0.6, 0.32);
    }
    this.root.updateMatrixWorld(true);
    this.updateTurret(dt);
    // patched up between raids, like the buildings
    if (!raid.active && this.hp < this.maxHp && simTime - this.lastHit > 3) this.hp = Math.min(this.maxHp, this.hp + this.maxHp * 0.02 * dt);
    this.updateFlash(dt);
  }
  // the turret: the nearest raider within range of the ring, turned to at turretTurn; fires once the
  // barrels are on target (under ~3.4 degrees off), the upper and lower barrel in turn
  updateTurret(dt) {
    const C = CFG.tank, head = this.head;
    this.cd -= dt;
    if (!head) return;
    head.getWorldPosition(_v1);
    const tgt = nearestRaider(_v1.x, _v1.z, C.range);
    this.target = tgt;
    let yawT = 0;
    if (tgt) {
      tgt.chest(_v2);
      head.parent.worldToLocal(_v2);
      yawT = Math.atan2(_v2.x - this.headBase.x, _v2.z - this.headBase.z);
    }
    this.turretYaw = approachAngle(this.turretYaw, yawT, C.turretTurn * dt * (tgt ? 1 : 0.5));
    setPivotYaw(head, this.turretYaw);
    // recoil: the turret slides 0.14 m back along its barrels (60 ms out, 350 ms back) and the hull
    // rocks away from the shot
    this.kick += dt;
    const k = this.kick < 0.06 ? this.kick / 0.06 : Math.max(0, 1 - (this.kick - 0.06) / 0.35);
    const sy = Math.sin(this.turretYaw), cy = Math.cos(this.turretYaw);
    head.position.set(this.headBase.x - sy * 0.14 * k / this.s, this.headBase.y, this.headBase.z - cy * 0.14 * k / this.s);
    this.body.rotation.x = -0.02 * k * cy; this.body.rotation.z = 0.02 * k * sy;
    if (tgt && this.cd <= 0 && Math.abs(wrapPi(yawT - this.turretYaw)) < 0.06) {
      head.updateMatrixWorld(true);
      const m = this.muzzles.length ? this.muzzles[this.barrel % this.muzzles.length] : null;
      if (m) m.getWorldPosition(_v3);
      else { _v3.set(0, 0.2, 2.5); head.localToWorld(_v3); }
      fireBolt(_v3, tgt, C.damage, 'tank', C.splash);
      spawnSmoke(_v3, 2, 0x5a524a, 0.4, 1.6, 0.9, 0.5, 0.8, 0.4);
      this.barrel ^= 1; this.cd = C.interval; this.kick = 0;
    }
  }
  updateFlash(dt) {
    if (!(this.flash > 0)) return;
    this.flash = Math.max(0, this.flash - dt);
    const f = this.flash / HIT_FLASH;
    for (const m of this.mats) {
      if (!m.emissive) continue;
      if (f > 0) { m.emissive.copy(m.userData.baseEmissive).lerp(m.userData.texFlash ? HIT_GLOW_TEX : HIT_GLOW, f); m.emissiveIntensity = 1; }
      else { m.emissive.copy(m.userData.baseEmissive); m.emissiveIntensity = m.userData.baseEI; }
    }
  }
  wreck() {
    this.alive = false; this.hp = 0; this.speed = 0; this.route.length = 0; this.target = null;
    this.setNavBlock(true);   // the wreck is an obstacle where it stands
    this.respawnT = CFG.tank.respawn; this.smokeT = 0; this.flash = 0;
    for (const m of this.mats) {
      m.color.copy(m.userData.baseColor).multiplyScalar(0.3);
      if (m.emissive) { m.emissive.copy(m.userData.baseEmissive); m.emissiveIntensity = m.userData.baseEI; }
    }
    this.body.position.y = 0; this.body.rotation.set(0.015, 0, -0.03);   // settles askew on a broken track
    this.chest(_v3);
    spawnFlash(_v3, 0xffa040, 1.5, 6.5, 0.55);
    spawnSparks(_v3, 20, 0xffb060, 7);
    spawnSmoke(_v3, 10, 0x2e2a27, 1.0, 4.0, 2.4, 1.2, 2.0, 0.6);
    pulseLight(_v3, 0xff7a30, 60);
    showAlert('TANK DESTROYED', `The crew will have it running again in ${CFG.tank.respawn} s`, 'danger', 3);
    for (const r of raiders) if (r.target === this) { r.target = null; r.retarget = 0; }
    if (hero && dist2D(hero.pos, this.pos) < 30) cam.shake = Math.max(cam.shake, 0.3);
  }
  updateWreck(dt) {
    if ((this.smokeT -= dt) <= 0) {
      this.smokeT = 0.2;
      this.chest(_v3); _v3.y += 0.6;
      spawnSmoke(_v3, 1, 0x26221f, 0.6, 2.6, 2.2, 1.4, 0.5, 0.55);
    }
    if ((this.respawnT -= dt) <= 0) this.repair();
  }
  repair() {
    for (const m of this.mats) m.color.copy(m.userData.baseColor);
    this.alive = true; this.hp = this.maxHp; this.lastHit = -99;
    this.speed = 0; this.goal = null; this.route = []; this.turretYaw = 0; this.kick = 9; this.cd = 0;
    this.body.position.y = 0; this.body.rotation.set(0, 0, 0);
    if (this.head) { setPivotYaw(this.head, 0); this.head.position.copy(this.headBase); }
    this.setNavBlock(false);
    this.place(TANK_LANE[0].x, TANK_LANE[0].z, TANK_FACE);
    this.chest(_v2); _v2.y += 1.2;
    floatText('Tank repaired', _v2, 'good', 1.8);
  }
}
function damageVehicle(v, dmg, at) {
  if (!v.alive) return;
  v.hp = Math.max(0, v.hp - dmg); v.lastHit = simTime;
  if (simTime - v.lastFlashT >= 0.25) { v.flash = HIT_FLASH; v.lastFlashT = simTime; }
  _v2.copy(at); _v2.y += 1.2;
  floatText(`-${Math.round(dmg)}`, _v2, 'hdmg', 0.9);
  if (v.hp <= 0) v.wreck();
}

// =============================================================================
// 14. SIMULATION LOOP (deterministic stepping for pause / step capture)
// =============================================================================
let simTime = 0, frameNo = 0, paused = false, ready = false, lastNow = 0;
let fpsAcc = 0, fpsFrames = 0, fps = 0;
let activeManifest = DEFAULT_MANIFEST;

function simulate(dt) {
  simTime += dt;
  updateHero(dt);
  for (const u of crew) updateCrewMember(u, dt);
  for (const r of raiders) if (r.active) updateRaider(r, dt);
  updateTurret(dt);
  if (tank) tank.update(dt);
  for (const u of allUnits) {
    if (!u.active) continue;
    u.update(dt);
    if (!u.alive) updateDeadUnit(u, dt);
  }
  separateUnits();
  for (const b of buildings) updateBuildingLife(b, simTime, dt);
  updateFx(dt);
  updateEconomy(dt);
  updateRaidClock(dt);
  updateHover(dt);
  tickHud(dt);
  updateCamera(dt);
}
function advance(dt) {
  let left = Math.max(0, dt);
  while (left > 1e-9) { const h = Math.min(left, 1 / 30); simulate(h); left -= h; }
}
function renderFrame() {
  skyGroup.position.copy(camera.position);
  updateShadowFrustum();
  renderer.info.reset();
  if (composer) composer.render();
  else renderer.render(scene, camera);
  renderHud();
  frameNo++;
}
function loop(now) {
  requestAnimationFrame(loop);
  const raw = Math.max(0, (now - lastNow) / 1000);
  const dt = Math.min(raw, 0.1);
  lastNow = now;
  if (!ready || paused) return;
  fpsAcc += raw; fpsFrames++;
  if (fpsAcc >= 0.5) { fps = fpsFrames / fpsAcc; fpsAcc = 0; fpsFrames = 0; }
  advance(dt);
  renderFrame();
}

// =============================================================================
// 15. BOOT & TEST HOOKS (window.__LL)
// =============================================================================
async function loadManifest() {
  try {
    const r = await fetch(ASSET_BASE + 'manifest.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const m = await r.json();
    return {
      characters: { ...DEFAULT_MANIFEST.characters, ...(m.characters || {}) },
      units: { ...DEFAULT_MANIFEST.units, ...(m.units || {}) },
      buildings: { ...(m.buildings || {}) },
      vehicles: { ...(m.vehicles || {}) },
    };
  } catch (err) {
    console.warn('[LL] manifest.json unavailable, using built-in defaults:', err.message);
    return DEFAULT_MANIFEST;
  }
}

async function prewarm() {
  const shown = [];
  for (const r of raiders) { r.root.visible = true; r.root.position.set(0, -30, 0); shown.push(r.root); }
  for (const b of fx.bolts) { b.mesh.visible = true; shown.push(b.mesh); }
  for (const f of fx.flashes.slice(0, 2)) { f.s.visible = true; shown.push(f.s); }
  for (const o of [fx.smoke[0].s, ...fx.pings]) { o.visible = true; shown.push(o); }
  for (const s of fx.shocks) { s.m.visible = true; shown.push(s.m); }
  for (const u of allUnits) if (u.sidearm) { u.sidearm.visible = true; shown.push(u.sidearm); }   // the assault's hammer
  fx.moveRing.visible = fx.targetRing.visible = fx.bldFrame.visible = true;
  shown.push(fx.moveRing, fx.targetRing, fx.bldFrame);
  // crew in their faded (transparent) variant too, so the first camera fade or death fade
  // doesn't stall on a shader compile
  const crewUnits = allUnits.filter((u) => u.kind !== 'raider');
  for (const u of crewUnits) u.setOpacity(0.5);
  // compiled for the target the scene really draws into: with bloom that is the composer's linear,
  // un-tone-mapped buffer, and a program built for the canvas (sRGB, tone-mapped) isn't reused there
  const target = composer ? composer.readBuffer : null;
  const compile = async () => {
    renderer.setRenderTarget(target);
    try { await renderer.compileAsync(scene, camera); } catch (_) { renderer.compile(scene, camera); }
    renderer.setRenderTarget(null);
  };
  await compile();
  for (const u of crewUnits) u.setOpacity(1);
  await compile();
  for (const o of shown) o.visible = false;
}

function unitInfo(u) {
  return {
    id: u.id, name: u.name, role: u.role, kind: u.kind, alive: u.alive,
    x: +u.pos.x.toFixed(2), z: +u.pos.z.toFixed(2), hp: Math.ceil(u.hp), maxHp: u.maxHp,
    state: u.state, clip: u.curClip, speed: +u.speed.toFixed(2), mode: u.mode, job: u.job,
    target: u.target ? u.target.id : u.engage ? u.engage.id : null,
  };
}
function tankInfo() {
  if (!tank) return null;
  return {
    alive: tank.alive, hp: Math.ceil(tank.hp), maxHp: tank.maxHp, x: +tank.pos.x.toFixed(2), z: +tank.pos.z.toFixed(2),
    yawDeg: +(tank.yaw / DEG).toFixed(1), turretYawDeg: +(tank.turretYaw / DEG).toFixed(1), goal: tank.goal, route: tank.route.length,
    speed: +tank.speed.toFixed(2), target: tank.target ? tank.target.id : null, respawnIn: tank.alive ? 0 : +tank.respawnT.toFixed(1),
    hull: { cx: +tank.cx.toFixed(2), cz: +tank.cz.toFixed(2), hx: +tank.hx.toFixed(2), hz: +tank.hz.toFixed(2), height: +tank.height.toFixed(2) },
  };
}
function snapshot() {
  const info = renderer.info;
  return {
    ready, paused, version: VERSION, t: +simTime.toFixed(3), frame: frameNo, fps: +fps.toFixed(1), bloom: BLOOM,
    resources: Object.fromEntries(RES_KEYS.map((k) => [k, Math.floor(res[k])])),
    rates: Object.fromEntries(RES_KEYS.map((k) => [k, +rates[k].toFixed(3)])),
    raid: { active: raid.active, wave: raid.wave, nextIn: +raid.timer.toFixed(1), alive: raidersAlive(), kills: raid.kills, loot: raid.loot },
    hero: hero ? { ...unitInfo(hero), engage: hero.engage ? hero.engage.id : null, run: runToggle } : null,
    units: [hero, ...crew].filter(Boolean).map(unitInfo),
    raiders: raiders.filter((r) => r.active).map(unitInfo),
    boss: ((b) => (b ? { ...unitInfo(b), enraged: !!b.enraged, roaring: b.roarT > 0 } : null))(raiders.find((r) => r.isBoss && r.active)),
    tank: tankInfo(),
    buildings: buildings.map((b) => ({ id: b.id, name: b.name, level: b.level, hp: Math.ceil(b.hp), maxHp: b.maxHp, disabled: b.disabled, standIn: b.standIn, x: b.x, z: b.z })),
    turret: { yawDeg: +(turretState.yaw / DEG).toFixed(1), target: turretState.target ? turretState.target.id : null, firing: turretState.firing > 0, hasHead: !!(buildingById.turret && buildingById.turret.nodes.turret_head), muzzles: !!(buildingById.turret && buildingById.turret.nodes.muzzle_L && buildingById.turret.nodes.muzzle_R) },
    bolts: fx.bolts.filter((b) => b.active).length,
    selected: { building: cardBuilding ? cardBuilding.id : null, target: selectedRaider ? selectedRaider.id : null },
    camera: { yawDeg: +(cam.yaw / DEG).toFixed(1), pitchDeg: +(cam.pitch / DEG).toFixed(1), dist: +cam.dist.toFixed(2), effDist: +cam.eff.toFixed(2), position: camera.position.toArray().map((v) => +v.toFixed(2)) },
    assets: {
      character: Object.fromEntries(Object.entries(protos).map(([k, p]) => [k, { file: p.def.file, nativeHeight: +p.nativeHeight.toFixed(3), clips: Object.fromEntries(Object.entries(p.map).map(([s, c]) => [s, Array.isArray(c) ? c.map((x) => x.name) : c.name])) }])),
      buildingsLoaded: buildings.filter((b) => !b.standIn).map((b) => b.id),
      standIns: buildings.filter((b) => b.standIn).map((b) => b.id),
      vehicles: tank ? [tank.key] : [],
    },
    renderer: { calls: info.render.calls, triangles: info.render.triangles, geometries: info.memory.geometries, textures: info.memory.textures, programs: info.programs ? info.programs.length : 0 },
  };
}

function setCameraApi(yawDeg, pitchDeg, dist) {
  cam.lastDrag = simTime;   // scripted framing counts as the player's choice (no auto-framing)
  if (Number.isFinite(+yawDeg)) cam.yawT = +yawDeg * DEG;
  if (Number.isFinite(+pitchDeg)) cam.pitchT = clamp(+pitchDeg, CFG.cam.minPitch, CFG.cam.maxPitch) * DEG;
  if (Number.isFinite(+dist)) cam.distT = clamp(+dist, CFG.cam.minDist, CFG.cam.maxDist);
  updateCamera(0, true);
  return { yawDeg: +(cam.yaw / DEG).toFixed(2), pitchDeg: +(cam.pitch / DEG).toFixed(2), dist: +cam.dist.toFixed(2) };
}
// id: a building id, a raider's unit id, 'raider' (the nearest to Vara) or 'boss'
function selectApi(id) {
  if (id === null || id === undefined || id === '') { closeCard(); clearTarget(); return true; }
  if (buildingById[id]) { openCard(buildingById[id]); return true; }
  const r = id === 'raider' ? (hero ? nearestRaider(hero.pos.x, hero.pos.z, 1e9) : null)
    : raiders.find((u) => u.active && u.alive && (u.id === id || (id === 'boss' && u.isBoss)));
  return r ? targetRaider(r) : false;
}

window.__LL = {
  ready: false,
  version: VERSION,
  raid: () => startRaid('api'),
  // the Conqueror walks in from `dist` m north (default CFG.boss.spawnDist); returns its unit id
  spawnBoss: (dist) => { const b = spawnBoss(Number.isFinite(+dist) && +dist > 0 ? +dist : CFG.boss.spawnDist); return b ? b.id : null; },
  tank: () => tankInfo(),
  state: () => snapshot(),
  moveHeroTo: (x, z) => commandMove(+x, +z, true),
  setCamera: (yawDeg, pitchDeg, dist) => setCameraApi(yawDeg, pitchDeg, dist),
  select: (id) => selectApi(id),
  pause: (on = true) => { paused = !!on; if (!paused) lastNow = performance.now(); return paused; },
  step: (dt = 1 / 60) => {
    if (!ready) return null;
    advance(+dt || 0);
    renderFrame();
    return +simTime.toFixed(4);
  },
  // extras for tests and captures
  setRun: (on = true) => { runToggle = !!on; return runToggle; },
  upgrade: (id) => upgradeBuilding(buildingById[id]),
  teleportHero: (x, z) => { if (!hero) return false; hero.stop(); hero.root.position.set(+x, standY(+x, +z), +z); updateCamera(0, true); return true; },
  // Deal damage to a building (by id), the tank ('tank') or a unit (by unit id / role / 'hero' /
  // 'boss'); returns remaining hp.
  hurt: (id, amount) => {
    const dmg = Math.max(0, +amount || 0);
    const b = buildingById[id];
    if (b) { damageBuilding(b, dmg, _v1.set(b.x, b.def.height * 0.5, b.z)); return Math.ceil(b.hp); }
    if (id === 'tank') { if (!tank || !tank.alive) return null; damageVehicle(tank, dmg, tank.chest(_v1)); return Math.ceil(tank.hp); }
    const u = allUnits.find((x) => x.active && x.alive && (x.id === id || x.role === id || (id === 'hero' && x === hero) || (id === 'boss' && x.isBoss)));
    if (!u) return null;
    damageUnit(u, dmg, null);
    return Math.ceil(Math.max(0, u.hp));
  },
  // CSS-pixel screen position of a building (by id), the tank or a unit (by unit id / role / 'hero' /
  // 'boss'), or null.
  screenOf: (id) => {
    const b = buildingById[id];
    const u = b || id === 'tank' ? null : allUnits.find((x) => x.active && (x.id === id || x.role === id || (id === 'hero' && x === hero) || (id === 'boss' && x.isBoss)));
    if (b) _v1.set(b.x, b.def.height * 0.35, b.z);
    else if (id === 'tank' && tank) _v1.set(tank.pos.x, tank.pos.y + tank.height * 0.5, tank.pos.z);
    else if (u) _v1.set(u.pos.x, u.pos.y + u.height * 0.55, u.pos.z);
    else return null;
    _v1.project(camera);
    if (_v1.z > 1) return null;
    const r = renderer.domElement.getBoundingClientRect();
    return { x: Math.round(r.left + (_v1.x + 1) / 2 * r.width), y: Math.round(r.top + (1 - _v1.y) / 2 * r.height) };
  },
  // Live references for test probes and capture scripts (read them; don't keep them).
  internals: () => ({ THREE, scene, camera, renderer, composer, bloomPass, CFG, buildings, buildingById, hero, crew, raiders, allUnits, turretState, fx, navBoxes, circleObstacles, lampPosts, cam, standY, groundHeight, protos, tank, BOLT }),
};

async function boot() {
  uiInit();
  bindInput();
  setLoading('Reading manifest', 0.04);
  activeManifest = await loadManifest();
  initTextures();
  initMaterials();
  buildWorld();
  setLoading('Loading crew and structures', 0.12);
  let done = 0;
  const usedModels = [...new Set(Object.values(activeManifest.units).map((u) => u.model || 'crew_robot'))];
  if (!usedModels.includes('crew_robot')) usedModels.push('crew_robot');
  const vehKeys = Object.keys(activeManifest.vehicles || {});
  const total = usedModels.length + BUILDINGS.length + vehKeys.length;
  const tick = () => setLoading('Loading crew and structures', 0.12 + 0.72 * (++done / total));
  const charJobs = usedModels.map(async (key) => {
    const def = activeManifest.characters[key];
    if (!def) { console.warn(`[LL] manifest has no character "${key}"`); tick(); return; }
    try { protos[key] = await loadCharacterProto(key, def); }
    catch (err) {
      if (key === 'crew_robot') throw err;
      console.warn(`[LL] could not load ${def.file}; falling back to crew_robot.`, err.message);
    }
    tick();
  });
  const bldJobs = BUILDINGS.map((def) => loadBuildingModel(def, activeManifest).then((r) => { tick(); return r; }));
  // vehicles are optional: one that fails to load stays out of the game
  const vehJobs = vehKeys.map(async (key) => {
    const def = activeManifest.vehicles[key];
    try { return await loadGLTF(ASSET_BASE + def.file); }
    catch (err) { console.warn(`[LL] vehicle ${key}: could not load ${def.file} (${err && err.message ? err.message.split('\n')[0] : err}); it stays out of the game.`); return null; }
    finally { tick(); }
  });
  const [, models, vehModels] = await Promise.all([Promise.all(charJobs), Promise.all(bldJobs), Promise.all(vehJobs)]);
  BUILDINGS.forEach((def, i) => {
    try { createBuilding(def, models[i]); }
    catch (err) {
      if (!models[i]) throw err;
      console.warn(`[LL] ${models[i].file} could not be set up (${err.message}); using a procedural stand-in.`);
      createBuilding(def, null);
    }
  });
  navBuild();
  makeFx();
  createUnits();
  const ti = vehKeys.indexOf('tank');
  if (ti >= 0 && vehModels[ti]) {
    try { tank = new Vehicle('tank', activeManifest.vehicles.tank, vehModels[ti]); }
    catch (err) { console.warn('[LL] the tank could not be set up:', err.message); tank = null; }
  }
  setLoading('Compiling shaders', 0.9);
  await prewarm();
  updateCamera(0, true);
  renderFrame();
  // ?paused boots with the simulation paused (deterministic captures drive it with __LL.step)
  if (/[?&]paused(=|&|$)/.test(location.search)) paused = true;
  ready = true;
  window.__LL.ready = true;
  setLoading('Ready', 1);
  ui.loading.classList.add('done');
  lastNow = performance.now();
  requestAnimationFrame(loop);
}

boot().catch((err) => {
  console.error('[LL] boot failed:', err);
  if (ui.loading) { ui.loading.classList.add('error'); ui.loadingMsg.textContent = 'Failed to start: ' + (err && err.message ? err.message : err); }
});
