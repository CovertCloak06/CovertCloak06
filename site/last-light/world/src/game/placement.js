// Build placement mode for the open-world build: where the ghost of a structure stands in front of
// the player, whether it can be built there, what the prompt says, and the place / rotate / cancel
// keys. Pure module (no three.js, no DOM): main.js feeds it the player's position and the keys and
// draws the ghost with render/structureview.js. Contract: docs/last-light/ARCHITECTURE.md
// (game/placement.js).

import { wrapAngle } from '../core/math.js';

/** Radians the ghost turns per press of R. */
export const PLACE_ROT_STEP = Math.PI / 4;
/** Metres between the player's centre and the near edge of the ghost. */
export const PLACE_AHEAD = 3.5;

export class BuildPlacement {
  /** @param {{ build: import('./build.js').BuildSystem }} opts */
  constructor({ build } = {}) {
    if (!build) throw new Error('[LLW] BuildPlacement needs a build system');
    this.build = build;
    /** The structure kind being placed, or null when placement is off. */
    this.kind = null;
    /** The ghost's yaw (radians). */
    this.rot = 0;
    /** The last spot from update(): `{ x, z, rot, ok, reason, def, depositId }`, or null. */
    this.spot = null;
  }

  get active() { return this.kind !== null; }

  /** Starts placing `kind`: `{ ok, reason?, def? }`. A kind it cannot afford still starts (the prompt says what it needs). */
  start(kind) {
    const def = this.build.def(kind);
    if (!def) return { ok: false, reason: 'Unknown structure' };
    this.kind = kind;
    this.rot = 0;
    this.spot = null;
    return { ok: true, def };
  }

  /** Leaves placement mode; returns whether it was on. */
  cancel() {
    const was = this.kind !== null;
    this.kind = null;
    this.spot = null;
    return was;
  }

  /** Turns the ghost by one step (dir -1 turns the other way). */
  rotate(dir = 1) {
    if (!this.active) return;
    this.rot = wrapAngle(this.rot + (dir < 0 ? -1 : 1) * PLACE_ROT_STEP);
    if (this.spot) this.spot.rot = this.rot;
  }

  /**
   * Moves the ghost in front of a player at (px, pz) facing `yaw` (forward = (sin yaw, cos yaw))
   * and checks the spot. Extractors snap onto the deposit they would work. Returns the spot, or
   * null when placement is off.
   */
  update(px, pz, yaw) {
    if (!this.active) return null;
    const def = this.build.def(this.kind);
    if (!def) { this.cancel(); return null; }
    const d = def.radius + PLACE_AHEAD;
    const x = px + Math.sin(yaw) * d;
    const z = pz + Math.cos(yaw) * d;
    const c = this.build.check(this.kind, x, z);
    const fx = Number.isFinite(c.x) ? c.x : x;
    const fz = Number.isFinite(c.z) ? c.z : z;
    this.spot = { x: fx, z: fz, rot: this.rot, ok: !!c.ok, reason: c.ok ? null : (c.reason || 'Cannot build here'), def, depositId: c.depositId || null };
    return this.spot;
  }

  /** What the HUD prompt shows: `{ text, ok }`, or null when placement is off. Keys are added by the caller. */
  prompt() {
    if (!this.active) return null;
    const def = this.build.def(this.kind);
    const name = def ? def.name : 'Structure';
    if (!this.spot) return { text: `${name}: look for a spot`, ok: false };
    if (this.spot.ok) return { text: `Build ${name}`, ok: true };
    return { text: `${name}: ${this.spot.reason}`, ok: false };
  }

  /**
   * Builds at the last checked spot: `{ ok, reason?, entity? }`. On success placement ends; on a
   * refusal it stays on so the player can move.
   */
  confirm() {
    if (!this.active) return { ok: false, reason: 'Not placing anything' };
    if (!this.spot) return { ok: false, reason: 'Look for a spot first' };
    const r = this.build.place(this.kind, this.spot.x, this.spot.z, this.rot);
    if (r.ok) this.cancel();
    return r;
  }
}
