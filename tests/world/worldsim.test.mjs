// Unit tests for sim/worldsim.js: node --test tests/world/worldsim.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { WorldSim, SIM_TUNING, radiusOf } from '../../site/last-light/world/src/sim/worldsim.js';
import { FactionSystem } from '../../site/last-light/world/src/sim/factions.js';
import { TerritorySystem } from '../../site/last-light/world/src/sim/territory.js';
import { EventBus } from '../../site/last-light/world/src/core/events.js';
import { SIM } from '../../site/last-light/world/src/core/config.js';

const read = (p) => JSON.parse(fs.readFileSync(new URL(`../../site/last-light/world/data/${p}`, import.meta.url), 'utf8'));
const FACTIONS = read('factions.json');
const REGION = read('regions/frontier.json');
const clone = (o) => JSON.parse(JSON.stringify(o));
const SHORTS = new Set(FACTIONS.factions.map((f) => f.short));
const NAMES = new Set(REGION.landmarks.map((l) => l.name));

function world({ seed = 7, region = REGION, factionData = FACTIONS, bus = null } = {}) {
  const factions = new FactionSystem({ data: clone(factionData), bus });
  const territory = new TerritorySystem({ factions, region: clone(region) });
  const sim = new WorldSim({ region: clone(region), factions, territory, bus, seed });
  return { factions, territory, sim };
}
const steps = (sim, n) => { const out = []; for (let i = 0; i < n; i++) out.push(...sim.step()); return out; };

test('settlements come from landmarks with a settlement block', () => {
  const { sim } = world();
  const expected = REGION.landmarks.filter((l) => l.settlement);
  assert.deepEqual(sim.settlements.map((s) => s.id), expected.map((l) => l.id));
  const fort = sim.settlement('fort_bastion');
  for (const k of ['id', 'name', 'kind', 'owner', 'x', 'z', 'baseRadius', 'strength', 'capacity', 'stock', 'production', 'status', 'grows']) assert.ok(k in fort, k);
  assert.deepEqual({ name: fort.name, kind: fort.kind, owner: fort.owner, baseRadius: fort.baseRadius, strength: fort.strength, capacity: fort.capacity, status: fort.status, grows: fort.grows },
    { name: 'Fort Bastion', kind: 'settlement', owner: 'vanguard', baseRadius: 170, strength: 0.9, capacity: 0.9, status: 'stable', grows: false });
  assert.deepEqual(fort.production, { ferrite: 3, salvage: 1 });
  assert.equal(sim.settlement('colony').owner, 'player');
  assert.equal(sim.settlement('brood_mound').grows, true);
  assert.equal(sim.time, 0);
  assert.equal(sim.log.length, 0);
});

test('tick runs a step every SIM.step game seconds, independent of frame rate', () => {
  const a = world({ seed: 11 }).sim, b = world({ seed: 11 }).sim;
  for (let i = 0; i < 4 * 3600; i++) a.tick(0.25);        // one game hour in quarter seconds
  for (let i = 0; i < 720; i++) b.tick(5);                // ... and in 5 s frames
  assert.equal(a.time, 3600);
  assert.equal(b.time, 3600);
  assert.deepEqual(a.serialize(), b.serialize());
  const c = world({ seed: 11 }).sim;
  assert.equal(c.tick(9.5), c.tick(0), 'nothing happened: the same frozen empty array');
  assert.ok(Object.isFrozen(c.tick(0.1)));
  assert.equal(c.time, 9.6);
  c.tick(0.4);
  assert.equal(c.serialize().time, 10, 'one step ran');
  assert.equal(c.tick(-5).length, 0);
  assert.equal(c.tick(NaN).length, 0);
});

test('deterministic for a seed; different seeds tell different stories', () => {
  const a = world({ seed: 20261216 }).sim, b = world({ seed: 20261216 }).sim, c = world({ seed: 99 }).sim;
  const ea = steps(a, 1500), eb = steps(b, 1500), ec = steps(c, 1500);
  assert.deepEqual(ea, eb);
  assert.deepEqual(a.serialize(), b.serialize());
  assert.notDeepEqual(ea.map((e) => e.text + e.t), ec.map((e) => e.text + e.t));
  // the seed defaults to the region's
  const d = new WorldSim({ region: clone(REGION), factions: new FactionSystem({ data: clone(FACTIONS) }) });
  assert.equal(d.seed, REGION.seed);
});

test('a long session: an event every minute or two, readable, well formed, bounded', () => {
  const hours = 6;
  let total = 0;
  const kinds = {};
  for (const seed of [1, 2, 3, 4]) {
    const { sim } = world({ seed });
    const evs = steps(sim, hours * 360);
    total += evs.length;
    for (const e of evs) {
      kinds[e.kind] = (kinds[e.kind] || 0) + 1;
      assert.ok(['skirmish', 'repelled', 'growth', 'recovered'].includes(e.kind));
      assert.ok(Number.isFinite(e.t) && e.t > 0 && e.t <= sim.time);
      assert.ok(sim.settlement(e.landmarkId), e.landmarkId);
      assert.equal(e.x, sim.settlement(e.landmarkId).x);
      assert.equal(e.factions.length, 2);
      assert.ok(e.text.length > 10 && !/undefined|null|NaN/.test(e.text), e.text);
      assert.ok([...NAMES].some((n) => e.text.includes(n)), `names a settlement: ${e.text}`);
      if (e.kind === 'skirmish' || e.kind === 'repelled') {
        assert.ok([...SHORTS].some((n) => e.text.includes(n)), `names a faction: ${e.text}`);
        assert.ok(e.factions[0] && e.factions[1] && e.factions[0] !== e.factions[1]);
      }
    }
    for (const s of sim.settlements) {
      assert.ok(s.strength >= 0 && s.strength <= s.capacity + 1e-12, `${s.id} strength ${s.strength}/${s.capacity}`);
      assert.ok(s.capacity <= SIM_TUNING.maxCapacity && s.capacity >= s.baseCapacity);
      for (const k of Object.keys(s.stock)) assert.ok(s.stock[k] >= 0 && s.stock[k] <= 999, `${s.id} ${k} ${s.stock[k]}`);
      assert.ok(['stable', 'thriving', 'raided', 'besieged'].includes(s.status));
    }
    assert.ok(sim.log.length <= 30);
    assert.deepEqual(sim.log, evs.slice(-30));
  }
  const perMin = total / 4 / (hours * 60);
  assert.ok(perMin >= 0.4 && perMin <= 1.2, `${perMin.toFixed(2)} events per game minute`);
  for (const k of ['skirmish', 'repelled', 'growth', 'recovered']) assert.ok(kinds[k] > 0, `some ${k} events`);
});

test('stock fills from production and is capped at 999', () => {
  const { sim } = world();
  const scrap = sim.settlement('scrapjaw');
  const s0 = scrap.stock.salvage;
  assert.equal(s0, 4 * SIM_TUNING.startStockMin);
  sim.step();
  assert.ok(Math.abs(scrap.stock.salvage - (s0 + 4 * SIM.step / 60)) < 1e-3, 'stock keeps three decimals');
  steps(sim, 360 * 6);
  assert.equal(sim.settlement('meridian_spire').stock.crystal, 999, 'capped (the Spire never fights, so nothing is plundered)');
  assert.ok(sim.settlements.every((x) => Object.values(x.stock).every((v) => v >= 0 && v <= 999)));
  assert.ok(sim.settlement('colony').stock.salvage > 0, 'the colony produces');
});

test('swarm nests grow toward 1.4 and say so; the colony never fights', () => {
  const { sim } = world({ seed: 5 });
  const nests = sim.settlements.filter((s) => s.grows);
  assert.equal(nests.length, 3);
  const evs = steps(sim, 360 * 3);
  const hollow = sim.settlement('spawning_hollow');   // out of reach of the Vanguard
  assert.ok(hollow.capacity > hollow.baseCapacity + 0.4, `capacity ${hollow.capacity}`);
  const growth = evs.filter((e) => e.kind === 'growth');
  assert.ok(growth.some((e) => e.text === 'The swarm at Spawning Hollow is growing'));
  assert.ok(growth.every((e) => e.factions[0] === 'collective' && e.factions[1] === null));
  // each tenth is announced once, even when a nest is knocked back and regrows
  for (const id of nests.map((n) => n.id)) {
    const texts = growth.filter((e) => e.landmarkId === id);
    assert.ok(texts.length <= Math.ceil((SIM_TUNING.maxCapacity - sim.settlement(id).baseCapacity) * 10) + 1);
  }
  assert.ok(evs.every((e) => e.landmarkId !== 'colony' && !e.factions.includes('player')));
  assert.equal(sim.settlement('colony').strength, 1);
  steps(sim, 360 * 6);
  assert.ok(nests.every((n) => n.capacity <= SIM_TUNING.maxCapacity));
});

test('event text: faction short names and settlement names', () => {
  // move the Maw next to Scrapjaw and make the Voidborn hostile to the Forsaken
  const region = clone(REGION);
  const maw = region.landmarks.find((l) => l.id === 'the_maw');
  maw.x = -340; maw.z = -200;
  const data = clone(FACTIONS);
  data.relations.forsaken.voidborn = -80;
  const { sim } = world({ seed: 3, region, factionData: data });
  const texts = new Set(steps(sim, 360 * 2).map((e) => e.text));
  assert.ok(texts.has('Voidborn raiders struck Scrapjaw') || texts.has('Scrapjaw drove off a Voidborn raid'), [...texts].join(' | '));
  const all = [...texts].join(' | ');
  assert.match(all, /Voidborn raiders struck Scrapjaw|Forsaken raiders struck The Maw/);
  assert.match(all, /(Scrapjaw|The Maw) drove off a (Voidborn|Forsaken) raid/);
  assert.ok([...texts].every((t) => !/ a [AEIOU]/.test(t)), 'a/an agrees');
});

test('skirmishes need mutual hostility and overlapping radii; losses within 0.05..0.12', () => {
  const region = clone(REGION);
  const maw = region.landmarks.find((l) => l.id === 'the_maw');
  maw.x = -340; maw.z = -200;                           // overlaps Scrapjaw
  const peaceful = world({ seed: 3, region }).sim;      // Voidborn-Forsaken is -20: no fights there
  assert.ok(steps(peaceful, 720).every((e) => !e.factions.includes('voidborn')));

  const data = clone(FACTIONS);
  data.relations.forsaken.voidborn = -80;
  const { sim, factions } = world({ seed: 4, region, factionData: data });
  const scrap = sim.settlement('scrapjaw'), mawS = sim.settlement('the_maw');
  let fights = 0;
  for (let i = 0; i < 720; i++) {
    const before = { s: scrap.strength, m: mawS.strength };
    for (const e of sim.step()) {
      if (!e.factions.includes('voidborn') || (e.kind !== 'skirmish' && e.kind !== 'repelled')) continue;
      fights++;
      const loser = (e.kind === 'skirmish') === (e.landmarkId === 'scrapjaw') ? 's' : 'm';
      const after = loser === 's' ? scrap.strength : mawS.strength;
      const lost = before[loser] - after;
      // the loser does not recover in the step it fought
      assert.ok(lost >= Math.min(before[loser], SIM_TUNING.lossMin) - 1e-9 && lost <= SIM_TUNING.lossMax + 1e-9, `lost ${lost}`);
    }
  }
  assert.ok(fights > 5, `${fights} Voidborn-Forsaken fights`);
  assert.ok(factions.relation('voidborn', 'forsaken') <= -80, 'fighting keeps them at odds');
});

test('relations knocked off their base drift back', () => {
  const { sim, factions } = world();
  factions.setRelation('forsaken', 'ascendancy', -60);
  steps(sim, 6);                                          // one game minute
  assert.ok(Math.abs(factions.relation('forsaken', 'ascendancy') - (-60 + SIM_TUNING.driftPerMin)) < 1e-9);
  steps(sim, 6 * 200);
  assert.equal(factions.relation('forsaken', 'ascendancy'), -30);
});

test('territory sources follow strength, and the colony follows the allegiance', () => {
  const { sim, territory, factions } = world({ seed: 9 });
  const src = () => territory.sources().find((s) => s.id === 'fort_bastion');
  const fort = sim.settlement('fort_bastion');
  fort.strength = 0.3;
  const v = territory.version;
  sim.step();
  assert.ok(territory.version > v);
  assert.ok(Math.abs(src().radius - radiusOf(fort)) < 1e-9);
  assert.ok(Math.abs(src().radius - 170 * (0.6 + 0.4 * fort.strength)) < 1e-9);
  assert.equal(src().strength, fort.strength);
  factions.join('vanguard');
  sim.refreshSources();
  assert.equal(territory.controlAt(0, 0).owner, 'vanguard');
  assert.equal(sim.effectiveOwner(sim.settlement('colony')), 'vanguard');
  assert.equal(sim.settlement('colony').owner, 'player', 'settlements keep the raw owner');
});

test('statuses: raided after a loss, besieged when weak, thriving in long peace', () => {
  const { sim } = world();
  const spire = sim.settlement('meridian_spire');
  steps(sim, 6 * 16);
  assert.equal(spire.status, 'thriving', 'no fights for 15 minutes at full strength');
  spire.strength = spire.capacity * 0.4;
  sim.step();
  assert.equal(spire.status, 'besieged');
  assert.equal(spire.wounded, true);
  let recovered = null;
  for (let i = 0; i < 6 * 60 && !recovered; i++) recovered = sim.step().find((e) => e.kind === 'recovered' && e.landmarkId === 'meridian_spire');
  assert.ok(recovered, 'a recovered event once it climbs back');
  assert.equal(recovered.text, 'Meridian Spire has recovered from the raids');
  assert.deepEqual(recovered.factions, ['ascendancy', null]);

  // the loser of a fight is raided (or besieged) right after it
  const w = world({ seed: 12 }).sim;
  let checked = 0;
  for (let i = 0; i < 6 * 120 && checked < 10; i++) {
    for (const e of w.step()) {
      if (e.kind !== 'skirmish' && e.kind !== 'repelled') continue;
      const def = w.settlement(e.landmarkId);
      const loser = e.kind === 'skirmish' ? def : w.settlements.find((x) => x.id !== def.id && x.lastFight === e.t);
      assert.ok(loser.status === 'raided' || loser.status === 'besieged', `${loser.id} is ${loser.status}`);
      assert.equal(loser.lastLoss, e.t);
      checked++;
    }
  }
  assert.ok(checked >= 10);
  for (let i = 0; i < 6 * 4; i++) w.step();
  assert.ok(w.settlements.filter((x) => x.lastLoss !== null && w.time - x.lastLoss > 300).every((x) => x.status !== 'raided'), 'raided wears off');
});

test('catchUp: capped, coarse, fast, quiet on the bus', () => {
  const bus = new EventBus();
  let emitted = 0;
  bus.on('sim', () => emitted++);
  const { sim } = world({ bus });
  const t0 = performance.now();
  const evs = sim.catchUp(6 * 3600);
  const ms = performance.now() - t0;
  assert.ok(ms < 100, `${ms.toFixed(1)} ms for 6 game hours`);
  assert.equal(sim.time, 6 * 3600);
  assert.ok(evs.length > 20, `${evs.length} events`);
  assert.equal(emitted, 0);
  assert.deepEqual(sim.log, evs.slice(-30));
  const capped = world().sim;
  capped.catchUp(48 * 3600);
  assert.equal(capped.time, SIM.catchUpMax);
  const odd = world().sim;
  odd.catchUp(125);                                       // 2 coarse steps of 60 s, then 5 s left over
  assert.equal(odd.time, 125);
  assert.deepEqual(odd.catchUp(-5), []);
  // normal ticks do emit
  sim.tick(SIM.step * 300);
  assert.ok(emitted > 0);
});

test('serialize / apply round trip continues exactly; apply is tolerant and clamps', () => {
  const a = world({ seed: 31 });
  steps(a.sim, 700);
  a.sim.tick(3.5);
  const saved = JSON.parse(JSON.stringify({ sim: a.sim.serialize(), factions: a.factions.serialize() }));
  const b = world({ seed: 1 });                          // a different seed: the saved Rng state wins
  b.factions.apply(saved.factions);
  b.sim.apply(saved.sim);
  assert.equal(b.sim.time, a.sim.time);
  assert.deepEqual(b.sim.serialize(), a.sim.serialize());
  assert.deepEqual(b.sim.log, a.sim.log);
  for (let i = 0; i < 4000; i++) { a.sim.tick(0.5); b.sim.tick(0.5); }
  assert.deepEqual(b.sim.serialize(), a.sim.serialize());
  assert.deepEqual(b.territory.sampleGrid(16), a.territory.sampleGrid(16));

  const c = world();
  c.sim.apply({
    time: 500, acc: 99, rng: 12345,
    settlements: {
      fort_bastion: { strength: 7, capacity: 3, stock: { ferrite: 5000, salvage: -3, relic: 2 }, status: 'odd', lastLoss: 9999 },
      brood_mound: { strength: 1.3, capacity: 9 },
      nowhere: { strength: 1 },
    },
    log: [{ t: 1, kind: 'skirmish', text: 'x', factions: ['a', 'b'], landmarkId: 'scrapjaw', x: 0, z: 0 }, { kind: 'bogus' }, null],
  });
  const fort = c.sim.settlement('fort_bastion');
  assert.equal(fort.capacity, 0.9, 'only nests keep a saved capacity');
  assert.equal(fort.strength, 0.9);
  assert.deepEqual(fort.stock, { ferrite: 999, salvage: 0, relic: 2 });
  assert.ok(['stable', 'thriving', 'raided', 'besieged'].includes(fort.status));
  assert.equal(fort.lastLoss, 500, 'not in the future');
  assert.equal(c.sim.settlement('brood_mound').capacity, 1.4);
  assert.equal(c.sim.time, 500);
  assert.equal(c.sim.log.length, 1);
  c.sim.apply(null);
  c.sim.apply('junk');
  assert.equal(c.sim.time, 500);
});

test('catchUp folds in time already waiting for a step; nothing is lost and acc stays below a step', () => {
  const { sim } = world();
  sim.tick(SIM.step * 0.7);                               // 7 s waiting for the next step
  assert.ok(Math.abs(sim.time - SIM.step * 0.7) < 1e-9);
  sim.catchUp(SIM.step * 0.5);                            // 5 s offline: together one full step and 2 s over
  assert.ok(Math.abs(sim.time - SIM.step * 1.2) < 1e-9, `time ${sim.time}`);
  const saved = sim.serialize();
  assert.ok(saved.acc >= 0 && saved.acc < SIM.step, `acc ${saved.acc}`);
  const again = world().sim;
  again.apply(JSON.parse(JSON.stringify(saved)));
  assert.ok(Math.abs(again.time - sim.time) < 1e-9, 'a save taken right after catch-up restores the same time');
});

test('extra territory sources (claim beacons) are kept alongside the settlements through steps', () => {
  const { sim, territory } = world();
  const spot = { x: 0, z: -360 };                         // unclaimed ground in the north
  const before = territory.controlAt(spot.x, spot.z).owner;
  assert.equal(before, null, 'the test spot starts unclaimed');
  sim.setExtraSources([{ id: 'bld:1', owner: 'player', x: spot.x, z: spot.z, radius: 75, strength: 0.8 }, { id: 'junk', x: NaN, z: 0 }]);
  assert.equal(territory.controlAt(spot.x, spot.z).owner, 'player', `was ${before}`);
  steps(sim, 5);
  assert.equal(territory.controlAt(spot.x, spot.z).owner, 'player', 'still there after steps rebuild the sources');
  sim.catchUp(600);
  assert.equal(territory.controlAt(spot.x, spot.z).owner, 'player', 'and after a catch-up');
  sim.setExtraSources([]);
  assert.equal(territory.controlAt(spot.x, spot.z).owner, before, 'removed again');
});
