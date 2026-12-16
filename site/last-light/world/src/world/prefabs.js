// Prefab expansion: a prefab (data/prefabs.json) placed at a landmark becomes world-space parts,
// colliders, interaction points and lights. Pure module (no three.js, no DOM): the collision world,
// the interaction system and the landmark view all read the same expansion, so what the player sees,
// bumps into and presses E on always agree, on every quality tier.
import { hash32, hashStr, Rng } from '../core/rng.js';
import { TAU, wrapAngle } from '../core/math.js';

/** Parts raised at least this high (`y`, metres) are overhead (a gate arch): they get no collider. */
export const OVERHEAD_Y = 2.5;
/** Scattered parts keep at least this gap (metres) from every solid part and from each other. */
export const SCATTER_GAP = 0.4;
/** Scattered parts keep this much more than an interaction point's radius clear around it. */
export const INTERACT_CLEARANCE = 1.5;
/** Default landmark radius when a prefab gives none. */
export const DEFAULT_RADIUS = 30;

const warned = new Set();
function warnOnce(key, msg) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[LLW] ${msg}`);
}

const num = (v, d) => (Number.isFinite(v) ? v : d);

/**
 * Largest distance from the landmark centre at which a part may sit: the landmark's `pad.r - 2`, or
 * the prefab's `radius` when the landmark has no pad (crash sites lie in craters, not on pads).
 * @param {object} prefab
 * @param {object} landmark
 * @returns {number}
 */
export function prefabLimit(prefab, landmark) {
  if (landmark && landmark.pad && Number.isFinite(landmark.pad.r)) return landmark.pad.r - 2;
  return num(prefab && prefab.radius, DEFAULT_RADIUS);
}

/**
 * Collider of one part, in the CollisionWorld group format (`{ kind: 'box', x, z, hw, hd, rot }` or
 * `{ kind: 'circle', x, z, r }`), from its slot's `collider` and `spec.footprint`, scaled; null when
 * the slot has `collider: 'none'`, is unknown, or the part is overhead (`y >= OVERHEAD_Y`).
 * @param {{ slot: string, x: number, z: number, y?: number, rot?: number, scale?: number }} part world space
 * @param {object} slotDef the slot from assets.json
 * @param {*} [tag]
 * @returns {object|null}
 */
export function partCollider(part, slotDef, tag = null) {
  if (!slotDef || (part.y || 0) >= OVERHEAD_Y) return null;
  const kind = slotDef.collider || 'box';
  if (kind === 'none') return null;
  const fp = (slotDef.spec && slotDef.spec.footprint) || [1, 1];
  const s = num(part.scale, 1);
  const w = num(fp[0], 1) * s, d = num(fp[1], 1) * s;
  if (kind === 'circle') return { kind: 'circle', x: part.x, z: part.z, r: Math.max(w, d) / 2, tag, slot: part.slot };
  return { kind: 'box', x: part.x, z: part.z, hw: w / 2, hd: d / 2, rot: num(part.rot, 0), tag, slot: part.slot };
}

/**
 * Signed distance from a point to a collider's edge on the ground plane (negative inside).
 * @param {object} c collider in the CollisionWorld group format
 * @param {number} x
 * @param {number} z
 * @returns {number}
 */
export function colliderDistance(c, x, z) {
  const dx = x - c.x, dz = z - c.z;
  if (c.kind === 'circle') return Math.hypot(dx, dz) - c.r;
  // into the box's frame: local x along (cos rot, -sin rot), local z along (sin rot, cos rot)
  const cr = Math.cos(c.rot || 0), sr = Math.sin(c.rot || 0);
  const lx = dx * cr - dz * sr, lz = dx * sr + dz * cr;
  const qx = Math.abs(lx) - c.hw, qz = Math.abs(lz) - c.hd;
  const ox = Math.max(qx, 0), oz = Math.max(qz, 0);
  return Math.hypot(ox, oz) + Math.min(Math.max(qx, qz), 0);
}

/**
 * Distance from the centre of a part's footprint to its farthest corner (a circle collider's radius
 * for `circle` slots), scaled. Used to keep footprints inside the landmark and scatter apart.
 * @param {object} slotDef
 * @param {number} [scale]
 * @returns {number}
 */
export function footprintRadius(slotDef, scale = 1) {
  const fp = (slotDef && slotDef.spec && slotDef.spec.footprint) || [1, 1];
  const w = num(fp[0], 1) * scale, d = num(fp[1], 1) * scale;
  return slotDef && slotDef.collider === 'circle' ? Math.max(w, d) / 2 : Math.hypot(w, d) / 2;
}

// Distance from a point to a capsule (segment a-b, half width hw); negative inside.
function capsuleDistance(x, z, ax, az, bx, bz, hw) {
  const abx = bx - ax, abz = bz - az;
  const l2 = abx * abx + abz * abz;
  let t = l2 > 0 ? ((x - ax) * abx + (z - az) * abz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(ax + abx * t - x, az + abz * t - z) - hw;
}

/**
 * Expands a prefab at a landmark (ARCHITECTURE.md, world/prefabs.js). Everything returned is in world
 * space; `y` values are offsets above the ground at that point.
 *
 * Choices beyond the contract:
 * - Parts come out in entry order with every fixed entry (`at`, `ring`, `row`) first and the `scatter`
 *   entries after them, so scattered parts can avoid the fixed ones. Each part also carries `local`
 *   ([x, z] in the prefab frame) and `rotLocal`.
 * - `ring` also takes `phase` (radians added to every segment's angle, e.g. half a step to stand towers
 *   on the joints of a wall ring), `scale` and `y`. `row` places `count` parts evenly from `from` to `to`
 *   (both ends included; one part sits midway) with each part's local +X along the row (so its +Z, the
 *   front, faces right of the from -> to direction seen from above with north up) plus `rot`; it also
 *   takes `scale` and `y`.
 * - `scatter` also takes `scale` (a number or [min, max]), `arc` ([fromDeg, toDeg], compass-like from
 *   local +Z toward +X) and `y`; positions are uniform over the annulus, deterministic per landmark
 *   (region seed, landmark id, entry index, the entry's own `seed`). A candidate is rejected (up to 16
 *   tries, then the item is dropped) when its footprint would cross the part limit, overlap a solid
 *   part or an earlier scattered one, come within `r + INTERACT_CLEARANCE` of an interaction point, or
 *   enter one of the prefab's `clear` lanes (`[{ from: [x, z], to: [x, z], width }]`).
 * - Colliders use the CollisionWorld group format, tagged `'landmark:<id>'` and carrying `slot`. Parts
 *   at `y >= OVERHEAD_Y` (an arch over a gate) get none. A part whose slot is missing from `slots` keeps
 *   its place but gets no collider (one warning per slot).
 * - Interaction ids number each kind separately: `'<landmarkId>:<kind>:<i>'` (the first cache is
 *   `:cache:0`).
 * - Light `color` stays as given (`'primary' | 'secondary' | 'glow' | '#hex'`); the view resolves it
 *   against the owner's palette. Lights may carry `flicker` through unchanged.
 * - The result also carries `landmarkId`, `owner` and `radius` (the part limit, see prefabLimit).
 *
 * @param {object} prefab one entry of prefabs.json `prefabs` (undefined gives an empty expansion)
 * @param {{ id: string, x: number, z: number, rot?: number, owner?: string|null, pad?: { r: number } }} landmark
 * @param {object} slots assets.json `slots`
 * @param {number} [seed] the region seed (scatter placement)
 * @returns {{ parts: object[], colliders: object[], interact: object[], lights: object[], landmarkId: string, owner: string|null, radius: number }}
 */
export function expandPrefab(prefab, landmark, slots, seed = 0) {
  const lm = landmark || { id: '?', x: 0, z: 0 };
  const owner = lm.owner ?? null;
  const out = { parts: [], colliders: [], interact: [], lights: [], landmarkId: lm.id, owner, radius: prefabLimit(prefab, lm) };
  if (!prefab) return out;
  slots = slots || {};
  const rot0 = num(lm.rot, 0);
  const cr = Math.cos(rot0), sr = Math.sin(rot0);
  const ox = num(lm.x, 0), oz = num(lm.z, 0);
  const limit = out.radius;
  const tag = `landmark:${lm.id}`;

  // world position of a prefab-local point (three.js yaw: local +Z -> (sin rot, cos rot))
  const toWorld = (lx, lz) => [ox + cr * lx + sr * lz, oz - sr * lx + cr * lz];

  const slotOf = (id) => {
    const s = slots[id];
    if (!s) warnOnce(`slot:${id}`, `prefab part names slot "${id}", which assets.json lacks; it gets no collider`);
    return s;
  };

  // local-frame copies of the solid footprints placed so far (for scatter rejection)
  const solids = [];
  const pushPart = (slot, lx, lz, rot, scale, y) => {
    const [x, z] = toWorld(lx, lz);
    const part = { slot, x, z, y, rot: wrapAngle(rot0 + rot), scale, owner, local: [lx, lz], rotLocal: rot };
    out.parts.push(part);
    const def = slotOf(slot);
    const col = partCollider(part, def, tag);
    if (col) out.colliders.push(col);
    if (def && def.collider !== 'none') {
      const fp = (def.spec && def.spec.footprint) || [1, 1];
      solids.push(def.collider === 'circle'
        ? { kind: 'circle', x: lx, z: lz, r: Math.max(fp[0], fp[1]) * scale / 2 }
        : { kind: 'box', x: lx, z: lz, hw: fp[0] * scale / 2, hd: fp[1] * scale / 2, rot });
    }
    return part;
  };

  const entries = Array.isArray(prefab.parts) ? prefab.parts : [];
  // fixed entries first
  entries.forEach((e, ei) => {
    if (!e || e.scatter) return;
    if (e.ring) {
      const g = e.ring;
      const n = Math.max(1, Math.floor(num(g.count, 1)));
      const skip = new Set(Array.isArray(g.skip) ? g.skip : []);
      const R = num(g.radius, 0), phase = num(g.phase, 0), rr = num(g.rot, 0);
      for (let i = 0; i < n; i++) {
        if (skip.has(i)) continue;
        const a = phase + (i * TAU) / n;
        pushPart(g.slot, Math.sin(a) * R, Math.cos(a) * R, a + rr, num(g.scale, 1), num(g.y, 0));
      }
    } else if (e.row) {
      const g = e.row;
      const n = Math.max(1, Math.floor(num(g.count, 1)));
      const [fx, fz] = g.from || [0, 0], [tx, tz] = g.to || g.from || [0, 0];
      const dx = tx - fx, dz = tz - fz;
      const base = dx === 0 && dz === 0 ? 0 : Math.atan2(-dz, dx);
      for (let i = 0; i < n; i++) {
        const t = n === 1 ? 0.5 : i / (n - 1);
        pushPart(g.slot, fx + dx * t, fz + dz * t, base + num(g.rot, 0), num(g.scale, 1), num(g.y, 0));
      }
    } else if (e.slot) {
      const at = e.at || [0, 0];
      pushPart(e.slot, num(at[0], 0), num(at[1], 0), num(e.rot, 0), num(e.scale, 1), num(e.y, 0));
    } else {
      warnOnce(`entry:${ei}:${lm.id}`, `prefab entry ${ei} at ${lm.id} has no slot, ring, row or scatter; skipped`);
    }
  });

  const interactDefs = Array.isArray(prefab.interact) ? prefab.interact : [];
  const lanes = Array.isArray(prefab.clear) ? prefab.clear : [];

  // then scattered entries
  entries.forEach((e, ei) => {
    if (!e || !e.scatter) return;
    const g = e.scatter;
    const def = slotOf(g.slot);
    const n = Math.max(0, Math.floor(num(g.count, 0)));
    const rmin = Math.max(0, num(g.radius && g.radius[0], 0)), rmax0 = num(g.radius && g.radius[1], limit);
    const sc = Array.isArray(g.scale) ? g.scale : [num(g.scale, 1), num(g.scale, 1)];
    const arc = Array.isArray(g.arc) ? [g.arc[0] * Math.PI / 180, g.arc[1] * Math.PI / 180] : [0, TAU];
    const rng = new Rng(hash32(seed >>> 0, hashStr(String(lm.id)), ei, num(g.seed, 0)));
    const placed = [];
    for (let i = 0; i < n; i++) {
      for (let tries = 0; tries < 16; tries++) {
        const a = arc[0] + rng.next() * (arc[1] - arc[0]);
        const u = rng.next();
        const scale = sc[0] + rng.next() * (sc[1] - sc[0]);
        const rot = rng.next() * TAU;
        const fr = footprintRadius(def, scale);
        const rmax = Math.min(rmax0, limit - fr);
        if (rmax < rmin) break;
        const r = Math.sqrt(rmin * rmin + u * (rmax * rmax - rmin * rmin));
        const lx = Math.sin(a) * r, lz = Math.cos(a) * r;
        let ok = true;
        for (const s of solids) if (colliderDistance(s, lx, lz) < fr + SCATTER_GAP) { ok = false; break; }
        if (ok) for (const p of placed) if (Math.hypot(p.x - lx, p.z - lz) < p.r + fr + SCATTER_GAP) { ok = false; break; }
        if (ok) {
          for (const q of interactDefs) {
            const at = q.at || [0, 0];
            if (Math.hypot(at[0] - lx, at[1] - lz) < num(q.r, 1) + INTERACT_CLEARANCE + fr) { ok = false; break; }
          }
        }
        if (ok) {
          for (const c of lanes) {
            const f = c.from || [0, 0], t = c.to || f;
            if (capsuleDistance(lx, lz, f[0], f[1], t[0], t[1], num(c.width, 4) / 2) < fr) { ok = false; break; }
          }
        }
        if (!ok) continue;
        placed.push({ x: lx, z: lz, r: fr });
        pushPart(g.slot, lx, lz, rot, scale, num(g.y, 0));
        break;
      }
    }
  });

  const kindCount = {};
  for (const q of interactDefs) {
    if (!q || !q.kind) continue;
    const i = kindCount[q.kind] = (kindCount[q.kind] ?? -1) + 1;
    const at = q.at || [0, 0];
    const [x, z] = toWorld(num(at[0], 0), num(at[1], 0));
    out.interact.push({ id: `${lm.id}:${q.kind}:${i}`, landmarkId: lm.id, kind: q.kind, x, z, r: num(q.r, 1.5), label: q.label || '' });
  }

  for (const l of Array.isArray(prefab.lights) ? prefab.lights : []) {
    if (!l) continue;
    const at = l.at || [0, 0];
    const [x, z] = toWorld(num(at[0], 0), num(at[1], 0));
    const light = { x, z, y: num(l.y, 3), color: l.color || 'glow', intensity: num(l.intensity, 20), range: num(l.range, 16) };
    if (l.flicker) light.flicker = true;
    out.lights.push(light);
  }
  return out;
}
