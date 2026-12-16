// Player construction, the thin layer before full colony building: claim beacons that extend the
// player's territory, and extractor rigs that drill a deposit into a stockpile. Pure: no three.js,
// no DOM. Structures are spawned entities (type 'structure'), so EntityStore saves them whole and
// the save format does not change.
import { canAfford, spend, addItems, depositAmount, harvestDeposit, formatCost } from '../sim/economy.js';

/** Game seconds between extractor updates (production is exact however long the gap). */
export const BUILD_TICK = 2;

const num = (v, d) => (Number.isFinite(v) ? v : d);
const isObj = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);

/** A structure definition from data/structures.json with defaults filled in. */
export function normalizeDef(d) {
  if (!isObj(d) || typeof d.id !== 'string' || !d.id) throw new TypeError('[LLW] a structure needs an id');
  const out = {
    id: d.id,
    name: d.name || d.id,
    short: d.short || d.name || d.id,
    summary: d.summary || '',
    cost: isObj(d.cost) ? { ...d.cost } : {},
    refund: Math.min(1, Math.max(0, num(d.refund, 0.5))),
    radius: Math.max(0.3, num(d.radius, 1.5)),
    maxSlope: num(d.maxSlope, 18),
    spacing: Math.max(0, num(d.spacing, 0)),
    clearance: Math.max(0, num(d.clearance, 0)),
    slot: d.slot || null,
    claim: null,
    extract: null,
  };
  if (isObj(d.claim)) out.claim = { radius: Math.max(1, num(d.claim.radius, 60)), strength: Math.min(1, Math.max(0, num(d.claim.strength, 0.7))) };
  if (isObj(d.extract)) {
    out.extract = {
      rate: Math.max(0, num(d.extract.rate, 8)),
      cap: Math.max(1, Math.floor(num(d.extract.cap, 80))),
      snap: Math.max(0.5, num(d.extract.snap, 8)),
    };
  }
  return out;
}

/** Each resource of `cost` times `share`, rounded down, without zeros. */
export function scaledCost(cost, share) {
  const out = {};
  for (const [k, v] of Object.entries(cost || {})) {
    const n = Math.floor(num(v, 0) * share);
    if (n > 0) out[k] = n;
  }
  return out;
}

/**
 * Builds, runs and dismantles the player's structures.
 *
 * Rules (`check`):
 * - inside the region, at least 12 m from its edge;
 * - extractors snap to the nearest deposit within `extract.snap` m that still holds something and
 *   has no extractor yet;
 * - dry ground (0.25 m above the liquid), no steeper than `maxSlope`;
 * - beacons only on clear ground (not roads, landmark pads or cleared stamps), at least `spacing`
 *   from another beacon and from the colony centre, and only where nobody else holds the ground
 *   (unclaimed, or the player's allegiance); extractors anywhere except ground held by a faction
 *   hostile to the player;
 * - at least `clearance` m beyond every landmark's pad (12 m radius when it has none), clear of the
 *   player's other structures and of colliders (rocks, walls);
 * - the cost, last, so location problems show first.
 */
export class BuildSystem {
  /**
   * @param {object} o
   * @param {object[]} o.defs structures (data/structures.json `structures`)
   * @param {import('../sim/entities.js').EntityStore} o.entities
   * @param {object} o.terrain heightAt, slopeAt, isClear, inBounds, liquidLevel
   * @param {object} o.region prepared Region (landmarks with pads, colony)
   * @param {import('../sim/factions.js').FactionSystem} o.factions
   * @param {import('../sim/territory.js').TerritorySystem} [o.territory]
   * @param {import('../sim/worldsim.js').WorldSim} [o.worldsim] takes the beacons as territory sources
   * @param {import('../world/collision.js').CollisionWorld} [o.collision]
   * @param {Record<string, number>} o.inventory the player's inventory (changed in place)
   * @param {object[]} [o.resources] resources.json entries, for cost text
   * @param {() => number} o.clock game seconds
   * @param {import('../core/events.js').EventBus} [o.bus]
   */
  constructor({ defs, entities, terrain, region, factions, territory = null, worldsim = null, collision = null, inventory, resources = [], clock, bus = null } = {}) {
    if (!entities || !terrain || !region || !factions || !inventory) throw new TypeError('[LLW] BuildSystem needs entities, terrain, region, factions and an inventory');
    this.entities = entities;
    this.terrain = terrain;
    this.region = region;
    this.factions = factions;
    this.territory = territory;
    this.worldsim = worldsim;
    this.collision = collision;
    this.inventory = inventory;
    this.resources = resources;
    this.clock = typeof clock === 'function' ? clock : () => 0;
    this.bus = bus;
    this._defs = new Map();
    for (const d of defs || []) {
      const n = normalizeDef(d);
      this._defs.set(n.id, n);
    }
    this._colliders = new Map();
    this._worked = new Set();   // deposit ids with an extractor on them
    this._seq = 0;
    this._acc = 0;
  }

  /** True when an extractor works this deposit (the rig, not the player, takes from it). */
  isWorked(depositId) { return this._worked.has(depositId); }

  /** The structure definitions, in data order. */
  defs() { return [...this._defs.values()]; }

  /** One definition, or undefined. */
  def(kind) { return this._defs.get(kind); }

  /** Every built structure. */
  list() { return this.entities.all('structure'); }

  /**
   * Call once after the save is applied: registers colliders for saved structures, continues the id
   * sequence and hands the beacons to the territory.
   */
  init() {
    for (const e of this.list()) {
      this._addCollider(e);
      if (e.depositId) this._worked.add(e.depositId);
      const m = /^bld:(\d+)$/.exec(e.id);
      if (m) this._seq = Math.max(this._seq, Number(m[1]));
    }
    this._pushSources();
  }

  /** The allegiance that owns what the player builds. */
  _mine() { return this.factions.ownerOf('player'); }

  _factionName(id) {
    const d = id ? this.factions.def(id) : null;
    return d ? d.name || d.short || id : id || 'Someone';
  }

  /** The deposit an extractor would work near (x, z), or a reason. */
  _depositNear(x, z, def, now) {
    let best = null, bestD2 = Infinity, reason = 'Extractors go on a resource deposit';
    for (const { e, d2 } of this.entities.queryRadius(x, z, def.extract.snap, 'deposit')) {
      if (this._worked.has(e.id)) { reason = 'This deposit already has an extractor'; continue; }
      if (depositAmount(e, now) < 1) { reason = 'This deposit is exhausted'; continue; }
      if (d2 < bestD2) { best = e; bestD2 = d2; }
    }
    return best ? { deposit: best } : { reason };
  }

  /**
   * Can `kind` be built at (x, z)? `{ ok, reason?, x, z, depositId?, resource?, def }`; extractors
   * report the snapped position.
   */
  check(kind, x, z, inv = this.inventory) {
    const def = this._defs.get(kind);
    if (!def) return { ok: false, reason: 'Unknown structure', x, z };
    const fail = (reason) => ({ ok: false, reason, x, z, def });
    if (!Number.isFinite(x) || !Number.isFinite(z)) return fail('Nowhere to build');
    if (!this.terrain.inBounds(x, z, 12)) return fail('Too close to the edge of the Frontier');
    const now = this.clock();
    let depositId = null, resource = null;
    if (def.extract) {
      const near = this._depositNear(x, z, def, now);
      if (!near.deposit) return fail(near.reason);
      x = near.deposit.x; z = near.deposit.z;
      depositId = near.deposit.id; resource = near.deposit.resource;
    }
    const t = this.terrain;
    if (t.liquidLevel !== null && t.liquidLevel !== undefined && t.heightAt(x, z) < t.liquidLevel + 0.25) return fail('The ground here is flooded');
    if (t.slopeAt(x, z) > def.maxSlope) return fail('The ground is too steep');

    for (const l of this.region.landmarks || []) {
      const padR = l.pad && Number.isFinite(l.pad.r) ? l.pad.r : 12;
      const need = padR + def.clearance + def.radius;
      if ((l.x - x) ** 2 + (l.z - z) ** 2 < need * need) return fail(`Too close to ${l.name}`);
    }
    for (const s of this.list()) {
      const sd = this._defs.get(s.kind);
      const d2 = (s.x - x) ** 2 + (s.z - z) ** 2;
      if (def.spacing > 0 && s.kind === kind && d2 < def.spacing * def.spacing) return fail(`Another ${def.name.toLowerCase()} is within ${def.spacing} m`);
      const need = def.radius + (sd ? sd.radius : 1.5) + 1;
      if (d2 < need * need) return fail(`Too close to your ${(sd ? sd.short : 'structure').toLowerCase()}`);
    }
    if (def.claim && def.spacing > 0 && this.region.colony) {
      const c = this.region.colony;
      if ((c.x - x) ** 2 + (c.z - z) ** 2 < def.spacing * def.spacing) return fail('Too close to the colony: beacons extend your ground');
    }
    if (def.claim && typeof t.isClear === 'function' && !t.isClear(x, z)) return fail('Not on a road or cleared ground');
    if (this.collision && this.collision.queryCircle(x, z, def.radius).length) return fail('Something is in the way');

    if (this.territory) {
      const c = this.territory.controlAt(x, z);
      const mine = this._mine();
      if (c.owner && c.owner !== mine) {
        if (def.claim) return fail(`${this._factionName(c.owner)} holds this ground`);
        if (this.factions.isHostile('player', c.owner)) return fail(`${this._factionName(c.owner)} holds this ground and is hostile to you`);
      }
    }
    if (!canAfford(inv, def.cost)) return fail(`Needs ${formatCost(def.cost, this.resources)}`);
    return { ok: true, x, z, depositId, resource, def };
  }

  /** Builds `kind` at (x, z) facing `rot`: `{ ok, reason?, entity? }`. Spends the cost. */
  place(kind, x, z, rot = 0) {
    const c = this.check(kind, x, z);
    if (!c.ok) return c;
    const def = c.def;
    const now = this.clock();
    spend(this.inventory, def.cost);
    const e = {
      id: `bld:${++this._seq}`, type: 'structure', kind, x: c.x, z: c.z, rot: num(rot, 0), spawned: true, builtAt: now,
      persist: def.extract ? { stock: 0, carry: 0, t: now } : {},
    };
    if (def.extract) { e.depositId = c.depositId; e.resource = c.resource; this._worked.add(c.depositId); }
    this.entities.add(e);
    this._addCollider(e);
    if (def.claim) this._pushSources();
    if (this.bus) {
      this.bus.emit('inventory', { inv: this.inventory });
      this.bus.emit('build', { id: e.id, kind, x: e.x, z: e.z });
    }
    return { ok: true, entity: e };
  }

  /** The stockpile an extractor holds now (whole units). */
  stockOf(id) {
    const e = this.entities.get(id);
    return e && e.persist ? Math.floor(num(e.persist.stock, 0)) : 0;
  }

  /** Moves an extractor's stockpile into the inventory: `{ ok, reason?, resource?, amount? }`. */
  collect(id) {
    const e = this.entities.get(id);
    if (!e || e.type !== 'structure' || !e.resource) return { ok: false, reason: 'Nothing to collect' };
    const amount = this.stockOf(id);
    if (amount < 1) return { ok: false, reason: 'Nothing to collect yet' };
    addItems(this.inventory, { [e.resource]: amount });
    this.entities.setPersist(id, { stock: num(e.persist.stock, 0) - amount });
    if (this.bus) this.bus.emit('inventory', { inv: this.inventory });
    return { ok: true, resource: e.resource, amount };
  }

  /** Takes a structure down, returning its stockpile and `refund` of its cost: `{ ok, refund }`. */
  dismantle(id) {
    const e = this.entities.get(id);
    if (!e || e.type !== 'structure') return { ok: false, reason: 'Nothing to dismantle' };
    const def = this._defs.get(e.kind);
    if (e.resource) this.collect(id);
    const refund = def ? scaledCost(def.cost, def.refund) : {};
    addItems(this.inventory, refund);
    const cid = this._colliders.get(id);
    if (cid !== undefined && this.collision) this.collision.remove(cid);
    this._colliders.delete(id);
    if (e.depositId) this._worked.delete(e.depositId);
    this.entities.remove(id);
    if (def && def.claim) this._pushSources();
    if (this.bus) {
      this.bus.emit('inventory', { inv: this.inventory });
      this.bus.emit('dismantle', { id, kind: e.kind, x: e.x, z: e.z });
    }
    return { ok: true, refund };
  }

  /**
   * Advances the extractors. Production since each one's last update is exact (rate per game
   * minute), limited by its cap and by what the deposit holds; the deposit's own regrowth keeps
   * working. Returns true when something changed.
   */
  update(dt) {
    this._acc += dt > 0 ? dt : 0;
    if (this._acc < BUILD_TICK) return false;
    this._acc = 0;
    return this.produce();
  }

  /** Brings every extractor up to the current game time (also used after loading). */
  produce() {
    const now = this.clock();
    let changed = false;
    for (const e of this.list()) {
      const def = this._defs.get(e.kind);
      if (!def || !def.extract || !e.persist) continue;
      const p = e.persist;
      const t = num(p.t, now);
      const stock = num(p.stock, 0);
      if (now <= t) { if (now < t) this.entities.setPersist(e.id, { t: now }); continue; }
      const room = def.extract.cap - stock;
      const dep = e.depositId ? this.entities.get(e.depositId) : null;
      if (room < 1 || !dep) { this.entities.setPersist(e.id, { t: now, carry: 0 }); continue; }
      const want = def.extract.rate * (now - t) / 60 + num(p.carry, 0);
      // the epsilon stops a long run of small steps losing a unit to rounding (0.1333... x 30)
      const whole = Math.min(Math.floor(want + 1e-9), Math.floor(room));
      let taken = 0;
      if (whole > 0) {
        const h = harvestDeposit(dep, now, whole);
        taken = h.taken;
        if (taken > 0) this.entities.setPersist(dep.id, h.persist);
      }
      // keep the fraction only while the rig can still fill and the deposit gave what was asked
      const carry = taken === whole && whole < room ? Math.min(0.999, Math.max(0, want - whole)) : 0;
      this.entities.setPersist(e.id, { stock: stock + taken, carry, t: now });
      if (taken > 0) changed = true;
    }
    return changed;
  }

  /** The beacons as territory sources (owner 'player' follows the player's allegiance). */
  sources() {
    const out = [];
    for (const e of this.list()) {
      const def = this._defs.get(e.kind);
      if (def && def.claim) out.push({ id: e.id, owner: 'player', x: e.x, z: e.z, radius: def.claim.radius, strength: def.claim.strength });
    }
    return out;
  }

  /** Interaction points for the player's structures (InteractionSystem `points`). */
  points() {
    const out = [];
    for (const e of this.list()) {
      const def = this._defs.get(e.kind);
      out.push({ id: e.id, structureId: e.id, kind: 'structure', x: e.x, z: e.z, r: (def ? def.radius : 1.5) + 0.4, label: def ? def.name : 'Structure' });
    }
    return out;
  }

  /** What the build menu shows: every definition with its cost text and whether it is affordable. */
  menu(inv = this.inventory) {
    return this.defs().map((d) => ({ id: d.id, name: d.name, summary: d.summary, costText: formatCost(d.cost, this.resources), affordable: canAfford(inv, d.cost) }));
  }

  _addCollider(e) {
    if (!this.collision || this._colliders.has(e.id)) return;
    const def = this._defs.get(e.kind);
    this._colliders.set(e.id, this.collision.addCircle(e.x, e.z, def ? def.radius : 1.5, 'structure'));
  }

  // the world sim owns the territory's source list; beacons ride along as extra sources
  _pushSources() {
    if (this.worldsim && typeof this.worldsim.setExtraSources === 'function') this.worldsim.setExtraSources(this.sources());
  }
}
