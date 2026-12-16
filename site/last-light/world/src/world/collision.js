// Static collision for the open-world build: circles and oriented boxes on the ground plane (XZ),
// kept in a uniform grid hash so a query only touches the colliders in the few cells it overlaps.
// Pure module (no three.js, no DOM). Queries and resolution allocate nothing when the caller passes
// its own output objects, because the player, the camera and squads call them every frame.

// Cell keys pack two signed cell indices into one number (a Map key that needs no string).
const KEY_OFF = 32768;
const KEY_SPAN = 65536;
const CELL_MAX = KEY_OFF - 1;
const SKIN = 1e-5;          // a resolved circle ends this far outside what it touched, so it stays out
const MIN_PEN = 1e-9;       // overlaps shallower than this count as touching, not hitting

function cellIndex(v, inv) {
  const c = Math.floor(v * inv);
  return c < -CELL_MAX ? -CELL_MAX : c > CELL_MAX ? CELL_MAX : c;
}

const finite = Number.isFinite;

/**
 * A collider as stored and returned by queries. Shared and read only: do not change its fields
 * (remove it and add a new one instead).
 * @typedef {object} Collider
 * @property {number} id     unique id (from addCircle / addBox / addGroup)
 * @property {'circle'|'box'} kind
 * @property {number} x      centre, metres
 * @property {number} z
 * @property {number} r      circle radius (0 for a box)
 * @property {number} hw     box half extent along its local x (0 for a circle)
 * @property {number} hd     box half extent along its local z (0 for a circle)
 * @property {number} rot    box yaw, radians (0 for a circle)
 * @property {number} br     radius of the collider's bounding circle
 * @property {*} tag         whatever the caller attached (null when none)
 * @property {number} group  the group id it belongs to (0 when added on its own)
 */

/**
 * Collision world on the XZ plane (see ARCHITECTURE.md, world/collision.js).
 * Choices beyond the contract:
 * - Box orientation follows three.js: a box with yaw `rot` is oriented like an Object3D with
 *   `rotation.y = rot`, so its local +X axis points along (cos rot, -sin rot) and its local +Z
 *   (its front) along (sin rot, cos rot), matching `forward = (sin yaw, cos yaw)`.
 * - Overlap is strict: a circle exactly touching a collider does not overlap it.
 * - resolveCircle moves the circle out of each overlapping collider in turn (up to 3 passes over
 *   everything near its current position) along the shortest separation: away from a circle's centre,
 *   away from the nearest point of a box, or, when its centre is inside a box, through the nearest face.
 *   A circle exactly at a circle's centre leaves along +X, one at a box's centre through its local
 *   +X face (or +Z when that face is nearer), so the result is never NaN and always the same.
 * - Invalid colliders (non-finite numbers, negative sizes) are skipped with a warning and get id -1.
 * - queryCircle clears `out` before filling it; results come in a stable order (cells row by row,
 *   then insertion order within a cell).
 */
export class CollisionWorld {
  /**
   * @param {{ cellSize?: number }} [opts] grid cell edge in metres (default 8)
   */
  constructor({ cellSize = 8 } = {}) {
    if (!(cellSize > 0)) throw new Error('[LLW] CollisionWorld cellSize must be > 0');
    this.cellSize = cellSize;
    this._inv = 1 / cellSize;
    this._cells = new Map();      // cell key -> Collider[]
    this._byId = new Map();       // id -> Collider
    this._groups = new Map();     // group id -> id[]
    this._nextId = 1;
    this._nextGroup = 1;
    this._stamp = 0;              // query counter for de-duplicating colliders that span cells
    this._scratch = [];           // candidates of the current resolve pass
  }

  /** Number of colliders in the world. */
  get count() { return this._byId.size; }

  /**
   * Adds a circle.
   * @param {number} x
   * @param {number} z
   * @param {number} r radius, metres (>= 0)
   * @param {*} [tag] returned with the collider by queries
   * @returns {number} collider id (-1 when the input was invalid)
   */
  addCircle(x, z, r, tag = null) {
    return this._add('circle', x, z, r, 0, 0, 0, tag, 0);
  }

  /**
   * Adds an oriented box.
   * @param {number} x centre
   * @param {number} z
   * @param {number} hw half extent along the box's local x
   * @param {number} hd half extent along the box's local z
   * @param {number} [rot] yaw in radians (three.js rotation.y)
   * @param {*} [tag]
   * @returns {number} collider id (-1 when the input was invalid)
   */
  addBox(x, z, hw, hd, rot = 0, tag = null) {
    return this._add('box', x, z, 0, hw, hd, rot, tag, 0);
  }

  /**
   * Removes a collider.
   * @param {number} id
   * @returns {boolean} whether it existed
   */
  remove(id) {
    const c = this._byId.get(id);
    if (!c) return false;
    this._byId.delete(id);
    for (let iz = c._z0; iz <= c._z1; iz++) {
      for (let ix = c._x0; ix <= c._x1; ix++) {
        const key = (ix + KEY_OFF) * KEY_SPAN + (iz + KEY_OFF);
        const list = this._cells.get(key);
        if (!list) continue;
        const i = list.indexOf(c);
        if (i < 0) continue;
        const last = list.length - 1;
        if (i !== last) list[i] = list[last];
        list.length = last;
        if (last === 0) this._cells.delete(key);
      }
    }
    return true;
  }

  /**
   * Adds several colliders as one group, removed together with removeGroup.
   * @param {Array<{ kind: 'circle', x: number, z: number, r: number, tag?: * }
   *   | { kind: 'box', x: number, z: number, hw: number, hd: number, rot?: number, tag?: * }>} colliders
   * @returns {number} group id (> 0)
   */
  addGroup(colliders) {
    const gid = this._nextGroup++;
    const ids = [];
    for (const c of colliders || []) {
      let id = -1;
      if (c && c.kind === 'circle') id = this._add('circle', c.x, c.z, c.r, 0, 0, 0, c.tag ?? null, gid);
      else if (c && c.kind === 'box') id = this._add('box', c.x, c.z, 0, c.hw, c.hd, c.rot ?? 0, c.tag ?? null, gid);
      else console.warn('[LLW] collision: skipped a collider of unknown kind', c && c.kind);
      if (id > 0) ids.push(id);
    }
    this._groups.set(gid, ids);
    return gid;
  }

  /**
   * Removes every collider of a group.
   * @param {number} groupId
   * @returns {boolean} whether the group existed
   */
  removeGroup(groupId) {
    const ids = this._groups.get(groupId);
    if (!ids) return false;
    for (let i = 0; i < ids.length; i++) this.remove(ids[i]);
    this._groups.delete(groupId);
    return true;
  }

  /**
   * The collider with this id, or null.
   * @param {number} id
   * @returns {Collider|null}
   */
  get(id) { return this._byId.get(id) || null; }

  /** Removes everything. */
  clear() {
    this._cells.clear();
    this._byId.clear();
    this._groups.clear();
  }

  /**
   * Colliders that overlap the circle (x, z, r).
   * @param {number} x
   * @param {number} z
   * @param {number} r
   * @param {Collider[]} [out] cleared, filled and returned
   * @returns {Collider[]}
   */
  queryCircle(x, z, r, out = []) {
    out.length = 0;
    if (!finite(x) || !finite(z) || !(r >= 0)) return out;
    const stamp = this._nextStamp();
    const inv = this._inv;
    const x0 = cellIndex(x - r, inv), x1 = cellIndex(x + r, inv);
    const z0 = cellIndex(z - r, inv), z1 = cellIndex(z + r, inv);
    for (let iz = z0; iz <= z1; iz++) {
      for (let ix = x0; ix <= x1; ix++) {
        const list = this._cells.get((ix + KEY_OFF) * KEY_SPAN + (iz + KEY_OFF));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const c = list[i];
          if (c._s === stamp) continue;
          c._s = stamp;
          if (overlaps(c, x, z, r)) out.push(c);
        }
      }
    }
    return out;
  }

  /**
   * Whether anything overlaps the circle (x, z, r); cheaper than queryCircle.
   * @param {number} x
   * @param {number} z
   * @param {number} r
   * @returns {boolean}
   */
  hitsCircle(x, z, r) {
    if (!finite(x) || !finite(z) || !(r >= 0)) return false;
    const inv = this._inv;
    const x0 = cellIndex(x - r, inv), x1 = cellIndex(x + r, inv);
    const z0 = cellIndex(z - r, inv), z1 = cellIndex(z + r, inv);
    for (let iz = z0; iz <= z1; iz++) {
      for (let ix = x0; ix <= x1; ix++) {
        const list = this._cells.get((ix + KEY_OFF) * KEY_SPAN + (iz + KEY_OFF));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) if (overlaps(list[i], x, z, r)) return true;
      }
    }
    return false;
  }

  /**
   * Pushes the circle (x, z, r) out of everything it overlaps, up to 3 passes.
   * @param {number} x
   * @param {number} z
   * @param {number} r
   * @param {{ x?: number, z?: number, hit?: boolean, nx?: number, nz?: number }} [out] filled and returned
   * @returns {{ x: number, z: number, hit: boolean, nx: number, nz: number }} the resolved centre, whether
   *   anything was hit, and the last push direction (a unit vector, or 0, 0 when nothing was hit)
   */
  resolveCircle(x, z, r, out = {}) {
    out.x = x; out.z = z; out.hit = false; out.nx = 0; out.nz = 0;
    if (!finite(x) || !finite(z) || !(r >= 0)) return out;
    let px = x, pz = z;
    const list = this._scratch;
    for (let pass = 0; pass < 3; pass++) {
      this._gather(px, pz, r, list);
      let moved = false;
      for (let i = 0; i < list.length; i++) {
        if (!push(list[i], px, pz, r)) continue;
        px += P_NX * (P_DEPTH + SKIN);
        pz += P_NZ * (P_DEPTH + SKIN);
        out.nx = P_NX; out.nz = P_NZ;
        out.hit = true;
        moved = true;
      }
      if (!moved) break;
    }
    list.length = 0;
    out.x = px; out.z = pz;
    return out;
  }

  // ---- internals

  _nextStamp() {
    this._stamp = (this._stamp + 1) | 0;
    if (this._stamp === 0) {
      // wrapped after 2^32 queries: forget the old stamps so none can match by accident
      for (const c of this._byId.values()) c._s = 0;
      this._stamp = 1;
    }
    return this._stamp;
  }

  // every collider in the cells under the circle's bounding square, de-duplicated, in a stable order
  _gather(x, z, r, list) {
    list.length = 0;
    const stamp = this._nextStamp();
    const inv = this._inv;
    const x0 = cellIndex(x - r, inv), x1 = cellIndex(x + r, inv);
    const z0 = cellIndex(z - r, inv), z1 = cellIndex(z + r, inv);
    for (let iz = z0; iz <= z1; iz++) {
      for (let ix = x0; ix <= x1; ix++) {
        const cell = this._cells.get((ix + KEY_OFF) * KEY_SPAN + (iz + KEY_OFF));
        if (!cell) continue;
        for (let i = 0; i < cell.length; i++) {
          const c = cell[i];
          if (c._s === stamp) continue;
          c._s = stamp;
          list.push(c);
        }
      }
    }
  }

  _add(kind, x, z, r, hw, hd, rot, tag, group) {
    const bad = !finite(x) || !finite(z) || !finite(r) || !finite(hw) || !finite(hd) || !finite(rot)
      || r < 0 || hw < 0 || hd < 0;
    if (bad) {
      console.warn(`[LLW] collision: skipped an invalid ${kind} at (${x}, ${z})`);
      return -1;
    }
    const cs = Math.cos(rot), sn = Math.sin(rot);
    let ex, ez;
    if (kind === 'circle') { ex = r; ez = r; }
    else {
      const acs = Math.abs(cs), asn = Math.abs(sn);
      ex = acs * hw + asn * hd;
      ez = asn * hw + acs * hd;
    }
    const inv = this._inv;
    const c = {
      id: this._nextId++, kind, x, z,
      r: kind === 'circle' ? r : 0,
      hw: kind === 'box' ? hw : 0,
      hd: kind === 'box' ? hd : 0,
      rot: kind === 'box' ? rot : 0,
      br: kind === 'circle' ? r : Math.hypot(hw, hd),
      tag, group,
      _cs: kind === 'box' ? cs : 1, _sn: kind === 'box' ? sn : 0,
      _x0: cellIndex(x - ex, inv), _x1: cellIndex(x + ex, inv),
      _z0: cellIndex(z - ez, inv), _z1: cellIndex(z + ez, inv),
      _s: 0,
    };
    this._byId.set(c.id, c);
    for (let iz = c._z0; iz <= c._z1; iz++) {
      for (let ix = c._x0; ix <= c._x1; ix++) {
        const key = (ix + KEY_OFF) * KEY_SPAN + (iz + KEY_OFF);
        let list = this._cells.get(key);
        if (!list) this._cells.set(key, (list = []));
        list.push(c);
      }
    }
    return c.id;
  }
}

// Strict overlap of collider c and the circle (x, z, r).
function overlaps(c, x, z, r) {
  const dx = x - c.x, dz = z - c.z;
  if (c.kind === 'circle') {
    const rr = r + c.r;
    return dx * dx + dz * dz < rr * rr;
  }
  const lx = dx * c._cs - dz * c._sn;
  const lz = dx * c._sn + dz * c._cs;
  const qx = lx < -c.hw ? -c.hw : lx > c.hw ? c.hw : lx;
  const qz = lz < -c.hd ? -c.hd : lz > c.hd ? c.hd : lz;
  const ex = lx - qx, ez = lz - qz;
  return ex * ex + ez * ez < r * r;
}

// Result of push(): unit direction to move the circle along and how far (module scratch, never re-entered).
let P_NX = 0, P_NZ = 0, P_DEPTH = 0;

// Shortest separation of the circle (x, z, r) from collider c; false when they don't overlap.
function push(c, x, z, r) {
  const dx = x - c.x, dz = z - c.z;
  if (c.kind === 'circle') {
    const rr = r + c.r;
    const d2 = dx * dx + dz * dz;
    if (d2 >= rr * rr) return false;
    const d = Math.sqrt(d2);
    if (rr - d <= MIN_PEN) return false;
    if (d > 1e-12) { P_NX = dx / d; P_NZ = dz / d; }
    else { P_NX = 1; P_NZ = 0; }
    P_DEPTH = rr - d;
    return true;
  }
  const cs = c._cs, sn = c._sn, hw = c.hw, hd = c.hd;
  const lx = dx * cs - dz * sn;
  const lz = dx * sn + dz * cs;
  const qx = lx < -hw ? -hw : lx > hw ? hw : lx;
  const qz = lz < -hd ? -hd : lz > hd ? hd : lz;
  const ex = lx - qx, ez = lz - qz;
  const e2 = ex * ex + ez * ez;
  let lnx, lnz;
  if (e2 > 0) {
    // centre outside the box: away from its nearest point
    if (e2 >= r * r) return false;
    const e = Math.sqrt(e2);
    if (r - e <= MIN_PEN) return false;
    lnx = ex / e; lnz = ez / e;
    P_DEPTH = r - e;
  } else {
    // centre inside (or on) the box: out through the nearest face
    const penX = hw - Math.abs(lx), penZ = hd - Math.abs(lz);
    if (penX <= penZ) { lnx = lx < 0 ? -1 : 1; lnz = 0; P_DEPTH = penX + r; }
    else { lnx = 0; lnz = lz < 0 ? -1 : 1; P_DEPTH = penZ + r; }
    if (P_DEPTH <= MIN_PEN) return false;
  }
  // local -> world: local +X is (cos, -sin), local +Z is (sin, cos)
  P_NX = lnx * cs + lnz * sn;
  P_NZ = -lnx * sn + lnz * cs;
  return true;
}
