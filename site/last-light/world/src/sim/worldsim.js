// The background world simulation: every settlement on the map, near the player or not, produces,
// recovers, grows (swarm nests) and skirmishes with hostile neighbours whose territory overlaps.
// Pure and deterministic for a seed: every random draw comes from one seeded Rng whose state is
// saved, and steps run on a fixed game-time grid, so frame rate and save/load never change the story.
import { SIM } from '../core/config.js';
import { Rng, hash32, hashStr } from '../core/rng.js';

/**
 * Tuning (rates are per game minute). Skirmish chances are tuned for the Frontier so a long session
 * sees an event every minute or two across the map: a hostile pair at full overlap fights about
 * every 2 minutes, and the whole map is capped at about one skirmish a minute however many pairs
 * overlap, so more content never turns into a flood.
 */
export const SIM_TUNING = Object.freeze({
  stockCap: 999,              // units per resource in a settlement's stock
  startStockMin: 20,          // a new world starts with this many minutes of production in stock
  maxCapacity: 1.4,           // swarm nests grow up to this capacity
  recoverPerMin: 0.02,        // strength regained toward capacity ...
  nestRecoverPerMin: 0.03,    // (the swarm regrows faster) ...
  reinforceBoost: 2,          // ... times (1 + this * missing share): a gutted settlement gets reinforced
  growthPerMin: 0.003,        // nest capacity growth while healthy (0.6 -> 1.4 in about 4.5 hours)
  growthHealthy: 0.8,         // a nest grows only above this share of its capacity
  burnCapacity: 0.03,         // capacity a nest loses when its attackers win (never below its data capacity)
  skirmishPerMin: 0.6,        // chance for a hostile pair whose radii overlap fully (overlap >= smaller radius)
  maxSkirmishPerMin: 1,       // cap for the whole map (at most one skirmish per step)
  lossMin: 0.05, lossMax: 0.12, winGain: 0.02,
  defenceBonus: 1.3,          // walls: the defender's strength counts this much more
  winFloor: 0.25,             // added to both strengths in the win chance, so a weak side still has a chance
  plunder: 0.15,              // share of each stock a winning attacker carries off
  relationHit: 2,             // the two factions' relation worsens this much per skirmish
  driftPerMin: 0.5,           // relations drift back toward their base this many points a minute
  raidedSec: 180,             // 'raided' this long after a lost fight
  besiegedGapSec: 120,        // two losses this close together ...
  besiegedSec: 300,           // ... the last this recent, is 'besieged' (and nests do not grow this soon after a loss)
  thrivingSec: 900,           // 'thriving' after this long without a fight, near full strength
  besiegedBelow: 0.5,         // 'besieged' below this share of capacity
  woundedBelow: 0.7,          // below this share a settlement is wounded ...
  recoveredAt: 0.95,          // ... and a 'recovered' event fires when it climbs back to this share
  thrivingAt: 0.95,
  logSize: 30,
});

const EMPTY = Object.freeze([]);
const STATUSES = ['stable', 'thriving', 'raided', 'besieged'];
const KINDS = ['skirmish', 'repelled', 'growth', 'recovered'];
// how each faction style is named in event text, and how readily it attacks
const FORCES = {
  military: { group: 'troops', raid: 'assault' },
  scrap: { group: 'raiders', raid: 'raid' },
  hightech: { group: 'drones', raid: 'strike' },
  marauder: { group: 'raiders', raid: 'raid' },
  covenant: { group: 'war bands', raid: 'assault' },
  swarm: { group: 'swarms', raid: 'swarm' },
};
const PLAYER_FORCES = { group: 'crews', raid: 'raid' };
const DEFAULT_FORCES = { group: 'forces', raid: 'attack' };
const AGGRESSION = { military: 0.9, scrap: 1, hightech: 0.8, marauder: 1.4, covenant: 1.1, swarm: 1.3 };

const isObj = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
const num = (v, d) => (Number.isFinite(v) ? v : d);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const article = (w) => (/^[aeiou]/i.test(w) ? 'an' : 'a');
const round3 = (v) => Math.round(v * 1000) / 1000;

/** A settlement's territory radius at its current strength: `baseRadius * (0.6 + 0.4 * strength)`. */
export function radiusOf(s) {
  return s.baseRadius * (0.6 + 0.4 * s.strength);
}

function buildSettlements(region) {
  const out = [];
  for (const l of (region && region.landmarks) || []) {
    const st = l && l.settlement;
    if (!st || !Number.isFinite(l.x) || !Number.isFinite(l.z)) continue;
    const cap = clamp(num(st.strength, 1), 0.05, SIM_TUNING.maxCapacity);
    const production = {};
    for (const k of Object.keys(isObj(st.production) ? st.production : {})) {
      const v = st.production[k];
      if (Number.isFinite(v) && v > 0) production[k] = v;
    }
    const stock = {};
    for (const k of Object.keys(production)) stock[k] = Math.min(SIM_TUNING.stockCap, round3(production[k] * SIM_TUNING.startStockMin));
    out.push({
      id: l.id, name: l.name || l.id, kind: l.kind || 'settlement', owner: l.owner ?? null, x: l.x, z: l.z,
      baseRadius: num(st.radius, 100), strength: cap, capacity: cap, stock, production,
      status: 'stable', grows: st.grows === true,
      trades: Array.isArray(st.trades) ? st.trades : [],
      baseCapacity: cap,       // capacity from the data (nests grow from here)
      peak: cap,               // highest capacity reached (growth is announced past a new tenth only)
      lastLoss: null,          // game time of the last lost fight
      prevLoss: null,          // ... and of the one before it
      lastFight: null,         // game time of the last fight, won or lost
      wounded: false,          // fell below woundedBelow; a 'recovered' event clears it
    });
  }
  return out;
}

function statusOf(s, t) {
  const T = SIM_TUNING;
  if (s.strength < T.besiegedBelow * s.capacity) return 'besieged';
  if (s.lastLoss !== null && s.prevLoss !== null && s.lastLoss - s.prevLoss < T.besiegedGapSec && t - s.lastLoss < T.besiegedSec) return 'besieged';
  if (s.lastLoss !== null && t - s.lastLoss < T.raidedSec) return 'raided';
  if (t - (s.lastFight ?? 0) >= T.thrivingSec && s.strength >= T.thrivingAt * s.capacity) return 'thriving';
  return 'stable';
}

const copyEvent = (e) => ({ t: e.t, kind: e.kind, text: e.text, factions: [e.factions[0] ?? null, e.factions[1] ?? null], landmarkId: e.landmarkId, x: e.x, z: e.z });
const validEvent = (e) => isObj(e) && Number.isFinite(e.t) && KINDS.includes(e.kind) && typeof e.text === 'string' && Array.isArray(e.factions);

/**
 * Background simulation of every settlement (landmarks with a `settlement` block).
 *
 * Choices left open by the contract:
 * - `owner` on a settlement is the raw landmark owner ('player' for the colony); fights and event
 *   text use the effective faction (FactionSystem.ownerOf). The colony only produces.
 * - Each step at most one skirmish happens map-wide: one seeded draw decides whether, weighted by
 *   each hostile pair's chance (`skirmishPerMin * overlap / smaller radius`, capped at 1 per pair),
 *   with the total capped by `maxSkirmishPerMin`. The attacker is drawn by strength and the
 *   faction style's aggression; it wins with `(a + f) / (a + f + (d + f) * defenceBonus)`, f =
 *   `winFloor`, so the weak side keeps a chance and nobody spirals to 0. A winning attacker also
 *   carries off `plunder` of the defender's stock. Each skirmish worsens the two factions'
 *   relation by `relationHit` (locked factions excepted), which then drifts back toward the base.
 * - Statuses: 'besieged' (below half capacity, or two losses 2 minutes apart, the last within the
 *   last 5 minutes), 'raided' (lost a fight in the last 3 minutes), 'thriving' (15 minutes without
 *   a fight near full strength), else 'stable'. 'recovered' fires when a settlement that fell below 70 % climbs back to 95 %;
 *   'growth' fires when a nest's capacity first passes a tenth (0.7, 0.8, ...). A nest whose
 *   attackers win loses `burnCapacity` (never below its data capacity), so the swarm ebbs and
 *   flows instead of only ever growing; a weakened settlement recovers faster (`reinforceBoost`).
 * - Event `factions` is `[attacker, defender]` for fights and `[owner, null]` otherwise; the
 *   event's place (landmarkId, x, z) is the defender's.
 * - `tick` and `step` return a frozen empty array when nothing happened (no allocation per
 *   frame). `catchUp` returns its events and does not emit them on the bus (a long absence would
 *   flood the HUD); they still go to `log`.
 * - `log` is chronological (newest last).
 */
export class WorldSim {
  /**
   * @param {{ region: object, factions: import('./factions.js').FactionSystem,
   *   territory?: import('./territory.js').TerritorySystem, bus?: import('../core/events.js').EventBus,
   *   seed?: number }} opts `region` is the parsed region file or a prepared Region; `seed`
   *   defaults to the region's.
   */
  constructor({ region, factions, territory = null, bus = null, seed } = {}) {
    if (!region || !factions) throw new TypeError('[LLW] WorldSim needs a region and a FactionSystem');
    this.region = region;
    this.factions = factions;
    this.territory = territory;
    this.bus = bus;
    const s0 = typeof seed === 'string' ? hashStr(seed) : Number.isFinite(seed) ? seed : num(region.seed, 1);
    this.seed = s0 >>> 0;
    this._rng = new Rng(hash32(this.seed, hashStr('worldsim')));

    /** Every simulated settlement, in landmark order (see the contract for the fields). */
    this.settlements = buildSettlements(region);
    this._byId = new Map(this.settlements.map((s) => [s.id, s]));
    this._nests = new Set(this.settlements.filter((s) => s.kind === 'nest' || (factions.def(s.owner) || {}).kind === 'swarm').map((s) => s.id));

    // every pair that may ever fight: both owned, neither the player's colony
    const pa = [], pb = [], pd = [];
    const ss = this.settlements;
    for (let i = 0; i < ss.length; i++) {
      for (let j = i + 1; j < ss.length; j++) {
        const A = ss[i], B = ss[j];
        if (!A.owner || !B.owner || factions.isPlayer(A.owner) || factions.isPlayer(B.owner)) continue;
        pa.push(i); pb.push(j); pd.push(Math.hypot(A.x - B.x, A.z - B.z));
      }
    }
    this._pa = Int32Array.from(pa);
    this._pb = Int32Array.from(pb);
    this._pd = Float64Array.from(pd);
    this._chance = new Float64Array(pa.length);
    this._fids = factions.ids.filter((id) => !factions.isPlayer(id));

    this._t = 0;        // game time at the last step boundary
    this._acc = 0;      // game seconds accumulated toward the next step
    /** The last 30 events, oldest first. */
    this.log = [];
    this._buf = [];
    this._sources = ss.map((s) => ({ id: s.id, owner: s.owner, x: s.x, z: s.z, radius: radiusOf(s), strength: s.strength }));
    this._extra = [];
    this._pushSources();
  }

  /**
   * Territory sources that are not settlements (the player's claim beacons): `[{ id, owner, x, z,
   * radius, strength }]`, owner raw like a landmark's. Kept alongside the settlements' sources from
   * now on; they take no part in skirmishes.
   */
  setExtraSources(list) {
    this._extra = Array.isArray(list) ? list.filter((s) => s && Number.isFinite(s.x) && Number.isFinite(s.z)).map((s) => ({ ...s })) : [];
    this._pushSources();
  }

  /** Game seconds simulated so far (including the part of a step not run yet). */
  get time() { return this._t + this._acc; }

  /** The settlement with this landmark id, or undefined. */
  settlement(id) { return this._byId.get(id); }

  /** The faction that holds a settlement's ground (the colony follows the player's allegiance). */
  effectiveOwner(s) { return this.factions.ownerOf(s.owner); }

  /**
   * Advances game time by dt seconds and runs a step every SIM.step seconds. Returns the events of
   * the steps run (a frozen empty array when none), each also emitted on the bus as `sim`.
   */
  tick(dt) {
    if (!(dt > 0)) return EMPTY;
    if (dt > SIM.catchUpMax) {
      console.warn(`[LLW] WorldSim.tick(${dt}) capped at ${SIM.catchUpMax} s; use catchUp for offline time`);
      dt = SIM.catchUpMax;
    }
    this._acc += dt;
    if (this._acc < SIM.step) return EMPTY;
    this._buf.length = 0;
    while (this._acc >= SIM.step) {
      this._acc -= SIM.step;
      this._runStep(SIM.step, false);
    }
    return this._buf.length ? this._buf.slice() : EMPTY;
  }

  /**
   * One simulation step of SIM.step game seconds (advances `time`): production, skirmishes,
   * recovery, nest growth, relation drift, statuses and territory sources. Returns its events.
   */
  step() {
    this._buf.length = 0;
    this._runStep(SIM.step, false);
    return this._buf.length ? this._buf.slice() : EMPTY;
  }

  /** Pushes the settlements to the territory system again (after an allegiance change). */
  refreshSources() { this._pushSources(); }

  /**
   * Simulates offline time: at most SIM.catchUpMax seconds, in SIM.catchUpStep steps (the rest in
   * SIM.step steps). Returns the events (logged, not emitted on the bus).
   */
  catchUp(seconds) {
    // fold in the time already waiting for a step, so _acc ends below SIM.step (apply() expects that)
    let left = (Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, SIM.catchUpMax) : 0) + this._acc;
    this._acc = 0;
    this._buf.length = 0;
    const big = SIM.catchUpStep > 0 ? SIM.catchUpStep : SIM.step;
    while (left >= big) { this._runStep(big, true); left -= big; }
    while (left >= SIM.step) { this._runStep(SIM.step, true); left -= SIM.step; }
    this._acc += left;
    this._pushSources();
    const out = this._buf.slice();
    this._buf.length = 0;
    return out;
  }

  /** Save data: time, the Rng state, each settlement's changing fields, and the log. */
  serialize() {
    const settlements = {};
    for (const s of this.settlements) {
      settlements[s.id] = {
        strength: s.strength, capacity: s.capacity, peak: s.peak, stock: { ...s.stock }, status: s.status,
        lastLoss: s.lastLoss, prevLoss: s.prevLoss, lastFight: s.lastFight, wounded: s.wounded,
      };
    }
    return { time: this._t, acc: this._acc, rng: this._rng.state, settlements, log: this.log.map(copyEvent) };
  }

  /**
   * Restores `serialize()` output. Tolerant: unknown settlements are skipped, values are clamped
   * (strength 0..capacity, stock 0..999; only nests keep a saved capacity, between their data
   * capacity and 1.4), then the territory sources are refreshed.
   */
  apply(saved) {
    if (!isObj(saved)) return;
    const T = SIM_TUNING;
    if (Number.isFinite(saved.time) && saved.time >= 0) this._t = saved.time;
    this._acc = Number.isFinite(saved.acc) && saved.acc >= 0 && saved.acc < SIM.step ? saved.acc : 0;
    if (Number.isFinite(saved.rng)) this._rng.state = saved.rng >>> 0;
    const list = isObj(saved.settlements) ? saved.settlements : {};
    const when = (v) => (Number.isFinite(v) ? Math.min(v, this._t) : null);
    for (const s of this.settlements) {
      const v = list[s.id];
      if (!isObj(v)) continue;
      s.capacity = s.grows ? clamp(num(v.capacity, s.capacity), s.baseCapacity, T.maxCapacity) : s.baseCapacity;
      s.peak = s.grows ? clamp(num(v.peak, s.capacity), s.capacity, T.maxCapacity) : s.capacity;
      s.strength = clamp(num(v.strength, s.capacity), 0, s.capacity);
      if (isObj(v.stock)) {
        const stock = {};
        for (const k of Object.keys(v.stock)) if (Number.isFinite(v.stock[k])) stock[k] = clamp(v.stock[k], 0, T.stockCap);
        for (const k of Object.keys(s.production)) if (!(k in stock)) stock[k] = 0;
        s.stock = stock;
      }
      s.lastLoss = when(v.lastLoss);
      s.prevLoss = when(v.prevLoss);
      s.lastFight = when(v.lastFight);
      s.wounded = v.wounded === true;
      s.status = STATUSES.includes(v.status) ? v.status : statusOf(s, this._t);
    }
    if (Array.isArray(saved.log)) this.log = saved.log.filter(validEvent).slice(-T.logSize).map(copyEvent);
    this._pushSources();
  }

  _runStep(dt, quiet) {
    const T = SIM_TUNING;
    const t = (this._t += dt);
    const m = dt / 60;
    const start = this._buf.length;
    for (const s of this.settlements) {
      for (const k in s.production) {
        const v = (s.stock[k] || 0) + s.production[k] * m;
        s.stock[k] = v >= T.stockCap ? T.stockCap : round3(v);
      }
    }
    this._skirmish(t, m);
    for (const s of this.settlements) this._settle(s, t, m);
    this._drift(m);
    if (!quiet) this._pushSources();
    for (let i = start; i < this._buf.length; i++) {
      const ev = this._buf[i];
      this.log.push(ev);
      if (this.log.length > T.logSize) this.log.shift();
      if (!quiet && this.bus) this.bus.emit('sim', ev);
    }
  }

  // at most one skirmish per step, chosen among the hostile overlapping pairs by one seeded draw
  _skirmish(t, m) {
    const T = SIM_TUNING, ss = this.settlements, f = this.factions;
    const pa = this._pa, pb = this._pb, pd = this._pd, ch = this._chance, n = pa.length;
    let total = 0;
    for (let k = 0; k < n; k++) {
      let p = 0;
      const A = ss[pa[k]], B = ss[pb[k]];
      const fa = f.ownerOf(A.owner), fb = f.ownerOf(B.owner);
      if (fa !== null && fb !== null && fa !== fb && f.isHostile(fa, fb)) {
        const ra = radiusOf(A), rb = radiusOf(B), ov = ra + rb - pd[k];
        if (ov > 0) p = T.skirmishPerMin * m * Math.min(1, ov / Math.min(ra, rb));
      }
      ch[k] = p;
      total += p;
    }
    if (total <= 0) return;
    const cap = Math.min(0.95, T.maxSkirmishPerMin * m);
    const scale = total > cap ? cap / total : 1;
    let r = this._rng.next();
    if (r >= total * scale) return;
    r /= scale;
    let pick = -1;
    for (let k = 0; k < n; k++) {
      if (ch[k] <= 0) continue;
      pick = k;                       // float leftovers land on the last eligible pair
      r -= ch[k];
      if (r < 0) break;
    }
    if (pick >= 0) this._fight(pa[pick], pb[pick], t);
  }

  _fight(ia, ib, t) {
    const T = SIM_TUNING, rng = this._rng, f = this.factions;
    const A = this.settlements[ia], B = this.settlements[ib];
    const fa = f.ownerOf(A.owner), fb = f.ownerOf(B.owner);
    const ga = this._aggression(fa) * (A.strength + 0.05), gb = this._aggression(fb) * (B.strength + 0.05);
    const aAttacks = rng.next() * (ga + gb) < ga;
    const atk = aAttacks ? A : B, def = aAttacks ? B : A;
    const fAtk = aAttacks ? fa : fb, fDef = aAttacks ? fb : fa;
    const sa = atk.strength + T.winFloor, sd = (def.strength + T.winFloor) * T.defenceBonus;
    const won = rng.next() < sa / (sa + sd);
    const loss = rng.range(T.lossMin, T.lossMax);
    const loser = won ? def : atk, winner = won ? atk : def;
    loser.strength = Math.max(0, loser.strength - loss);
    winner.strength = Math.min(winner.capacity, winner.strength + T.winGain);
    loser.prevLoss = loser.lastLoss;
    loser.lastLoss = t;
    atk.lastFight = def.lastFight = t;
    if (won && def.grows) {
      def.capacity = Math.max(def.baseCapacity, def.capacity - T.burnCapacity);
      if (def.strength > def.capacity) def.strength = def.capacity;
    }
    if (won) {
      for (const k in def.stock) {
        const take = Math.floor(def.stock[k] * T.plunder);
        if (take <= 0) continue;
        def.stock[k] = round3(def.stock[k] - take);
        atk.stock[k] = Math.min(T.stockCap, (atk.stock[k] || 0) + take);
      }
    }
    f.adjustRelation(fAtk, fDef, -T.relationHit);
    const short = this._short(fAtk), forces = this._forces(fAtk);
    let text;
    if (won) text = `${short} ${forces.group} struck ${def.name}`;
    else if (this._nests.has(def.id)) text = `The swarm at ${def.name} threw back ${article(short)} ${short} ${forces.raid}`;
    else text = `${def.name} drove off ${article(short)} ${short} ${forces.raid}`;
    this._event(won ? 'skirmish' : 'repelled', def, t, text, fAtk, fDef);
  }

  _settle(s, t, m) {
    const T = SIM_TUNING;
    const nest = this._nests.has(s.id);
    if (s.lastFight !== t && s.strength < s.capacity) {
      const missing = s.capacity > 0 ? 1 - s.strength / s.capacity : 0;
      const rate = (nest ? T.nestRecoverPerMin : T.recoverPerMin) * (1 + T.reinforceBoost * missing);
      s.strength = Math.min(s.capacity, s.strength + rate * m);
    }
    if (s.grows && s.capacity < T.maxCapacity && s.strength >= T.growthHealthy * s.capacity
      && (s.lastLoss === null || t - s.lastLoss >= T.besiegedSec)) {
      s.capacity = Math.min(T.maxCapacity, s.capacity + T.growthPerMin * m);
      if (s.capacity > s.peak) {
        const before = Math.floor(s.peak * 10 + 1e-9);
        s.peak = s.capacity;
        if (Math.floor(s.peak * 10 + 1e-9) > before) {
          this._event('growth', s, t, nest ? `The swarm at ${s.name} is growing` : `${s.name} is growing`, this.effectiveOwner(s), null);
        }
      }
    }
    if (s.strength < T.woundedBelow * s.capacity) s.wounded = true;
    else if (s.wounded && s.strength >= T.recoveredAt * s.capacity) {
      s.wounded = false;
      this._event('recovered', s, t, nest ? `The swarm at ${s.name} has regrown` : `${s.name} has recovered from the raids`, this.effectiveOwner(s), null);
    }
    s.status = statusOf(s, t);
  }

  // relations knocked off their base by skirmishes (or the game) ease back toward it
  _drift(m) {
    const f = this.factions, ids = this._fids, amt = SIM_TUNING.driftPerMin * m;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const rel = f.relation(ids[i], ids[j]), base = f.baseRelation(ids[i], ids[j]);
        if (rel === base) continue;
        const d = base - rel;
        f.setRelation(ids[i], ids[j], Math.abs(d) <= amt ? base : rel + (d > 0 ? amt : -amt));
      }
    }
  }

  _pushSources() {
    if (!this.territory) return;
    for (let i = 0; i < this.settlements.length; i++) {
      const s = this.settlements[i], src = this._sources[i];
      src.radius = radiusOf(s);
      src.strength = s.strength;
    }
    this.territory.setSources(this._extra.length ? this._sources.concat(this._extra) : this._sources);
  }

  _event(kind, s, t, text, a, b) {
    this._buf.push({ t, kind, text, factions: [a ?? null, b ?? null], landmarkId: s.id, x: s.x, z: s.z });
  }

  _short(fid) {
    const d = fid ? this.factions.def(fid) : null;
    return d ? d.short || d.name || fid : 'Unknown';
  }

  _forces(fid) {
    if (fid && this.factions.isPlayer(fid)) return PLAYER_FORCES;
    const d = fid ? this.factions.def(fid) : null;
    return (d && FORCES[d.style]) || DEFAULT_FORCES;
  }

  _aggression(fid) {
    const d = fid ? this.factions.def(fid) : null;
    return (d && AGGRESSION[d.style]) || 1;
  }
}
