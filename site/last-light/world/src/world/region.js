// Region data handling: validation, defaults, landmark pads and the spatial index that lets terrain
// sampling touch only the stamps, pads and road segments near a point. Pure module (no three.js, no DOM);
// the caller fetches the region JSON and passes it in.
import { BIOME_IDS, RESOURCE_IDS, INTERACT } from '../core/config.js';

/** Stamp types a region's `stamps[]` may use, in the order of their numeric type ids (`tid`). */
export const STAMP_TYPES = ['flatten', 'plateau', 'crater', 'trench'];

/** Numeric shape type ids (`shape.tid`), so terrain sampling can switch on an integer. */
export const TID = Object.freeze({ flatten: 0, plateau: 1, crater: 2, trench: 3, road: 4 });

/** Edge length of the shape index grid, metres. */
export const INDEX_CELL = 32;
/** Width of the shoulder over which a road blends into the terrain on each side, metres. */
export const ROAD_SHOULDER = 5;
/**
 * Extra bounding-box margin of road segments, metres: terrain blends the arc length of neighbouring
 * segments of one road over this distance (a soft minimum), so every segment that takes part must be found.
 */
export const ROAD_BLEND = 3;
/** A crater reshapes the ground out to this multiple of its radius (bowl, rim and ejecta). */
export const CRATER_REACH = 1.6;
/** A trench reshapes the ground out to this multiple of its half width (channel and raised lips). */
export const TRENCH_REACH = 1.9;
/** Default pad falloff when a landmark's pad gives none, metres. */
export const PAD_FALLOFF = 16;

const EDGE_DEFAULT = { margin: 24, height: 60, falloff: 72 };
const ATMOSPHERE_DEFAULT = {
  skyTop: '#07080c', skyHorizon: '#3b2d27', fog: '#2a2627',
  sunDir: [-0.42, 0.32, -0.85], sunColor: '#ffb27a', sunIntensity: 2.4,
  ambient: '#6c7386', ambientIntensity: 0.85, planet: null,
};

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPoint = (p) => Array.isArray(p) && p.length >= 2 && isNum(p[0]) && isNum(p[1]);

/**
 * Checks a region JSON object: required fields (id, name, seed, bounds, landmarks), known biome ids,
 * resource ids and stamp types, the numbers each stamp type needs, unique landmark, deposit, road and
 * stamp ids, and that landmarks, deposits, roads, stamps, zones and the spawn lie inside the bounds.
 * @param {object} json the region as parsed from data/regions/<id>.json
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateRegion(json) {
  const errors = [];
  const err = (m) => errors.push(m);
  if (!isObj(json)) return { ok: false, errors: ['region: not an object'] };

  if (typeof json.id !== 'string' || !json.id) err('id: missing');
  if (typeof json.name !== 'string' || !json.name) err('name: missing');
  if (!isNum(json.seed)) err('seed: must be a finite number');

  const b = json.bounds;
  const boundsOk = isObj(b) && isNum(b.minX) && isNum(b.maxX) && isNum(b.minZ) && isNum(b.maxZ) && b.minX < b.maxX && b.minZ < b.maxZ;
  if (!boundsOk) err('bounds: need finite minX < maxX and minZ < maxZ');
  const inside = (x, z) => boundsOk && x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;
  const checkPos = (where, o) => {
    if (!isNum(o.x) || !isNum(o.z)) err(`${where}: x and z must be numbers`);
    else if (boundsOk && !inside(o.x, o.z)) err(`${where}: position (${o.x}, ${o.z}) is outside bounds`);
  };
  const checkArray = (key) => {
    if (json[key] === undefined) return [];
    if (!Array.isArray(json[key])) { err(`${key}: must be an array`); return []; }
    return json[key];
  };
  const label = (key, i, o) => `${key}[${i}]${o && typeof o.id === 'string' ? ` (${o.id})` : ''}`;

  if (json.defaultBiome !== undefined && !BIOME_IDS.includes(json.defaultBiome)) err(`defaultBiome: unknown biome "${json.defaultBiome}"`);

  if (json.edge !== undefined) {
    const e = json.edge;
    if (!isObj(e)) err('edge: must be an object');
    else {
      for (const k of ['margin', 'height', 'falloff']) if (e[k] !== undefined && (!isNum(e[k]) || e[k] < 0)) err(`edge.${k}: must be a number >= 0`);
      if (e.falloff !== undefined && isNum(e.falloff) && e.falloff <= 0) err('edge.falloff: must be > 0');
    }
  }
  if (json.liquid !== undefined && json.liquid !== null && (!isObj(json.liquid) || !isNum(json.liquid.level))) err('liquid: needs a numeric level (or null for none)');
  if (json.spawn !== undefined) {
    if (!isObj(json.spawn)) err('spawn: must be an object');
    else {
      checkPos('spawn', json.spawn);
      if (json.spawn.yaw !== undefined && !isNum(json.spawn.yaw)) err('spawn.yaw: must be a number');
    }
  }

  checkArray('biomeZones').forEach((zn, i) => {
    const where = `biomeZones[${i}]`;
    if (!isObj(zn)) { err(`${where}: must be an object`); return; }
    if (!BIOME_IDS.includes(zn.biome)) err(`${where}: unknown biome "${zn.biome}"`);
    if (!isNum(zn.x) || !isNum(zn.z)) err(`${where}: x and z must be numbers`);
    if (!isNum(zn.r) || zn.r <= 0) err(`${where}: r must be > 0`);
    if (zn.strength !== undefined && (!isNum(zn.strength) || zn.strength < 0 || zn.strength > 1)) err(`${where}: strength must be in 0..1`);
  });

  const stampIds = new Set();
  checkArray('stamps').forEach((s, i) => {
    const where = label('stamps', i, s);
    if (!isObj(s)) { err(`${where}: must be an object`); return; }
    if (s.id !== undefined) {
      if (typeof s.id !== 'string' || !s.id) err(`${where}: id must be a non-empty string`);
      else if (stampIds.has(s.id)) err(`${where}: duplicate stamp id "${s.id}"`);
      else stampIds.add(s.id);
    }
    if (!STAMP_TYPES.includes(s.type)) { err(`${where}: unknown stamp type "${s.type}"`); return; }
    const need = (k, min = -Infinity, strict = false) => {
      if (!isNum(s[k]) || (strict ? s[k] <= min : s[k] < min)) err(`${where}: ${k} must be a number${min > -Infinity ? (strict ? ` > ${min}` : ` >= ${min}`) : ''}`);
    };
    if (s.type === 'trench') {
      if (!Array.isArray(s.points) || s.points.length < 2 || !s.points.every(isPoint)) err(`${where}: points must be at least two [x, z] pairs`);
      else s.points.forEach((p, k) => { if (boundsOk && !inside(p[0], p[1])) err(`${where}: point ${k} (${p[0]}, ${p[1]}) is outside bounds`); });
      need('width', 0, true);
      need('depth');
      return;
    }
    checkPos(where, s);
    need('r', 0, true);
    if (s.type === 'flatten') {
      need('falloff', 0);
      if (s.h !== undefined && s.h !== null && !isNum(s.h)) err(`${where}: h must be a number when given`);
    } else if (s.type === 'plateau') {
      need('falloff', 0);
      need('height');
    } else if (s.type === 'crater') {
      need('depth');
      if (s.rim !== undefined) need('rim');
    }
  });

  const roadIds = new Set();
  checkArray('roads').forEach((r, i) => {
    const where = label('roads', i, r);
    if (!isObj(r)) { err(`${where}: must be an object`); return; }
    if (typeof r.id !== 'string' || !r.id) err(`${where}: id missing`);
    else if (roadIds.has(r.id)) err(`${where}: duplicate road id "${r.id}"`);
    else roadIds.add(r.id);
    if (r.width !== undefined && (!isNum(r.width) || r.width <= 0)) err(`${where}: width must be > 0`);
    if (!Array.isArray(r.points) || r.points.length < 2 || !r.points.every(isPoint)) err(`${where}: points must be at least two [x, z] pairs`);
    else r.points.forEach((p, k) => { if (boundsOk && !inside(p[0], p[1])) err(`${where}: point ${k} (${p[0]}, ${p[1]}) is outside bounds`); });
  });

  if (!Array.isArray(json.landmarks)) err('landmarks: must be an array');
  const landmarkIds = new Set();
  checkArray('landmarks').forEach((l, i) => {
    const where = label('landmarks', i, l);
    if (!isObj(l)) { err(`${where}: must be an object`); return; }
    if (typeof l.id !== 'string' || !l.id) err(`${where}: id missing`);
    else if (landmarkIds.has(l.id)) err(`${where}: duplicate landmark id "${l.id}"`);
    else landmarkIds.add(l.id);
    if (typeof l.name !== 'string' || !l.name) err(`${where}: name missing`);
    checkPos(where, l);
    if (l.rot !== undefined && !isNum(l.rot)) err(`${where}: rot must be a number`);
    if (l.pad !== undefined) {
      const p = l.pad;
      if (!isObj(p)) err(`${where}: pad must be an object`);
      else {
        if (!isNum(p.r) || p.r <= 0) err(`${where}: pad.r must be > 0`);
        if (p.falloff !== undefined && (!isNum(p.falloff) || p.falloff < 0)) err(`${where}: pad.falloff must be >= 0`);
        if (p.h !== undefined && p.h !== null && !isNum(p.h)) err(`${where}: pad.h must be a number when given`);
      }
    }
    if (l.settlement !== undefined && (!isObj(l.settlement) || (l.settlement.radius !== undefined && !(isNum(l.settlement.radius) && l.settlement.radius > 0)))) {
      err(`${where}: settlement must be an object with radius > 0`);
    }
  });

  const depositIds = new Set();
  checkArray('deposits').forEach((d, i) => {
    const where = label('deposits', i, d);
    if (!isObj(d)) { err(`${where}: must be an object`); return; }
    if (typeof d.id !== 'string' || !d.id) err(`${where}: id missing`);
    else if (depositIds.has(d.id)) err(`${where}: duplicate deposit id "${d.id}"`);
    else depositIds.add(d.id);
    if (!RESOURCE_IDS.includes(d.resource)) err(`${where}: unknown resource "${d.resource}"`);
    checkPos(where, d);
    if (!isNum(d.amount) || d.amount <= 0) err(`${where}: amount must be > 0`);
    if (d.regen !== undefined && (!isNum(d.regen) || d.regen < 0)) err(`${where}: regen must be >= 0`);
  });

  checkArray('contested').forEach((c, i) => {
    const where = label('contested', i, c);
    if (!isObj(c)) { err(`${where}: must be an object`); return; }
    if (typeof c.id !== 'string' || !c.id) err(`${where}: id missing`);
    if (!isNum(c.x) || !isNum(c.z)) err(`${where}: x and z must be numbers`);
    if (!isNum(c.r) || c.r <= 0) err(`${where}: r must be > 0`);
    if (c.factions !== undefined && !Array.isArray(c.factions)) err(`${where}: factions must be an array`);
  });

  return { ok: errors.length === 0, errors };
}

// Axis-aligned box of a shape, expanded by its reach (falloff, rim, lips or shoulder).
function setBox(s, minX, minZ, maxX, maxZ) {
  s.minX = minX; s.minZ = minZ; s.maxX = maxX; s.maxZ = maxZ;
}

function polyLengths(points) {
  const cum = new Float64Array(points.length);
  for (let i = 1; i < points.length; i++) {
    cum[i] = cum[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  }
  return cum;
}

function prepStamp(src, order) {
  const s = { ...src, kind: 'stamp', order, tid: TID[src.type], clear: src.clear === true };
  if (typeof s.id !== 'string') s.id = `${s.type}:${order}`;
  if (s.type === 'trench') {
    s.points = src.points.map((p) => [p[0], p[1]]);
    s.cum = polyLengths(s.points);
    s.length = s.cum[s.cum.length - 1];
    const reach = (s.width / 2) * TRENCH_REACH;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const [px, pz] of s.points) { x0 = Math.min(x0, px); z0 = Math.min(z0, pz); x1 = Math.max(x1, px); z1 = Math.max(z1, pz); }
    setBox(s, x0 - reach, z0 - reach, x1 + reach, z1 + reach);
    s.reach = reach;
    return s;
  }
  let reach;
  if (s.type === 'flatten') {
    s.falloff = s.falloff ?? 12;
    s.h = isNum(s.h) ? s.h : null;
    reach = s.r + s.falloff;
  } else if (s.type === 'plateau') {
    s.falloff = s.falloff ?? 20;
    reach = s.r + s.falloff;
  } else {
    s.rim = isNum(s.rim) ? s.rim : 0;
    reach = s.r * CRATER_REACH;
  }
  s.reach = reach;
  setBox(s, s.x - reach, s.z - reach, s.x + reach, s.z + reach);
  return s;
}

/**
 * Uniform grid of the region's shapes (stamps, landmark pads, road segments). Each cell lists the shapes
 * whose expanded bounding box overlaps it, in shape order (stamps, then pads, then road segments), so
 * terrain can apply them in order straight from the cell.
 */
export class RegionIndex {
  /**
   * @param {{ shapes: object[], bounds: object, cell?: number }} opts shapes carry minX, minZ, maxX, maxZ
   */
  constructor({ shapes, bounds, cell = INDEX_CELL }) {
    this.cell = cell;
    this.shapes = shapes;
    let x0 = bounds.minX, z0 = bounds.minZ, x1 = bounds.maxX, z1 = bounds.maxZ;
    for (const s of shapes) { x0 = Math.min(x0, s.minX); z0 = Math.min(z0, s.minZ); x1 = Math.max(x1, s.maxX); z1 = Math.max(z1, s.maxZ); }
    this.x0 = Math.floor(x0 / cell) * cell;
    this.z0 = Math.floor(z0 / cell) * cell;
    this.cols = Math.max(1, Math.ceil((x1 - this.x0) / cell));
    this.rows = Math.max(1, Math.ceil((z1 - this.z0) / cell));
    this.empty = Object.freeze([]);
    const cells = new Array(this.cols * this.rows).fill(null);
    const addBox = (s, bx0, bz0, bx1, bz1) => {
      const c0 = Math.max(0, Math.floor((bx0 - this.x0) / cell)), c1 = Math.min(this.cols - 1, Math.floor((bx1 - this.x0) / cell));
      const r0 = Math.max(0, Math.floor((bz0 - this.z0) / cell)), r1 = Math.min(this.rows - 1, Math.floor((bz1 - this.z0) / cell));
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          const k = r * this.cols + c;
          const list = cells[k] || (cells[k] = []);
          if (list[list.length - 1] !== s) list.push(s);
        }
      }
    };
    for (const s of shapes) {
      if (s.tid === TID.trench) {
        // register a trench per segment so a long diagonal gouge doesn't fill its whole bounding box
        const p = s.points, m = s.reach;
        for (let i = 1; i < p.length; i++) {
          addBox(s, Math.min(p[i - 1][0], p[i][0]) - m, Math.min(p[i - 1][1], p[i][1]) - m, Math.max(p[i - 1][0], p[i][0]) + m, Math.max(p[i - 1][1], p[i][1]) + m);
        }
      } else {
        addBox(s, s.minX, s.minZ, s.maxX, s.maxZ);
      }
    }
    // a shape may reach a cell through two segments; keep each cell sorted by order and unique
    for (let k = 0; k < cells.length; k++) {
      const list = cells[k];
      if (!list) { cells[k] = this.empty; continue; }
      list.sort((a, b) => a.order - b.order);
      cells[k] = list.filter((s, i) => i === 0 || list[i - 1] !== s);
    }
    this.cells = cells;
  }

  /**
   * The shared list of shapes whose boxes overlap the cell containing (x, z), in order. Read only; the
   * terrain hot path uses it to avoid allocating. Empty outside the grid.
   */
  cellAt(x, z) {
    const c = Math.floor((x - this.x0) / this.cell), r = Math.floor((z - this.z0) / this.cell);
    if (c < 0 || r < 0 || c >= this.cols || r >= this.rows) return this.empty;
    return this.cells[r * this.cols + c];
  }

  /**
   * Stamps, pads and road segments whose bounding box (including falloff, rims and road shoulders)
   * contains (x, z), in application order.
   * @param {number} x
   * @param {number} z
   * @param {object[]} [out] filled and returned (pass one to avoid allocating)
   * @returns {object[]}
   */
  query(x, z, out = []) {
    out.length = 0;
    const list = this.cellAt(x, z);
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (x >= s.minX && x <= s.maxX && z >= s.minZ && z <= s.maxZ) out.push(s);
    }
    return out;
  }
}

/**
 * Validates a region JSON, fills defaults and builds its indexes. The input is not modified.
 * Each landmark with a `pad` contributes a `flatten` stamp (`kind: 'pad'`, `landmarkId`, `clear: true`)
 * appended to `stamps` after the explicit stamps (`region.pads` lists the same objects). Every shape gets
 * `order` (its position in `index.shapes`), `tid` (see TID) and its bounding box (`minX, minZ, maxX, maxZ`).
 * Roads get `halfWidth`, `shoulder`, `cum` (arc length at each point) and `length`.
 * Defaults: edge `{ margin: 24, height: 60, falloff: 72 }`, liquid null, spawn at the colony landmark (or the
 * origin), stamp falloff 12 (flatten) or 20 (plateau), crater rim 0, road width 6, pad falloff 16, landmark
 * `rot` 0, `owner` null, `discoverRadius` INTERACT.discoverRadius, `discovered` false, deposit regen 0.
 * A region that fails validateRegion is a data fault: this throws an Error listing every problem.
 * @param {object} json the parsed region file
 * @returns {object} Region `{ id, name, seed, bounds, edge, liquid, spawn, atmosphere, defaultBiome,
 *   biomeZones, stamps, roads, landmarks, landmarkById, deposits, contested, index, pads, colony, version }`
 */
export function prepareRegion(json) {
  const v = validateRegion(json);
  if (!v.ok) {
    throw new Error(`[LLW] region "${isObj(json) ? json.id : '?'}" is invalid:\n  ${v.errors.join('\n  ')}`);
  }
  const src = structuredClone(json);
  const bounds = { minX: src.bounds.minX, maxX: src.bounds.maxX, minZ: src.bounds.minZ, maxZ: src.bounds.maxZ };
  const edge = { ...EDGE_DEFAULT, ...(src.edge || {}) };
  const liquid = src.liquid ? { color: '#24301b', opacity: 0.85, name: 'Liquid', ...src.liquid } : null;
  const atmosphere = { ...ATMOSPHERE_DEFAULT, ...(src.atmosphere || {}) };

  const landmarks = src.landmarks.map((l) => {
    const out = {
      ...l,
      rot: isNum(l.rot) ? l.rot : 0,
      owner: l.owner ?? null,
      discoverRadius: isNum(l.discoverRadius) ? l.discoverRadius : INTERACT.discoverRadius,
      discovered: l.discovered === true,
    };
    if (l.pad) out.pad = { ...l.pad, falloff: isNum(l.pad.falloff) ? l.pad.falloff : PAD_FALLOFF, h: isNum(l.pad.h) ? l.pad.h : null };
    return out;
  });
  const landmarkById = new Map(landmarks.map((l) => [l.id, l]));
  const colony = landmarks.find((l) => l.kind === 'colony') || null;

  const spawn = src.spawn
    ? { x: src.spawn.x, z: src.spawn.z, yaw: isNum(src.spawn.yaw) ? src.spawn.yaw : 0 }
    : { x: colony ? colony.x : 0, z: colony ? colony.z : 0, yaw: 0 };

  const biomeZones = (src.biomeZones || []).map((zn) => ({ ...zn, strength: isNum(zn.strength) ? zn.strength : 1 }));

  // shapes in application order: explicit stamps, landmark pads, road segments
  const shapes = [];
  const stamps = (src.stamps || []).map((s) => {
    const st = prepStamp(s, shapes.length);
    shapes.push(st);
    return st;
  });
  const pads = [];
  for (const l of landmarks) {
    if (!l.pad) continue;
    const p = prepStamp({ type: 'flatten', id: `pad:${l.id}`, x: l.x, z: l.z, r: l.pad.r, falloff: l.pad.falloff, h: l.pad.h }, shapes.length);
    p.kind = 'pad';
    p.landmarkId = l.id;
    p.clear = true;
    shapes.push(p);
    pads.push(p);
    stamps.push(p);
  }

  const roads = (src.roads || []).map((r, roadIndex) => {
    const road = { ...r, width: isNum(r.width) ? r.width : 6, points: r.points.map((p) => [p[0], p[1]]) };
    road.halfWidth = road.width / 2;
    road.shoulder = ROAD_SHOULDER;
    road.cum = polyLengths(road.points);
    road.length = road.cum[road.cum.length - 1];
    road.index = roadIndex;
    const m = road.halfWidth + road.shoulder + ROAD_BLEND;
    for (let i = 1; i < road.points.length; i++) {
      const [ax, az] = road.points[i - 1], [bx, bz] = road.points[i];
      const seg = {
        kind: 'road', type: 'road', tid: TID.road, id: `${road.id}:${i - 1}`, order: shapes.length,
        road, roadIndex, seg: i - 1, ax, az, bx, bz,
        s0: road.cum[i - 1], len: road.cum[i] - road.cum[i - 1],
        halfWidth: road.halfWidth, shoulder: road.shoulder,
      };
      setBox(seg, Math.min(ax, bx) - m, Math.min(az, bz) - m, Math.max(ax, bx) + m, Math.max(az, bz) + m);
      shapes.push(seg);
    }
    return road;
  });

  const deposits = (src.deposits || []).map((d) => ({ ...d, regen: isNum(d.regen) ? d.regen : 0 }));
  const contested = (src.contested || []).map((c) => ({ ...c, factions: Array.isArray(c.factions) ? c.factions.slice() : [] }));

  return {
    id: src.id,
    name: src.name,
    version: src.version ?? 1,
    seed: src.seed >>> 0,
    bounds,
    edge,
    liquid,
    spawn,
    atmosphere,
    defaultBiome: src.defaultBiome || 'ash_flats',
    biomeZones,
    stamps,
    pads,
    roads,
    landmarks,
    landmarkById,
    colony,
    deposits,
    contested,
    index: new RegionIndex({ shapes, bounds }),
  };
}
