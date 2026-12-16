// Terrain rendering for the open-world build: detailed chunk meshes streamed around the player inside a
// per-frame time budget (ChunkManager), one coarse mesh that carries the ground out to the horizon
// (FarTerrain), and the translucent sludge plane (LiquidPlane). Heights and colours come from the pure
// terrain field (world/terrain.js); nothing here changes gameplay except groundHeight, which returns the
// height of the mesh the player actually sees.
import * as THREE from 'three';
import { CHUNK } from '../core/config.js';
import { hash32 } from '../core/rng.js';
import { DEG, srgbToLinear } from '../core/math.js';

const UV_SCALE = 1 / 8;          // the detail texture repeats every 8 m
const UNLOAD_HYST = 24;          // a chunk unloads this far beyond viewDist
const LOD_HYST = 16;             // and coarsens this far beyond its LOD distance
const FAR_PAD = 192;             // the far mesh reaches this far beyond the region bounds
const FAR_DROP = 1.5;            // and sits this much lower than the real ground
const FAR_HOLE = 48;             // it is cut away within viewDist minus this of the player
const LIQUID_PAD = 200;
const KEY_OFF = 32768, KEY_SPAN = 65536;

const chunkKey = (cx, cz) => (cx + KEY_OFF) * KEY_SPAN + (cz + KEY_OFF);

// Distance from (px, pz) to the square of chunk (cx, cz) (0 inside it).
function squareDist(px, pz, cx, cz) {
  const x0 = cx * CHUNK, z0 = cz * CHUNK;
  const dx = px < x0 ? x0 - px : px > x0 + CHUNK ? px - x0 - CHUNK : 0;
  const dz = pz < z0 ? z0 - pz : pz > z0 + CHUNK ? pz - z0 - CHUNK : 0;
  return Math.sqrt(dx * dx + dz * dz);
}

// ---------------------------------------------------------------------------------------------------
// The detail texture: grey grit and hairline cracks, tiling, made once from the seeded hash (so every run
// and every screenshot is the same). It darkens the vertex colours on average; `gain` undoes that.

let DETAIL = null;

// Smooth periodic value noise on a P x P lattice that wraps across the tile, in [0, 1].
function periodicNoise(u, v, P, salt) {
  const x = u * P, y = v * P;
  const i = Math.floor(x), j = Math.floor(y);
  let fx = x - i, fy = y - j;
  fx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  fy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const i0 = ((i % P) + P) % P, j0 = ((j % P) + P) % P;
  const i1 = (i0 + 1) % P, j1 = (j0 + 1) % P;
  const v00 = hash32(0x7e11a7, i0, j0, salt) / 4294967296, v10 = hash32(0x7e11a7, i1, j0, salt) / 4294967296;
  const v01 = hash32(0x7e11a7, i0, j1, salt) / 4294967296, v11 = hash32(0x7e11a7, i1, j1, salt) / 4294967296;
  const a = v00 + (v10 - v00) * fx, b = v01 + (v11 - v01) * fx;
  return a + (b - a) * fy;
}

function smoothstep01(e0, e1, x) {
  const t = x <= e0 ? 0 : x >= e1 ? 1 : (x - e0) / (e1 - e0);
  return t * t * (3 - 2 * t);
}

function makeCanvas(n) {
  if (typeof document !== 'undefined' && document.createElement) {
    const c = document.createElement('canvas');
    c.width = n; c.height = n;
    return c;
  }
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(n, n);
  return null;
}

/**
 * The shared tiling detail texture (256 px, sRGB, grayscale) and the gain that keeps the mean brightness
 * of anything it multiplies unchanged.
 * @returns {{ texture: THREE.Texture, gain: number }}
 */
export function terrainDetailTexture() {
  if (DETAIL) return DETAIL;
  const N = 256;
  const px = new Uint8ClampedArray(N * N * 4);
  let sumLin = 0;
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const u = x / N, v = y / N;
      // grit: mostly fine octaves, so the 8 m repeat doesn't read as a pattern from afar
      const grit = 0.12 * periodicNoise(u, v, 8, 1) + 0.2 * periodicNoise(u, v, 24, 2)
        + 0.3 * periodicNoise(u, v, 64, 3) + 0.38 * periodicNoise(u, v, 128, 4);
      // hairline cracks along the mid-level lines of a mid octave, broken up by a finer one
      const c1 = Math.abs(periodicNoise(u, v, 12, 5) - 0.5);
      const crack = c1 < 0.05 ? (1 - c1 / 0.05) * smoothstep01(0.35, 0.75, periodicNoise(u, v, 32, 6)) : 0;
      // pebbles: a sparse bright speckle
      const peb = periodicNoise(u, v, 96, 7);
      const pebble = peb > 0.78 ? (peb - 0.78) * 0.6 : 0;
      // a narrow range in linear terms (about 0.6..1.0 before the gain), so it reads as grain, not noise
      let s = 0.76 + 0.24 * grit - 0.22 * crack + pebble;
      s = s < 0 ? 0 : s > 1 ? 1 : s;
      const b = Math.round(s * 255);
      const k = (y * N + x) * 4;
      px[k] = b; px[k + 1] = b; px[k + 2] = b; px[k + 3] = 255;
      sumLin += srgbToLinear(b / 255);
    }
  }
  const gain = (N * N) / sumLin;
  let texture;
  const canvas = makeCanvas(N);
  const ctx = canvas && canvas.getContext('2d');
  if (ctx) {
    ctx.putImageData(new ImageData(px, N, N), 0, 0);
    texture = new THREE.CanvasTexture(canvas);
  } else {
    texture = new THREE.DataTexture(new Uint8Array(px.buffer), N, N, THREE.RGBAFormat);
    texture.generateMipmaps = true;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.needsUpdate = true;
  }
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = 8;
  texture.name = 'terrain-detail';
  DETAIL = { texture, gain };
  return DETAIL;
}

function makeTerrainMaterial(name) {
  const { texture, gain } = terrainDetailTexture();
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0, map: texture });
  m.color.setScalar(gain);
  m.name = name;
  return m;
}

// ---------------------------------------------------------------------------------------------------
// The chunk mask: one texel per chunk over the far mesh's extent, 255 where a detailed chunk mesh is
// drawn. ChunkManager writes it; FarTerrain discards its fragments there, so the coarse mesh can never
// show through or above a detailed chunk. Shared through the terrain object (both are built from it).

const MASKS = new WeakMap();

function chunkMask(terrain) {
  let m = MASKS.get(terrain);
  if (m) return m;
  const b = terrain.bounds;
  const c0x = Math.floor((b.minX - FAR_PAD) / CHUNK) - 1, c1x = Math.floor((b.maxX + FAR_PAD) / CHUNK) + 1;
  const c0z = Math.floor((b.minZ - FAR_PAD) / CHUNK) - 1, c1z = Math.floor((b.maxZ + FAR_PAD) / CHUNK) + 1;
  const w = c1x - c0x + 1, h = c1z - c0z + 1;
  const data = new Uint8Array(w * h);
  const tex = new THREE.DataTexture(data, w, h, THREE.RedFormat, THREE.UnsignedByteType);
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;    // rows of single bytes are not 4-aligned
  tex.needsUpdate = true;
  tex.name = 'chunk-mask';
  m = {
    c0x, c0z, w, h, data, tex,
    set(cx, cz, on) {
      const i = cx - c0x, j = cz - c0z;
      if (i < 0 || j < 0 || i >= w || j >= h) return;
      const v = on ? 255 : 0;
      if (data[j * w + i] !== v) { data[j * w + i] = v; tex.needsUpdate = true; }
    },
  };
  MASKS.set(terrain, m);
  return m;
}

// ---------------------------------------------------------------------------------------------------
// Index and skirt templates per segment count (shared by every chunk of that LOD; copied per geometry so
// disposing one chunk never frees another's buffer).

const TEMPLATES = new Map();

function templates(segs) {
  let t = TEMPLATES.get(segs);
  if (t) return t;
  const n1 = segs + 1, grid = n1 * n1, ring = 4 * segs;
  if (grid + ring > 65535) throw new Error(`[LLW] ${segs} segments are too many for 16-bit chunk indices`);
  // perimeter clockwise seen from above: north edge west->east, east edge north->south, south edge
  // east->west, west edge south->north; with that order the skirt quads below face outward
  const perim = new Uint16Array(ring);
  let k = 0;
  for (let i = 0; i < segs; i++) perim[k++] = i;
  for (let j = 0; j < segs; j++) perim[k++] = j * n1 + segs;
  for (let i = segs; i > 0; i--) perim[k++] = segs * n1 + i;
  for (let j = segs; j > 0; j--) perim[k++] = j * n1;
  const index = new Uint16Array((segs * segs * 2 + ring * 2) * 3);
  let p = 0;
  for (let j = 0; j < segs; j++) {
    for (let i = 0; i < segs; i++) {
      const a = j * n1 + i, b = a + 1, c = a + n1, d = c + 1;
      index[p++] = a; index[p++] = c; index[p++] = b;
      index[p++] = b; index[p++] = c; index[p++] = d;
    }
  }
  for (let q = 0; q < ring; q++) {
    const t0 = perim[q], t1 = perim[(q + 1) % ring], b0 = grid + q, b1 = grid + ((q + 1) % ring);
    index[p++] = t0; index[p++] = t1; index[p++] = b0;
    index[p++] = t1; index[p++] = b1; index[p++] = b0;
  }
  t = { perim, index, verts: grid + ring, tris: segs * segs * 2 + ring * 2 };
  TEMPLATES.set(segs, t);
  return t;
}

/**
 * Streams detailed terrain chunks around the player (ARCHITECTURE.md, render/terrainview.js).
 * Choices beyond the contract:
 * - Job order: chunks without a mesh first (nearest first, so the chunk under the player leads), then LOD
 *   refinements, then coarsenings, each nearest first. A chunk refines as soon as it crosses a LOD distance
 *   and coarsens only 16 m past it. A chunk changing LOD keeps its old mesh until the new one is ready.
 * - A job samples the (segs + 3)^2 height grid row by row, then fills positions, normals (central differences
 *   on the grid), colours (terrain.colorAt with the slope from that normal) and UVs row by row, checking
 *   performance.now() after every row, so it pauses mid-chunk when the frame's budget runs out.
 * - Vertex normals of the skirts copy the edge's surface normal, so a skirt seen through a crack is lit like
 *   the ground around it.
 * - `chunk:load` is emitted once when a chunk first gets a mesh; a LOD change of a loaded chunk emits
 *   `chunk:lod { cx, cz, segs }` instead, so listeners never count a chunk twice.
 * - Loaded chunks are marked in a mask shared with FarTerrain (through the terrain object), which never
 *   draws over them.
 * - stats().lastBuildMs is the time spent building chunks in the last update() or prebuild() call.
 */
export class ChunkManager {
  /**
   * @param {{ scene: THREE.Object3D, terrain: object, quality: object, bus?: { emit(type: string, payload: object): void } }} opts
   */
  constructor({ scene, terrain, quality, bus = null }) {
    this.scene = scene;
    this.terrain = terrain;
    this.bus = bus;
    /** The shared terrain material (MeshStandardMaterial: vertex colours, detail map, roughness 0.92). */
    this.material = makeTerrainMaterial('terrain-chunks');
    this._chunks = new Map();     // key -> chunk record
    this._list = [];              // the same records, for iteration without iterators
    this._pending = [];           // records needing a build, refilled by each scan
    this._mask = chunkMask(terrain);
    this._frame = 0;
    this._lastBuildMs = 0;
    this._col = [0, 0, 0];
    this.quality = null;
    this.setQuality(quality);
  }

  /**
   * Streams chunks for a player at (px, pz): updates the wanted set and LODs, unloads with hysteresis and
   * builds within the tier's buildMsPerFrame.
   * @param {number} px
   * @param {number} pz
   */
  update(px, pz) {
    this._scan(px, pz);
    const t0 = performance.now();
    this._work(t0 + this.quality.buildMsPerFrame);
    this._lastBuildMs = performance.now() - t0;
  }

  /**
   * Builds everything wanted around (px, pz) at once (boot, teleports), and unloads what is too far.
   * @param {number} px
   * @param {number} pz
   */
  prebuild(px, pz) {
    this._scan(px, pz);
    const t0 = performance.now();
    this._work(Infinity);
    this._lastBuildMs = performance.now() - t0;
  }

  /**
   * Height of the drawn terrain at (x, z): interpolated on the triangles of the loaded chunk mesh there,
   * else terrain.heightAt.
   * @param {number} x
   * @param {number} z
   * @returns {number}
   */
  groundHeight(x, z) {
    const cx = Math.floor(x / CHUNK), cz = Math.floor(z / CHUNK);
    const c = this._chunks.get(chunkKey(cx, cz));
    if (!c || c.heights === null) return this.terrain.heightAt(x, z);
    const segs = c.segs, s = CHUNK / segs, n3 = segs + 3;
    const fx = (x - cx * CHUNK) / s, fz = (z - cz * CHUNK) / s;
    let i = Math.floor(fx), j = Math.floor(fz);
    if (i < 0) i = 0; else if (i > segs - 1) i = segs - 1;
    if (j < 0) j = 0; else if (j > segs - 1) j = segs - 1;
    const u = fx - i, v = fz - j;
    const H = c.heights, g = (j + 1) * n3 + (i + 1);
    const ha = H[g], hb = H[g + 1], hc = H[g + n3], hd = H[g + n3 + 1];
    // triangles (a, c, b) below the b-c diagonal and (b, c, d) above it, as in the index buffer
    if (u + v <= 1) return ha + (hb - ha) * u + (hc - ha) * v;
    return hd + (hc - hd) * (1 - u) + (hb - hd) * (1 - v);
  }

  /**
   * Switches quality tier (view distance, LOD distances and segments, build budget). Chunks rebuild at
   * their new LOD over the next updates, keeping their old meshes meanwhile.
   * @param {object} tier an entry of QUALITY
   */
  setQuality(tier) {
    if (!tier || !(tier.viewDist > 0) || !Array.isArray(tier.lodSegs) || !Array.isArray(tier.lodDist)) {
      throw new Error('[LLW] ChunkManager needs a quality tier (QUALITY.low / medium / high)');
    }
    this.quality = tier;
  }

  /**
   * @returns {{ loaded: number, queued: number, tris: number, lod: Object<string, number>, lastBuildMs: number }}
   */
  stats() {
    let loaded = 0, queued = 0, tris = 0;
    const lod = {};
    for (let i = 0; i < this._list.length; i++) {
      const c = this._list[i];
      if (c.mesh) {
        loaded++;
        tris += templates(c.segs).tris;
        lod[c.segs] = (lod[c.segs] || 0) + 1;
      }
      if (this._needsWork(c)) queued++;
    }
    return { loaded, queued, tris, lod, lastBuildMs: this._lastBuildMs };
  }

  /** Removes every chunk mesh and frees the geometries and the material. */
  dispose() {
    for (let i = this._list.length - 1; i >= 0; i--) this._unload(this._list[i], i);
    this.material.dispose();
  }

  // ---- internals

  _levelFor(c, d) {
    const L = this.quality.lodDist;
    let fine = 0;
    while (fine < L.length && d >= L[fine]) fine++;
    if (c.level < 0 || fine <= c.level) return fine;
    let coarse = 0;
    while (coarse < L.length && d - LOD_HYST >= L[coarse]) coarse++;
    return coarse > c.level ? coarse : c.level;
  }

  _needsWork(c) {
    return c.mesh === null || c.segs !== this.quality.lodSegs[c.want];
  }

  _scan(px, pz) {
    const q = this.quality;
    const view = q.viewDist, out = view + UNLOAD_HYST;
    const frame = ++this._frame;
    const c0x = Math.floor((px - out) / CHUNK), c1x = Math.floor((px + out) / CHUNK);
    const c0z = Math.floor((pz - out) / CHUNK), c1z = Math.floor((pz + out) / CHUNK);
    for (let cz = c0z; cz <= c1z; cz++) {
      for (let cx = c0x; cx <= c1x; cx++) {
        const d = squareDist(px, pz, cx, cz);
        if (d > out) continue;
        const key = chunkKey(cx, cz);
        let c = this._chunks.get(key);
        if (!c) {
          if (d > view) continue;
          c = { cx, cz, key, d, level: -1, want: 0, segs: 0, mesh: null, heights: null, job: null, seen: 0 };
          this._chunks.set(key, c);
          this._list.push(c);
        }
        c.d = d;
        c.seen = frame;
        c.want = this._levelFor(c, d);
      }
    }
    const pending = this._pending;
    pending.length = 0;
    for (let i = this._list.length - 1; i >= 0; i--) {
      const c = this._list[i];
      if (c.seen !== frame) { this._unload(c, i); continue; }
      if (this._needsWork(c)) pending.push(c);
      else if (c.job !== null) c.job = null;   // a LOD change the player walked back out of
    }
  }

  // build jobs nearest first until the deadline (missing chunks, then refinements, then coarsenings)
  _work(deadline) {
    const pending = this._pending;
    const segsOf = this.quality.lodSegs;
    while (pending.length > 0) {
      let best = -1, bestP = Infinity;
      for (let i = 0; i < pending.length; i++) {
        const c = pending[i];
        const p = c.d + (c.mesh === null ? 0 : segsOf[c.want] > c.segs ? 10000 : 20000);
        if (p < bestP) { bestP = p; best = i; }
      }
      const c = pending[best];
      if (this._build(c, deadline)) {
        const last = pending.length - 1;
        if (best !== last) pending[best] = pending[last];
        pending.length = last;
      }
      if (performance.now() >= deadline) break;
    }
  }

  // Advances c's job; true when its mesh is up to date.
  _build(c, deadline) {
    const segs = this.quality.lodSegs[c.want];
    let job = c.job;
    if (job === null || job.segs !== segs) {
      const n3 = segs + 3, t = templates(segs);
      job = c.job = {
        segs, level: c.want, phase: 0, row: 0,
        H: new Float32Array(n3 * n3),
        pos: new Float32Array(t.verts * 3), nor: new Float32Array(t.verts * 3),
        col: new Float32Array(t.verts * 3), uv: new Float32Array(t.verts * 2),
        hmin: Infinity, hmax: -Infinity,
      };
    }
    const terrain = this.terrain;
    const s = CHUNK / segs, n3 = segs + 3, n1 = segs + 1;
    const x0 = c.cx * CHUNK, z0 = c.cz * CHUNK;
    const H = job.H;
    while (job.phase === 0) {
      // heights, one grid row at a time (a ring one spacing outside the chunk for the normals)
      const r = job.row, z = z0 + (r - 1) * s, base = r * n3;
      for (let q = 0; q < n3; q++) H[base + q] = terrain.heightAt(x0 + (q - 1) * s, z);
      if (++job.row === n3) { job.phase = 1; job.row = 0; }
      if (performance.now() >= deadline) return false;
    }
    const col = this._col, inv2s = 1 / (2 * s);
    while (job.phase === 1) {
      const j = job.row, wz = z0 + j * s;
      const { pos, nor, uv } = job, cl = job.col;
      for (let i = 0; i < n1; i++) {
        const g = (j + 1) * n3 + (i + 1);
        const h = H[g];
        const dx = (H[g + 1] - H[g - 1]) * inv2s, dz = (H[g + n3] - H[g - n3]) * inv2s;
        const g2 = dx * dx + dz * dz, il = 1 / Math.sqrt(1 + g2);
        const wx = x0 + i * s;
        terrain.colorAt(wx, wz, h, Math.atan(Math.sqrt(g2)) / DEG, col);
        const v = j * n1 + i, v3 = v * 3;
        pos[v3] = i * s; pos[v3 + 1] = h; pos[v3 + 2] = j * s;
        nor[v3] = -dx * il; nor[v3 + 1] = il; nor[v3 + 2] = -dz * il;
        cl[v3] = col[0]; cl[v3 + 1] = col[1]; cl[v3 + 2] = col[2];
        uv[v * 2] = wx * UV_SCALE; uv[v * 2 + 1] = wz * UV_SCALE;
        if (h < job.hmin) job.hmin = h;
        if (h > job.hmax) job.hmax = h;
      }
      if (++job.row === n1) job.phase = 2;
      if (performance.now() >= deadline) return false;
    }
    this._finish(c, job);
    return true;
  }

  _finish(c, job) {
    const segs = job.segs, s = CHUNK / segs, n1 = segs + 1, grid = n1 * n1;
    const t = templates(segs);
    const { pos, nor, col, uv } = job;
    const depth = 2 + 2 * s;
    for (let k = 0; k < t.perim.length; k++) {
      const a = t.perim[k], b = grid + k;
      pos[b * 3] = pos[a * 3]; pos[b * 3 + 1] = pos[a * 3 + 1] - depth; pos[b * 3 + 2] = pos[a * 3 + 2];
      nor[b * 3] = nor[a * 3]; nor[b * 3 + 1] = nor[a * 3 + 1]; nor[b * 3 + 2] = nor[a * 3 + 2];
      col[b * 3] = col[a * 3]; col[b * 3 + 1] = col[a * 3 + 1]; col[b * 3 + 2] = col[a * 3 + 2];
      uv[b * 2] = uv[a * 2]; uv[b * 2 + 1] = uv[a * 2 + 1];
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(t.index.slice(), 1));
    const lo = job.hmin - depth, hi = job.hmax;
    geo.boundingBox = new THREE.Box3(new THREE.Vector3(0, lo, 0), new THREE.Vector3(CHUNK, hi, CHUNK));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(CHUNK / 2, (lo + hi) / 2, CHUNK / 2),
      Math.sqrt(CHUNK * CHUNK / 2 + ((hi - lo) / 2) ** 2));

    const first = c.mesh === null;
    if (first) {
      const mesh = new THREE.Mesh(geo, this.material);
      mesh.name = `chunk ${c.cx},${c.cz}`;
      mesh.position.set(c.cx * CHUNK, 0, c.cz * CHUNK);
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      c.mesh = mesh;
      this.scene.add(mesh);
      this._mask.set(c.cx, c.cz, true);
    } else {
      const old = c.mesh.geometry;
      c.mesh.geometry = geo;
      old.dispose();
    }
    c.segs = segs;
    c.level = job.level;
    c.heights = job.H;
    c.job = null;
    if (this.bus) this.bus.emit(first ? 'chunk:load' : 'chunk:lod', { cx: c.cx, cz: c.cz, segs });
  }

  _unload(c, i) {
    if (c.mesh) {
      this.scene.remove(c.mesh);
      c.mesh.geometry.dispose();
      c.mesh = null;
      this._mask.set(c.cx, c.cz, false);
      if (this.bus) this.bus.emit('chunk:unload', { cx: c.cx, cz: c.cz });
    }
    c.heights = null;
    c.job = null;
    this._chunks.delete(c.key);
    const last = this._list.length - 1;
    if (i !== last) this._list[i] = this._list[last];
    this._list.length = last;
  }
}

/**
 * The coarse ground under the horizon (ARCHITECTURE.md, render/terrainview.js): one mesh over the bounds
 * plus 192 m at the tier's farSpacing, 1.5 m below the real ground, never casting or receiving shadows.
 * Choices beyond the contract:
 * - Fragments are discarded within viewDist - 48 of the player (uniforms uHole = (x, z, radius), set by
 *   update) and also wherever ChunkManager has a detailed chunk mesh (a per-chunk mask texture shared through
 *   the terrain object), so the far mesh never shows through or above detailed chunks, even where a coarse
 *   triangle bridges a dip between its samples.
 * - Ground above the liquid stays above it in the far mesh (the 1.5 m drop is reduced near the liquid
 *   level), so distant dry lowland never looks flooded.
 * - It draws after the other opaque geometry (renderOrder 1), so most of its hidden fragments fail early.
 */
export class FarTerrain {
  /**
   * @param {{ scene: THREE.Object3D, terrain: object, quality: object }} opts
   */
  constructor({ scene, terrain, quality }) {
    this.scene = scene;
    this.terrain = terrain;
    this._mask = chunkMask(terrain);
    this.uniforms = {
      uHole: { value: new THREE.Vector3(0, 0, 0) },
      uMask: { value: this._mask.tex },
      uMaskInfo: { value: new THREE.Vector4(this._mask.c0x, this._mask.c0z, this._mask.w, this._mask.h) },
    };
    this.material = makeTerrainMaterial('terrain-far');
    const U = this.uniforms;
    this.material.onBeforeCompile = (shader) => {
      shader.uniforms.uHole = U.uHole;
      shader.uniforms.uMask = U.uMask;
      shader.uniforms.uMaskInfo = U.uMaskInfo;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec2 vFarXZ;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvFarXZ = ( modelMatrix * vec4( transformed, 1.0 ) ).xz;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec2 vFarXZ;\nuniform vec3 uHole;\nuniform sampler2D uMask;\nuniform vec4 uMaskInfo;')
        .replace('#include <clipping_planes_fragment>', `{
\t\tvec2 dh = vFarXZ - uHole.xy;
\t\tif ( dot( dh, dh ) < uHole.z * uHole.z ) discard;
\t\tvec2 mc = floor( vFarXZ / ${CHUNK.toFixed(1)} ) - uMaskInfo.xy;
\t\tif ( mc.x >= 0.0 && mc.y >= 0.0 && mc.x < uMaskInfo.z && mc.y < uMaskInfo.w
\t\t\t&& texture2D( uMask, ( mc + 0.5 ) / uMaskInfo.zw ).r > 0.5 ) discard;
\t}
\t#include <clipping_planes_fragment>`);
    };
    this.material.customProgramCacheKey = () => 'llw-far-terrain';
    this.mesh = null;
    this._spacing = 0;
    this.setQuality(quality);
  }

  /**
   * Centres the hole on the player.
   * @param {number} px
   * @param {number} pz
   */
  update(px, pz) {
    this.uniforms.uHole.value.x = px;
    this.uniforms.uHole.value.y = pz;
  }

  /**
   * Applies a tier: the hole radius, and a rebuild when farSpacing changes.
   * @param {object} tier an entry of QUALITY
   */
  setQuality(tier) {
    this.uniforms.uHole.value.z = Math.max(0, tier.viewDist - FAR_HOLE);
    if (tier.farSpacing !== this._spacing) this._build(tier.farSpacing);
  }

  /** Removes the mesh and frees its geometry and material. */
  dispose() {
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    this.material.dispose();
  }

  _build(spacing) {
    const t = this.terrain, b = t.bounds;
    const x0 = b.minX - FAR_PAD, z0 = b.minZ - FAR_PAD;
    const nx = Math.max(1, Math.round((b.maxX - b.minX + 2 * FAR_PAD) / spacing));
    const nz = Math.max(1, Math.round((b.maxZ - b.minZ + 2 * FAR_PAD) / spacing));
    const sx = (b.maxX - b.minX + 2 * FAR_PAD) / nx, sz = (b.maxZ - b.minZ + 2 * FAR_PAD) / nz;
    // Heights on a grid at half the spacing, one far cell of ring around the mesh; the far vertices sit on
    // every second sample.
    const S = FAR_SUB;
    const fW = nx * S + 1 + 2 * S, fH = nz * S + 1 + 2 * S;
    const F = new Float32Array(fW * fH);
    for (let r = 0; r < fH; r++) {
      const z = z0 + (r - S) * (sz / S);
      for (let q = 0; q < fW; q++) F[r * fW + q] = t.heightAt(x0 + (q - S) * (sx / S), z);
    }
    // Each vertex takes the lowest sample of the four cells around it (a separable min filter), so the
    // coarse triangles stay under the real ground even where they bridge a valley or the foot of a cliff:
    // where the far mesh meets a detailed chunk its edge is then always below the chunk's, and no gap can
    // open toward a camera in the detailed area.
    const nv = (nx + 1) * (nz + 1);
    const rowMin = new Float32Array(fH * (nx + 1));
    for (let r = 0; r < fH; r++) {
      for (let i = 0; i <= nx; i++) {
        const o = r * fW + (i + 1) * S;
        let m = F[o - S];
        for (let k = 1 - S; k <= S; k++) if (F[o + k] < m) m = F[o + k];
        rowMin[r * (nx + 1) + i] = m;
      }
    }
    const L = t.liquidLevel;
    const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), col = new Float32Array(nv * 3), uv = new Float32Array(nv * 2);
    const c = [0, 0, 0];
    let hmin = Infinity, hmax = -Infinity;
    for (let j = 0; j <= nz; j++) {
      for (let i = 0; i <= nx; i++) {
        const g = ((j + 1) * fW + (i + 1)) * S;   // this vertex in the fine grid
        const h = F[g];
        const dx = (F[g + S] - F[g - S]) / (2 * sx), dz = (F[g + S * fW] - F[g - S * fW]) / (2 * sz);
        const g2 = dx * dx + dz * dz, il = 1 / Math.sqrt(1 + g2);
        const x = x0 + i * sx, z = z0 + j * sz;
        let lo = Infinity;
        for (let r = (j + 1) * S - S; r <= (j + 1) * S + S; r++) {
          const m = rowMin[r * (nx + 1) + i];
          if (m < lo) lo = m;
        }
        let hf = lo - FAR_DROP;
        if (L !== null && L !== undefined && lo > L) hf = Math.max(hf, L + Math.min(0.05, (lo - L) * 0.5));
        t.colorAt(x, z, h, Math.atan(Math.sqrt(g2)) / DEG, c);
        const v = j * (nx + 1) + i, v3 = v * 3;
        pos[v3] = x; pos[v3 + 1] = hf; pos[v3 + 2] = z;
        nor[v3] = -dx * il; nor[v3 + 1] = il; nor[v3 + 2] = -dz * il;
        col[v3] = c[0]; col[v3 + 1] = c[1]; col[v3 + 2] = c[2];
        uv[v * 2] = x * UV_SCALE; uv[v * 2 + 1] = z * UV_SCALE;
        if (hf < hmin) hmin = hf;
        if (hf > hmax) hmax = hf;
      }
    }
    const index = nv > 65535 ? new Uint32Array(nx * nz * 6) : new Uint16Array(nx * nz * 6);
    let p = 0;
    for (let j = 0; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        const a = j * (nx + 1) + i, bb = a + 1, cc = a + nx + 1, d = cc + 1;
        index[p++] = a; index[p++] = cc; index[p++] = bb;
        index[p++] = bb; index[p++] = cc; index[p++] = d;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(index, 1));
    geo.boundingBox = new THREE.Box3(new THREE.Vector3(x0, hmin, z0), new THREE.Vector3(x0 + nx * sx, hmax, z0 + nz * sz));
    geo.boundingSphere = geo.boundingBox.getBoundingSphere(new THREE.Sphere());
    if (this.mesh) {
      const old = this.mesh.geometry;
      this.mesh.geometry = geo;
      old.dispose();
    } else {
      const mesh = new THREE.Mesh(geo, this.material);
      mesh.name = 'far-terrain';
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.renderOrder = 1;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      this.mesh = mesh;
      this.scene.add(mesh);
    }
    this._spacing = spacing;
  }
}

// A tiling normal map of slow, lumpy sludge (periodic, seeded; 128 px, linear data).
function sludgeNormalMap() {
  const N = 128;
  const hgt = new Float32Array(N * N);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const u = x / N, v = y / N;
      hgt[y * N + x] = 0.55 * periodicNoise(u, v, 4, 21) + 0.3 * periodicNoise(u, v, 9, 22) + 0.15 * periodicNoise(u, v, 22, 23);
    }
  }
  const data = new Uint8Array(N * N * 4);
  const k = 5;   // height scale of the bumps
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const hx = hgt[y * N + ((x + 1) % N)] - hgt[y * N + ((x + N - 1) % N)];
      const hy = hgt[((y + 1) % N) * N + x] - hgt[((y + N - 1) % N) * N + x];
      let nx = -hx * k, ny = -hy * k, nz = 1;
      const l = Math.hypot(nx, ny, nz);
      nx /= l; ny /= l; nz /= l;
      const o = (y * N + x) * 4;
      data[o] = Math.round((nx * 0.5 + 0.5) * 255);
      data[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      data[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      data[o + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  tex.name = 'sludge-normals';
  return tex;
}

/**
 * The region's liquid (ARCHITECTURE.md, render/terrainview.js): one dark translucent plane at the liquid
 * level over the bounds plus 200 m, coloured and as opaque as the region's liquid says, with a slight
 * sheen (roughness 0.3 and a faint lumpy normal map that breaks up its reflections). It doesn't write
 * depth and is drawn in the transparent pass, after the terrain (renderOrder 1 among transparent objects).
 */
export class LiquidPlane {
  /**
   * @param {{ scene: THREE.Object3D, liquid: { level: number, color?: string, opacity?: number } | null, bounds: { minX: number, maxX: number, minZ: number, maxZ: number } }} opts
   */
  constructor({ scene, liquid, bounds }) {
    this.scene = scene;
    this.mesh = null;
    if (!liquid || !Number.isFinite(liquid.level)) return;
    const w = bounds.maxX - bounds.minX + 2 * LIQUID_PAD, d = bounds.maxZ - bounds.minZ + 2 * LIQUID_PAD;
    const geo = new THREE.PlaneGeometry(w, d, 16, 16);
    geo.rotateX(-Math.PI / 2);
    const normalMap = sludgeNormalMap();
    normalMap.repeat.set(w / 28, d / 28);
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(liquid.color || '#24301b'),
      transparent: true,
      opacity: Number.isFinite(liquid.opacity) ? liquid.opacity : 0.85,
      roughness: 0.3,
      metalness: 0,
      normalMap,
      normalScale: new THREE.Vector2(0.4, 0.4),
      envMapIntensity: 0.7,
      depthWrite: false,
    });
    mat.name = 'liquid';
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'liquid';
    mesh.position.set((bounds.minX + bounds.maxX) / 2, liquid.level, (bounds.minZ + bounds.maxZ) / 2);
    mesh.renderOrder = 1;
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    this.mesh = mesh;
    this.level = liquid.level;
    scene.add(mesh);
  }

  /** Removes the plane and frees its geometry, material and normal map. */
  dispose() {
    if (!this.mesh) return;
    this.scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mesh.material.normalMap.dispose();
    this.mesh.material.dispose();
    this.mesh = null;
  }
}
