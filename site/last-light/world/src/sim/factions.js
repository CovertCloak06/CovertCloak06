// Factions: the player's standing with each faction, faction-to-faction relations, and the
// player's allegiance (an independent colony, a member of a faction, or a sovereign faction of
// their own). Pure: the parsed factions.json comes in as data and changes are announced on the
// optional EventBus ('rep' and 'allegiance'), so the HUD and the autosaver never poll.
import { REP } from '../core/config.js';

/** The id of the player's own faction (the colony). */
export const PLAYER = 'player';

/**
 * Standing tiers, worst first: `{ id, label, min, max }`. Thresholds are symmetric (-50, -15,
 * 15, 50), so a fractional value (a drifting relation) falls in the same tier as `isHostile` says.
 */
export const TIERS = Object.freeze([
  Object.freeze({ id: 'hostile', label: 'Hostile', min: -100, max: -50 }),
  Object.freeze({ id: 'unfriendly', label: 'Unfriendly', min: -49, max: -15 }),
  Object.freeze({ id: 'neutral', label: 'Neutral', min: -14, max: 14 }),
  Object.freeze({ id: 'friendly', label: 'Friendly', min: 15, max: 49 }),
  Object.freeze({ id: 'allied', label: 'Allied', min: 50, max: 100 }),
]);

/** Tier objects by id ('hostile' ... 'allied'). */
export const TIER_BY_ID = Object.freeze(Object.fromEntries(TIERS.map((t) => [t.id, t])));

const HOSTILE_AT = TIERS[0].max;     // relation <= -50 is hostile
const FRIENDLY_AT = TIERS[3].min;    // standing >= 15 is friendly (joining needs it; allies start here)

/** The tier object (one of `TIERS`) for a standing or relation value; non-numbers count as 0. */
export function tierOf(rep) {
  const r = Number.isFinite(rep) ? rep : 0;
  if (r <= HOSTILE_AT) return TIERS[0];
  if (r <= -FRIENDLY_AT) return TIERS[1];
  if (r < FRIENDLY_AT) return TIERS[2];
  if (r < -HOSTILE_AT) return TIERS[3];
  return TIERS[4];
}

const HEX = /^#[0-9a-f]{6}$/i;
// control, format, private-use, surrogate and unassigned code points, and line separators
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\u2028\u2029]/u;
const NAME_MAX = 32;
const SHORT_MAX = 16;

/**
 * Checks a name for a player-founded faction: trimmed, runs of whitespace collapsed to one space,
 * 1 to 32 printable characters (code points). Returns `{ ok, name, reason }` (`name` normalized).
 */
export function validateFactionName(name) {
  if (typeof name !== 'string') return { ok: false, name: '', reason: 'Give your faction a name.' };
  const n = name.trim().replace(/\s+/g, ' ');
  const len = [...n].length;
  if (len === 0) return { ok: false, name: n, reason: 'Give your faction a name.' };
  if (len > NAME_MAX) return { ok: false, name: n, reason: `Keep the name to ${NAME_MAX} characters or fewer.` };
  if (UNPRINTABLE.test(n)) return { ok: false, name: n, reason: 'The name contains characters that cannot be shown.' };
  return { ok: true, name: n, reason: '' };
}

// HUD label for a founded faction: the whole name when short enough, else its leading words.
function shortName(name) {
  const chars = [...name];
  if (chars.length <= SHORT_MAX) return name;
  let out = '';
  for (const w of name.split(' ')) {
    const next = out ? `${out} ${w}` : w;
    if ([...next].length > SHORT_MAX) break;
    out = next;
  }
  return out || `${chars.slice(0, SHORT_MAX - 1).join('')}\u2026`;
}

// '#rrggbb' moved toward white by t (the glow colour of a custom banner colour)
function lighten(hex, t) {
  const n = parseInt(hex.slice(1), 16);
  const ch = (s) => Math.round(((n >> s) & 255) + (255 - ((n >> s) & 255)) * t);
  return `#${((ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).padStart(6, '0')}`;
}

// rounds half away from zero, so +0.5 and -0.5 propagate alike
const roundSym = (v) => (v < 0 ? -Math.round(-v) : Math.round(v));
const clampRep = (v) => (v < REP.min ? REP.min : v > REP.max ? REP.max : v);
const isObj = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);

/**
 * Reputation, relations and allegiance.
 *
 * Choices left open by the contract:
 * - A locked faction (`diplomacy: false`) never changes: `adjustRep` on it is a complete no-op
 *   (no propagation either) and its relations with other factions are fixed too.
 * - Join and defect effects are applied without propagation: they already encode who is pleased
 *   and who is offended, and propagating them again would double count.
 * - A faction's "allies" (for the defect penalty) are factions whose relation with it is at least
 *   friendly (>= 15). The faction being joined is never penalized as an ally of the one left.
 * - Joining a faction after founding your own is allowed; `leave()` then returns to your faction.
 * - `join` while a member of another faction emits a single `allegiance` event `{ from: old, to:
 *   new, kind: 'join' }` after the defect penalties.
 * - `rep` events carry `{ id, delta, value, tier, reason }` plus `prevTier` and `via` (the faction
 *   whose change propagated here, or null); `delta` is the change actually applied after clamping.
 */
export class FactionSystem {
  /**
   * @param {{ data: object, bus?: import('../core/events.js').EventBus }} opts `data` is the parsed
   *   factions.json (`factions`, `player`, `relations`).
   */
  constructor({ data, bus = null } = {}) {
    if (!data || !Array.isArray(data.factions)) throw new TypeError('[LLW] FactionSystem needs the factions.json data');
    this.bus = bus;
    this._defs = data.factions.map((f) => ({ ...f, colors: { ...(f.colors || {}) } }));
    this._n = this._defs.length;
    this._index = new Map(this._defs.map((d, i) => [d.id, i]));
    this._ids = Object.freeze([...this._defs.map((d) => d.id), PLAYER]);
    this._locked = this._defs.map((d) => d.diplomacy === false);

    this._start = new Float64Array(this._n);
    this._rep = new Float64Array(this._n);
    this._defs.forEach((d, i) => {
      this._start[i] = clampRep(roundSym(Number.isFinite(d.startRep) ? d.startRep : 0));
      this._rep[i] = this._start[i];
    });

    const n = this._n;
    this._base = new Float64Array(n * n);
    for (let i = 0; i < n; i++) this._base[i * n + i] = 100;
    const table = isObj(data.relations) ? data.relations : {};
    for (const a of Object.keys(table)) {
      const row = table[a];
      if (!isObj(row)) continue;
      for (const b of Object.keys(row)) {
        const i = this._index.get(a), j = this._index.get(b), v = row[b];
        if (i === undefined || j === undefined || i === j || !Number.isFinite(v)) {
          console.warn(`[LLW] factions.json: ignoring relation ${a} -> ${b}`);
          continue;
        }
        this._base[i * n + j] = this._base[j * n + i] = clampRep(v);
      }
    }
    this._rel = Float64Array.from(this._base);

    const p = isObj(data.player) ? data.player : {};
    this._playerDefaults = {
      name: typeof p.name === 'string' ? p.name : 'Last Light Colony',
      short: typeof p.short === 'string' ? p.short : 'Last Light',
      colors: { primary: '#b3261e', secondary: '#ffa94d', glow: '#ffb35c', ...(isObj(p.colors) ? p.colors : {}) },
    };
    this._player = {
      ...p,
      id: PLAYER,
      name: this._playerDefaults.name,
      short: this._playerDefaults.short,
      kind: p.kind || 'human',
      colors: { ...this._playerDefaults.colors },
      foundCost: isObj(p.foundCost) ? { ...p.foundCost } : {},
      founded: false,
    };
    this._allegiance = PLAYER;
  }

  /** Faction ids: the data factions in file order, then `'player'`. */
  get ids() { return this._ids; }

  /** The faction definition, or for `'player'` the runtime player faction (name, short, colors, founded, foundCost); null when unknown. */
  def(id) {
    if (id === PLAYER) return this._player;
    const i = this._index.get(id);
    return i === undefined ? null : this._defs[i];
  }

  /** Definitions in display order (the data factions in file order, then the player's faction). */
  list() { return [...this._defs, this._player]; }

  /** True for the player's own faction id. */
  isPlayer(id) { return id === PLAYER; }

  /** True when the faction's reputation and relations are locked (`diplomacy: false`). */
  isLocked(id) {
    const i = this._index.get(id);
    return i !== undefined && this._locked[i];
  }

  /** The player's standing with a faction (-100..100); 100 for `'player'`, 0 for unknown ids. */
  rep(id) {
    const i = this._index.get(id);
    if (i === undefined) return id === PLAYER ? 100 : 0;
    return this._rep[i];
  }

  /** The tier object of the player's standing with a faction. */
  tier(id) { return tierOf(this.rep(id)); }

  /**
   * Standing between two parties, symmetric: 100 for a == b; with `'player'` it is the player's
   * reputation with the other faction (100 for the faction the player belongs to); otherwise the
   * current faction-to-faction relation (0 when unlisted or unknown).
   */
  relation(a, b) {
    if (a === b) return a == null ? 0 : 100;
    if (a === PLAYER) return b === this._allegiance ? 100 : this._index.has(b) ? this.rep(b) : 0;
    if (b === PLAYER) return a === this._allegiance ? 100 : this._index.has(a) ? this.rep(a) : 0;
    const i = this._index.get(a), j = this._index.get(b);
    if (i === undefined || j === undefined) return 0;
    return this._rel[i * this._n + j];
  }

  /** True when the relation between a and b is hostile (<= -50); never for a == b. */
  isHostile(a, b) { return a !== b && this.relation(a, b) <= HOSTILE_AT; }

  /**
   * Changes the player's standing with a faction (clamped to -100..100, whole points) and returns
   * the new value. Locked factions and the player never change. With `propagate` (default), every
   * other diplomatic faction f also changes by `applied * relation(id, f) / 100 * REP.propagate`
   * (applied = the change actually made, so nothing spreads from a faction already at +-100),
   * rounded half away from zero, when that is at least 1. Emits `rep` for each change.
   */
  adjustRep(id, delta, reason = '', { propagate = true } = {}) {
    const i = this._index.get(id);
    if (i === undefined) {
      if (id !== PLAYER) console.warn(`[LLW] adjustRep: unknown faction "${id}"`);
      return this.rep(id);
    }
    if (this._locked[i] || !Number.isFinite(delta) || delta === 0) return this._rep[i];
    const before = this._rep[i];
    this._setRep(i, before + roundSym(delta), reason, null);
    // allies and enemies feel the change that happened, not the one asked for (none at +-100)
    const applied = this._rep[i] - before;
    if (propagate && applied !== 0) {
      const n = this._n;
      for (let j = 0; j < n; j++) {
        if (j === i || this._locked[j]) continue;
        const d = roundSym(applied * this._rel[i * n + j] / 100 * REP.propagate);
        if (d !== 0) this._setRep(j, this._rep[j] + d, reason, id);
      }
    }
    return this._rep[i];
  }

  _setRep(i, value, reason, via) {
    const old = this._rep[i];
    const v = clampRep(value);
    if (v === old) return;
    this._rep[i] = v;
    const id = this._defs[i].id;
    if (this.bus) this.bus.emit('rep', { id, delta: v - old, value: v, tier: tierOf(v), prevTier: tierOf(old), reason, via });
  }

  /**
   * Sets the relation between two factions (symmetric, clamped to -100..100) and returns it.
   * No-op for a == b, unknown ids, `'player'` (use adjustRep) and locked factions.
   */
  setRelation(a, b, v) {
    const i = this._index.get(a), j = this._index.get(b);
    if (i === undefined || j === undefined || i === j || !Number.isFinite(v)) return this.relation(a, b);
    if (this._locked[i] || this._locked[j]) return this.relation(a, b);
    const n = this._n;
    this._rel[i * n + j] = this._rel[j * n + i] = clampRep(v);
    return this._rel[i * n + j];
  }

  /** Changes the relation between two factions by d (same rules as setRelation); returns it. */
  adjustRelation(a, b, d) {
    if (!Number.isFinite(d)) return this.relation(a, b);
    return this.setRelation(a, b, this.relation(a, b) + d);
  }

  /** The starting relation from factions.json (100 for a == b; with `'player'`, the faction's startRep). */
  baseRelation(a, b) {
    if (a === b) return a == null ? 0 : 100;
    if (a === PLAYER || b === PLAYER) {
      const i = this._index.get(a === PLAYER ? b : a);
      return i === undefined ? 0 : this._start[i];
    }
    const i = this._index.get(a), j = this._index.get(b);
    if (i === undefined || j === undefined) return 0;
    return this._base[i * this._n + j];
  }

  /** `'player'` (independent, or sovereign once founded) or the id of the faction the player serves. */
  get allegiance() { return this._allegiance; }

  /** The runtime player faction: `{ name, short, colors, founded }` (plus id, kind, foundCost). */
  get player() { return this._player; }

  /** Whether the player may join a faction: it recruits, the player is at least friendly with it, and not already a member. `{ ok, reason }`. */
  canJoin(id) {
    if (id === PLAYER) return { ok: false, reason: this._allegiance === PLAYER ? 'You already answer to no one.' : 'Leave your faction to stand alone.' };
    const i = this._index.get(id);
    if (i === undefined) return { ok: false, reason: 'No such faction.' };
    const def = this._defs[i];
    if (this._allegiance === id) return { ok: false, reason: `You already serve ${def.name}.` };
    if (!def.recruits || this._locked[i]) return { ok: false, reason: `${def.name} does not take recruits.` };
    if (this._rep[i] < FRIENDLY_AT) {
      return { ok: false, reason: `${def.name} only accepts friends (you are ${tierOf(this._rep[i]).label}).` };
    }
    return { ok: true, reason: '' };
  }

  /**
   * Joins a faction; returns `{ ok, reason, from?, to? }` and never throws on rule failures.
   * Leaving a faction you belong to counts as defecting from it (defect penalties first). Then
   * +REP.joinBonus with it and -REP.enemyJoinPenalty with every faction hostile to it.
   */
  join(id) {
    const check = this.canJoin(id);
    if (!check.ok) return check;
    const from = this._allegiance;
    if (from !== PLAYER) this._defectEffects(from, id);
    this.adjustRep(id, REP.joinBonus, 'join', { propagate: false });
    for (let j = 0; j < this._n; j++) {
      const f = this._defs[j].id;
      if (f !== id && !this._locked[j] && this.isHostile(id, f)) this.adjustRep(f, -REP.enemyJoinPenalty, 'join-enemy', { propagate: false });
    }
    this._allegiance = id;
    if (this.bus) this.bus.emit('allegiance', { from, to: id, kind: 'join' });
    return { ok: true, reason: '', from, to: id };
  }

  /** Defects from the player's faction back to independence; `{ ok, reason, from?, to? }`. */
  leave() {
    const from = this._allegiance;
    if (from === PLAYER) return { ok: false, reason: 'You serve no faction.' };
    this._defectEffects(from, null);
    this._allegiance = PLAYER;
    if (this.bus) this.bus.emit('allegiance', { from, to: PLAYER, kind: 'defect' });
    return { ok: true, reason: '', from, to: PLAYER };
  }

  // -defectPenalty with the faction left, -defectAllyPenalty with its friends (except `except`)
  _defectEffects(from, except) {
    this.adjustRep(from, -REP.defectPenalty, 'defect', { propagate: false });
    const i = this._index.get(from);
    for (let j = 0; j < this._n; j++) {
      const f = this._defs[j].id;
      if (j === i || f === except || this._locked[j]) continue;
      if (this._rel[i * this._n + j] >= FRIENDLY_AT) this.adjustRep(f, -REP.defectAllyPenalty, 'defect-ally', { propagate: false });
    }
  }

  /**
   * Whether the colony can become a sovereign faction: independent and not founded yet. With an
   * inventory it also checks the player's `foundCost` (which the caller pays). `{ ok, reason }`.
   */
  canFound(inv) {
    if (this._player.founded) return { ok: false, reason: `${this._player.name} is already a sovereign faction.` };
    if (this._allegiance !== PLAYER) {
      const def = this.def(this._allegiance);
      return { ok: false, reason: `Leave ${def ? def.name : 'your faction'} first: a sovereign faction answers to no one.` };
    }
    if (inv) {
      const cost = this._player.foundCost || {};
      for (const k of Object.keys(cost)) {
        if (cost[k] > 0 && !((inv[k] || 0) >= cost[k])) return { ok: false, reason: 'Not enough resources to found a faction.' };
      }
    }
    return { ok: true, reason: '' };
  }

  /**
   * Founds the player's own faction under `name` (see validateFactionName; it may not reuse a
   * faction's name) with an optional banner colour '#rrggbb' (its glow is derived). Returns
   * `{ ok, reason, name? }`, never throws on rule failures, and emits `allegiance { from:
   * 'player', to: 'player', kind: 'found' }`. The caller pays `player.foundCost`.
   */
  foundFaction(name, color) {
    const can = this.canFound();
    if (!can.ok) return can;
    const v = validateFactionName(name);
    if (!v.ok) return { ok: false, reason: v.reason };
    const low = v.name.toLowerCase();
    const clash = this._defs.find((d) => String(d.name).toLowerCase() === low || String(d.short).toLowerCase() === low);
    if (clash) return { ok: false, reason: `That name belongs to ${clash.name}.` };
    if (color !== undefined && color !== null && !(typeof color === 'string' && HEX.test(color))) {
      return { ok: false, reason: 'Pick the banner colour as #rrggbb.' };
    }
    this._player.name = v.name;
    this._player.short = shortName(v.name);
    if (color) this._player.colors = { ...this._player.colors, primary: color.toLowerCase(), glow: lighten(color, 0.45) };
    this._player.founded = true;
    if (this.bus) this.bus.emit('allegiance', { from: PLAYER, to: PLAYER, kind: 'found', name: v.name });
    return { ok: true, reason: '', name: v.name };
  }

  /**
   * The faction that holds a landmark owner's territory: `'player'` maps to the allegiance (so a
   * colony of a player who joined the Vanguard is Vanguard ground); unknown or empty owners give null.
   */
  ownerOf(owner) {
    if (owner === null || owner === undefined || owner === '') return null;
    if (owner === PLAYER) return this._allegiance;
    return this._index.has(owner) ? owner : null;
  }

  /**
   * Save data: `{ rep: { id: value }, relations: { a: { b: value } } (only pairs that differ from
   * the base table), allegiance, player: { name, short, colors, founded } }`. Locked factions are
   * not stored (they never change).
   */
  serialize() {
    const n = this._n;
    const rep = {};
    for (let i = 0; i < n; i++) if (!this._locked[i]) rep[this._defs[i].id] = this._rep[i];
    const relations = {};
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const v = this._rel[i * n + j];
        if (v !== this._base[i * n + j]) (relations[this._defs[i].id] ||= {})[this._defs[j].id] = v;
      }
    }
    const p = this._player;
    return { rep, relations, allegiance: this._allegiance, player: { name: p.name, short: p.short, colors: { ...p.colors }, founded: p.founded } };
  }

  /**
   * Restores `serialize()` output (no events are emitted). Tolerant: unknown faction ids and
   * invalid values are skipped, relations reset to the base table before the saved ones are
   * overlaid, locked factions keep their start values, and an unknown allegiance becomes 'player'.
   */
  apply(saved) {
    if (!isObj(saved)) return;
    if (isObj(saved.rep)) {
      for (const id of Object.keys(saved.rep)) {
        const i = this._index.get(id), v = saved.rep[id];
        if (i !== undefined && !this._locked[i] && Number.isFinite(v)) this._rep[i] = clampRep(roundSym(v));
      }
    }
    this._rel.set(this._base);
    if (isObj(saved.relations)) {
      for (const a of Object.keys(saved.relations)) {
        const row = saved.relations[a];
        if (isObj(row)) for (const b of Object.keys(row)) this.setRelation(a, b, row[b]);
      }
    }
    if (saved.allegiance === PLAYER || this._index.has(saved.allegiance)) this._allegiance = saved.allegiance;
    else {
      if (saved.allegiance !== undefined) console.warn(`[LLW] save names an unknown allegiance "${saved.allegiance}"; the colony stands alone`);
      this._allegiance = PLAYER;
    }
    const p = saved.player;
    // the provisional colony keeps the identity in factions.json; only a founded faction's is the player's own
    if (isObj(p) && p.founded === true) {
      this._player.founded = true;
      const v = validateFactionName(p.name);
      if (v.ok) this._player.name = v.name;
      if (typeof p.short === 'string' && validateFactionName(p.short).ok) this._player.short = p.short.trim();
      else if (v.ok) this._player.short = shortName(v.name);
      if (isObj(p.colors)) {
        const c = { ...this._player.colors };
        for (const k of ['primary', 'secondary', 'glow']) if (typeof p.colors[k] === 'string' && HEX.test(p.colors[k])) c[k] = p.colors[k];
        this._player.colors = c;
      }
    }
  }
}
