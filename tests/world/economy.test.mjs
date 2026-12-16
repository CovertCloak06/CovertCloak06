// Unit tests for sim/economy.js: node --test tests/world/economy.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  depositAmount, harvestDeposit, emptyInventory, canAfford, spend, addItems, formatCost,
  tradeAllowed, donationFor, donationCost, applyTrade, DONATION_AMOUNT,
} from '../../site/last-light/world/src/sim/economy.js';
import { EntityStore } from '../../site/last-light/world/src/sim/entities.js';
import { TIERS, FactionSystem } from '../../site/last-light/world/src/sim/factions.js';
import { REP, RESOURCE_IDS } from '../../site/last-light/world/src/core/config.js';

const read = (p) => JSON.parse(fs.readFileSync(new URL(`../../site/last-light/world/data/${p}`, import.meta.url), 'utf8'));
const RESOURCES = read('resources.json');
const FACTIONS = read('factions.json');

const deposit = (persist) => ({ id: 'ferrite_seam', type: 'deposit', resource: 'ferrite', name: 'Ferrite Seam', x: 0, z: 0, max: 300, regen: 8, persist });

test('depositAmount: full when untouched, regenerates per game minute up to max', () => {
  assert.equal(depositAmount(deposit({}), 1000), 300);
  assert.equal(depositAmount({ amount: 120, regen: 3, persist: {} }, 0), 120, 'falls back to the spawn record amount');
  const e = deposit({ amount: 100, t: 60 });
  assert.equal(depositAmount(e, 60), 100);
  assert.equal(depositAmount(e, 120), 108);
  assert.equal(depositAmount(e, 90), 104);
  assert.equal(depositAmount(e, 60 + 60 * 25), 300, 'capped at max');
  assert.equal(depositAmount(e, 0), 100, 'time going backwards never drains it');
  assert.equal(depositAmount(deposit({ amount: 500, t: 0 }), 0), 300, 'a saved amount above a lowered max is capped');
  assert.equal(depositAmount(deposit({ amount: -5, t: 0 }), 0), 0);
});

test('harvestDeposit: whole units, keeps the fraction, pure', () => {
  const e = deposit({ amount: 100, t: 0 });
  const r = harvestDeposit(e, 30, 10);           // 100 + 4 regenerated
  assert.deepEqual(r, { taken: 10, persist: { amount: 94, t: 30 } });
  assert.deepEqual(e.persist, { amount: 100, t: 0 }, 'the entity is not changed');
  const low = deposit({ amount: 6.5, t: 0 });
  assert.deepEqual(harvestDeposit(low, 0, 10), { taken: 6, persist: { amount: 0.5, t: 0 } });
  assert.deepEqual(harvestDeposit(deposit({ amount: 0, t: 0 }), 0, 10), { taken: 0, persist: { amount: 0, t: 0 } });
  assert.equal(harvestDeposit(e, 0, -3).taken, 0);
  assert.equal(harvestDeposit(e, 0, 2.9).taken, 2);
  // through the store, regeneration resumes from the harvest
  const store = new EntityStore();
  store.add(deposit({ amount: 300, t: 0 }));
  let now = 0, total = 0;
  for (let i = 0; i < 40; i++) {
    const h = harvestDeposit(store.get('ferrite_seam'), now, 10);
    store.setPersist('ferrite_seam', h.persist);
    total += h.taken;
    now += 1.4;
  }
  assert.ok(total >= 300 && total <= 308, `harvested ${total}`);
  const left = depositAmount(store.get('ferrite_seam'), now);
  assert.ok(left < 10);
  assert.ok(Math.abs(depositAmount(store.get('ferrite_seam'), now + 60) - (left + 8)) < 1e-9);
  assert.deepEqual(store.serialize().deltas.ferrite_seam, store.get('ferrite_seam').persist);
});

test('inventory helpers', () => {
  const inv = emptyInventory();
  assert.deepEqual(inv, { ferrite: 0, crystal: 0, salvage: 0, biomass: 0 });
  assert.deepEqual(Object.keys(inv), RESOURCE_IDS);
  assert.notEqual(emptyInventory(), emptyInventory());
  assert.equal(addItems(inv, { salvage: 60, crystal: 15 }), inv, 'in place, returns the same object');
  assert.deepEqual(inv, { ferrite: 0, crystal: 15, salvage: 60, biomass: 0 });
  addItems(inv, { relic: 2, ferrite: 'x', biomass: NaN });
  assert.equal(inv.relic, 2);
  assert.equal(inv.ferrite, 0);
  addItems(inv, { relic: -5 });
  assert.equal(inv.relic, 0, 'never below zero');
  assert.ok(canAfford(inv, { salvage: 60, crystal: 15 }));
  assert.ok(!canAfford(inv, { salvage: 61 }));
  assert.ok(!canAfford(inv, { unobtainium: 1 }));
  assert.ok(canAfford(inv, {}));
  assert.ok(canAfford(inv, null));
  assert.ok(canAfford(inv, { salvage: 0, ferrite: -4 }));
  assert.equal(spend(inv, { salvage: 20, crystal: 5 }), inv);
  assert.deepEqual([inv.salvage, inv.crystal], [40, 10]);
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(spend(inv, { salvage: 1000 }), inv);
  } finally {
    console.warn = warn;
  }
  assert.equal(inv.salvage, 40, 'an unaffordable spend changes nothing');
});

test('formatCost names resources in cost order', () => {
  assert.equal(formatCost({ salvage: 20, crystal: 5 }, RESOURCES), '20 Salvage, 5 Crystal');
  assert.equal(formatCost(FACTIONS.player.foundCost, RESOURCES.resources), '60 Salvage, 40 Ferrite');
  assert.equal(formatCost({ ferrite: 3, relic: 1, biomass: 0 }, { ferrite: 'Ferrite' }), '3 Ferrite, 1 Relic');
  assert.equal(formatCost({}, RESOURCES), '');
  assert.equal(formatCost(null, RESOURCES), '');
});

test('trade is refused only when hostile', () => {
  const allowed = Object.fromEntries(TIERS.map((t) => [t.id, tradeAllowed(t)]));
  assert.deepEqual(allowed, { hostile: false, unfriendly: true, neutral: true, friendly: true, allied: true });
  assert.equal(tradeAllowed('hostile'), false);
  assert.equal(tradeAllowed('neutral'), true);
  assert.equal(tradeAllowed(-50), false);
  assert.equal(tradeAllowed(-49), true);
  assert.equal(tradeAllowed(undefined), false);
  const f = new FactionSystem({ data: FACTIONS });
  assert.equal(tradeAllowed(f.tier('vanguard')), true);
  assert.equal(tradeAllowed(f.tier('voidborn')), false);
  // applying a frontier trade
  const inv = { ferrite: 0, crystal: 0, salvage: 25, biomass: 0 };
  const trade = { give: { salvage: 20 }, get: { ferrite: 12 } };
  assert.deepEqual(applyTrade(inv, trade), { ok: true, reason: '' });
  assert.deepEqual(inv, { ferrite: 12, crystal: 0, salvage: 5, biomass: 0 });
  const r = applyTrade(inv, trade);
  assert.equal(r.ok, false);
  assert.deepEqual(inv, { ferrite: 12, crystal: 0, salvage: 5, biomass: 0 });
  assert.equal(applyTrade(inv, null).ok, false);
});

test('donations: 20 of what the faction wants, worth REP.donate, never to locked factions', () => {
  const f = new FactionSystem({ data: FACTIONS });
  const rich = { ferrite: 50, crystal: 50, salvage: 50, biomass: 50 };
  assert.deepEqual(donationFor(f.def('vanguard'), rich), { cost: { ferrite: DONATION_AMOUNT }, rep: REP.donate, resource: 'ferrite', amount: 20 });
  assert.deepEqual(donationFor(f.def('ascendancy'), rich).cost, { crystal: 20 });
  assert.deepEqual(donationFor(f.def('voidborn'), rich).cost, { salvage: 20 }, 'hostile but diplomatic: giving is how standing is won back');
  assert.equal(donationFor(f.def('collective'), rich), null, 'locked');
  assert.equal(donationFor(f.def('player'), rich), null);
  assert.equal(donationFor(f.def('vanguard'), { ferrite: 19 }), null, 'cannot afford');
  assert.equal(donationFor(null, rich), null);
  assert.deepEqual(donationCost(f.def('forsaken')), { salvage: 20 });
  // the full donation flow
  const inv = { ...rich };
  const d = donationFor(f.def('vanguard'), inv);
  spend(inv, d.cost);
  const rep = f.adjustRep('vanguard', d.rep, 'donate');
  assert.equal(inv.ferrite, 30);
  assert.equal(rep, 15 + REP.donate);
});

test('no trade loop makes resources from nothing: every cycle of settlement trades loses value', () => {
  const region = read('regions/frontier.json');
  const rate = new Map();                                 // 'from>to' -> the best rate any settlement offers
  let multi = 0;
  for (const l of region.landmarks) {
    for (const t of (l.settlement && l.settlement.trades) || []) {
      const give = Object.entries(t.give), get = Object.entries(t.get);
      if (give.length !== 1 || get.length !== 1) { multi++; continue; }
      const k = `${give[0][0]}>${get[0][0]}`;
      rate.set(k, Math.max(rate.get(k) || 0, get[0][1] / give[0][1]));
    }
  }
  assert.equal(multi, 0, 'every trade swaps one resource for one other (extend this check before adding mixed trades)');
  assert.ok(rate.size >= 4, 'the Frontier has trades to check');
  let best = 0, path = null;
  const walk = (start, cur, prod, seen) => {
    for (const next of RESOURCE_IDS) {
      const r = rate.get(`${cur}>${next}`);
      if (!r) continue;
      if (next === start) { if (prod * r > best) { best = prod * r; path = [...seen, next]; } continue; }
      if (!seen.includes(next)) walk(start, next, prod * r, [...seen, next]);
    }
  };
  for (const s of RESOURCE_IDS) walk(s, s, 1, [s]);
  assert.ok(best < 1, `the loop ${path && path.join(' -> ')} multiplies what you carry by ${best.toFixed(3)}`);
});
