// Deposits, the player's inventory, trading and donations. Pure: every function takes the state it
// needs and returns a result the caller applies (EntityStore.setPersist, player.inv), so the same
// rules run in the game, in the Node tests and, later, on a server.
import { RESOURCE_IDS, REP } from '../core/config.js';
import { tierOf } from './factions.js';

/** Units in one donation, paid in the faction's `wants` resource. */
export const DONATION_AMOUNT = 20;

const num = (v, d) => (Number.isFinite(v) ? v : d);
// three decimals keep regeneration exact enough without long fractions in saves
const round3 = (v) => Math.round(v * 1000) / 1000;

/**
 * Units left in a deposit entity at game time `now` (seconds). A deposit regenerates `e.regen`
 * units per game minute from `persist.amount` (stamped at `persist.t`) up to `e.max` (falling back
 * to `e.amount`, the spawn record's field). One never harvested (no `persist.amount`) is full.
 * Fractional: floor it for display.
 */
export function depositAmount(e, now) {
  const max = Math.max(0, num(e.max, num(e.amount, 0)));
  const p = e.persist || {};
  if (!Number.isFinite(p.amount)) return max;
  const t = num(p.t, now);
  const dt = now > t ? now - t : 0;           // a clock that went backwards never drains a deposit
  const v = p.amount + Math.max(0, num(e.regen, 0)) * dt / 60;
  return v < 0 ? 0 : v > max ? max : v;
}

/**
 * Takes up to `want` whole units from a deposit at game time `now`. Pure: returns `{ taken,
 * persist }` and the caller applies `persist` ({ amount, t }) with `EntityStore.setPersist`.
 * The unharvested fraction is kept, so regeneration progress is never lost.
 */
export function harvestDeposit(e, now, want) {
  const have = depositAmount(e, now);
  const w = Number.isFinite(want) && want > 0 ? Math.floor(want) : 0;
  const taken = Math.min(w, Math.floor(have));
  return { taken, persist: { amount: round3(have - taken), t: now } };
}

/** A new inventory with every resource at 0: `{ ferrite: 0, crystal: 0, salvage: 0, biomass: 0 }`. */
export function emptyInventory() {
  const inv = {};
  for (const id of RESOURCE_IDS) inv[id] = 0;
  return inv;
}

/** True when `inv` holds at least every positive amount in `cost` (an empty cost is always affordable). */
export function canAfford(inv, cost) {
  if (!cost) return true;
  for (const k of Object.keys(cost)) {
    const need = cost[k];
    if (!(need > 0)) continue;
    if (!(inv && inv[k] >= need)) return false;
  }
  return true;
}

/**
 * Removes `cost` from `inv` **in place** and returns `inv` (so both `inv = spend(inv, c)` and
 * `spend(inv, c)` work). When `inv` cannot afford it nothing changes (check canAfford first).
 */
export function spend(inv, cost) {
  if (!canAfford(inv, cost)) {
    console.warn('[LLW] spend: cannot afford', cost);
    return inv;
  }
  if (cost) for (const k of Object.keys(cost)) if (cost[k] > 0) inv[k] -= cost[k];
  return inv;
}

/**
 * Adds `items` ({ resource: units }) to `inv` **in place** and returns it. Any resource id is
 * kept (a newer data file may add one); negative amounts remove but never go below 0.
 */
export function addItems(inv, items) {
  if (!items) return inv;
  for (const k of Object.keys(items)) {
    const n = items[k];
    if (!Number.isFinite(n) || n === 0) continue;
    const v = num(inv[k], 0) + n;
    inv[k] = v > 0 ? v : 0;
  }
  return inv;
}

function resourceNames(resources) {
  const list = Array.isArray(resources) ? resources : resources && Array.isArray(resources.resources) ? resources.resources : null;
  const names = new Map();
  if (list) {
    for (const r of list) if (r && r.id) names.set(r.id, r.name || r.id);
  } else if (resources && typeof resources === 'object') {
    for (const k of Object.keys(resources)) {
      const r = resources[k];
      names.set(k, typeof r === 'string' ? r : (r && r.name) || k);
    }
  }
  return names;
}

/**
 * "20 Salvage, 5 Crystal": the cost's positive amounts in its key order, named from `resources`
 * (resources.json, its `resources` array, or a map of id to name). Unknown ids are capitalized;
 * an empty cost gives ''.
 */
export function formatCost(cost, resources) {
  if (!cost) return '';
  const names = resourceNames(resources);
  const parts = [];
  for (const k of Object.keys(cost)) {
    const n = cost[k];
    if (!(n > 0)) continue;
    parts.push(`${n} ${names.get(k) || k.charAt(0).toUpperCase() + k.slice(1)}`);
  }
  return parts.join(', ');
}

/**
 * Whether a faction trades with the player at a standing tier: never when hostile. Takes a tier
 * object, a tier id, or a standing number; anything unrecognised is refused.
 */
export function tradeAllowed(tier) {
  const id = typeof tier === 'number' ? tierOf(tier).id : typeof tier === 'string' ? tier : tier && tier.id;
  return id === 'unfriendly' || id === 'neutral' || id === 'friendly' || id === 'allied';
}

/** What one donation to a faction costs (`{ [wants]: 20 }`), or null when it takes none. */
export function donationCost(faction) {
  if (!faction || typeof faction !== 'object' || faction.diplomacy === false || faction.id === 'player') return null;
  if (typeof faction.wants !== 'string' || !faction.wants) return null;
  return { [faction.wants]: DONATION_AMOUNT };
}

/**
 * The donation the player can make to a faction right now: `{ cost, rep, resource, amount }`
 * (20 of the faction's `wants`, worth REP.donate), or null when the faction takes no donations
 * (locked, the player's own, no `wants`) or `inv` cannot pay it. Allowed at any standing: giving
 * is how a hostile faction is won round. `faction` is the definition (FactionSystem.def(id)).
 */
export function donationFor(faction, inv) {
  const cost = donationCost(faction);
  if (!cost || !canAfford(inv, cost)) return null;
  return { cost, rep: REP.donate, resource: faction.wants, amount: DONATION_AMOUNT };
}

/**
 * Applies one of a settlement's fixed trades (`{ give, get }` from frontier.json) to `inv` in
 * place: pays `give`, receives `get`. Returns `{ ok, reason }`; check tradeAllowed first.
 */
export function applyTrade(inv, trade) {
  if (!trade || typeof trade !== 'object') return { ok: false, reason: 'No such trade.' };
  if (!canAfford(inv, trade.give)) return { ok: false, reason: 'You do not have enough to trade.' };
  spend(inv, trade.give);
  addItems(inv, trade.get);
  return { ok: true, reason: '' };
}
