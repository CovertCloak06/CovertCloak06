// Seeded 2D simplex noise and the fractal sums built on it (after Stefan Gustavson's public-domain
// simplex implementation). Hot path for terrain: allocation-free, typed arrays, no closures per call.
import { Rng } from './rng.js';

const F2 = 0.5 * (Math.sqrt(3) - 1);
const G2 = (3 - Math.sqrt(3)) / 6;
// gradient directions (x, y): the 2D projection of the classic grad3 set
const GRAD = new Float64Array([1, 1, -1, 1, 1, -1, -1, -1, 1, 0, -1, 0, 0, 1, 0, -1]);

/**
 * Returns noise(x, y) in [-1, 1] for the given seed. Features are about 1 unit across, so scale
 * the inputs (x / 200 gives hills about 200 m apart).
 */
export function makeNoise2D(seed) {
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  const rng = new Rng((seed ^ 0x5eed1234) >>> 0);
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    const t = p[i]; p[i] = p[j]; p[j] = t;
  }
  const perm = new Uint8Array(512);
  const pg = new Uint8Array(512);       // gradient index * 2 for each permutation slot
  for (let i = 0; i < 512; i++) { perm[i] = p[i & 255]; pg[i] = (perm[i] & 7) * 2; }

  return function noise(x, y) {
    const s = (x + y) * F2;
    const i = Math.floor(x + s), j = Math.floor(y + s);
    const t = (i + j) * G2;
    const x0 = x - (i - t), y0 = y - (j - t);
    const i1 = x0 > y0 ? 1 : 0, j1 = 1 - i1;
    const x1 = x0 - i1 + G2, y1 = y0 - j1 + G2;
    const x2 = x0 - 1 + 2 * G2, y2 = y0 - 1 + 2 * G2;
    const ii = i & 255, jj = j & 255;
    let n = 0;
    let t0 = 0.5 - x0 * x0 - y0 * y0;
    if (t0 > 0) { const g = pg[ii + perm[jj]]; t0 *= t0; n += t0 * t0 * (GRAD[g] * x0 + GRAD[g + 1] * y0); }
    let t1 = 0.5 - x1 * x1 - y1 * y1;
    if (t1 > 0) { const g = pg[ii + i1 + perm[jj + j1]]; t1 *= t1; n += t1 * t1 * (GRAD[g] * x1 + GRAD[g + 1] * y1); }
    let t2 = 0.5 - x2 * x2 - y2 * y2;
    if (t2 > 0) { const g = pg[ii + 1 + perm[jj + 1]]; t2 *= t2; n += t2 * t2 * (GRAD[g] * x2 + GRAD[g + 1] * y2); }
    n *= 70;
    return n > 1 ? 1 : n < -1 ? -1 : n;
  };
}

/** Fractal sum of `octaves` noise layers, normalized to about [-1, 1]. */
export function fbm(noise, x, y, octaves = 5, lacunarity = 2, gain = 0.5) {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let o = 0; o < octaves; o++) {
    // offset each octave so they don't all cross zero at the origin
    sum += amp * noise(x * f + o * 31.7, y * f - o * 47.3);
    norm += amp;
    amp *= gain;
    f *= lacunarity;
  }
  return sum / norm;
}

/**
 * Ridged multifractal in [0, 1]: sharp crests (1) along the noise's zero lines, each octave
 * weighted by the one before it, so detail gathers on the ridges (Musgrave).
 */
export function ridged(noise, x, y, octaves = 5, lacunarity = 2, gain = 0.5) {
  let sum = 0, amp = 1, norm = 0, f = 1, weight = 1;
  for (let o = 0; o < octaves; o++) {
    let n = 1 - Math.abs(noise(x * f + o * 19.1, y * f - o * 23.7));
    n *= n;
    n *= weight;
    weight = n * 2;
    if (weight > 1) weight = 1;
    sum += n * amp;
    norm += amp;
    amp *= gain;
    f *= lacunarity;
  }
  return sum / norm;
}
