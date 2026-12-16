// Unit tests for save/store.js: node --test tests/world/save.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { SaveStore, Autosaver, migrate, validateSave, MIGRATIONS, SaveError } from '../../site/last-light/world/src/save/store.js';
import { EventBus } from '../../site/last-light/world/src/core/events.js';
import { SAVE_KEY, SAVE_VERSION, AUTOSAVE_SEC } from '../../site/last-light/world/src/core/config.js';

function memStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    map: m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
}
// a storage that is full: every write throws (reads and removals still work)
function fullStorage(init = {}) {
  const s = memStorage(init);
  s.setItem = () => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); };
  return s;
}
const quiet = (fn) => {
  const w = console.warn, i = console.info;
  console.warn = () => {}; console.info = () => {};
  try { return fn(); } finally { console.warn = w; console.info = i; }
};
const state = (extra = {}) => ({
  version: '0.1.0', region: 'frontier', seed: 20261216, time: 125.5,
  player: { x: 1, y: 2, z: 3, yaw: 0.5, inv: { ferrite: 10, crystal: 0, salvage: 4, biomass: 0 }, stats: { distance: 12, harvested: 3, discoveries: 1 } },
  factions: { rep: { vanguard: 20 }, relations: {}, allegiance: 'player', player: { name: 'Last Light Colony', short: 'Last Light', colors: {}, founded: false } },
  sim: { time: 120, acc: 5.5, rng: 42, settlements: {}, log: [] },
  entities: { deltas: { ferrite_seam: { amount: 40, t: 100 } }, spawned: [] },
  discovered: ['colony'],
  ...extra,
});

test('new, save, load round trip; save stamps v and savedAt', () => {
  const storage = memStorage();
  let clock = 1000;
  const store = new SaveStore({ storage, now: () => clock });
  assert.equal(store.key, SAVE_KEY);
  assert.deepEqual(store.load(), { state: null, status: 'new' });
  assert.equal(store.hasSave(), false);
  const s = state();
  clock = 5000;
  const r = store.save(s);
  assert.equal(r.ok, true);
  assert.equal(s.v, SAVE_VERSION);
  assert.equal(s.savedAt, 5000);
  const raw = storage.getItem(SAVE_KEY);
  assert.equal(r.bytes, raw.length);
  assert.ok(raw.startsWith(`{"v":${SAVE_VERSION},"savedAt":5000,`), raw.slice(0, 30));
  assert.equal(store.hasSave(), true);
  const loaded = store.load();
  assert.equal(loaded.status, 'loaded');
  assert.deepEqual(loaded.state, JSON.parse(JSON.stringify(s)));
  assert.ok(store.clear());
  assert.equal(store.hasSave(), false);
  assert.equal(store.load().status, 'new');
  assert.equal(store.save(null).ok, false);
});

test('a corrupt save is copied to <key>_corrupt and a new game starts', () => {
  for (const bad of ['{"v":1, "player": {', 'null', '42', '{"v":1}', '{"v":"1","player":{"x":0,"z":0}}', '{"v":1,"player":{"x":"a","z":0}}']) {
    const storage = memStorage({ [SAVE_KEY]: bad });
    const store = new SaveStore({ storage });
    const r = quiet(() => store.load());
    assert.equal(r.status, 'corrupt', bad);
    assert.equal(r.state, null);
    assert.ok(r.error.length > 0);
    assert.equal(storage.getItem(`${SAVE_KEY}_corrupt`), bad, 'kept for recovery');
    assert.equal(storage.getItem(SAVE_KEY), bad, 'nothing is overwritten until the new game saves');
    assert.equal(store.save(state()).ok, true, 'the new game can save');
    assert.equal(storage.getItem(`${SAVE_KEY}_corrupt`), bad);
  }
});

test('a save from a newer version is refused and never overwritten', () => {
  const newer = JSON.stringify({ v: SAVE_VERSION + 1, savedAt: 1, player: { x: 0, z: 0 }, future: true });
  const storage = memStorage({ [SAVE_KEY]: newer });
  const store = new SaveStore({ storage });
  const r = quiet(() => store.load());
  assert.equal(r.status, 'newer');
  assert.equal(r.state, null);
  assert.match(r.error, /newer/);
  const w = quiet(() => store.save(state()));
  assert.equal(w.ok, false);
  assert.match(w.error, /newer/);
  assert.equal(storage.getItem(SAVE_KEY), newer, 'untouched');
  assert.equal(storage.getItem(`${SAVE_KEY}_corrupt`), null);
  // an explicit reset keeps a copy, then the slot is free
  assert.ok(store.clear());
  assert.equal(storage.getItem(`${SAVE_KEY}_newer`), newer);
  assert.equal(store.save(state()).ok, true);

  // another tab running a newer build saved meanwhile: this store never loaded, still refuses
  const s2 = memStorage({ [SAVE_KEY]: newer });
  const other = new SaveStore({ storage: s2 });
  assert.equal(quiet(() => other.save(state())).ok, false);
  assert.equal(s2.getItem(SAVE_KEY), newer);
});

test('quota errors: ok false and the previous save is kept', () => {
  const storage = memStorage();
  const store = new SaveStore({ storage });
  assert.equal(store.save(state({ time: 1 })).ok, true);
  const before = storage.getItem(SAVE_KEY);
  storage.setItem = () => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); };
  const r = store.save(state({ time: 2 }));
  assert.equal(r.ok, false);
  assert.equal(r.quota, true);
  assert.ok(r.bytes > 0);
  assert.match(r.error, /full/);
  assert.equal(storage.getItem(SAVE_KEY), before);
  assert.equal(store.load().state.time, 1);
  // other write failures are reported too, not thrown
  storage.setItem = () => { throw new Error('disk on fire'); };
  const r2 = store.save(state());
  assert.equal(r2.ok, false);
  assert.ok(!r2.quota);
  // an unserializable state is refused without touching the old save
  storage.setItem = memStorage().setItem;
  const cyclic = state();
  cyclic.self = cyclic;
  assert.equal(store.save(cyclic).ok, false);
  assert.equal(storage.getItem(SAVE_KEY), before);
});

test('a corrupt save that cannot be copied away (storage full) is protected', () => {
  const storage = fullStorage({ [SAVE_KEY]: 'garbage' });
  const store = new SaveStore({ storage });
  const r = quiet(() => store.load());
  assert.equal(r.status, 'corrupt');
  assert.match(r.error, /paused/);
  assert.equal(store.locked, 'corrupt');
  assert.equal(store.save(state()).ok, false);
  assert.equal(storage.getItem(SAVE_KEY), 'garbage');
  assert.ok(store.clear(), 'an explicit reset frees the slot');
  assert.equal(store.locked, null);
});

test('migrations run in order from an injected table', () => {
  const migrations = {
    1: (s) => { s.player.inv = { ...s.player.inv, scrap: 0 }; return s; },
    2: (s) => { s.upgraded = 'twice'; },             // in place, returning nothing
  };
  const v1 = JSON.stringify(state({ v: 1, savedAt: 1 }));
  const storage = memStorage({ [SAVE_KEY]: v1 });
  const store = new SaveStore({ storage, version: 3, migrations });
  const r = quiet(() => store.load());
  assert.equal(r.status, 'migrated');
  assert.equal(r.state.v, 3);
  assert.equal(r.state.player.inv.scrap, 0);
  assert.equal(r.state.upgraded, 'twice');
  assert.equal(storage.getItem(`${SAVE_KEY}_v1`), v1, 'the original is kept');
  assert.equal(store.save(r.state).ok, true);
  assert.ok(storage.getItem(SAVE_KEY).startsWith('{"v":3,'));
  assert.equal(quiet(() => store.load()).status, 'loaded');

  // a missing step: the save is kept under _corrupt and a new game starts
  const s2 = memStorage({ [SAVE_KEY]: v1 });
  const r2 = quiet(() => new SaveStore({ storage: s2, version: 3, migrations: { 1: migrations[1] } }).load());
  assert.equal(r2.status, 'corrupt');
  assert.match(r2.error, /no migration from save version 2/);
  assert.equal(s2.getItem(`${SAVE_KEY}_corrupt`), v1);

  // migrate() directly
  const obj = state({ v: 1 });
  const out = migrate(obj, { migrations, version: 3 });
  assert.equal(out.v, 3);
  assert.equal(obj.v, 1, 'the input object is not changed');
  assert.equal(migrate(JSON.stringify(state({ v: 3 })), { migrations, version: 3 }).v, 3);
  assert.throws(() => migrate(state({ v: 4 }), { migrations, version: 3 }), (e) => e instanceof SaveError && e.code === 'newer');
  assert.throws(() => migrate({ player: {} }), (e) => e.code === 'invalid');
  assert.throws(() => migrate('[]'), (e) => e.code === 'invalid');
  assert.deepEqual(MIGRATIONS, {}, 'version 1 needs none yet');
  assert.equal(migrate(state({ v: SAVE_VERSION })).v, SAVE_VERSION);
});

test('validateSave', () => {
  assert.deepEqual(validateSave({ ...state(), v: 1 }), { ok: true, errors: [] });
  assert.deepEqual(validateSave({ v: 1, player: { x: 0, z: 0 } }), { ok: true, errors: [] }, 'everything else is optional');
  const bad = validateSave({ v: 0, time: -1, seed: 'x', player: { x: 0, z: NaN, inv: { ferrite: -1 } }, entities: { deltas: [], spawned: {} }, discovered: [1], sim: [] });
  assert.equal(bad.ok, false);
  for (const re of [/^v /, /time/, /seed/, /player.x and player.z/, /player.inv.ferrite/, /entities.deltas/, /entities.spawned/, /discovered/, /sim must/]) {
    assert.ok(bad.errors.some((e) => re.test(e)), `${re}: ${bad.errors.join(' | ')}`);
  }
  assert.equal(validateSave(null).ok, false);
  assert.equal(validateSave({ v: 1 }).ok, false, 'player is required');
});

// a scheduler the tests drive by hand
function fakeTimers() {
  let now = 0, seq = 0;
  const timers = new Map();
  return {
    setInterval: (fn, ms) => { timers.set(++seq, { fn, at: now + ms, every: ms }); return seq; },
    clearInterval: (id) => { timers.delete(id); },
    setTimeout: (fn, ms) => { timers.set(++seq, { fn, at: now + ms, every: 0 }); return seq; },
    clearTimeout: (id) => { timers.delete(id); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let id = null, t = null;
        for (const [k, v] of timers) if (v.at <= end && (!t || v.at < t.at)) { id = k; t = v; }
        if (!t) break;
        now = t.at;
        if (t.every) t.at += t.every; else timers.delete(id);
        t.fn();
      }
      now = end;
    },
    get now() { return now; },
    get pending() { return timers.size; },
  };
}
function target() {
  const ls = new Map();
  return {
    addEventListener: (type, fn) => { (ls.get(type) || ls.set(type, new Set()).get(type)).add(fn); },
    removeEventListener: (type, fn) => { if (ls.has(type)) ls.get(type).delete(fn); },
    dispatch: (type) => { for (const fn of [...(ls.get(type) || [])]) fn({ type }); },
    count: (type) => (ls.get(type) ? ls.get(type).size : 0),
  };
}
function setup({ storage = memStorage(), win } = {}) {
  const timers = fakeTimers();
  const doc = { ...target(), visibilityState: 'visible' };
  const w = win || { ...target(), document: doc };
  const bus = new EventBus();
  const saves = [];
  bus.on('save', (e) => saves.push(e));
  const store = new SaveStore({ storage, now: () => 1e12 + timers.now });
  let n = 0;
  const auto = new Autosaver({ store, snapshot: () => state({ time: ++n }), win: w, bus, ...timers, now: () => timers.now });
  return { timers, doc, win: w, bus, saves, store, auto, storage };
}

test('autosave: every interval, on hide and pagehide; stop removes everything', () => {
  const { timers, doc, win, saves, auto, storage } = setup();
  assert.equal(auto.interval, AUTOSAVE_SEC);
  auto.start();
  auto.start();                                         // idempotent
  assert.equal(doc.count('visibilitychange'), 1);
  assert.equal(win.count('pagehide'), 1);
  timers.advance(AUTOSAVE_SEC * 1000 - 1);
  assert.equal(saves.length, 0);
  timers.advance(1);
  assert.equal(saves.length, 1);
  assert.deepEqual({ ...saves[0], bytes: saves[0].bytes > 0 }, { ok: true, reason: 'interval', bytes: true, error: undefined });
  assert.equal(auto.lastSave, AUTOSAVE_SEC * 1000);
  timers.advance(AUTOSAVE_SEC * 1000 * 3);
  assert.equal(saves.length, 4);
  doc.dispatch('visibilitychange');                     // still visible: no save
  assert.equal(saves.length, 4);
  doc.visibilityState = 'hidden';
  doc.dispatch('visibilitychange');
  assert.equal(saves.at(-1).reason, 'hidden');
  win.dispatch('pagehide');
  assert.equal(saves.at(-1).reason, 'pagehide');
  assert.equal(saves.length, 6);
  assert.equal(JSON.parse(storage.getItem(SAVE_KEY)).time, 6, 'the latest snapshot is on disk');
  auto.stop();
  assert.equal(auto.running, false);
  assert.equal(doc.count('visibilitychange'), 0);
  assert.equal(win.count('pagehide'), 0);
  assert.equal(timers.pending, 0);
  timers.advance(AUTOSAVE_SEC * 1000 * 5);
  win.dispatch('pagehide');
  assert.equal(saves.length, 6);
});

test('autosave: requests are merged into one save 2 s later; flush cancels a pending one', () => {
  const { timers, saves, auto } = setup();
  auto.request('discover');
  timers.advance(500);
  auto.request('rep');
  auto.request('harvest');
  timers.advance(1499);
  assert.equal(saves.length, 0);
  timers.advance(1);
  assert.equal(saves.length, 1);
  assert.equal(saves[0].reason, 'discover');
  timers.advance(10000);
  assert.equal(saves.length, 1, 'one save for the burst');
  auto.request('allegiance');
  const r = auto.flush('manual');
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'manual');
  timers.advance(5000);
  assert.equal(saves.length, 2, 'the pending request was absorbed by the flush');
  assert.equal(auto.lastResult.reason, 'manual');
});

test('autosave: a document-less win, failures reported, Node default without a window', () => {
  // listeners and visibilityState on the win itself
  const win = { ...target(), visibilityState: 'visible' };
  const a = setup({ win });
  a.auto.start();
  assert.equal(win.count('visibilitychange'), 1);
  win.visibilityState = 'hidden';
  win.dispatch('visibilitychange');
  assert.equal(a.saves.at(-1).reason, 'hidden');
  a.auto.stop();

  // quota: ok false on the bus, lastSave unchanged, one warning for repeated failures
  const b = setup({ storage: fullStorage() });
  let warnings = 0;
  const warn = console.warn;
  console.warn = () => { warnings++; };
  try {
    b.auto.flush('one');
    b.auto.flush('two');
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(b.saves.map((s) => s.ok), [false, false]);
  assert.ok(b.saves.every((s) => /full/.test(s.error)));
  assert.equal(b.auto.lastSave, 0);
  assert.equal(warnings, 1);

  // a throwing snapshot is caught and reported
  const c = setup();
  c.auto.snapshot = () => { throw new Error('boom'); };
  const err = console.error;
  let errors = 0;
  console.error = () => { errors++; };
  try {
    assert.equal(quiet(() => c.auto.flush('x')).ok, false);
  } finally {
    console.error = err;
  }
  assert.equal(errors, 1);
  assert.equal(c.saves.at(-1).ok, false);

  // in Node there is no window: start() just runs the timer
  const timers = fakeTimers();
  const store = new SaveStore({ storage: memStorage() });
  const d = new Autosaver({ store, snapshot: () => state(), ...timers, interval: 5 });
  assert.equal(d.win, null);
  d.start();
  timers.advance(5000);
  assert.ok(d.lastSave > 0);
  d.stop();
  assert.throws(() => new Autosaver({ store }), TypeError);
});

test('a second, different corrupt save gets its own backup; the first copy is never overwritten', () => {
  let clock = 5000;
  const storage = memStorage({ [SAVE_KEY]: 'first garbage' });
  const store = new SaveStore({ storage, now: () => clock });
  const r1 = quiet(() => store.load());
  assert.equal(r1.status, 'corrupt');
  assert.equal(r1.backup, `${SAVE_KEY}_corrupt`);
  // the same text again (a reload before the new game saved) reuses the slot
  assert.equal(quiet(() => store.load()).backup, `${SAVE_KEY}_corrupt`);
  // different broken text later: a fresh key, both kept
  storage.setItem(SAVE_KEY, 'second garbage');
  clock = 9000;
  const r2 = quiet(() => store.load());
  assert.equal(r2.status, 'corrupt');
  assert.equal(r2.backup, `${SAVE_KEY}_corrupt_9000`);
  assert.equal(storage.getItem(`${SAVE_KEY}_corrupt`), 'first garbage');
  assert.equal(storage.getItem(`${SAVE_KEY}_corrupt_9000`), 'second garbage');
});

test('clear() keeps a newer save in place when it cannot be copied away', () => {
  const newer = JSON.stringify({ v: SAVE_VERSION + 1, savedAt: 1, player: { x: 0, z: 0 } });
  const storage = memStorage({ [SAVE_KEY]: newer });
  const store = new SaveStore({ storage });
  assert.equal(quiet(() => store.load()).status, 'newer');
  storage.setItem = () => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); };
  assert.equal(quiet(() => store.clear()), false, 'reports the failure');
  assert.equal(storage.getItem(SAVE_KEY), newer, 'the newer save is not deleted');
  assert.equal(store.locked, 'newer', 'still protected');
});
