// Deterministic hashing and seeded random numbers. Everything that shapes the world or ends up
// in a save draws from these (never Math.random), so a seed always rebuilds the same Frontier.

// murmur3's 32-bit finalizer: spreads every input bit over the whole word
function mix(h) {
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Hash of up to four integers (floats are truncated) to an unsigned 32-bit integer. */
export function hash32(a, b = 0, c = 0, d = 0) {
  let h = mix(((a | 0) + 0x9e3779b9) | 0);
  h = mix(h ^ (((b | 0) + 0x7f4a7c15) | 0));
  h = mix(h ^ (((c | 0) + 0x94d049bb) | 0));
  h = mix(h ^ (((d | 0) + 0x2545f491) | 0));
  return h;
}

/** FNV-1a hash of a string to an unsigned 32-bit integer (stable keys -> seeds). */
export function hashStr(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A number in [0, 1) fixed by the seed and up to three integer keys. */
export function rand01(seed, a, b = 0, c = 0) {
  return hash32(seed, a, b, c) / 4294967296;
}

/** Seeded generator (mulberry32). Its state is one uint32, so a save can restore it exactly. */
export class Rng {
  constructor(seed = 1) { this._s = seed >>> 0; }

  /** Next number in [0, 1). */
  next() {
    let t = (this._s = (this._s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Integer in [lo, hi], both ends included. */
  int(lo, hi) { return lo + Math.floor(this.next() * (hi - lo + 1)); }

  /** Float in [lo, hi). */
  range(lo, hi) { return lo + this.next() * (hi - lo); }

  pick(arr) { return arr[Math.floor(this.next() * arr.length)]; }

  chance(p) { return this.next() < p; }

  get state() { return this._s; }
  set state(v) { this._s = v >>> 0; }
}
