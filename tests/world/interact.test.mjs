// InteractionSystem: harvesting, caches, discovery and the settlement and colony dialogs,
// run against the real entity store, faction system and economy rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { InteractionSystem } from '../../site/last-light/world/src/game/interact.js';
import { EntityStore } from '../../site/last-light/world/src/sim/entities.js';
import { FactionSystem } from '../../site/last-light/world/src/sim/factions.js';
import { emptyInventory } from '../../site/last-light/world/src/sim/economy.js';
import { INTERACT, REP } from '../../site/last-light/world/src/core/config.js';

const DATA = new URL('../../site/last-light/world/data/', import.meta.url);
const json = (p) => JSON.parse(readFileSync(new URL(p, DATA), 'utf8'));
const factionsData = json('factions.json');
const resources = json('resources.json').resources;
const regionData = json('regions/frontier.json');

function setup() {
  const region = { ...regionData, landmarkById: new Map(regionData.landmarks.map((l) => [l.id, l])) };
  const entities = new EntityStore({ chunkSize: 64 });
  entities.add({ id: 'dep_a', type: 'deposit', x: 10, z: 0, resource: 'ferrite', name: 'Test Seam', max: 25, regen: 6, persist: {} });
  entities.add({ id: 'cache:fallen_star', type: 'cache', x: 90, z: -215, landmarkId: 'fallen_star', loot: { salvage: 60, crystal: 15 }, persist: { looted: false } });
  const factions = new FactionSystem({ data: factionsData });
  const inv = emptyInventory();
  let now = 0;
  const points = [
    { id: 'fallen_star:cache:0', landmarkId: 'fallen_star', kind: 'cache', x: 80, z: -200, r: 1.5, label: 'Search the wreck' },
    { id: 'fort_bastion:settlement:0', landmarkId: 'fort_bastion', kind: 'settlement', x: -60, z: 270, r: 1.5, label: 'Talk to the quartermaster' },
    { id: 'the_maw:settlement:0', landmarkId: 'the_maw', kind: 'settlement', x: -270, z: -300, r: 1.5, label: 'Approach' },
    { id: 'colony:colony:0', landmarkId: 'colony', kind: 'colony', x: -4, z: 2, r: 1.5, label: 'Colony console' },
  ];
  const sys = new InteractionSystem({
    entities, factions, worldsim: { settlements: [] }, region, resources, inventory: inv,
    points: () => points, clock: () => now,
  });
  return { sys, entities, factions, inv, region, setNow: (t) => { now = t; }, getNow: () => now };
}

const run = (sys, x, z, seconds, dt = 0.1) => {
  const out = [];
  for (let t = 0; t < seconds - 1e-9; t += dt) { const r = sys.update(dt, x, z); if (r) out.push(r); }
  return out;
};

test('harvesting takes the yield each cycle, until the deposit runs dry', () => {
  const { sys, inv, entities } = setup();
  const t = sys.scan(8, 0);
  assert.equal(t.kind, 'deposit');
  assert.equal(t.id, 'dep_a');
  assert.match(sys.prompt().text, /^Harvest Test Seam · 25 Ferrite/);
  assert.equal(sys.press(8, 0).type, 'harvest');
  const events = run(sys, 8, 0, INTERACT.harvestTime * 3 + 0.2);
  const got = events.filter((e) => e.type === 'harvested').map((e) => e.amount);
  assert.deepEqual(got, [10, 10, 5]);
  assert.equal(inv.ferrite, 25);
  assert.equal(sys.action, null, 'stops when empty');
  assert.equal(entities.get('dep_a').persist.amount, 0);
  sys.scan(8, 0);
  assert.equal(sys.target.available, false);
  assert.match(sys.prompt().text, /depleted/);
  assert.equal(sys.press(8, 0).type, 'none');
});

test('a deposit regrows with game time', () => {
  const { sys, setNow } = setup();
  sys.scan(8, 0); sys.press(8, 0);
  run(sys, 8, 0, INTERACT.harvestTime * 3 + 0.2);
  setNow(120); // two game minutes at 6 a minute
  sys.scan(8, 0);
  assert.equal(sys.target.available, true);
  assert.equal(sys.target.amount, 12);
});

test('moving away cancels a harvest; pressing again stops it', () => {
  const { sys, inv } = setup();
  sys.scan(8, 0); sys.press(8, 0);
  const r = sys.update(0.2, 9.5, 0);
  assert.equal(r.type, 'cancelled');
  assert.equal(inv.ferrite, 0);
  sys.scan(8, 0); sys.press(8, 0);
  assert.equal(sys.press(8, 0).type, 'stop');
  assert.equal(sys.action, null);
});

test('a cache is searched once', () => {
  const { sys, inv, entities } = setup();
  const t = sys.scan(80, -201.5);
  assert.equal(t.kind, 'cache');
  assert.equal(sys.press(80, -201.5).type, 'cache');
  const ev = run(sys, 80, -201.5, 2.2);
  assert.equal(ev.at(-1).type, 'looted');
  assert.equal(inv.salvage, 60);
  assert.equal(inv.crystal, 15);
  assert.equal(entities.get('cache:fallen_star').persist.looted, true);
  sys.scan(80, -201.5);
  assert.equal(sys.target.available, false);
  assert.equal(sys.press(80, -201.5).type, 'none');
});

test('discovery: within the radius, once, with standing for diplomatic owners only', () => {
  const { sys, factions } = setup();
  const seen = new Set(['colony']);
  const vg = factions.rep('vanguard');
  assert.deepEqual(sys.discover(-70, 300 - 150, seen).map((l) => l.id), [], 'outside 140 m');
  assert.deepEqual(sys.discover(-70, 300 - 130, seen).map((l) => l.id), ['fort_bastion']);
  assert.equal(factions.rep('vanguard'), vg + REP.discover);
  assert.deepEqual(sys.discover(-70, 300 - 130, seen), [], 'only once');
  const col = factions.rep('collective');
  assert.deepEqual(sys.discover(-300, 320, seen).map((l) => l.id), ['brood_mound']);
  assert.equal(factions.rep('collective'), col, 'the Collective has no diplomacy');
});

test('settlement dialog: gift, trades and join, then defect', () => {
  const { sys, inv, factions } = setup();
  Object.assign(inv, { ferrite: 30, salvage: 25, biomass: 0 });
  let d = sys.dialogFor('fort_bastion');
  const labels = () => d.actions.map((a) => a.label);
  assert.equal(d.title, 'Fort Bastion');
  assert.match(d.subtitle, /Friendly/);
  assert.deepEqual(labels(), ['Offer 20 Ferrite', 'Trade 20 Salvage → 12 Ferrite', 'Trade 15 Biomass → 10 Salvage', 'Join The Last Vanguard']);
  assert.deepEqual(d.actions.map((a) => a.enabled), [true, true, false, true]);
  const rep0 = factions.rep('vanguard');
  assert.equal(d.actions[0].run().refresh, true);
  assert.equal(factions.rep('vanguard'), rep0 + REP.donate);
  assert.equal(inv.ferrite, 10);
  d = sys.dialogFor('fort_bastion');
  d.actions[1].run();
  assert.deepEqual([inv.salvage, inv.ferrite], [5, 22]);
  d = sys.dialogFor('fort_bastion');
  assert.equal(d.actions[0].enabled, true, '22 ferrite pays for a gift');
  d.actions.find((a) => a.label.startsWith('Join')).run();
  assert.equal(factions.allegiance, 'vanguard');
  d = sys.dialogFor('fort_bastion');
  assert.equal(labels().at(-1), 'Defect from Vanguard');
  assert.match(d.body, /flies their banner/);
  d.actions.at(-1).run();
  assert.equal(factions.allegiance, 'player');
});

test('hostile and swarm factions: no trades, a gift for the hostile, nothing for the swarm', () => {
  const { sys, inv } = setup();
  let d = sys.dialogFor('the_maw');
  assert.match(d.subtitle, /Hostile/);
  assert.deepEqual(d.actions.map((a) => [a.label, a.enabled]), [['Offer 20 Salvage', false]]);
  assert.match(d.actions[0].hint, /You need/);
  assert.match(d.body, /will not trade/);
  inv.salvage = 20;
  d = sys.dialogFor('the_maw');
  assert.equal(d.actions[0].enabled, true);
  d = sys.dialogFor('brood_mound');
  assert.deepEqual(d.actions, []);
  assert.match(d.body, /no one here to talk to/);
});

test('colony console: found a faction while independent, declare independence when a member', () => {
  const { sys, factions } = setup();
  sys.scan(-4, 3);
  assert.equal(sys.target.kind, 'colony');
  const r = sys.press(-4, 3);
  assert.equal(r.type, 'dialog');
  assert.ok(r.spec.actions.some((a) => a.label.startsWith('Found')));
  assert.deepEqual(r.spec.actions.find((a) => a.label.startsWith('Found')).run(), { openFactions: true });
  factions.join('vanguard');
  const d = sys.dialogFor('colony');
  const indep = d.actions.find((a) => a.label === 'Declare independence');
  assert.ok(indep);
  indep.run();
  assert.equal(factions.allegiance, 'player');
  assert.ok(d.actions.some((a) => a.label.startsWith('Save')));
});

test('no gift once standing is maxed; joining while sworn elsewhere is flagged as a defection', () => {
  const { sys, factions, inv } = setup();
  inv.ferrite = 200; inv.salvage = 200; inv.biomass = 200; inv.crystal = 200;
  factions.adjustRep('vanguard', 200, 'test');
  let d = sys.dialogFor('fort_bastion');
  const gift = d.actions.find((a) => /^Offer/.test(a.label));
  assert.ok(gift, 'the gift is listed');
  assert.equal(gift.enabled, false);
  assert.match(gift.hint, /could not think more highly/);
  // sworn to the Forsaken, then offered the Vanguard
  factions.adjustRep('forsaken', 60, 'test');
  const j = factions.join('forsaken');
  assert.ok(j.ok, j.reason);
  d = sys.dialogFor('fort_bastion');
  const join = d.actions.find((a) => /^Join/.test(a.label));
  assert.ok(join, 'the Vanguard still recruit a Forsaken member');
  assert.equal(join.danger, true);
  assert.match(join.hint, new RegExp(`-${REP.defectPenalty} standing`));
});
