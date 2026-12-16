// Placeholder art: every asset slot without a delivered model is drawn from a procedural "shape"
// built out of simple primitives. Each shape is modelled at its slot's spec size (footprint and
// height, base at y = 0, front toward +Z), coloured from the owner's palette, and merged into one
// mesh per material, so a whole fort costs a handful of draw calls. Materials and their canvas
// textures (riveted panels with rust, hazard stripes, cloth, grit) are shared by every shape;
// colours live in vertex colours, so the materials never depend on the palette. A delivered GLB
// replaces a placeholder without any change here (see render/assets.js).
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { Rng, hash32, hashStr } from '../core/rng.js';
import { hexToLinear, clamp, smoothstep } from '../core/math.js';

const PI = Math.PI, TAU = Math.PI * 2, HP = Math.PI / 2;

// ---------------------------------------------------------------------------------------------
// Colours: linear RGB arrays (vertex colours are linear). Glow colours may exceed 1 so they bloom.

const L = (hex) => hexToLinear(hex);
const G = (c, f = 2) => [c[0] * f, c[1] * f, c[2] * f];
const sh = G;
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

const C = {
  steelD: L('#222428'), steel: L('#383b40'), steelL: L('#5f646b'), gun: L('#2b2d31'),
  rust: L('#5a321e'), rustL: L('#86491f'), rustD: L('#38211a'),
  concrete: L('#5a5752'), concreteD: L('#3b3936'),
  black: L('#0c0c0e'), dark: L('#151518'),
  bone: L('#c9bd9c'), boneD: L('#8c8068'), hide: L('#5e402e'), hideD: L('#3b2a20'),
  soil: L('#2d2722'), ash: L('#3b3735'),
  white: [1, 1, 1], offWhite: L('#d6d3ca'), ruin: L('#8f8e88'), ruinD: L('#5c5b57'),
  amber: L('#ffb35c'), fire: L('#ff7a2a'), flame: L('#ffb347'), red: L('#ff3b2a'), cyan: L('#5ee8f6'),
  plant: L('#3d7428'), leaf: L('#6aa83a'), orange: L('#c8651c'), yellow: L('#d9a41c'), screen: L('#6ad8ff'),
};

/** Palette used for unowned parts: dark gunmetal, faded amber trim, amber lamps. */
const NEUTRAL = { primary: L('#46494e'), secondary: L('#8c6238'), glow: L('#ffb35c') };

function toLinear(v, fallback) {
  if (Array.isArray(v) && v.length >= 3 && v.every(Number.isFinite)) return [v[0], v[1], v[2]];
  if (v && v.isColor) return [v.r, v.g, v.b];
  if (typeof v === 'string' && /^#?[0-9a-f]{3,6}$/i.test(v)) return hexToLinear(v);
  if (typeof v === 'number' && Number.isFinite(v)) return hexToLinear('#' + (v >>> 0).toString(16).padStart(6, '0'));
  return fallback;
}

/**
 * A palette in the form the shapes use: `{ primary, secondary, glow }` as linear [r, g, b] arrays plus
 * a cache `key`. Accepts linear arrays (the contract's form), THREE.Color or '#rrggbb' strings; null
 * gives the neutral greys used for unowned parts.
 * @param {{ primary?: any, secondary?: any, glow?: any }|null} p
 * @returns {{ primary: number[], secondary: number[], glow: number[], key: string }}
 */
export function normalizePalette(p) {
  const src = p || NEUTRAL;
  const primary = toLinear(src.primary, NEUTRAL.primary);
  const secondary = toLinear(src.secondary, NEUTRAL.secondary);
  const glow = toLinear(src.glow, NEUTRAL.glow);
  const key = p ? [...primary, ...secondary, ...glow].map((v) => Math.round(v * 1000)).join(',') : 'neutral';
  return { primary, secondary, glow, key };
}

// ---------------------------------------------------------------------------------------------
// Canvas textures, made once (seeded, so every run draws the same plating).

let TEX = null;
function textures() {
  if (!TEX) {
    TEX = {
      panel: panelTex(101, false), sleek: panelTex(102, true), hazard: hazardTex(103),
      cloth: clothTex(104), grit: gritTex(105), organic: organicTex(106),
    };
  }
  return TEX;
}

function canvas(w, h) {
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  return cv;
}

function finishTex(cv) {
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

const grey = (v) => `rgb(${v | 0},${v | 0},${v | 0})`;

// draws at the 9 wrapped offsets, so marks crossing an edge continue on the far side (seamless tiles)
function wrap9(S, fn) {
  for (const ox of [-S, 0, S]) for (const oy of [-S, 0, S]) fn(ox, oy);
}

function noisePass(g, W, H, amt, rng) {
  const img = g.getImageData(0, 0, W, H), a = img.data;
  for (let i = 0; i < a.length; i += 4) {
    const n = (rng.next() - 0.5) * amt;
    a[i] += n; a[i + 1] += n; a[i + 2] += n;
  }
  g.putImageData(img, 0, 0);
}

function blotches(g, S, rng, n, rgb, rMin, rMax, aMin, aMax) {
  for (let i = 0; i < n; i++) {
    const cx = rng.range(0, S), cy = rng.range(0, S), rad = rng.range(rMin, rMax), a = rng.range(aMin, aMax);
    wrap9(S, (ox, oy) => {
      const grd = g.createRadialGradient(cx + ox, cy + oy, 0, cx + ox, cy + oy, rad);
      grd.addColorStop(0, `rgba(${rgb},${a})`);
      grd.addColorStop(1, `rgba(${rgb},0)`);
      g.fillStyle = grd;
      g.fillRect(cx + ox - rad, cy + oy - rad, rad * 2, rad * 2);
    });
  }
}

// Riveted plating 2 m square: staggered panels, dark seams with a light bevel, grime streaks and
// rust; `clean` is the Ascendancy's seamless white composite (faint seams, no rust).
function panelTex(seed, clean) {
  const S = 256, cv = canvas(S, S), g = cv.getContext('2d'), r = new Rng(seed);
  const base = clean ? 242 : 228;
  g.fillStyle = grey(base);
  g.fillRect(0, 0, S, S);
  const rh = S / 4;
  for (let row = 0; row < 4; row++) {
    const y = row * rh;
    let x = r.int(0, 3) * 32, left = S;
    while (left > 0) {
      const pw = Math.min(left, r.pick([64, 96, 128]));
      const tone = base + (clean ? r.int(-5, 3) : r.int(-18, 6));
      const px = x;
      wrap9(S, (ox, oy) => {
        g.fillStyle = grey(tone);
        g.fillRect(px + ox, y + oy, pw, rh);
        g.fillStyle = clean ? 'rgba(0,0,0,0.13)' : 'rgba(0,0,0,0.55)';
        g.fillRect(px + ox, y + oy, pw, 2);
        g.fillRect(px + ox, y + oy, 2, rh);
        g.fillStyle = 'rgba(255,255,255,0.2)';
        g.fillRect(px + ox + 2, y + oy + 2, pw - 3, 1);
        g.fillRect(px + ox + 2, y + oy + 2, 1, rh - 3);
        if (!clean) {
          g.fillStyle = 'rgba(0,0,0,0.4)';
          for (const [qx, qy] of [[5, 6], [pw - 7, 6], [5, rh - 7], [pw - 7, rh - 7]]) g.fillRect(px + ox + qx, y + oy + qy, 2, 2);
        }
      });
      x += pw; left -= pw;
    }
  }
  if (!clean) {
    g.globalCompositeOperation = 'multiply';
    for (let i = 0; i < 46; i++) {
      const sx = r.int(0, S - 1), sy = r.int(0, 3) * rh + 2, len = r.int(12, 56), wd = r.int(1, 4), a = r.range(0.1, 0.3);
      wrap9(S, (ox, oy) => {
        const grd = g.createLinearGradient(0, sy + oy, 0, sy + oy + len);
        grd.addColorStop(0, `rgba(60,52,44,${a})`);
        grd.addColorStop(1, 'rgba(60,52,44,0)');
        g.fillStyle = grd;
        g.fillRect(sx + ox, sy + oy, wd, len);
      });
    }
    blotches(g, S, r, 30, '150,74,30', 4, 24, 0.25, 0.65);
    blotches(g, S, r, 12, '90,80,70', 10, 40, 0.15, 0.35);
    g.globalCompositeOperation = 'source-over';
    g.strokeStyle = 'rgba(255,240,220,0.16)';
    g.lineWidth = 1;
    for (let i = 0; i < 26; i++) {
      const x0 = r.range(0, S), y0 = r.range(0, S), dx = r.range(-14, 14), dy = r.range(-4, 4);
      g.beginPath(); g.moveTo(x0, y0); g.lineTo(x0 + dx, y0 + dy); g.stroke();
    }
  }
  noisePass(g, S, S, clean ? 5 : 20, r);
  return finishTex(cv);
}

// Diagonal yellow-and-black warning stripes, 1.2 m a tile, scuffed.
function hazardTex(seed) {
  const S = 128, cv = canvas(S, S), g = cv.getContext('2d'), r = new Rng(seed);
  const img = g.createImageData(S, S), a = img.data;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const i = (y * S + x) * 4, on = ((x + y) & 63) < 32, n = (r.next() - 0.5) * 22;
      a[i] = (on ? 222 : 30) + n; a[i + 1] = (on ? 168 : 28) + n; a[i + 2] = (on ? 30 : 26) + n; a[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  g.globalCompositeOperation = 'multiply';
  blotches(g, S, r, 14, '90,80,70', 4, 18, 0.25, 0.55);
  g.globalCompositeOperation = 'source-over';
  g.strokeStyle = 'rgba(40,36,32,0.5)';
  for (let i = 0; i < 18; i++) {
    const x0 = r.range(0, S), y0 = r.range(0, S);
    g.beginPath(); g.moveTo(x0, y0); g.lineTo(x0 + r.range(-10, 10), y0 + r.range(-3, 3)); g.stroke();
  }
  return finishTex(cv);
}

// Heavy canvas: vertical folds, weave, stains (1.6 m a tile; banners hang along v).
function clothTex(seed) {
  const S = 128, cv = canvas(S, S), g = cv.getContext('2d'), r = new Rng(seed);
  const img = g.createImageData(S, S), a = img.data;
  for (let x = 0; x < S; x++) {
    const u = (x / S) * TAU;
    const fold = 0.84 + 0.16 * Math.sin(u * 3 + 0.9 * Math.sin(u * 2));
    for (let y = 0; y < S; y++) {
      const i = (y * S + x) * 4;
      const weave = ((x + y) & 1) ? 6 : -6;
      const v = 236 * fold + weave + (r.next() - 0.5) * 14;
      a[i] = v; a[i + 1] = v; a[i + 2] = v; a[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  g.globalCompositeOperation = 'multiply';
  blotches(g, S, r, 10, '110,96,80', 6, 22, 0.2, 0.45);
  g.globalCompositeOperation = 'source-over';
  return finishTex(cv);
}

// Rock and stone grit: speckle, a few dark cracks, light flecks.
function gritTex(seed) {
  const S = 128, cv = canvas(S, S), g = cv.getContext('2d'), r = new Rng(seed);
  g.fillStyle = grey(214);
  g.fillRect(0, 0, S, S);
  g.globalCompositeOperation = 'multiply';
  blotches(g, S, r, 26, '120,114,108', 6, 26, 0.2, 0.5);
  g.globalCompositeOperation = 'source-over';
  g.strokeStyle = 'rgba(20,18,16,0.55)';
  g.lineWidth = 1;
  for (let i = 0; i < 9; i++) {
    let x = r.range(0, S), y = r.range(0, S);
    g.beginPath(); g.moveTo(x, y);
    for (let s = 0; s < 6; s++) { x += r.range(-9, 9); y += r.range(-9, 9); g.lineTo(x, y); }
    g.stroke();
  }
  noisePass(g, S, S, 46, r);
  return finishTex(cv);
}

// Hive flesh: mottled cells and paler veins.
function organicTex(seed) {
  const S = 128, cv = canvas(S, S), g = cv.getContext('2d'), r = new Rng(seed);
  g.fillStyle = grey(226);
  g.fillRect(0, 0, S, S);
  g.globalCompositeOperation = 'multiply';
  blotches(g, S, r, 40, '96,104,80', 4, 14, 0.35, 0.7);
  g.globalCompositeOperation = 'source-over';
  g.strokeStyle = 'rgba(255,255,230,0.22)';
  g.lineWidth = 1.5;
  for (let i = 0; i < 12; i++) {
    let x = r.range(0, S), y = r.range(0, S);
    g.beginPath(); g.moveTo(x, y);
    for (let s = 0; s < 8; s++) { x += r.range(-8, 8); y += r.range(-8, 8); g.lineTo(x, y); }
    g.stroke();
  }
  noisePass(g, S, S, 14, r);
  return finishTex(cv);
}

// ---------------------------------------------------------------------------------------------
// Materials: one shared instance per key, palette-independent (colour comes from vertex colours).
// `tile` is metres per texture repeat for the box-projected UVs; `ao: false` skips the ground
// darkening; `shadow: false` parts neither cast nor receive shadows.

const MAT_DEFS = {
  metal: { tex: 'panel', tile: 2.0, metalness: 0.45, roughness: 0.56 },
  paint: { tex: 'panel', tile: 2.0, metalness: 0.15, roughness: 0.66 },
  hazard: { tex: 'hazard', tile: 1.2, metalness: 0.2, roughness: 0.62 },
  sleek: { tex: 'sleek', tile: 3.0, metalness: 0.18, roughness: 0.32 },
  stone: { tex: 'grit', tile: 2.4, metalness: 0.0, roughness: 0.94, flat: true },
  gloss: { tex: 'grit', tile: 5.0, metalness: 0.55, roughness: 0.26, flat: true },
  organic: { tex: 'organic', tile: 2.2, metalness: 0.0, roughness: 0.5 },
  ore: { tex: 'grit', tile: 1.2, metalness: 0.85, roughness: 0.32, flat: true },
  cloth: { tex: 'cloth', tile: 1.6, metalness: 0.0, roughness: 0.92, double: true },
  glass: { tile: 1, ao: false, shadow: false },
  crystal: { tile: 1, ao: false },
  glow: { tile: 1, ao: false, shadow: false, basic: true },
};

const MATERIALS = new Map();

/**
 * The shared material for a placeholder material key (metal, paint, hazard, sleek, stone, gloss,
 * organic, ore, cloth, glass, crystal, glow). Never dispose it: every placeholder uses it.
 * @param {string} key
 * @returns {THREE.Material}
 */
export function placeholderMaterial(key) {
  let m = MATERIALS.get(key);
  if (m) return m;
  const def = MAT_DEFS[key] || MAT_DEFS.metal;
  if (key === 'glow') {
    m = new THREE.MeshBasicMaterial({ vertexColors: true });
  } else if (key === 'glass') {
    m = new THREE.MeshStandardMaterial({
      vertexColors: true, transparent: true, opacity: 0.4, metalness: 0.1, roughness: 0.06,
      depthWrite: false, side: THREE.DoubleSide, emissive: 0x07262c,
    });
  } else if (key === 'crystal') {
    m = new THREE.MeshStandardMaterial({
      vertexColors: true, flatShading: true, metalness: 0.05, roughness: 0.14,
      emissive: 0x0b4a52, transparent: true, opacity: 0.9,
    });
  } else {
    m = new THREE.MeshStandardMaterial({
      vertexColors: true, map: textures()[def.tex], metalness: def.metalness, roughness: def.roughness,
      flatShading: !!def.flat, side: def.double ? THREE.DoubleSide : THREE.FrontSide,
    });
  }
  m.name = `placeholder:${key}`;
  m.userData.shared = true;
  MATERIALS.set(key, m);
  return m;
}

/** Whether meshes of a placeholder material key cast and receive shadows. */
export function placeholderShadows(key) {
  return (MAT_DEFS[key] || MAT_DEFS.metal).shadow !== false;
}

// ---------------------------------------------------------------------------------------------
// Kit: collects transformed primitives per material and bakes them into merged geometries with
// position, normal, box-projected uv (metres / tile, so texel density matches across parts) and
// vertex colour (darkened near the ground as cheap ambient occlusion).

const UP = new THREE.Vector3(0, 1, 0), ONE = new THREE.Vector3(1, 1, 1);
const _m = new THREE.Matrix4(), _mw = new THREE.Matrix4();
const _q = new THREE.Quaternion(), _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _p = new THREE.Vector3(), _s = new THREE.Vector3(), _v = new THREE.Vector3();

// translation, then yaw / pitch / roll (YXZ) about that point, then scale
function M(x = 0, y = 0, z = 0, ry = 0, rx = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  _e.set(rx, ry, rz, 'YXZ');
  _q.setFromEuler(_e);
  return _m.compose(_p.set(x, y, z), _q, _s.set(sx, sy, sz));
}

class Kit {
  /** @param {number} aoH height (metres) over which the ground darkening fades out */
  constructor(aoH = 1.2) {
    this.recs = new Map();
    this.stack = [new THREE.Matrix4()];
    this.aoH = aoH;
    this.n = 0;
  }

  get top() { return this.stack[this.stack.length - 1]; }

  /** Enters a frame: move to (x, y, z), turn (YXZ), scale. Everything added until pop() uses it. */
  push(x = 0, y = 0, z = 0, ry = 0, rx = 0, rz = 0, sx = 1, sy = sx, sz = sx) {
    this.stack.push(this.top.clone().multiply(M(x, y, z, ry, rx, rz, sx, sy, sz)));
    return this;
  }

  pop() {
    if (this.stack.length > 1) this.stack.pop();
    return this;
  }

  /** Adds a geometry (taken over) in colour `col`, transformed by `m` (or nothing) inside the frame. */
  put(mat, geo, col, m = null) {
    let g = geo;
    if (g.index) { g = geo.toNonIndexed(); geo.dispose(); }
    _mw.copy(this.top);
    if (m) _mw.multiply(m);
    g.applyMatrix4(_mw);
    let list = this.recs.get(mat);
    if (!list) this.recs.set(mat, (list = []));
    list.push({ g, col: [col[0], col[1], col[2]], o: this.n++ });
    return this;
  }

  /** Box `w` x `h` x `d`, base centre at (x, y, z), turned about that point. */
  box(mat, col, w, h, d, x = 0, y = 0, z = 0, ry = 0, rx = 0, rz = 0) {
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate(0, h / 2, 0);
    return this.put(mat, g, col, M(x, y, z, ry, rx, rz));
  }

  /** Cylinder (frustum) from radius `rb` at its base (x, y, z) to `rt` at height `h`. */
  cyl(mat, col, rt, rb, h, x = 0, y = 0, z = 0, seg = 12, ry = 0, rx = 0, rz = 0, sx = 1, sz = 1) {
    const g = new THREE.CylinderGeometry(rt, rb, h, seg, 1, false);
    g.translate(0, h / 2, 0);
    return this.put(mat, g, col, M(x, y, z, ry, rx, rz, sx, 1, sz));
  }

  cone(mat, col, r, h, x = 0, y = 0, z = 0, seg = 8, ry = 0, rx = 0, rz = 0) {
    return this.cyl(mat, col, 0, r, h, x, y, z, seg, ry, rx, rz);
  }

  /** Sphere or ellipsoid centred at (x, y, z). */
  sph(mat, col, r, x = 0, y = 0, z = 0, sx = 1, sy = 1, sz = 1, ws = 12, hs = 8) {
    return this.put(mat, new THREE.SphereGeometry(r, ws, hs), col, M(x, y, z, 0, 0, 0, sx, sy, sz));
  }

  /** Upper hemisphere, base at y, optionally squashed (`sy`) or cut open (`phiLen` < 2pi). */
  dome(mat, col, r, x = 0, y = 0, z = 0, sy = 1, ws = 16, hs = 6, phiStart = 0, phiLen = TAU, thetaLen = HP) {
    const g = new THREE.SphereGeometry(r, ws, hs, phiStart, phiLen, 0, thetaLen);
    return this.put(mat, g, col, M(x, y, z, 0, 0, 0, 1, sy, 1));
  }

  /** Torus centred at (x, y, z); lies flat by default. */
  torus(mat, col, R, t, x = 0, y = 0, z = 0, rx = HP, ry = 0, rz = 0, rs = 6, ts = 24, arc = TAU) {
    return this.put(mat, new THREE.TorusGeometry(R, t, rs, ts, arc), col, M(x, y, z, ry, rx, rz));
  }

  /** Round rod from a to b (radius r at a, rTop at b). */
  beam(mat, col, ax, ay, az, bx, by, bz, r = 0.08, seg = 6, rTop = r) {
    const dx = bx - ax, dy = by - ay, dz = bz - az, len = Math.hypot(dx, dy, dz);
    if (len < 1e-6) return this;
    const g = new THREE.CylinderGeometry(rTop, r, len, seg, 1, false);
    g.translate(0, len / 2, 0);
    _q.setFromUnitVectors(UP, _v.set(dx / len, dy / len, dz / len));
    return this.put(mat, g, col, _m.compose(_p.set(ax, ay, az), _q, ONE));
  }

  /** Square bar w x t from a to b (girders, rebar, plates seen edge-on). */
  bar(mat, col, ax, ay, az, bx, by, bz, w = 0.2, t = w) {
    const dx = bx - ax, dy = by - ay, dz = bz - az, len = Math.hypot(dx, dy, dz);
    if (len < 1e-6) return this;
    const g = new THREE.BoxGeometry(w, len, t);
    g.translate(0, len / 2, 0);
    _q.setFromUnitVectors(UP, _v.set(dx / len, dy / len, dz / len));
    return this.put(mat, g, col, _m.compose(_p.set(ax, ay, az), _q, ONE));
  }

  /** Prism along X (length `len`, centred) from a profile [[z, y], ...] in the YZ plane. */
  prism(mat, col, prof, len, x = 0, y = 0, z = 0, ry = 0, rx = 0, rz = 0) {
    const shp = new THREE.Shape(prof.map(([pz, py]) => new THREE.Vector2(-pz, py)));
    const g = new THREE.ExtrudeGeometry(shp, { depth: len, bevelEnabled: false });
    g.translate(0, 0, -len / 2);
    g.rotateY(HP);
    return this.put(mat, g, col, M(x, y, z, ry, rx, rz));
  }

  /** Horizontal polygon [[x, z], ...] extruded up by `thick` from y. */
  slab(mat, col, pts, thick, x = 0, y = 0, z = 0, ry = 0, rx = 0, rz = 0) {
    const shp = new THREE.Shape(pts.map(([px, pz]) => new THREE.Vector2(px, -pz)));
    const g = new THREE.ExtrudeGeometry(shp, { depth: thick, bevelEnabled: false });
    g.rotateX(-HP);
    return this.put(mat, g, col, M(x, y, z, ry, rx, rz));
  }

  /** Upright polygon [[x, y], ...] facing +Z, `depth` thick (centred on z); depth 0 = flat sheet. */
  flat(mat, col, pts, x = 0, y = 0, z = 0, ry = 0, rx = 0, rz = 0, depth = 0, holes = null) {
    const shp = new THREE.Shape(pts.map(([px, py]) => new THREE.Vector2(px, py)));
    if (holes) for (const h of holes) shp.holes.push(new THREE.Path(h.map(([px, py]) => new THREE.Vector2(px, py))));
    let g;
    if (depth > 0) {
      g = new THREE.ExtrudeGeometry(shp, { depth, bevelEnabled: false });
      g.translate(0, 0, -depth / 2);
    } else g = new THREE.ShapeGeometry(shp);
    return this.put(mat, g, col, M(x, y, z, ry, rx, rz));
  }

  /**
   * Solid lofted along X through rings `[{ x, p: [[z, y], ...] }]` (same vertex count, convex),
   * capped at both ends unless told otherwise. Hulls, fuselages and nacelles.
   */
  loft(mat, col, rings, capStart = true, capEnd = true) {
    const pos = [];
    const n = rings[0].p.length;
    const P = (ri, i) => [rings[ri].x, rings[ri].p[i][1], rings[ri].p[i][0]];
    const cen = rings.map((r) => {
      let cy = 0, cz = 0;
      for (const [z, y] of r.p) { cz += z; cy += y; }
      return [r.x, cy / n, cz / n];
    });
    const tri = (a, b, c2, ox, oy, oz) => {
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c2[0] - a[0], vy = c2[1] - a[1], vz = c2[2] - a[2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      if (nx * ox + ny * oy + nz * oz < 0) pos.push(...a, ...c2, ...b);
      else pos.push(...a, ...b, ...c2);
    };
    for (let r = 0; r < rings.length - 1; r++) {
      const cy = (cen[r][1] + cen[r + 1][1]) / 2, cz = (cen[r][2] + cen[r + 1][2]) / 2;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const a = P(r, i), b = P(r, j), c2 = P(r + 1, j), d = P(r + 1, i);
        const my = (a[1] + b[1] + c2[1] + d[1]) / 4, mz = (a[2] + b[2] + c2[2] + d[2]) / 4;
        tri(a, b, c2, 0, my - cy, mz - cz);
        tri(a, c2, d, 0, my - cy, mz - cz);
      }
    }
    const cap = (ri, dir) => {
      for (let i = 0; i < n; i++) tri(cen[ri], P(ri, i), P(ri, (i + 1) % n), dir, 0, 0);
    };
    const s = Math.sign(rings[rings.length - 1].x - rings[0].x) || 1;
    if (capStart) cap(0, -s);
    if (capEnd) cap(rings.length - 1, s);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    return this.put(mat, g, col);
  }

  /** Lumpy rock (jittered icosahedron) centred at (x, y, z). */
  rock(mat, col, r, x = 0, y = 0, z = 0, sx = 1, sy = 1, sz = 1, seed = 1, detail = 0, jit = 0.28, ry = 0) {
    const g = new THREE.IcosahedronGeometry(r, detail);
    const p = g.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const vx = p.getX(i), vy = p.getY(i), vz = p.getZ(i);
      // the same corner hashes to the same jitter in every face that shares it, so the rock stays closed
      const h = hash32(seed, Math.round(vx * 997), Math.round(vy * 991), Math.round(vz * 983));
      const f = 1 + jit * (((h & 1023) / 1023) * 2 - 1);
      p.setXYZ(i, vx * f, vy * f, vz * f);
    }
    g.computeVertexNormals();
    return this.put(mat, g, col, M(x, y, z, ry, 0, 0, sx, sy, sz));
  }

  /** Tapered tube along a Catmull-Rom curve through `pts` ([[x, y, z], ...]), radius r0 -> r1. */
  tube(mat, col, pts, r0, r1, ts = 12, rs = 6) {
    const curve = new THREE.CatmullRomCurve3(pts.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
    const g = new THREE.TubeGeometry(curve, ts, 1, rs, false);
    const p = g.attributes.position;
    for (let i = 0; i <= ts; i++) {
      const t = i / ts, r = r0 + (r1 - r0) * t;
      curve.getPointAt(t, _v);
      for (let j = 0; j <= rs; j++) {
        const k = i * (rs + 1) + j;
        p.setXYZ(k, _v.x + (p.getX(k) - _v.x) * r, _v.y + (p.getY(k) - _v.y) * r, _v.z + (p.getZ(k) - _v.z) * r);
      }
    }
    g.computeVertexNormals();
    return this.put(mat, g, col);
  }

  /** Bakes every material's primitives into one geometry each: `[{ mat, geometry, tris }]`. */
  finish() {
    const out = [];
    for (const [mat, list] of this.recs) {
      const def = MAT_DEFS[mat] || MAT_DEFS.metal;
      const geos = list.map((rec) => bake(rec, def, this.aoH));
      const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
      if (merged !== geos[0]) for (const g of geos) g.dispose();
      for (const rec of list) rec.g.dispose();
      if (!merged) continue;
      merged.computeBoundingBox();
      merged.computeBoundingSphere();
      out.push({ mat, geometry: merged, tris: merged.attributes.position.count / 3 });
    }
    this.recs.clear();
    return out;
  }
}

// One primitive -> a geometry with exactly position, normal, uv, color (all Float32), so any two
// merge (mergeGeometries refuses mismatched attribute sets).
function bake(rec, def, aoH) {
  const src = rec.g, pa = src.attributes.position.array;
  const count = pa.length / 3;
  const pos = new Float32Array(pa);
  let nrm;
  if (src.attributes.normal && src.attributes.normal.count === count) nrm = new Float32Array(src.attributes.normal.array);
  else {
    src.computeVertexNormals();
    nrm = new Float32Array(src.attributes.normal.array);
  }
  const uv = new Float32Array(count * 2), col = new Float32Array(count * 3);
  const inv = 1 / (def.tile || 1);
  const h = hash32(rec.o, 7919);
  const ou = (h & 255) / 256, ov = ((h >>> 8) & 255) / 256;
  for (let t = 0; t < count; t += 3) {
    const i = t * 3;
    const ux = pos[i + 3] - pos[i], uy = pos[i + 4] - pos[i + 1], uz = pos[i + 5] - pos[i + 2];
    const vx = pos[i + 6] - pos[i], vy = pos[i + 7] - pos[i + 1], vz = pos[i + 8] - pos[i + 2];
    const nx = Math.abs(uy * vz - uz * vy), ny = Math.abs(uz * vx - ux * vz), nz = Math.abs(ux * vy - uy * vx);
    for (let k = 0; k < 3; k++) {
      const j = (t + k) * 3, x = pos[j], y = pos[j + 1], z = pos[j + 2];
      let u, v;
      if (ny >= nx && ny >= nz) { u = x; v = z; } else if (nx >= nz) { u = z; v = y; } else { u = x; v = y; }
      uv[(t + k) * 2] = u * inv + ou;
      uv[(t + k) * 2 + 1] = v * inv + ov;
    }
  }
  const noAo = def.ao === false;
  for (let i = 0; i < count; i++) {
    const y = pos[i * 3 + 1];
    const ao = noAo ? 1 : 0.56 + 0.44 * smoothstep(-0.05, aoH, y);
    col[i * 3] = rec.col[0] * ao; col[i * 3 + 1] = rec.col[1] * ao; col[i * 3 + 2] = rec.col[2] * ao;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

// ---------------------------------------------------------------------------------------------
// Shared details used by several shapes.

// runs fn once per side of a square, inside a frame turned so that side faces local +Z
function sides4(k, fn) {
  for (let i = 0; i < 4; i++) { k.push(0, 0, 0, i * HP); fn(i); k.pop(); }
}

const circlePts = (r, n, cx = 0, cy = 0, a0 = 0) => Array.from({ length: n }, (_, i) => {
  const a = a0 + (i / n) * TAU;
  return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
});

// emblem outlines, about 1 m across, centred: arrays of { pts, holes? }
const EMBLEMS = {
  chevrons: [
    { pts: [[-0.5, 0.42], [0, 0.02], [0.5, 0.42], [0.5, 0.22], [0, -0.18], [-0.5, 0.22]] },
    { pts: [[-0.5, 0.0], [0, -0.4], [0.5, 0.0], [0.5, -0.2], [0, -0.6], [-0.5, -0.2]] },
  ],
  star: [{ pts: Array.from({ length: 10 }, (_, i) => { const a = HP + (i / 10) * TAU, r = i % 2 ? 0.2 : 0.5; return [Math.cos(a) * r, Math.sin(a) * r]; }) }],
  ring: [
    { pts: circlePts(0.44, 20), holes: [circlePts(0.29, 20).reverse()] },
    { pts: [[-0.08, -0.62], [0.06, -0.62], [0.08, 0.62], [-0.06, 0.62]] },
  ],
  claw: [-0.26, 0, 0.26].map((x0) => ({ pts: [[x0 + 0.02, 0.55], [x0 + 0.13, 0.5], [x0 - 0.04, -0.1], [x0 - 0.2, -0.55], [x0 - 0.1, -0.12]] })),
  blade: [
    { pts: [[0, 0.66], [0.13, 0.28], [0.07, -0.55], [0, -0.7], [-0.07, -0.55], [-0.13, 0.28]] },
    { pts: [[-0.34, 0.26], [0.34, 0.26], [0.3, 0.14], [-0.3, 0.14]] },
  ],
};

/** Emblem slab, `size` metres across, centred at (x, y, z), thick enough to show on both faces of a cloth. */
function emblem(k, mat, col, name, x, y, z, size, depth = 0.05) {
  const parts = EMBLEMS[name] || EMBLEMS.chevrons;
  for (const e of parts) {
    k.flat(mat, col, e.pts.map(([px, py]) => [px * size, py * size]), x, y, z, 0, 0, 0, depth,
      e.holes ? e.holes.map((hh) => hh.map(([px, py]) => [px * size, py * size])) : null);
  }
}

// outline of a hanging cloth, top edge at y = 0
function clothOutline(style, W, Lc, rng) {
  const hw = W / 2;
  if (style === 'tattered') {
    const pts = [[-hw, 0], [hw, 0], [hw, -Lc * rng.range(0.72, 0.85)]];
    const n = 6;
    for (let i = 1; i < n; i++) pts.push([hw - (i / n) * W, -Lc * (i % 2 ? rng.range(0.82, 1) : rng.range(0.62, 0.78))]);
    pts.push([-hw, -Lc * rng.range(0.7, 0.88)]);
    return pts;
  }
  if (style === 'hide') {
    return Array.from({ length: 12 }, (_, i) => {
      const a = (i / 12) * TAU;
      const f = 1 + 0.1 * Math.sin(a * 3 + 1.3) + 0.06 * Math.sin(a * 5);
      return [Math.cos(a) * hw * f, -Lc / 2 + Math.sin(a) * (Lc / 2) * f];
    });
  }
  return [[-hw, 0], [hw, 0], [hw, -Lc * 0.86], [0, -Lc], [-hw, -Lc * 0.86]];
}

/** A cloth banner hanging from (x, y, z) with its emblem; used on poles and on building fronts. */
function hangBanner(k, c, x, y, z, ry, W, Lc, style = 'plain', emblemName = 'chevrons', emblemCol = null, clothCol = null) {
  k.push(x, y, z, ry);
  k.flat('cloth', clothCol || c.p, clothOutline(style, W, Lc, c.r), 0, 0, 0, 0, 0, 0, 0.03);
  if (emblemName) emblem(k, 'cloth', emblemCol || c.s, emblemName, 0, -Lc * 0.45, 0, W * 0.66);
  if (style === 'plain' || style === 'long') {
    k.box('cloth', c.s, W, 0.1, 0.05, 0, -0.16, 0);
  }
  k.pop();
}

/** Small lamp: housing plus a glowing lens facing +Z. */
function lamp(k, c, x, y, z, ry = 0, col = null, f = 2.6) {
  k.push(x, y, z, ry);
  k.box('metal', C.steelD, 0.34, 0.22, 0.2, 0, 0, 0);
  k.box('glow', G(col || c.g, f), 0.24, 0.12, 0.04, 0, 0.05, 0.1);
  k.pop();
}

/** Row of `n` glowing windows along X, centred at x0, on a face at z (facing +Z). */
function windowRow(k, col, n, gap, ww, wh, x0, y, z, f = 1.6) {
  for (let i = 0; i < n; i++) k.box('glow', G(col, f), ww, wh, 0.05, x0 + (i - (n - 1) / 2) * gap, y, z);
}

/** Lattice mast: `legs` corner rods from radius r0 at y0 to r1 at y1, braced in `levels` bays. */
function lattice(k, mat, col, legs, r0, r1, y0, y1, levels, rod = 0.07, a0 = PI / 4) {
  const pt = (i, t) => {
    const a = a0 + (i / legs) * TAU, r = r0 + (r1 - r0) * t;
    return [Math.sin(a) * r, y0 + (y1 - y0) * t, Math.cos(a) * r];
  };
  for (let i = 0; i < legs; i++) {
    const a = pt(i, 0), b = pt(i, 1);
    k.beam(mat, col, a[0], a[1], a[2], b[0], b[1], b[2], rod * 1.3, 5, rod);
  }
  for (let l = 0; l < levels; l++) {
    const t0 = l / levels, t1 = (l + 1) / levels;
    for (let i = 0; i < legs; i++) {
      const j = (i + 1) % legs;
      const a = pt(i, t0), b = pt(j, t1), c2 = pt(j, t0);
      k.beam(mat, col, a[0], a[1], a[2], b[0], b[1], b[2], rod * 0.55, 4);
      k.beam(mat, col, a[0], a[1], a[2], c2[0], c2[1], c2[2], rod * 0.55, 4);
    }
  }
}

/** Elongated octagon cross-section ([[z, y], ...]) half-width hw, height ht, base at y0. */
function octo(hw, ht, y0 = 0) {
  return [[-hw * 0.68, y0], [hw * 0.68, y0], [hw, y0 + ht * 0.24], [hw, y0 + ht * 0.7],
    [hw * 0.7, y0 + ht], [-hw * 0.7, y0 + ht], [-hw, y0 + ht * 0.7], [-hw, y0 + ht * 0.24]];
}

/** Torn plating and frames around an open hull end at x = xe, flaring outward by `dir` (+1/-1). */
function brokenEnd(k, c, prof, xe, dir, col) {
  const n = prof.length;
  for (let i = 0; i < n; i++) {
    const [z0, y0] = prof[i], [z1, y1] = prof[(i + 1) % n];
    const len = c.r.range(0.8, 3.2);
    const t = c.r.range(0.2, 0.8);
    const z = z0 + (z1 - z0) * t, y = y0 + (y1 - y0) * t;
    const out = 1.0 + c.r.range(0, 0.18);
    k.bar('metal', c.r.chance(0.3) ? C.rustL : col, xe, y, z, xe + dir * len, y * out - (out - 1) * 3, z * out, c.r.range(1.0, 2.2), 0.1);
  }
  // ribs: an octagonal frame a little inside the break and a bent one sticking out
  for (const [xr, f] of [[xe - dir * 0.4, 1.0], [xe + dir * 0.9, 0.97]]) {
    for (let i = 0; i < n; i++) {
      if (f < 1 && c.r.chance(0.35)) continue;
      const [z0, y0] = prof[i], [z1, y1] = prof[(i + 1) % n];
      k.bar('metal', C.steelD, xr, y0 * f, z0 * f, xr, y1 * f, z1 * f, 0.35, 0.35);
    }
  }
  // decks inside, sparks where cables tore
  const ymax = Math.max(...prof.map((p) => p[1])), zmax = Math.max(...prof.map((p) => p[0]));
  for (const fy of [0.33, 0.66]) k.box('metal', C.steelD, 1.6, 0.18, zmax * 1.7, xe + dir * 0.2, ymax * fy, 0);
  for (let i = 0; i < 4; i++) {
    k.box('glow', G(C.fire, c.r.range(1.6, 3.2)), 0.12, 0.12, 0.12, xe + dir * c.r.range(0.2, 1.2), c.r.range(0.2, 0.9) * ymax, c.r.range(-0.8, 0.8) * zmax);
  }
}

// ---------------------------------------------------------------------------------------------
// Shapes. Each draws its slot at spec size: footprint c.w (X) x c.d (Z), height c.h, base at y 0,
// front (entrance, or outward for wall segments) toward +Z. c.p / c.s / c.g are the palette's
// primary, secondary and glow colours (linear), c.P the slot's placeholder params, c.r a seeded Rng
// and c.v the variant (0-3, from the seed) for shapes that come in several cuts.

const SHAPES = {
  // ---- the player's colony (the six buildings normally load the 3D build's GLBs) -----------
  colony_command(k, c) {
    const { w, d, h, p, g } = c;
    k.box('stone', C.concreteD, w, 0.9, d, 0, -0.7, 0);
    k.box('metal', mix(p, C.steelD, 0.55), w - 0.6, 4.2, d - 0.6, 0, 0.2, 0);
    k.box('hazard', C.white, w - 0.5, 0.35, d - 0.5, 0, 0.2, 0);
    k.box('metal', C.steel, w * 0.56, 4.8, d * 0.56, 0, 4.4, 0);
    k.box('metal', mix(p, C.steelD, 0.4), w * 0.76, 1.9, d * 0.76, 0, 9.0, 0);
    k.box('metal', C.steelD, w * 0.82, 0.25, d * 0.82, 0, 10.9, 0);
    sides4(k, () => {
      k.box('glow', G(g, 1.7), w * 0.64, 0.42, 0.05, 0, 9.7, d * 0.38 + 0.01);
      windowRow(k, g, 2, 1.4, 0.5, 0.9, 0, 6.2, d * 0.28 + 0.01, 1.2);
    });
    k.cyl('metal', C.steelL, 0.05, 0.09, h - 10.2, 1.4, 11.15, -1.2, 6);
    k.box('glow', G(C.red, 2.6), 0.16, 0.16, 0.16, 1.4, h + 0.9, -1.2);
    k.box('metal', C.dark, 1.8, 2.5, 0.12, 0, 0.2, d / 2 - 0.26);
    k.box('glow', G(g, 1.5), 2.0, 0.1, 0.12, 0, 2.75, d / 2 - 0.22);
    hangBanner(k, c, 0, 8.6, d * 0.28 + 0.06, 0, 1.6, 3.6, 'plain', 'chevrons', C.offWhite);
  },

  colony_reactor(k, c) {
    const { w, d, h, p, g } = c;
    k.box('stone', C.concreteD, w, 0.9, d, 0, -0.7, 0);
    k.box('hazard', C.white, w - 0.4, 0.3, d - 0.4, 0, 0.2, 0);
    k.cyl('metal', mix(p, C.steelD, 0.6), 2.3, 2.7, 6.6, 0, 0.5, 0, 16);
    for (const y of [2.0, 3.8, 5.6]) k.torus('glow', G(C.fire, 2.4), 2.62 - y * 0.05, 0.1, 0, y, 0, HP, 0, 0, 4, 24);
    k.dome('metal', C.steel, 2.3, 0, 7.1, 0, 0.55, 16, 5);
    k.cyl('glow', G(g, 2.8), 0.4, 0.4, 0.5, 0, 8.3, 0, 8);
    for (let i = 0; i < 4; i++) {
      const a = PI / 4 + i * HP, x = Math.sin(a) * 3.1, z = Math.cos(a) * 3.1;
      k.cyl('metal', C.steel, 0.5, 0.62, 5.2, x, 0.5, z, 10);
      k.cyl('metal', C.steelD, 0.55, 0.55, 0.25, x, 5.7, z, 10);
      k.beam('metal', C.steelL, x * 0.8, 3.0, z * 0.8, x * 0.55, 3.0, z * 0.55, 0.16, 6);
    }
  },

  colony_turret(k, c) {
    const { p, g } = c;
    k.cyl('stone', C.concreteD, 3.5, 3.8, 1.6, 0, -0.6, 0, 8, PI / 8);
    k.cyl('hazard', C.white, 3.55, 3.55, 0.25, 0, 0.7, 0, 8, PI / 8);
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * TAU;
      k.box('stone', C.hide, 1.4, 0.5, 0.6, Math.sin(a) * 3.1, 1.0, Math.cos(a) * 3.1, a);
    }
    k.cyl('metal', C.steelD, 1.3, 1.5, 0.9, 0, 1.0, 0, 12);
    k.push(0, 1.9, 0, 0.35);
    k.box('metal', mix(p, C.steelD, 0.5), 2.2, 1.2, 2.6, 0, 0, -0.2);
    k.box('metal', C.steel, 2.0, 0.5, 2.0, 0, 1.2, -0.4);
    for (const x of [-0.45, 0.45]) k.cyl('metal', C.gun, 0.13, 0.16, 3.0, x, 0.6, 1.0, 8, 0, HP);
    k.box('glow', G(g, 2.5), 0.5, 0.12, 0.05, 0, 1.4, 0.62);
    k.pop();
  },

  colony_salvage(k, c) {
    const { p, s, g } = c;
    k.box('stone', C.concreteD, 7.8, 0.8, 7.8, 0, -0.6, 0);
    k.box('metal', C.steelD, 7.6, 0.25, 7.6, 0, 0.2, 0);
    k.box('metal', mix(p, C.steelD, 0.5), 3.2, 3.0, 3.0, -2.0, 0.45, -2.0);
    k.cyl('metal', C.steel, 1.3, 0.6, 1.8, -2.0, 3.45, -2.0, 8, PI / 8);
    k.box('hazard', C.white, 3.3, 0.3, 3.1, -2.0, 2.6, -2.0);
    k.cyl('metal', C.steel, 0.45, 0.5, 6.0, 2.4, 0.45, -2.4, 8);
    k.bar('paint', s, 2.4, 6.3, -2.4, -1.2, 8.8, 2.6, 0.35, 0.35);
    k.beam('metal', C.steelL, -1.2, 8.7, 2.6, -1.2, 4.2, 2.6, 0.03, 4);
    k.box('metal', C.rust, 0.9, 0.5, 0.9, -1.2, 3.7, 2.6);
    for (let i = 0; i < 9; i++) {
      k.box('metal', c.r.pick([C.rust, C.rustL, C.steel]), c.r.range(0.6, 1.8), c.r.range(0.2, 0.8), c.r.range(0.5, 1.4),
        c.r.range(0.6, 3.2), 0.4 + c.r.range(0, 0.6), c.r.range(0.4, 3.2), c.r.range(0, PI), c.r.range(-0.4, 0.4));
    }
    lamp(k, c, -2.0, 3.6, -0.45, 0, g);
  },

  colony_greenhouse(k, c) {
    const { g } = c;
    k.box('stone', C.concreteD, 7.8, 0.8, 7.8, 0, -0.6, 0);
    k.box('metal', C.steelD, 7.4, 0.6, 7.4, 0, 0.2, 0);
    k.push(0, 0.8, 0, 0, 0, HP);
    k.put('glass', new THREE.CylinderGeometry(3.4, 3.4, 7.0, 16, 1, true, 0, PI), C.cyan, M(0, 0, 0, 0, 0, 0));
    for (const y of [-3.4, -1.7, 0, 1.7, 3.4]) k.torus('metal', C.steel, 3.42, 0.08, 0, y, 0, HP, 0, 0, 4, 16, PI);
    k.pop();
    for (const x of [-2.2, 0, 2.2]) {
      k.box('stone', C.soil, 1.2, 0.4, 6.2, x, 0.8, 0);
      for (let i = 0; i < 5; i++) k.cone('organic', i % 2 ? C.plant : C.leaf, 0.35, c.r.range(0.6, 1.2), x, 1.2, -2.4 + i * 1.2, 5);
    }
    k.box('glow', G(g, 2.2), 6.6, 0.06, 0.1, 0, 3.9, 0);
  },

  colony_habitat(k, c) {
    const { p, g } = c;
    k.box('stone', C.concreteD, 7.8, 0.8, 7.8, 0, -0.6, 0);
    k.prism('metal', mix(p, C.steelD, 0.55), [[-3.6, 0], [3.6, 0], [3.6, 2.2], [3.0, 2.8], [-3.0, 2.8], [-3.6, 2.2]], 7.4, 0, 0.2, 0);
    k.prism('metal', C.steel, [[-2.6, 0], [2.6, 0], [2.6, 1.6], [2.0, 2.0], [-2.0, 2.0], [-2.6, 1.6]], 4.6, -1.2, 3.0, -0.4);
    windowRow(k, g, 4, 1.6, 0.8, 0.5, 0, 1.4, 3.62, 1.3);
    windowRow(k, g, 2, 1.6, 0.8, 0.4, -1.2, 3.9, 2.22, 1.3);
    k.box('metal', C.dark, 1.3, 2.0, 0.1, 2.6, 0.2, 3.62);
    k.box('hazard', C.white, 1.6, 0.14, 0.14, 2.6, 2.25, 3.66);
    k.box('metal', C.steelL, 0.6, 0.5, 0.6, 2.2, 4.8, -1.4);
  },

  // ---- colony furniture ----------------------------------------------------------------------
  deck(k, c) {
    const { w, d, s, g } = c;
    k.box('metal', C.steelD, w, 0.7, d, 0, -0.64, 0);
    for (const sgn of [-1, 1]) {
      k.box('hazard', C.white, w, 0.04, 0.7, 0, 0.05, sgn * (d / 2 - 0.35));
      k.box('hazard', C.white, 0.7, 0.04, d - 1.4, sgn * (w / 2 - 0.35), 0.05, 0);
    }
    k.box('metal', C.steel, 8.4, 0.05, 8.4, 0, 0.05, 0);
    k.box('paint', sh(s, 0.7), 8.6, 0.04, 0.16, 0, 0.07, 4.25);
    k.box('paint', sh(s, 0.7), 8.6, 0.04, 0.16, 0, 0.07, -4.25);
    k.box('paint', sh(s, 0.7), 0.16, 0.04, 8.6, 4.25, 0.07, 0);
    k.box('paint', sh(s, 0.7), 0.16, 0.04, 8.6, -4.25, 0.07, 0);
    // walkways from the plaza out to the four gates: painted edge lines and floor beacons
    sides4(k, () => {
      for (const x of [-1.9, 1.9]) k.box('paint', sh(s, 0.6), 0.14, 0.035, d / 2 - 5.4, x, 0.06, (d / 2 + 4.6) / 2 + 0.2);
      for (let z = 6; z < d / 2 - 1; z += 3.2) {
        k.box('glow', G(g, 2.2), 0.22, 0.04, 0.22, -1.9, 0.07, z);
        k.box('glow', G(g, 2.2), 0.22, 0.04, 0.22, 1.9, 0.07, z);
      }
    });
    k.cyl('glow', G(g, 1.6), 1.1, 1.1, 0.03, 0, 0.08, 0, 24);
    k.cyl('metal', C.steelD, 0.9, 0.9, 0.05, 0, 0.09, 0, 24);
  },

  barricade(k, c) {
    const { w, d, p, g } = c;
    const len = w - 0.2, hd = d / 2;
    k.prism('stone', C.concrete, [[-hd, 0], [hd, 0], [hd, 0.26], [0.2, 0.58], [0.15, 1.18], [-0.15, 1.18], [-0.2, 0.58], [-hd, 0.26]], len, 0, 0, 0);
    k.box('stone', C.concreteD, len, 0.5, d, 0, -0.45, 0);
    k.box('hazard', C.white, len - 0.3, 0.24, 0.46, 0, 0.42, 0);
    k.box('paint', sh(p, 0.85), len - 0.2, 0.12, 0.34, 0, 0.9, 0);
    k.box('metal', C.steelD, len + 0.1, 0.12, 0.3, 0, 1.16, 0);
    for (const x of [-len / 2 + 0.3, len / 2 - 0.3]) k.box('metal', C.steel, 0.12, 0.42, 0.12, x, 1.24, 0);
    k.box('metal', C.steel, len - 0.4, 0.08, 0.08, 0, 1.56, 0);
    k.box('glow', G(g, 1.8), 0.24, 0.06, 0.32, 0, 1.28, 0);
  },

  bulwark(k, c) {
    const { p, g } = c;
    k.cyl('stone', C.concreteD, 1.3, 1.3, 0.6, 0, -0.5, 0, 8, PI / 8);
    k.cyl('stone', C.concrete, 1.12, 1.28, 2.2, 0, 0, 0, 8, PI / 8);
    k.cyl('hazard', C.white, 1.25, 1.27, 0.32, 0, 0.8, 0, 8, PI / 8);
    k.cyl('paint', sh(p, 0.85), 1.16, 1.18, 0.24, 0, 1.6, 0, 8, PI / 8);
    k.cyl('metal', C.steelD, 1.24, 1.2, 0.32, 0, 2.2, 0, 8, PI / 8);
    k.cyl('metal', C.steel, 0.08, 0.1, 0.35, 0, 2.5, 0, 6);
    k.cyl('glow', G(g, 2.6), 0.15, 0.15, 0.24, 0, 2.55, 0, 8);
    for (let i = 0; i < 4; i++) k.box('metal', C.steel, 0.12, 1.8, 0.5, Math.sin(i * HP) * 1.25, 0.1, Math.cos(i * HP) * 1.25, i * HP);
  },

  banner(k, c) {
    const st = c.P.style || 'plain', H = c.h, em = c.P.emblem || 'chevrons';
    const ec = c.P.emblemColor ? L(c.P.emblemColor) : c.s;
    const W = st === 'long' ? 1.2 : 1.45, top = H - 0.5;
    const Lc = st === 'long' ? H * 0.62 : st === 'hide' ? H * 0.36 : H * 0.5;
    if (st === 'hide') {
      k.rock('stone', C.ash, 0.5, 0, 0.05, 0, 1, 0.45, 1, 3);
      k.cyl('organic', C.bone, 0.06, 0.1, H - 0.4, 0, 0, 0, 6);
      k.beam('organic', C.bone, -0.85, top, 0.02, 0.85, top + 0.12, 0.02, 0.05);
      for (const sx of [-1, 1]) k.tube('organic', C.boneD, [[0, H - 0.55, 0], [sx * 0.35, H - 0.25, 0.04], [sx * 0.55, H + 0.15, 0.1]], 0.08, 0.01, 8, 5);
      k.sph('organic', C.bone, 0.16, 0, H - 0.45, 0.04, 1, 1.1, 1.1, 8, 6);
      for (const sx of [-0.06, 0.06]) k.box('glow', G(c.g, 2.6), 0.05, 0.04, 0.04, sx, H - 0.43, 0.19);
    } else {
      k.box('stone', C.concreteD, 0.7, 0.45, 0.55, 0, -0.1, 0);
      const pole = st === 'long' ? C.black : st === 'tattered' ? C.rust : C.steel;
      k.cyl(st === 'long' ? 'gloss' : 'metal', pole, 0.055, 0.075, H - 0.35, 0, 0.3, 0, 8);
      k.box('metal', pole, W + 0.25, 0.09, 0.09, 0, top, 0.04);
      if (st === 'long') {
        k.cone('gloss', C.black, 0.12, 0.7, 0, H - 0.15, 0, 4);
        for (const sx of [-1, 1]) k.cone('gloss', C.black, 0.06, 0.4, sx * (W / 2 + 0.12), top + 0.05, 0.04, 4);
      } else if (st === 'tattered') {
        k.bar('metal', C.rustL, 0, H - 0.3, 0, 0.25, H + 0.2, 0.05, 0.05);
      } else {
        k.box('glow', G(c.g, 2.6), 0.14, 0.14, 0.14, 0, H - 0.12, 0);
      }
    }
    hangBanner(k, c, 0, top - 0.02, 0.1, 0, W, Lc, st, em, ec, c.p);
    if (st === 'long') for (const sx of [-1, 1]) k.box('cloth', c.s, 0.07, Lc * 0.84, 0.05, sx * (W / 2 - 0.12), top - 0.02 - Lc * 0.86, 0.1);
  },

  console(k, c) {
    const { p, g } = c;
    k.box('metal', C.steelD, 1.2, 0.95, 0.6, 0, 0, -0.05);
    k.box('paint', sh(p, 0.85), 1.26, 0.1, 0.66, 0, 0.92, -0.05);
    k.box('metal', C.steel, 1.3, 0.08, 0.5, 0, 0.98, 0.05, 0, 0.3);
    k.box('metal', C.steelD, 1.1, 0.72, 0.12, 0, 1.0, -0.26, 0, -0.22);
    k.box('glow', G(C.screen, 1.5), 0.94, 0.54, 0.03, 0, 1.08, -0.18, 0, -0.22);
    k.box('glow', G(g, 2.2), 1.0, 0.05, 0.04, 0, 1.07, 0.3, 0, 0.3);
    k.box('hazard', C.white, 1.22, 0.18, 0.62, 0, 0.0, -0.05);
    for (const x of [-0.5, 0.5]) k.cyl('metal', C.steelL, 0.05, 0.05, 0.5, x, 1.7, -0.3, 6);
  },

  lamp_post(k, c) {
    const { g } = c;
    k.cyl('stone', C.concreteD, 0.24, 0.27, 0.4, 0, -0.05, 0, 8);
    k.box('hazard', C.white, 0.22, 0.5, 0.22, 0, 0.35, 0);
    k.cyl('metal', C.steel, 0.06, 0.09, 4.1, 0, 0.35, 0, 8);
    k.box('metal', C.steelD, 0.09, 0.09, 0.95, 0, 4.32, 0.38);
    k.box('metal', C.steelD, 0.38, 0.18, 0.56, 0, 4.2, 0.82);
    k.box('glow', G(g, 3.2), 0.3, 0.04, 0.46, 0, 4.17, 0.82);
    k.box('glow', G(g, 1.6), 0.1, 0.1, 0.1, 0, 4.48, 0);
  },

  crate_stack(k, c) {
    const { p, s } = c;
    const cols = [mix(s, C.steelD, 0.45), mix(p, C.steelD, 0.4), C.steelL, mix(C.yellow, C.steelD, 0.5)];
    const crate = (x, y, z, sz, ry, col) => {
      k.box('paint', col, sz, sz * 0.84, sz, x, y, z, ry);
      k.box('metal', C.steelD, sz + 0.04, 0.1, sz + 0.04, x, y + sz * 0.12, z, ry);
      k.box('metal', C.steelD, sz + 0.04, 0.1, sz + 0.04, x, y + sz * 0.66, z, ry);
      k.push(x, y, z, ry);
      k.box('hazard', C.white, sz * 0.4, sz * 0.18, 0.03, -sz * 0.18, sz * 0.32, sz / 2 + 0.01);
      k.pop();
    };
    const v = c.v;
    crate(-0.65, 0, 0.1, 1.45, 0.08 + v * 0.1, cols[v % 4]);
    crate(0.8, 0, -0.2, 1.15, -0.25, cols[(v + 1) % 4]);
    crate(-0.55, 1.22, 0.05, 0.95, 0.5 - v * 0.2, cols[(v + 2) % 4]);
    if (v % 2) crate(0.95, 0, 0.6, 0.7, 0.6, cols[(v + 3) % 4]);
  },

  barrels(k, c) {
    const { s } = c;
    const cols = [C.rustL, mix(s, C.steelD, 0.35), C.steelL, mix(C.yellow, C.rust, 0.4)];
    const barrel = (x, z, col, lying = 0) => {
      k.push(x, lying ? 0.3 : 0, z, c.r.range(0, PI), 0, lying ? HP : 0);
      if (lying) k.push(0, -0.45, 0);
      k.cyl('paint', col, 0.3, 0.3, 0.9, 0, 0, 0, 12);
      for (const y of [0.26, 0.62]) k.cyl('metal', C.steelD, 0.315, 0.315, 0.05, 0, y, 0, 12);
      k.cyl('metal', C.steelD, 0.24, 0.24, 0.03, 0, 0.9, 0, 10);
      if (lying) k.pop();
      k.pop();
    };
    barrel(-0.35, -0.3, cols[c.v % 4]);
    barrel(0.35, -0.25, cols[(c.v + 1) % 4]);
    barrel(0.0, 0.32, cols[(c.v + 2) % 4]);
    if (c.v > 1) barrel(0.55, 0.5, cols[(c.v + 3) % 4], 1);
  },
};
