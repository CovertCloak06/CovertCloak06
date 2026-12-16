// The world's gameplay entities (deposits, caches; later units and vehicles), binned by chunk so
// "what is near me" stays cheap however many exist. Pure. Only what changed is saved: authored
// and procedural entities are rebuilt from data and the seed at boot, and the save overlays their
// changed `persist` fields; entities spawned at run time are saved whole.

const isObj = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
const byD2 = (a, b) => a.d2 - b.d2;
// numeric chunk keys avoid building a string per lookup; exact for |cx|, |cz| < 32768
const ckey = (cx, cz) => (cx + 32768) * 65536 + (cz + 32768);

/**
 * Deep copy of JSON-like data: primitives, arrays and plain objects. Functions, symbols and class
 * instances (a mesh a view hung on an entity) are dropped, so a save never drags them along.
 */
function clonePlain(v) {
  if (v === null || typeof v !== 'object') return typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint' ? undefined : v;
  if (Array.isArray(v)) return v.map((x) => { const c = clonePlain(x); return c === undefined ? null : c; });
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const o = {};
  for (const k of Object.keys(v)) {
    const c = clonePlain(v[k]);
    if (c !== undefined) o[k] = c;
  }
  return o;
}

// a spawned entity as saved: every plain field except the store-maintained chunk and `_` fields
function recordOf(e) {
  const r = {};
  for (const k of Object.keys(e)) {
    if (k === 'cx' || k === 'cz' || k.charAt(0) === '_') continue;
    const c = clonePlain(e[k]);
    if (c !== undefined) r[k] = c;
  }
  return r;
}

/**
 * Entities by id and by chunk. Entity: `{ id, type, x, z, y?, rot?, ...static fields, persist: {} }`;
 * the store maintains `cx` and `cz`.
 *
 * Choices left open by the contract:
 * - `remove(id)` of an authored (not spawned) entity that has unsaved changes keeps its persist
 *   delta in the pending map, so it is still saved and re-applied when the id is added again
 *   (chunk streaming may remove and re-add entities; a looted cache stays looted).
 * - Adding an id that already exists replaces the old entity (with a warning), carrying its
 *   changed persist data over.
 * - `serialize()` also writes pending deltas (saved for ids this session never added), so an
 *   entity that did not exist this session does not lose its state.
 * - `queryRadius(x, z, r, type?, out?)`: pass `out` to reuse an array and its hit objects across
 *   calls (no allocation in per-frame code); the hits are then valid until the next such call.
 * - `nearest(x, z, r, filter?)`: `filter` is a type string or a predicate `(e) => boolean`.
 */
export class EntityStore {
  /** @param {{ chunkSize?: number }} [opts] chunk edge in metres (64, the terrain chunk). */
  constructor({ chunkSize = 64 } = {}) {
    this.chunkSize = chunkSize > 0 ? chunkSize : 64;
    this._byId = new Map();
    this._bins = new Map();      // chunk key -> entity[]
    this._dirty = new Set();     // ids whose persist changed since the data defaults
    this._pending = new Map();   // id -> saved persist delta for an id not added yet
    this._near = { x: 0, z: 0, d2: 0, best: null, type: null, fn: null };   // reused by nearest()
  }

  /** Number of entities in the store. */
  get count() { return this._byId.size; }

  /** Number of saved deltas waiting for an id that has not been added (diagnostics). */
  get pendingCount() { return this._pending.size; }

  /**
   * Adds an entity (it must have an id and finite x, z; `persist` defaults to {}). A saved delta
   * pending for its id is merged into `persist`. Returns the entity, or null when invalid.
   */
  add(e) {
    if (!e || e.id === undefined || e.id === null || !Number.isFinite(e.x) || !Number.isFinite(e.z)) {
      console.warn('[LLW] EntityStore.add needs an id and finite x, z:', e && e.id);
      return null;
    }
    if (this._byId.has(e.id)) {
      console.warn(`[LLW] entity "${e.id}" was added twice; the new one replaces it`);
      this.remove(e.id);
    }
    if (!isObj(e.persist)) e.persist = {};
    const p = this._pending.get(e.id);
    if (p) {
      Object.assign(e.persist, p);
      this._pending.delete(e.id);
      if (!e.spawned) this._dirty.add(e.id);
    }
    e.cx = Math.floor(e.x / this.chunkSize);
    e.cz = Math.floor(e.z / this.chunkSize);
    this._byId.set(e.id, e);
    this._bin(e);
    return e;
  }

  /** The entity with this id, or undefined. */
  get(id) { return this._byId.get(id); }

  /** True when an entity with this id is in the store. */
  has(id) { return this._byId.has(id); }

  /** Removes an entity; returns whether it existed. See the class notes for unsaved changes. */
  remove(id) {
    const e = this._byId.get(id);
    if (!e) return false;
    this._byId.delete(id);
    this._unbin(e);
    if (this._dirty.delete(id) && !e.spawned) this._pending.set(id, clonePlain(e.persist));
    return true;
  }

  /** Moves an entity (re-binned when it changes chunk); returns false for an unknown id. */
  move(id, x, z) {
    const e = this._byId.get(id);
    if (!e || !Number.isFinite(x) || !Number.isFinite(z)) return false;
    e.x = x;
    e.z = z;
    const cx = Math.floor(x / this.chunkSize), cz = Math.floor(z / this.chunkSize);
    if (cx !== e.cx || cz !== e.cz) {
      this._unbin(e);
      e.cx = cx;
      e.cz = cz;
      this._bin(e);
    }
    return true;
  }

  /** Every entity (of one type when given), in insertion order; a new array. */
  all(type) {
    const out = [];
    for (const e of this._byId.values()) if (!type || e.type === type) out.push(e);
    return out;
  }

  /** The entities in chunk (cx, cz) (of one type when given); a new array. */
  inChunk(cx, cz, type) {
    const bin = this._bins.get(ckey(cx, cz));
    if (!bin) return [];
    return type ? bin.filter((e) => e.type === type) : bin.slice();
  }

  /**
   * Entities within r of (x, z) (of one type when given) as `[{ e, d2 }]`, nearest first, from
   * the chunk bins the circle touches. `out` (optional) is reused, hit objects included.
   */
  queryRadius(x, z, r, type = null, out = []) {
    let n = 0;
    if (r >= 0 && Number.isFinite(x) && Number.isFinite(z)) {
      const r2 = r * r;
      if (this._span(x, z, r) > this._bins.size) {
        for (const bin of this._bins.values()) n = scan(bin, x, z, r2, type, out, n);
      } else {
        const cs = this.chunkSize;
        const x1 = Math.floor((x + r) / cs), z0 = Math.floor((z - r) / cs), z1 = Math.floor((z + r) / cs);
        for (let cx = Math.floor((x - r) / cs); cx <= x1; cx++) {
          for (let cz = z0; cz <= z1; cz++) {
            const bin = this._bins.get(ckey(cx, cz));
            if (bin) n = scan(bin, x, z, r2, type, out, n);
          }
        }
      }
    }
    out.length = n;
    if (n > 1) out.sort(byD2);
    return out;
  }

  /**
   * The nearest entity within r of (x, z) that passes `filter` (a type string or a predicate), or
   * null. Allocation-free.
   */
  nearest(x, z, r, filter = null) {
    if (!(r >= 0) || !Number.isFinite(x) || !Number.isFinite(z)) return null;
    const q = this._near;
    q.x = x; q.z = z; q.best = null; q.d2 = r * r;
    q.type = typeof filter === 'string' ? filter : null;
    q.fn = typeof filter === 'function' ? filter : null;
    if (this._span(x, z, r) > this._bins.size) {
      for (const bin of this._bins.values()) nearestIn(bin, q);
    } else {
      const cs = this.chunkSize;
      const x1 = Math.floor((x + r) / cs), z0 = Math.floor((z - r) / cs), z1 = Math.floor((z + r) / cs);
      for (let cx = Math.floor((x - r) / cs); cx <= x1; cx++) {
        for (let cz = z0; cz <= z1; cz++) {
          const bin = this._bins.get(ckey(cx, cz));
          if (bin) nearestIn(bin, q);
        }
      }
    }
    const best = q.best;
    q.best = null; q.fn = null;          // do not keep the entity or the caller's predicate alive
    return best;
  }

  /** Merges `patch` into the entity's `persist` and marks it changed (saved). Returns the entity, or null for an unknown id. */
  setPersist(id, patch) {
    const e = this._byId.get(id);
    if (!e) {
      console.warn(`[LLW] setPersist: no entity "${id}"`);
      return null;
    }
    if (isObj(patch)) Object.assign(e.persist, patch);
    if (!e.spawned) this._dirty.add(id);
    return e;
  }

  /**
   * Save data: `{ deltas: { id: persist }, spawned: [records] }`. `deltas` holds the persist of
   * every changed authored entity (plus deltas still pending for ids not added); `spawned` holds
   * whole copies of the entities added with `spawned: true`.
   */
  serialize() {
    const deltas = {};
    for (const [id, p] of this._pending) deltas[id] = clonePlain(p);
    for (const id of this._dirty) {
      const e = this._byId.get(id);
      if (e && !e.spawned) deltas[id] = clonePlain(e.persist);
    }
    const spawned = [];
    for (const e of this._byId.values()) if (e.spawned) spawned.push(recordOf(e));
    return { deltas, spawned };
  }

  /**
   * Restores `serialize()` output: overlays deltas onto existing ids (marking them changed),
   * keeps deltas for unknown ids pending until they are added, and re-adds spawned records.
   * Tolerant of missing or malformed parts.
   */
  apply(saved) {
    if (!isObj(saved)) return;
    if (isObj(saved.deltas)) {
      for (const id of Object.keys(saved.deltas)) {
        const d = saved.deltas[id];
        if (!isObj(d)) continue;
        const e = this._byId.get(id);
        if (e && !e.spawned) {
          Object.assign(e.persist, clonePlain(d));
          this._dirty.add(id);
        } else if (!e) {
          this._pending.set(id, Object.assign(this._pending.get(id) || {}, clonePlain(d)));
        }
      }
    }
    if (Array.isArray(saved.spawned)) {
      for (const rec of saved.spawned) {
        if (!isObj(rec)) continue;
        const e = clonePlain(rec);
        e.spawned = true;
        this.add(e);
      }
    }
  }

  // how many chunk cells the square around the circle covers (Infinity for an unbounded radius)
  _span(x, z, r) {
    const cs = this.chunkSize;
    return (Math.floor((x + r) / cs) - Math.floor((x - r) / cs) + 1) * (Math.floor((z + r) / cs) - Math.floor((z - r) / cs) + 1);
  }

  _bin(e) {
    const k = ckey(e.cx, e.cz);
    const bin = this._bins.get(k);
    if (bin) bin.push(e);
    else this._bins.set(k, [e]);
  }

  _unbin(e) {
    const k = ckey(e.cx, e.cz);
    const bin = this._bins.get(k);
    if (!bin) return;
    const i = bin.indexOf(e);
    if (i < 0) return;
    bin[i] = bin[bin.length - 1];
    bin.pop();
    if (bin.length === 0) this._bins.delete(k);
  }
}

// nearest() over one bin; q carries the query and the best hit so far (first found wins ties)
function nearestIn(bin, q) {
  for (let i = 0; i < bin.length; i++) {
    const e = bin[i];
    if (q.type && e.type !== q.type) continue;
    const dx = e.x - q.x, dz = e.z - q.z, d2 = dx * dx + dz * dz;
    if (d2 > q.d2 || (q.best !== null && d2 === q.d2)) continue;
    if (q.fn && !q.fn(e)) continue;
    q.best = e;
    q.d2 = d2;
  }
}

// appends the bin's entities within r2 to out from index n (reusing hit objects); returns the new count
function scan(bin, x, z, r2, type, out, n) {
  for (let i = 0; i < bin.length; i++) {
    const e = bin[i];
    if (type && e.type !== type) continue;
    const dx = e.x - x, dz = e.z - z, d2 = dx * dx + dz * dz;
    if (d2 > r2) continue;
    const h = out[n];
    if (h !== null && typeof h === 'object') { h.e = e; h.d2 = d2; } else out[n] = { e, d2 };
    n++;
  }
  return n;
}
