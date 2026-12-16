// Scatter rendering and scatter colliders for the open-world build: one InstancedMesh per scatter type
// with procedural low-poly visuals in the dark industrial style (displaced rock, wind-cut rust sandstone,
// black volcanic glass, cyan crystals, dead stalks, pale rib arches, sickly glowing pods, rusted plates,
// dry weeds), streamed by chunk around the player. Colliders do not depend on the quality tier.
import * as THREE from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { CHUNK } from '../core/config.js';
import { Rng, hashStr } from '../core/rng.js';
import { TAU, hexToLinear, smoothstep } from '../core/math.js';
import { SCATTER_TYPES } from '../world/biomes.js';
import { scatterChunk } from '../world/scatter.js';

const COLLIDE_IN = 112;          // solid placements of chunks within this get colliders (every tier)
const COLLIDE_OUT = 144;         // and lose them beyond this
const DRAW_HYST = 16;            // drawn chunks are hidden this far beyond scatterDist
const GEN_BUDGET_MS = 2;         // scatter generation per frame for chunks that only need drawing
const JUMP = 48;                 // a move longer than this (a teleport) draws everything at once
const START_CAPACITY = 64;
const KEY_OFF = 32768, KEY_SPAN = 65536;

const chunkKey = (cx, cz) => (cx + KEY_OFF) * KEY_SPAN + (cz + KEY_OFF);

function squareDist(px, pz, cx, cz) {
  const x0 = cx * CHUNK, z0 = cz * CHUNK;
  const dx = px < x0 ? x0 - px : px > x0 + CHUNK ? px - x0 - CHUNK : 0;
  const dz = pz < z0 ? z0 - pz : pz > z0 + CHUNK ? pz - z0 - CHUNK : 0;
  return Math.sqrt(dx * dx + dz * dz);
}

// ---------------------------------------------------------------------------------------------------
// Geometry helpers. Every visual is built once per manager from a seeded Rng, so it is the same each run.

// Collects non-indexed triangles with position, normal, colour (linear) and glow (emissive mask).
class Builder {
  constructor() { this.p = []; this.n = []; this.c = []; this.g = []; }

  /**
   * Adds a geometry (consumed). color(x, y, z, out) and glow(x, y, z) get the piece's own coordinates,
   * before `matrix`; flat pieces get face normals, others keep (transformed) vertex normals.
   */
  add(geo, { matrix = null, color = [1, 1, 1], glow = 0, flat = true } = {}) {
    const g = geo.index ? geo.toNonIndexed() : geo;
    const local = g.attributes.position.array.slice();
    if (matrix) g.applyMatrix4(matrix);
    if (flat || !g.attributes.normal) g.computeVertexNormals();
    const pa = g.attributes.position.array, na = g.attributes.normal.array;
    const out = [0, 0, 0];
    for (let i = 0; i < pa.length; i += 3) {
      const x = local[i], y = local[i + 1], z = local[i + 2];
      this.p.push(pa[i], pa[i + 1], pa[i + 2]);
      this.n.push(na[i], na[i + 1], na[i + 2]);
      if (typeof color === 'function') color(x, y, z, out);
      else { out[0] = color[0]; out[1] = color[1]; out[2] = color[2]; }
      this.c.push(out[0], out[1], out[2]);
      this.g.push(typeof glow === 'function' ? glow(x, y, z) : glow);
    }
    if (g !== geo) g.dispose();
    geo.dispose();
  }

  /** Raw triangles (already in object space), each [x, y, z, ...] with one normal per vertex. */
  addRaw(pos, nor, col, glow = 0) {
    for (let i = 0; i < pos.length; i++) this.p.push(pos[i]);
    for (let i = 0; i < nor.length; i++) this.n.push(nor[i]);
    for (let i = 0; i < col.length; i++) this.c.push(col[i]);
    for (let i = 0; i < pos.length / 3; i++) this.g.push(glow);
  }

  build(name) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    geo.setAttribute('glow', new THREE.Float32BufferAttribute(this.g, 1));
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    geo.name = `scatter-${name}`;
    return geo;
  }
}

// A smooth, seeded function of position in about [-1, 1] (sums of plane waves), so displacing by it keeps
// coincident vertices of different faces together.
function lumpFn(rng, n = 4, freq = 1.4) {
  const k = [];
  for (let i = 0; i < n; i++) {
    const a = rng.range(0, TAU), c = rng.range(-1, 1), s = Math.sqrt(1 - c * c);
    k.push(Math.cos(a) * s, c, Math.sin(a) * s, rng.range(0, TAU), freq * (1 + 0.9 * i), 1 / (1 + i));
  }
  let norm = 0;
  for (let i = 0; i < n; i++) norm += k[i * 6 + 5];
  return (x, y, z) => {
    let v = 0;
    for (let i = 0; i < k.length; i += 6) v += Math.sin((x * k[i] + y * k[i + 1] + z * k[i + 2]) * k[i + 4] + k[i + 3]) * k[i + 5];
    return v / norm;
  };
}

const UP = new THREE.Vector3(0, 1, 0);
const _q = new THREE.Quaternion(), _v = new THREE.Vector3(), _s = new THREE.Vector3(1, 1, 1);

// Matrix that stands a +Y-up piece at `base`, pointing along `dir`.
function standAt(base, dir, scale = 1) {
  _v.set(dir[0], dir[1], dir[2]).normalize();
  _q.setFromUnitVectors(UP, _v);
  _s.setScalar(scale);
  return new THREE.Matrix4().compose(new THREE.Vector3(base[0], base[1], base[2]), _q, _s);
}

// A direction tilted `lean` radians from vertical toward azimuth `az`.
function leanDir(az, lean) {
  return [Math.sin(lean) * Math.cos(az), Math.cos(lean), Math.sin(lean) * Math.sin(az)];
}

const mix3 = (a, b, t, k, out) => {
  out[0] = (a[0] + (b[0] - a[0]) * t) * k;
  out[1] = (a[1] + (b[1] - a[1]) * t) * k;
  out[2] = (a[2] + (b[2] - a[2]) * t) * k;
  return out;
};

// ---- the visuals (each at scale 1; the base sits a little below y = 0, so slopes never show a gap)

// Displaced, faceted rock lumps in neutral greys: the instance colour gives each one its local hue.
function buildRock(rng, lumps, sink) {
  const b = new Builder();
  const shade = lumpFn(rng, 3, 2.6);
  const pieces = [];
  let minY = Infinity, maxY = -Infinity;
  for (const L of lumps) {
    const g = new THREE.IcosahedronGeometry(1, L.detail ?? 1);
    const f = lumpFn(rng, 4, 1.25);
    const pa = g.attributes.position.array;
    for (let i = 0; i < pa.length; i += 3) {
      const x = pa[i], y = pa[i + 1], z = pa[i + 2];
      const k = 1 + L.rough * f(x, y, z);
      let yy = y * k;
      if (yy < -0.3) yy = -0.3 + (yy + 0.3) * 0.3;   // a flattish underside
      pa[i] = x * k * L.s[0] + L.t[0];
      pa[i + 1] = yy * L.s[1] + L.t[1];
      pa[i + 2] = z * k * L.s[2] + L.t[2];
      if (pa[i + 1] < minY) minY = pa[i + 1];
      if (pa[i + 1] > maxY) maxY = pa[i + 1];
    }
    pieces.push(g);
  }
  const lift = -sink - minY, top = maxY + lift;
  for (const g of pieces) {
    g.translate(0, lift, 0);
    b.add(g, {
      color: (x, y, z, o) => {
        const v = (0.74 + 0.26 * (0.5 + 0.5 * shade(x, y, z))) * (0.62 + 0.38 * smoothstep(-sink, top * 0.6, y));
        o[0] = v; o[1] = v * 0.98; o[2] = v * 0.95;
      },
    });
  }
  return b.build('rock');
}

// Wind-cut sandstone: offset slabs of alternating rust bands, undercut where softer layers wore away.
function buildDuneRock(rng) {
  const b = new Builder();
  const f = lumpFn(rng, 4, 1.8);
  const light = hexToLinear('#b8693a'), dark = hexToLinear('#7c3c1e'), deep = hexToLinear('#3e1d10');
  const layers = [[-0.35, 0.3, 0.98], [0.3, 0.72, 0.72], [0.72, 1.26, 0.96], [1.26, 1.62, 0.76], [1.62, 2.1, 1.0], [2.1, 2.36, 0.66]];
  layers.forEach(([y0, y1, r], i) => {
    const g = new THREE.CylinderGeometry(r * 0.93, r, y1 - y0, 8, 1, false);
    g.translate(0, (y0 + y1) / 2, 0);
    const off = (i % 2 ? 0.1 : -0.07) + rng.range(-0.05, 0.05);
    const pa = g.attributes.position.array;
    for (let k = 0; k < pa.length; k += 3) {
      const x = pa[k], y = pa[k + 1], z = pa[k + 2];
      const m = 1 + 0.17 * f(x, y * 0.5, z);
      pa[k] = x * m * 1.1 + off;
      pa[k + 2] = z * m * 0.8;
    }
    const band = i % 2 === 0 ? light : dark;
    b.add(g, { color: (x, y, z, o) => mix3(deep, band, smoothstep(-0.3, 0.6, y), 0.86 + 0.14 * f(z * 2, x * 2, y * 3), o) });
  });
  return b.build('dune_rock');
}

// A tapered prism (n sides) from `base` along `dir`, closed by a point; open at the (buried) bottom.
function addPrism(b, rng, base, dir, r, len, tip, sides, opts) {
  const body = new THREE.CylinderGeometry(r, r * 1.05, len, sides, 1, true);
  body.translate(0, len / 2, 0);
  const cap = new THREE.ConeGeometry(r, tip, sides, 1, true);
  cap.translate(0, len + tip / 2, 0);
  const m = standAt(base, dir);
  const total = len + tip;
  const wrap = (fn) => (typeof fn === 'function' ? (x, y, z, o) => fn(y / total, o) : fn);
  b.add(body, { matrix: m, color: wrap(opts.color), glow: opts.glow ? (x, y) => opts.glow(y / total) : 0 });
  b.add(cap, { matrix: m.clone(), color: wrap(opts.color), glow: opts.glow ? (x, y) => opts.glow(y / total) : 0 });
}

// Black volcanic glass: a chunky faceted boulder with two shards breaking out of it.
function buildObsidianBoulder(rng) {
  const b = new Builder();
  const g = new THREE.IcosahedronGeometry(1, 0);
  const f = lumpFn(rng, 3, 1.1), shade = lumpFn(rng, 2, 2.2);
  const pa = g.attributes.position.array;
  for (let i = 0; i < pa.length; i += 3) {
    const k = 1 + 0.28 * f(pa[i], pa[i + 1], pa[i + 2]);
    let y = pa[i + 1] * k;
    if (y < -0.35) y = -0.35 + (y + 0.35) * 0.3;
    pa[i] *= k * 1.7; pa[i + 1] = y * 1.25 + 0.62; pa[i + 2] *= k * 1.45;
  }
  const glass = (x, y, z, o) => {
    const v = 0.75 + 0.5 * (0.5 + 0.5 * shade(x, y, z));
    o[0] = 0.016 * v; o[1] = 0.014 * v; o[2] = 0.022 * v;
  };
  b.add(g, { color: glass });
  for (let i = 0; i < 2; i++) {
    const az = rng.range(0, TAU);
    addPrism(b, rng, [Math.cos(az) * 0.5, 0.6, Math.sin(az) * 0.45], leanDir(az, rng.range(0.35, 0.7)), rng.range(0.2, 0.3), rng.range(0.7, 1.1), rng.range(0.5, 0.8), 4, { color: [0.014, 0.012, 0.02] });
  }
  return b.build('boulder_obsidian');
}

// A cluster of glassy black shards.
function buildObsidianShards(rng) {
  const b = new Builder();
  const n = 3;
  for (let i = 0; i < n; i++) {
    const az = (i / n) * TAU + rng.range(-0.4, 0.4);
    const rr = i === 0 ? 0.05 : rng.range(0.18, 0.3);
    const len = i === 0 ? rng.range(1.4, 1.8) : rng.range(0.6, 1.1);
    addPrism(b, rng, [Math.cos(az) * rr, -0.3, Math.sin(az) * rr], leanDir(az, i === 0 ? rng.range(0.05, 0.15) : rng.range(0.25, 0.55)),
      i === 0 ? 0.2 : rng.range(0.12, 0.17), len, len * 0.5, 5, { color: (t, o) => { const v = 0.8 + 0.4 * t; o[0] = 0.015 * v; o[1] = 0.013 * v; o[2] = 0.022 * v; return o; } });
  }
  return b.build('shard_obsidian');
}

const CRYSTAL_DEEP = hexToLinear('#0b3640');
const CRYSTAL_TIP = hexToLinear('#a8f6ff');
const crystalColor = (t, o) => mix3(CRYSTAL_DEEP, CRYSTAL_TIP, Math.pow(t, 1.2), 1, o);
const crystalGlow = (t) => 0.15 + 0.85 * Math.pow(t, 1.6);

function addCrystalBase(b, rng, sx, sz) {
  const g = new THREE.IcosahedronGeometry(1, 0);
  const f = lumpFn(rng, 3, 1.3);
  const pa = g.attributes.position.array;
  for (let i = 0; i < pa.length; i += 3) {
    const k = 1 + 0.25 * f(pa[i], pa[i + 1], pa[i + 2]);
    pa[i] *= k * sx; pa[i + 1] = pa[i + 1] * k * 0.3 - 0.08; pa[i + 2] *= k * sz;
  }
  b.add(g, { color: [0.05, 0.055, 0.06] });
}

// Cyan crystals radiating from a dark rocky base; tips glow.
function buildCrystalCluster(rng) {
  const b = new Builder();
  addCrystalBase(b, rng, 0.62, 0.55);
  const n = 7;
  for (let i = 0; i < n; i++) {
    const az = (i / n) * TAU + rng.range(-0.3, 0.3);
    const centre = i === 0;
    const rr = centre ? 0 : rng.range(0.12, 0.38);
    const len = centre ? 1.05 : rng.range(0.35, 0.85);
    addPrism(b, rng, [Math.cos(az) * rr, -0.15, Math.sin(az) * rr], leanDir(az, centre ? 0.08 : rng.range(0.3, 0.75)),
      centre ? 0.15 : rng.range(0.07, 0.12), len, (centre ? 0.15 : 0.1) * 2.2, 6, { color: crystalColor, glow: crystalGlow });
  }
  return b.build('crystal_cluster');
}

// One tall crystal with a few small ones at its foot.
function buildCrystalSpire(rng) {
  const b = new Builder();
  addCrystalBase(b, rng, 0.48, 0.44);
  addPrism(b, rng, [0, -0.3, 0], leanDir(rng.range(0, TAU), 0.06), 0.27, 2.9, 0.6, 6, { color: crystalColor, glow: crystalGlow });
  for (let i = 0; i < 3; i++) {
    const az = (i / 3) * TAU + rng.range(-0.5, 0.5);
    addPrism(b, rng, [Math.cos(az) * 0.3, -0.15, Math.sin(az) * 0.3], leanDir(az, rng.range(0.35, 0.7)), rng.range(0.07, 0.11), rng.range(0.4, 0.8), 0.22, 6, { color: crystalColor, glow: crystalGlow });
  }
  return b.build('crystal_spire');
}

// A gnarled dead stalk with a couple of broken side spikes.
function buildDeadSpire(rng) {
  const b = new Builder();
  const dark = hexToLinear('#29241f'), pale = hexToLinear('#6f665b');
  const H = 3.6, segs = 6;
  const pts = [[0, -0.35, 0]];
  let dx = 0, dz = 0;
  for (let i = 1; i <= segs; i++) {
    dx += rng.range(-0.09, 0.09); dz += rng.range(-0.09, 0.09);
    const p = pts[i - 1];
    pts.push([p[0] + dx, -0.35 + (H + 0.35) * (i / segs), p[2] + dz]);
  }
  const radius = (t) => 0.17 * (1 - t) + 0.025 * t;
  const color = (t) => (x, y, z, o) => mix3(dark, pale, t, 0.9 + 0.1 * Math.sin(y * 9 + x * 5), o);
  for (let i = 0; i < segs; i++) {
    const a = pts[i], c = pts[i + 1];
    const d = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const len = Math.hypot(d[0], d[1], d[2]);
    const t0 = i / segs, t1 = (i + 1) / segs;
    const g = new THREE.CylinderGeometry(radius(t1), radius(t0), len + 0.05, 5, 1, i === segs - 1 ? false : true);
    g.translate(0, len / 2, 0);
    b.add(g, { matrix: standAt(a, d), color: color((t0 + t1) / 2) });
  }
  for (let k = 0; k < 3; k++) {
    const i = 2 + k + (rng.next() < 0.5 ? 0 : 1);
    const p = pts[Math.min(segs - 1, i)];
    const az = rng.range(0, TAU);
    const g = new THREE.ConeGeometry(0.05 - k * 0.008, rng.range(0.45, 0.85), 4, 1, true);
    g.translate(0, 0.3, 0);
    b.add(g, { matrix: standAt(p, leanDir(az, rng.range(0.7, 1.1))), color: color(0.7) });
  }
  return b.build('dead_spire');
}

// A tube along path(t) with radius(t) (smooth shading, rings joined without a seam; ends left open,
// they are buried).
function addTube(b, path, radius, segs, radial, color) {
  const pos = [], idx = [];
  const p = new THREE.Vector3(), pa = new THREE.Vector3(), pb = new THREE.Vector3();
  const T = new THREE.Vector3(), N = new THREE.Vector3(), B = new THREE.Vector3(), Z = new THREE.Vector3(0, 0, 1);
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    path(t, p);
    path(Math.min(1, t + 0.01), pb); path(Math.max(0, t - 0.01), pa);
    T.subVectors(pb, pa).normalize();
    N.crossVectors(T, Z).normalize();
    B.crossVectors(T, N).normalize();
    const r = radius(t);
    for (let j = 0; j < radial; j++) {
      const a = (j / radial) * TAU;
      pos.push(p.x + r * (Math.cos(a) * N.x + Math.sin(a) * B.x), p.y + r * (Math.cos(a) * N.y + Math.sin(a) * B.y), p.z + r * (Math.cos(a) * N.z + Math.sin(a) * B.z));
    }
  }
  for (let i = 0; i < segs; i++) {
    for (let j = 0; j < radial; j++) {
      const a = i * radial + j, bb = i * radial + ((j + 1) % radial), c = a + radial, d = bb + radial;
      idx.push(a, bb, c, bb, d, c);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  // make sure the tube faces outward (the winding depends on the frame's handedness)
  const n0 = g.attributes.normal, p0 = g.attributes.position;
  path(0.5, p);
  const mid = Math.floor(segs / 2) * radial;
  const ox = p0.getX(mid) - p.x, oy = p0.getY(mid) - p.y, oz = p0.getZ(mid) - p.z;
  if (ox * n0.getX(mid) + oy * n0.getY(mid) + oz * n0.getZ(mid) < 0) {
    for (let k = 0; k < idx.length; k += 3) { const t = idx[k + 1]; idx[k + 1] = idx[k + 2]; idx[k + 2] = t; }
    g.setIndex(idx);
    g.computeVertexNormals();
  }
  b.add(g, { color, flat: false });
}

// A pale alien rib arch, with a smaller rib leaning beside it.
function buildBoneArch(rng) {
  const b = new Builder();
  const ivory = hexToLinear('#d9ccae'), stain = hexToLinear('#6d6048');
  const color = (x, y, z, o) => mix3(stain, ivory, smoothstep(-0.3, 0.9, y), 0.9 + 0.1 * Math.sin(y * 7 + x * 3), o);
  const rib = (span, height, lean, z0, twist) => (t, out) => {
    const th = Math.PI * t;
    const s = Math.sin(th);
    out.set(-span * Math.cos(th), -0.35 + height * Math.pow(s, 0.8), z0 + twist * Math.sin(2 * th) + lean * s);
    return out;
  };
  const knuckles = (base, top) => (t) => base - (base - top) * Math.sin(Math.PI * t) + 0.035 * Math.pow(Math.max(0, Math.sin(t * Math.PI * 9)), 6);
  addTube(b, rib(0.82, 3.25, 0, -0.12, 0.1), knuckles(0.19, 0.1), 30, 7, color);
  addTube(b, rib(0.62, 2.2, 0.28, 0.42, -0.06), knuckles(0.14, 0.075), 22, 6, color);
  return b.build('bone_arch');
}

// Swollen blight pods with glowing veins and tips.
function buildBlightPods(rng) {
  const b = new Builder();
  const body = hexToLinear('#262d15'), vein = hexToLinear('#b6f15a');
  const pods = [[0, 0, 0.5, 1.15], [0.5, 0.22, 0.27, 0.62], [-0.3, 0.45, 0.22, 0.46]];
  for (const [px, pz, r, h] of pods) {
    let g = new THREE.SphereGeometry(1, 12, 9);
    g.deleteAttribute('normal');
    g.deleteAttribute('uv');
    g = mergeVertices(g);
    const f = lumpFn(rng, 3, 2.2);
    const pa = g.attributes.position.array;
    for (let i = 0; i < pa.length; i += 3) {
      const x = pa[i], y = pa[i + 1], z = pa[i + 2];
      const k = (1 + 0.12 * f(x, y, z)) * (1 - 0.3 * smoothstep(0.2, 1, y));
      pa[i] = x * k; pa[i + 2] = z * k;
    }
    g.computeVertexNormals();
    const glow = (x, y, z) => {
      const a = Math.atan2(z, x);
      const v = smoothstep(0.86, 0.98, Math.abs(Math.sin(a * 3 + y * 2.4))) * smoothstep(-0.5, 0.4, y);
      return Math.max(0.85 * v, smoothstep(0.8, 0.95, y));
    };
    const m = new THREE.Matrix4().compose(new THREE.Vector3(px, h / 2 - 0.14, pz), new THREE.Quaternion(), new THREE.Vector3(r, h / 2, r));
    b.add(g, { matrix: m, flat: false, glow, color: (x, y, z, o) => mix3(body, vein, glow(x, y, z), 1, o) });
  }
  return b.build('blight_pod');
}

// A bent, rusted hull plate with worn hazard stripes across one end.
function buildDebrisPlate(rng) {
  const b = new Builder();
  const f = lumpFn(rng, 3, 2.4), rust = lumpFn(rng, 3, 3.1);
  const surf = (x, z) => 0.13 * (x / 0.85) * (x / 0.85) + 0.025 * f(x, 0, z) - 0.02 - 0.05 * (x / 0.85);
  const g = new THREE.BoxGeometry(1.7, 0.05, 1.12, 8, 1, 5);
  const pa = g.attributes.position.array;
  for (let i = 0; i < pa.length; i += 3) pa[i + 1] += surf(pa[i], pa[i + 2]);
  const dark = hexToLinear('#2a1a12'), mid = hexToLinear('#6e3a1e'), light = hexToLinear('#9a5a2c');
  b.add(g, {
    color: (x, y, z, o) => {
      const t = 0.5 + 0.5 * rust(x * 1.3, 0, z * 1.3);
      return t < 0.5 ? mix3(dark, mid, t * 2, 1, o) : mix3(mid, light, (t - 0.5) * 2, 1, o);
    },
  });
  // three diagonal stripes as thin strips laid on the bent top surface
  const yellow = hexToLinear('#b38a1c');
  for (let s = 0; s < 3; s++) {
    const pos = [], nor = [], col = [];
    const n = 6, hw = 0.05;
    const at = (k, side) => {
      const z = -0.5 + (k / n) * 1.0;
      const x = 0.08 + s * 0.2 + 0.28 * (z + 0.5) + side * hw;
      return [x, surf(x, z) + 0.033, z];
    };
    for (let k = 0; k < n; k++) {
      const a = at(k, -1), c = at(k, 1), d = at(k + 1, -1), e = at(k + 1, 1);
      pos.push(...a, ...d, ...c, ...c, ...d, ...e);
      for (let q = 0; q < 6; q++) {
        nor.push(0, 1, 0);
        const wear = 0.75 + 0.25 * Math.sin(k * 2.3 + s * 1.7);
        col.push(yellow[0] * wear, yellow[1] * wear, yellow[2] * wear);
      }
    }
    b.addRaw(pos, nor, col);
  }
  return b.build('debris_plate');
}

// Dry grey stalks: thin blades lit as if facing up, both sides drawn (each triangle twice), so the tuft
// never shows a black back face.
function buildAshWeed(rng) {
  const b = new Builder();
  const base = hexToLinear('#24201c'), tip = hexToLinear('#a59c8c');
  const pos = [], nor = [], col = [];
  const n = 9;
  for (let i = 0; i < n; i++) {
    const az = (i / n) * TAU + rng.range(-0.3, 0.3);
    const lean = rng.range(0.2, 0.7), h = rng.range(0.38, 0.85), w = rng.range(0.03, 0.055), off = rng.range(0.02, 0.12);
    const ox = Math.cos(az) * off, oz = Math.sin(az) * off;
    const px = -Math.sin(az), pz = Math.cos(az);   // across the blade
    const at = (s) => {
      const l = lean * Math.pow(s, 1.4);
      return [ox + Math.cos(az) * Math.sin(l) * h * s, -0.06 + Math.cos(l) * h * s, oz + Math.sin(az) * Math.sin(l) * h * s];
    };
    const p0 = at(0), p1 = at(0.55), p2 = at(1);
    const w1 = w * 0.7;
    const bl = [p0[0] - px * w, p0[1], p0[2] - pz * w], br = [p0[0] + px * w, p0[1], p0[2] + pz * w];
    const ml = [p1[0] - px * w1, p1[1], p1[2] - pz * w1], mr = [p1[0] + px * w1, p1[1], p1[2] + pz * w1];
    const tris = [[bl, br, ml, 0, 0, 0.55], [br, mr, ml, 0, 0.55, 0.55], [ml, mr, p2, 0.55, 0.55, 1]];
    const nx = Math.cos(az) * 0.3, nz = Math.sin(az) * 0.3, nl = Math.hypot(nx, 1, nz);
    for (const [a, c, d, ta, tc, td] of tris) {
      for (const [v, t] of [[a, ta], [c, tc], [d, td], [a, ta], [d, td], [c, tc]]) {
        pos.push(v[0], v[1], v[2]);
        nor.push(nx / nl, 1 / nl, nz / nl);
        const k = 0.85 + 0.15 * Math.sin(i * 1.7);
        col.push((base[0] + (tip[0] - base[0]) * t) * k, (base[1] + (tip[1] - base[1]) * t) * k, (base[2] + (tip[2] - base[2]) * t) * k);
      }
    }
  }
  b.addRaw(pos, nor, col);
  return b.build('ash_weed');
}

// A standard material whose emissive is masked by the per-vertex `glow` attribute.
function glowMaterial(params) {
  const m = new THREE.MeshStandardMaterial(params);
  m.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float glow;\nvarying float vGlow;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvGlow = glow;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vGlow;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance *= vGlow;');
  };
  m.customProgramCacheKey = () => 'llw-scatter-glow';
  return m;
}

function makeMaterials() {
  const flat = (roughness, extra = {}) => new THREE.MeshStandardMaterial({ vertexColors: true, roughness, metalness: 0, flatShading: true, ...extra });
  const M = {
    rock: flat(0.93),
    sandstone: flat(0.97),
    obsidian: new THREE.MeshPhysicalMaterial({
      vertexColors: true, roughness: 0.12, metalness: 0, flatShading: true,
      sheen: 1, sheenColor: new THREE.Color('#7d55ff'), sheenRoughness: 0.35, envMapIntensity: 1.2,
    }),
    crystal: glowMaterial({ vertexColors: true, roughness: 0.2, metalness: 0.1, flatShading: true, emissive: new THREE.Color('#3fdff0'), emissiveIntensity: 1.25 }),
    stalk: flat(0.88),
    bone: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0 }),
    blight: glowMaterial({ vertexColors: true, roughness: 0.42, metalness: 0, emissive: new THREE.Color('#9fd23c'), emissiveIntensity: 1.6 }),
    metal: flat(0.68, { metalness: 0.55 }),
    weed: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 }),
  };
  for (const [k, m] of Object.entries(M)) m.name = `scatter-${k}`;
  return M;
}

// Type table: visual, material, whether it casts shadows, and how instances are tinted ('ground': the
// colour of the ground it lies on, lightened; 'self': its own colours with a small variation).
const TYPES = {
  rock_small: { build: (r) => buildRock(r, [{ s: [0.62, 0.46, 0.52], t: [0, 0, 0], rough: 0.3 }], 0.12), material: 'rock', shadow: true, tint: 'ground' },
  rock_large: { build: (r) => buildRock(r, [{ s: [1.35, 1.05, 1.15], t: [-0.25, 0, 0], rough: 0.32 }, { s: [0.8, 0.72, 0.72], t: [0.78, -0.12, 0.38], rough: 0.36 }], 0.3), material: 'rock', shadow: true, tint: 'ground' },
  dune_rock: { build: buildDuneRock, material: 'sandstone', shadow: true, tint: 'self' },
  boulder_obsidian: { build: buildObsidianBoulder, material: 'obsidian', shadow: true, tint: 'self' },
  shard_obsidian: { build: buildObsidianShards, material: 'obsidian', shadow: true, tint: 'self' },
  crystal_cluster: { build: buildCrystalCluster, material: 'crystal', shadow: true, tint: 'hue' },
  crystal_spire: { build: buildCrystalSpire, material: 'crystal', shadow: true, tint: 'hue' },
  dead_spire: { build: buildDeadSpire, material: 'stalk', shadow: true, tint: 'self' },
  bone_arch: { build: buildBoneArch, material: 'bone', shadow: true, tint: 'self' },
  blight_pod: { build: buildBlightPods, material: 'blight', shadow: true, tint: 'self' },
  debris_plate: { build: buildDebrisPlate, material: 'metal', shadow: false, tint: 'self' },
  ash_weed: { build: buildAshWeed, material: 'weed', shadow: false, tint: 'ground-light' },
};

/**
 * Draws the scatter around the player and keeps the colliders of nearby solid placements in the collision
 * world (ARCHITECTURE.md, render/scatterview.js).
 * Choices beyond the contract:
 * - Drawn chunks are hidden again only 16 m beyond scatterDist (no flicker at the border).
 * - Placement generation for chunks that only need drawing is spread over frames (2 ms a frame, nearest
 *   first); colliders never wait: a chunk entering 112 m is generated on the spot. The first update, an
 *   update after setQuality and one after a move of more than 48 m (a teleport) draw everything at once.
 * - Solid placements are always drawn; decor when keep < decorDensity.
 * - Instance colours: rocks and weeds take a lighter version of the ground colour where they lie, so they
 *   belong to each biome; the rest vary slightly in brightness (crystals in hue). A model delivered through
 *   `assets.scatterVisual(type)` is drawn untinted.
 * - Each collider is a circle whose tag is its Placement; one collision group per chunk.
 */
export class ScatterManager {
  /**
   * @param {{ scene: THREE.Object3D, terrain: object, collision: object, quality: object, seed: number,
   *   assets?: { scatterVisual?: (type: string) => Promise<{ geometry: THREE.BufferGeometry, material: THREE.Material } | null> } }} opts
   */
  constructor({ scene, terrain, collision, quality, seed, assets = null }) {
    this.scene = scene;
    this.terrain = terrain;
    this.collision = collision;
    this.seed = seed;
    this.quality = quality;
    this._materials = makeMaterials();
    this._types = new Map();
    for (const type of SCATTER_TYPES) this._types.set(type, this._makeType(type));
    this._chunks = new Map();
    this._list = [];
    this._pending = [];
    this._frame = 0;
    this._lastX = NaN;
    this._lastZ = NaN;
    this._sync = true;
    this._colliders = 0;
    this._disposed = false;
    // scratch for composing instance matrices and colours (no allocation per instance)
    this._m = new THREE.Matrix4();
    this._pos = new THREE.Vector3();
    this._quat = new THREE.Quaternion();
    this._qt = new THREE.Quaternion();
    this._eul = new THREE.Euler();
    this._scl = new THREE.Vector3();
    this._gc = [0, 0, 0];
    if (assets && typeof assets.scatterVisual === 'function') this._useAssets(assets);
  }

  /**
   * Streams scatter visuals (within scatterDist) and colliders (within 112 m, every tier) for a player at (px, pz).
   * @param {number} px
   * @param {number} pz
   */
  update(px, pz) {
    if (this._disposed) return;
    const q = this.quality;
    const drawIn = q.scatterDist, drawOut = drawIn + DRAW_HYST;
    const reach = Math.max(drawOut, COLLIDE_OUT);
    const jump = this._sync || !(Math.abs(px - this._lastX) <= JUMP && Math.abs(pz - this._lastZ) <= JUMP);
    this._sync = false;
    this._lastX = px; this._lastZ = pz;
    const frame = ++this._frame;
    const c0x = Math.floor((px - reach) / CHUNK), c1x = Math.floor((px + reach) / CHUNK);
    const c0z = Math.floor((pz - reach) / CHUNK), c1z = Math.floor((pz + reach) / CHUNK);
    for (let cz = c0z; cz <= c1z; cz++) {
      for (let cx = c0x; cx <= c1x; cx++) {
        const d = squareDist(px, pz, cx, cz);
        if (d > reach) continue;
        const key = chunkKey(cx, cz);
        let rec = this._chunks.get(key);
        if (!rec) {
          if (d > drawIn && d > COLLIDE_IN) continue;
          rec = { cx, cz, key, d, seen: 0, placements: null, slots: null, drawn: false, group: 0, ncol: 0 };
          this._chunks.set(key, rec);
          this._list.push(rec);
        }
        rec.d = d;
        rec.seen = frame;
      }
    }
    const pending = this._pending;
    pending.length = 0;
    for (let i = this._list.length - 1; i >= 0; i--) {
      const rec = this._list[i];
      const d = rec.seen === frame ? rec.d : Infinity;
      if (d <= COLLIDE_IN) {
        if (rec.group === 0) this._addColliders(rec);
      } else if (d > COLLIDE_OUT && rec.group !== 0) this._removeColliders(rec);
      if (rec.drawn) {
        if (d > drawOut) this._undraw(rec);
      } else if (d <= drawIn) {
        if (rec.placements) this._draw(rec);
        else pending.push(rec);
      }
      if (rec.seen !== frame && !rec.drawn && rec.group === 0) this._forget(rec, i);
    }
    if (pending.length > 0) {
      const deadline = jump ? Infinity : performance.now() + GEN_BUDGET_MS;
      while (pending.length > 0) {
        let best = 0;
        for (let i = 1; i < pending.length; i++) if (pending[i].d < pending[best].d) best = i;
        const rec = pending[best];
        pending[best] = pending[pending.length - 1];
        pending.length--;
        this._draw(rec);
        if (performance.now() >= deadline) break;
      }
      pending.length = 0;
    }
    this._flush();
  }

  /**
   * Switches quality tier (scatterDist, decorDensity). Colliders are unaffected; visuals are redrawn on the
   * next update, all at once.
   * @param {object} tier an entry of QUALITY
   */
  setQuality(tier) {
    this.quality = tier;
    for (let i = 0; i < this._list.length; i++) if (this._list[i].drawn) this._undraw(this._list[i]);
    this._flush();
    this._sync = true;
  }

  /**
   * @returns {{ instances: number, chunks: number, colliders: number }} instances drawn, chunks drawn,
   *   scatter colliders in the collision world
   */
  stats() {
    let instances = 0, chunks = 0;
    for (const t of this._types.values()) instances += t.count;
    for (let i = 0; i < this._list.length; i++) if (this._list[i].drawn) chunks++;
    return { instances, chunks, colliders: this._colliders };
  }

  /** Removes the meshes and colliders and frees the procedural geometries and materials. */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    for (let i = this._list.length - 1; i >= 0; i--) {
      const rec = this._list[i];
      if (rec.group !== 0) this._removeColliders(rec);
    }
    this._list.length = 0;
    this._chunks.clear();
    for (const t of this._types.values()) {
      this.scene.remove(t.mesh);
      t.mesh.dispose();
      t.ownGeometry.dispose();
    }
    for (const m of Object.values(this._materials)) m.dispose();
  }

  // ---- internals

  _makeType(type) {
    const def = TYPES[type];
    if (!def) throw new Error(`[LLW] no scatter visual for "${type}"`);
    const geometry = def.build(new Rng(hashStr(type)));
    const material = this._materials[def.material];
    const t = {
      type, def, geometry, material, ownGeometry: geometry, usesColor: true,
      mesh: null, cap: START_CAPACITY, count: 0, ownerRec: [], ownerIdx: [], dirty: false,
    };
    t.mesh = this._newMesh(t, START_CAPACITY);
    this.scene.add(t.mesh);
    return t;
  }

  _newMesh(t, cap) {
    const mesh = new THREE.InstancedMesh(t.geometry, t.material, cap);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    if (t.usesColor) {
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3).fill(1), 3);
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    }
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;   // instances surround the player; the whole set is always in view
    mesh.castShadow = t.def.shadow;
    mesh.receiveShadow = true;
    mesh.name = `scatter ${t.type}`;
    return mesh;
  }

  _grow(t) {
    const cap = t.cap * 2;
    const old = t.mesh;
    const mesh = this._newMesh(t, cap);
    mesh.instanceMatrix.array.set(old.instanceMatrix.array.subarray(0, t.count * 16));
    if (t.usesColor && old.instanceColor) mesh.instanceColor.array.set(old.instanceColor.array.subarray(0, t.count * 3));
    mesh.count = t.count;
    mesh.visible = old.visible;
    this.scene.remove(old);
    old.dispose();
    this.scene.add(mesh);
    t.mesh = mesh;
    t.cap = cap;
  }

  _ensure(rec) {
    if (rec.placements) return;
    rec.placements = scatterChunk(this.terrain, rec.cx, rec.cz, this.seed);
    rec.slots = new Int32Array(rec.placements.length).fill(-1);
  }

  _addColliders(rec) {
    this._ensure(rec);
    const list = [];
    for (const p of rec.placements) if (p.solid && p.r > 0) list.push({ kind: 'circle', x: p.x, z: p.z, r: p.r, tag: p });
    rec.group = this.collision.addGroup(list);
    rec.ncol = list.length;
    this._colliders += list.length;
  }

  _removeColliders(rec) {
    this.collision.removeGroup(rec.group);
    this._colliders -= rec.ncol;
    rec.group = 0;
    rec.ncol = 0;
  }

  _forget(rec, i) {
    this._chunks.delete(rec.key);
    const last = this._list.length - 1;
    if (i !== last) this._list[i] = this._list[last];
    this._list.length = last;
  }

  _draw(rec) {
    this._ensure(rec);
    const dd = this.quality.decorDensity;
    const ps = rec.placements;
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i];
      if (!p.solid && !(p.keep < dd)) continue;
      const t = this._types.get(p.type);
      if (t) rec.slots[i] = this._addInstance(t, rec, i, p);
    }
    rec.drawn = true;
  }

  _undraw(rec) {
    const ps = rec.placements;
    for (let i = 0; i < ps.length; i++) {
      const slot = rec.slots[i];
      if (slot < 0) continue;
      this._removeInstance(this._types.get(ps[i].type), slot);
      rec.slots[i] = -1;
    }
    rec.drawn = false;
  }

  _addInstance(t, rec, i, p) {
    if (t.count === t.cap) this._grow(t);
    const slot = t.count++;
    this._pos.set(p.x, p.y, p.z);
    this._quat.setFromAxisAngle(UP, p.rotY);
    this._qt.setFromEuler(this._eul.set(p.tiltX, 0, p.tiltZ));
    this._quat.premultiply(this._qt);
    this._scl.setScalar(p.scale);
    this._m.compose(this._pos, this._quat, this._scl);
    this._m.toArray(t.mesh.instanceMatrix.array, slot * 16);
    if (t.usesColor) this._tint(t, p, t.mesh.instanceColor.array, slot * 3);
    t.ownerRec[slot] = rec;
    t.ownerIdx[slot] = i;
    t.dirty = true;
    return slot;
  }

  _removeInstance(t, slot) {
    const last = --t.count;
    if (slot !== last) {
      const m = t.mesh.instanceMatrix.array;
      m.copyWithin(slot * 16, last * 16, last * 16 + 16);
      if (t.usesColor) t.mesh.instanceColor.array.copyWithin(slot * 3, last * 3, last * 3 + 3);
      const orec = t.ownerRec[last], oi = t.ownerIdx[last];
      t.ownerRec[slot] = orec;
      t.ownerIdx[slot] = oi;
      orec.slots[oi] = slot;
    }
    t.ownerRec[last] = null;
    t.dirty = true;
  }

  // Instance colour (linear, multiplies the vertex colours); cosmetic, from the placement id.
  _tint(t, p, arr, o) {
    const h = hashStr(p.id);
    const v = 0.88 + 0.24 * ((h & 1023) / 1023);
    const mode = t.def.tint;
    if (mode === 'ground' || mode === 'ground-light') {
      const g = this.terrain.colorAt(p.x, p.z, p.y, 8, this._gc);
      // rocks read a little lighter than the ground they lie on; weeds paler still (dry stalks)
      const k = mode === 'ground' ? 1.6 : 0.9, add = mode === 'ground' ? 0.02 : 0.55;
      for (let c = 0; c < 3; c++) {
        const x = (g[c] * k + add) * v;
        arr[o + c] = x > 1.5 ? 1.5 : x;
      }
    } else if (mode === 'hue') {
      const hs = ((h >>> 10) & 1023) / 1023;   // from teal to a colder blue
      arr[o] = v * (0.85 + 0.2 * hs); arr[o + 1] = v; arr[o + 2] = v * (1.05 - 0.15 * hs);
    } else {
      arr[o] = v; arr[o + 1] = v; arr[o + 2] = v;
    }
  }

  _flush() {
    for (const t of this._types.values()) {
      if (!t.dirty) continue;
      t.dirty = false;
      t.mesh.count = t.count;
      t.mesh.visible = t.count > 0;
      t.mesh.instanceMatrix.needsUpdate = true;
      if (t.usesColor && t.mesh.instanceColor) t.mesh.instanceColor.needsUpdate = true;
    }
  }

  // Delivered models (assets.json scatter.<type> slots) replace the procedural visuals as they arrive.
  _useAssets(assets) {
    for (const type of SCATTER_TYPES) {
      let pr;
      try { pr = assets.scatterVisual(type); } catch (err) {
        console.warn(`[LLW] scatter ${type}: asset lookup failed, keeping the procedural visual`, err && err.message ? err.message : err);
        continue;
      }
      Promise.resolve(pr).then((vis) => {
        if (this._disposed || !vis || !vis.geometry || !vis.material) return;
        const t = this._types.get(type);
        t.geometry = vis.geometry;
        t.material = vis.material;
        t.usesColor = false;
        t.mesh.geometry = vis.geometry;
        t.mesh.material = vis.material;
        t.mesh.instanceColor = null;
        console.info(`[LLW] scatter ${type}: using the delivered model`);
      }).catch((err) => {
        console.warn(`[LLW] scatter ${type}: model unavailable, keeping the procedural visual`, err && err.message ? err.message : err);
      });
    }
  }
}

/** The procedural scatter visuals, for previews and tests: `{ [type]: BufferGeometry }` (new each call). */
export function buildScatterGeometries() {
  const out = {};
  for (const type of SCATTER_TYPES) out[type] = TYPES[type].build(new Rng(hashStr(type)));
  return out;
}
