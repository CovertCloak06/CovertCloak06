// Territory: who holds the ground at a point, from the settlements' influence circles and the
// region's explicit contested zones. Pure. Owners are effective faction ids (the colony counts for
// the player's allegiance), resolved through FactionSystem.ownerOf whenever the allegiance changes.
import { smoothstep } from '../core/math.js';

/** Influence a faction needs at a point to hold it. */
export const OWNER_MIN = 0.15;
/** The runner-up contests a point when its influence is at least this share of the top one's. */
export const CONTEST_RATIO = 0.6;
/** `sampleGrid` owner value for "nobody". */
export const NO_OWNER = 255;

/** Influence falloff by distance / radius: 1 inside half the radius, smoothstep down to 0 at the radius. */
export function falloff(t) {
  return t <= 0.5 ? 1 : t >= 1 ? 0 : 1 - smoothstep(0.5, 1, t);
}

/**
 * Territory sources for a region's settlements at their data strength (radius =
 * `settlement.radius * (0.6 + 0.4 * strength)`, the world sim's formula), owners raw.
 */
export function regionSources(region) {
  const out = [];
  for (const l of (region && region.landmarks) || []) {
    const st = l && l.settlement;
    if (!st) continue;
    const strength = Number.isFinite(st.strength) ? st.strength : 1;
    const base = Number.isFinite(st.radius) ? st.radius : 100;
    out.push({ id: l.id, owner: l.owner ?? null, x: l.x, z: l.z, radius: base * (0.6 + 0.4 * strength), strength });
  }
  return out;
}

/**
 * Influence, control and the map overlay grid.
 *
 * Choices left open by the contract:
 * - The constructor starts from `regionSources(region)` (pass `sources` to override), so the map
 *   and the HUD work before the world sim's first step.
 * - `strength` (controlAt and sampleGrid) is the owner's summed influence; it can exceed 1 where
 *   sources overlap or a swarm nest has grown past 1.
 * - `rival` / `rivalStrength` are set only when the point is contested (else null / 0).
 * - Inside a contested zone that lists factions, owner and rival are the zone's two factions
 *   with the most influence there (listed order breaks ties, so the first listed owns a zone where
 *   neither has influence); a zone listing one faction makes it the owner and the strongest other
 *   faction (>= OWNER_MIN) the rival; a zone listing none only marks the point contested. Zone
 *   factions go through ownerOf too. Where zones overlap, the one whose centre is relatively
 *   nearest (smallest d / r) wins.
 * - `version` also increments when the player's allegiance changes (owners re-resolve), even if
 *   nobody calls setSources.
 */
export class TerritorySystem {
  /**
   * @param {{ factions: import('./factions.js').FactionSystem, region: object, sources?: object[] }} opts
   *   `region` is the parsed region file or a prepared Region (landmarks, contested, bounds).
   */
  constructor({ factions, region, sources } = {}) {
    if (!factions || typeof factions.ownerOf !== 'function') throw new TypeError('[LLW] TerritorySystem needs a FactionSystem');
    this.factions = factions;
    this.region = region || {};
    const b = this.region.bounds || {};
    this.bounds = {
      minX: Number.isFinite(b.minX) ? b.minX : -512, maxX: Number.isFinite(b.maxX) ? b.maxX : 512,
      minZ: Number.isFinite(b.minZ) ? b.minZ : -512, maxZ: Number.isFinite(b.maxZ) ? b.maxZ : 512,
    };
    this._ids = Object.freeze([...factions.ids]);
    this._idIndex = new Map(this._ids.map((id, i) => [id, i]));
    this._inf = new Float64Array(this._ids.length);

    this._zones = [];
    for (const z of Array.isArray(this.region.contested) ? this.region.contested : []) {
      if (!z || !Number.isFinite(z.x) || !Number.isFinite(z.z) || !(z.r > 0)) continue;
      this._zones.push({
        id: z.id, x: z.x, z: z.z, r: z.r,
        raw: Array.isArray(z.factions) ? z.factions.slice() : [],
        fi: [],                                              // resolved faction indexes (unique)
        info: Object.freeze({ id: z.id, name: z.name || z.id }),
      });
    }

    this._n = 0;
    this._cap = 0;
    this._sid = [];
    this._sowner = [];
    this._sx = this._sz = this._sr = this._ss = new Float64Array(0);
    this._so = new Int16Array(0);                            // resolved owner index, -1 = none
    this._version = 0;
    this._alleg = factions.allegiance;
    // the last evaluation (no allocation per point)
    this._owner = -1; this._strength = 0; this._contested = false;
    this._rival = -1; this._rivalStrength = 0; this._zone = -1;

    this.setSources(sources ?? regionSources(this.region));
  }

  /** Increments whenever the sources or the resolved owners change (the map overlay's cache key). */
  get version() {
    this._sync();
    return this._version;
  }

  /** The faction ids that `sampleGrid` owner indexes refer to (FactionSystem.ids). */
  get ids() { return this._ids; }

  /** Number of sources. */
  get sourceCount() { return this._n; }

  /** A copy of the current sources with their resolved owners (diagnostics, not per frame). */
  sources() {
    this._sync();
    const out = [];
    for (let k = 0; k < this._n; k++) {
      out.push({ id: this._sid[k], owner: this._sowner[k], resolved: this._so[k] < 0 ? null : this._ids[this._so[k]], x: this._sx[k], z: this._sz[k], radius: this._sr[k], strength: this._ss[k] });
    }
    return out;
  }

  /**
   * Replaces the influence sources: `[{ id, owner, x, z, radius, strength }]`, owner raw (a
   * landmark owner; resolved with factions.ownerOf). `version` increments when anything differs.
   */
  setSources(list) {
    const arr = Array.isArray(list) ? list : [];
    const n = arr.length;
    if (n > this._cap) this._grow(n);
    let changed = n !== this._n;
    for (let k = 0; k < n; k++) {
      const s = arr[k] || {};
      const x = Number.isFinite(s.x) ? s.x : 0, z = Number.isFinite(s.z) ? s.z : 0;
      const r = s.radius > 0 && Number.isFinite(s.radius) ? s.radius : 0;
      const st = s.strength > 0 && Number.isFinite(s.strength) ? s.strength : 0;
      const owner = s.owner ?? null;
      if (!changed && (this._sid[k] !== s.id || this._sowner[k] !== owner || this._sx[k] !== x || this._sz[k] !== z || this._sr[k] !== r || this._ss[k] !== st)) changed = true;
      this._sid[k] = s.id; this._sowner[k] = owner;
      this._sx[k] = x; this._sz[k] = z; this._sr[k] = r; this._ss[k] = st;
    }
    this._n = n;
    this._sid.length = n;
    this._sowner.length = n;
    if (changed) {
      this._resolve();
      this._version++;
    }
  }

  /** `{ [factionId]: influence }` at (x, z), factions with influence only (a new object). */
  influenceAt(x, z) {
    this._sync();
    this._accumulate(x, z);
    const out = {};
    for (let i = 0; i < this._inf.length; i++) if (this._inf[i] > 0) out[this._ids[i]] = this._inf[i];
    return out;
  }

  /**
   * Who holds (x, z): `{ owner, strength, contested, rival, rivalStrength, zone }` (see the class
   * notes). owner = the strongest faction with influence >= OWNER_MIN, else null. Pass `out` to
   * fill an existing object instead of allocating one.
   */
  controlAt(x, z, out = {}) {
    this._sync();
    this._eval(x, z);
    const ids = this._ids;
    out.owner = this._owner < 0 ? null : ids[this._owner];
    out.strength = this._strength;
    out.contested = this._contested;
    out.rival = this._rival < 0 ? null : ids[this._rival];
    out.rivalStrength = this._rivalStrength;
    out.zone = this._zone < 0 ? null : this._zones[this._zone].info;
    return out;
  }

  /**
   * The control grid for the map overlay: n x n cell centres over the region bounds, row-major,
   * rows along z with the north row (min z) first. `{ n, ids, owner: Uint8Array (index into ids,
   * 255 = none), strength: Float32Array, contested: Uint8Array (1 = contested) }`.
   */
  sampleGrid(n = 64) {
    this._sync();
    n = Math.max(1, Math.floor(n) || 1);
    const N = n * n;
    const owner = new Uint8Array(N), strength = new Float32Array(N), contested = new Uint8Array(N);
    const { minX, maxX, minZ, maxZ } = this.bounds;
    const cw = (maxX - minX) / n, ch = (maxZ - minZ) / n;
    let k = 0;
    for (let j = 0; j < n; j++) {
      const z = minZ + (j + 0.5) * ch;
      for (let i = 0; i < n; i++, k++) {
        this._eval(minX + (i + 0.5) * cw, z);
        owner[k] = this._owner < 0 ? NO_OWNER : this._owner;
        strength[k] = this._strength;
        contested[k] = this._contested ? 1 : 0;
      }
    }
    return { n, ids: this._ids, owner, strength, contested };
  }

  _grow(n) {
    const cap = Math.max(n, this._cap * 2, 8);
    const copy = (a, T) => { const b = new T(cap); b.set(a); return b; };
    this._sx = copy(this._sx, Float64Array);
    this._sz = copy(this._sz, Float64Array);
    this._sr = copy(this._sr, Float64Array);
    this._ss = copy(this._ss, Float64Array);
    this._so = copy(this._so, Int16Array);
    this._cap = cap;
  }

  // owners follow the allegiance: re-resolve (and bump the version) when it changed
  _sync() {
    if (this.factions.allegiance !== this._alleg) {
      this._resolve();
      this._version++;
    }
  }

  _index(owner) {
    const id = this.factions.ownerOf(owner);
    const i = id === null ? undefined : this._idIndex.get(id);
    return i === undefined ? -1 : i;
  }

  _resolve() {
    this._alleg = this.factions.allegiance;
    for (let k = 0; k < this._n; k++) this._so[k] = this._index(this._sowner[k]);
    for (const zone of this._zones) {
      zone.fi = [];
      for (const f of zone.raw) {
        const i = this._index(f);
        if (i >= 0 && !zone.fi.includes(i)) zone.fi.push(i);
      }
    }
  }

  _accumulate(x, z) {
    const inf = this._inf;
    inf.fill(0);
    for (let k = 0; k < this._n; k++) {
      const o = this._so[k], r = this._sr[k];
      if (o < 0 || r <= 0) continue;
      const dx = x - this._sx[k], dz = z - this._sz[k];
      const d2 = dx * dx + dz * dz;
      if (d2 >= r * r) continue;
      inf[o] += this._ss[k] * falloff(Math.sqrt(d2) / r);
    }
  }

  _eval(x, z) {
    this._accumulate(x, z);
    const inf = this._inf;
    let top = -1, topV = 0, sec = -1, secV = 0;
    for (let i = 0; i < inf.length; i++) {
      const v = inf[i];
      if (v > topV) { sec = top; secV = topV; top = i; topV = v; } else if (v > secV) { sec = i; secV = v; }
    }
    let owner = topV >= OWNER_MIN ? top : -1;
    let contested = owner >= 0 && secV >= OWNER_MIN && secV >= CONTEST_RATIO * topV;
    let rival = contested ? sec : -1;

    let zone = -1, best = Infinity;
    for (let k = 0; k < this._zones.length; k++) {
      const zn = this._zones[k];
      const dx = x - zn.x, dz = z - zn.z, d2 = dx * dx + dz * dz;
      if (d2 > zn.r * zn.r) continue;
      const rel = Math.sqrt(d2) / zn.r;
      if (rel < best) { best = rel; zone = k; }
    }
    if (zone >= 0) {
      contested = true;
      const fi = this._zones[zone].fi;
      if (fi.length >= 2) {
        // the two zone factions with the most influence here, listed order breaking ties
        let a = -1, b = -1;
        for (let m = 0; m < fi.length; m++) {
          const i = fi[m];
          if (a < 0 || inf[i] > inf[a]) { b = a; a = i; } else if (b < 0 || inf[i] > inf[b]) b = i;
        }
        owner = a; rival = b;
      } else if (fi.length === 1) {
        owner = fi[0];
        rival = -1;
        for (let i = 0; i < inf.length; i++) if (i !== owner && inf[i] >= OWNER_MIN && (rival < 0 || inf[i] > inf[rival])) rival = i;
      } else {
        rival = owner >= 0 && sec >= 0 && secV >= OWNER_MIN ? sec : -1;
      }
    }
    this._owner = owner;
    this._strength = owner >= 0 ? inf[owner] : 0;
    this._contested = contested;
    this._rival = contested ? rival : -1;
    this._rivalStrength = this._rival >= 0 ? inf[this._rival] : 0;
    this._zone = zone;
  }
}
