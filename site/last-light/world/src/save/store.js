// Saves: one versioned JSON document in a storage adapter (localStorage in the browser, an
// in-memory fake in the tests, a server later). Pure: the storage, the clock, the window and the
// timers are all injected. The rule above everything else: never lose an existing save.
import { SAVE_KEY, SAVE_VERSION, AUTOSAVE_SEC, VERSION } from '../core/config.js';

/**
 * Save migrations: `{ [fromVersion]: (state) => state }`, each turning a version-N save into
 * version N + 1 (it may change `state` in place and return it). Add one whenever SAVE_VERSION
 * goes up; `migrate` stamps the new `v` after each step. Version 1 is the first format, so there
 * are none yet.
 */
export const MIGRATIONS = {};

/** Error thrown by `migrate`: `code` is 'invalid' (not a save), 'newer' (from a later build) or 'missing' (no migration). */
export class SaveError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SaveError';
    this.code = code;
  }
}

const isObj = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
const msg = (err) => (err && err.message) || String(err);
const isQuota = (err) => !!err && (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED' || err.code === 22 || err.code === 1014);

/**
 * Brings a save (parsed object or JSON text) up to `version` by applying the migrations in order,
 * and returns it (an object you parsed is copied first, never changed). Throws SaveError: a save
 * from a newer version is refused ('newer'), a missing step is 'missing', a non-save 'invalid'.
 * @param {object|string} raw
 * @param {{ migrations?: object, version?: number }} [opts] injectable for tests
 */
export function migrate(raw, { migrations = MIGRATIONS, version = SAVE_VERSION } = {}) {
  let state = typeof raw === 'string' ? JSON.parse(raw) : isObj(raw) ? JSON.parse(JSON.stringify(raw)) : raw;
  if (!isObj(state)) throw new SaveError('invalid', 'the save is not an object');
  let v = state.v;
  if (!Number.isInteger(v) || v < 1) throw new SaveError('invalid', `the save has no valid version (v = ${JSON.stringify(v)})`);
  if (v > version) throw new SaveError('newer', `save version ${v} is newer than this build's ${version}`);
  while (v < version) {
    const step = migrations[v];
    if (typeof step !== 'function') throw new SaveError('missing', `no migration from save version ${v}`);
    const next = step(state);
    if (isObj(next)) state = next;
    v += 1;
    state.v = v;
  }
  return state;
}

/**
 * Checks a save's shape (ARCHITECTURE.md section 8) after migration: `{ ok, errors: string[] }`.
 * Required: `v` (positive integer) and `player` with finite `x` and `z`. Every other part is
 * optional (the systems start fresh without it) but must have the right type when present.
 */
export function validateSave(state) {
  if (!isObj(state)) return { ok: false, errors: ['the save is not an object'] };
  const errors = [];
  const fin = Number.isFinite;
  const optional = (key, ok, what) => { if (state[key] !== undefined && !ok(state[key])) errors.push(`${key} must be ${what}`); };
  if (!Number.isInteger(state.v) || state.v < 1) errors.push('v must be a positive integer');
  optional('savedAt', fin, 'a number');
  optional('version', (x) => typeof x === 'string', 'a string');
  optional('region', (x) => typeof x === 'string', 'a string');
  optional('seed', fin, 'a number');
  optional('time', (x) => fin(x) && x >= 0, 'a number >= 0');
  const p = state.player;
  if (!isObj(p)) errors.push('player is missing');
  else {
    if (!fin(p.x) || !fin(p.z)) errors.push('player.x and player.z must be numbers');
    for (const k of ['y', 'yaw']) if (p[k] !== undefined && !fin(p[k])) errors.push(`player.${k} must be a number`);
    if (p.inv !== undefined) {
      if (!isObj(p.inv)) errors.push('player.inv must be an object');
      else for (const k of Object.keys(p.inv)) if (!fin(p.inv[k]) || p.inv[k] < 0) errors.push(`player.inv.${k} must be a number >= 0`);
    }
    if (p.stats !== undefined && !isObj(p.stats)) errors.push('player.stats must be an object');
  }
  for (const k of ['factions', 'sim', 'entities']) optional(k, isObj, 'an object');
  if (isObj(state.entities)) {
    if (state.entities.deltas !== undefined && !isObj(state.entities.deltas)) errors.push('entities.deltas must be an object');
    if (state.entities.spawned !== undefined && !Array.isArray(state.entities.spawned)) errors.push('entities.spawned must be an array');
  }
  optional('discovered', (x) => Array.isArray(x) && x.every((id) => typeof id === 'string'), 'an array of ids');
  return { ok: errors.length === 0, errors };
}

/**
 * Reads and writes the save under one key.
 *
 * Load statuses: 'new' (nothing saved), 'loaded', 'migrated' (from an older version; the original
 * text is also kept under `<key>_v<old>`), 'corrupt' (unreadable, not a save, a failed migration
 * or an invalid shape: the text is copied to `<key>_corrupt` and a new game starts) and, beyond
 * the contract, **'newer'**: the save comes from a later build. It is refused (state null) and
 * **never overwritten**: `save()` returns `{ ok: false }` until `clear()` (an explicit reset,
 * which first copies it to `<key>_newer`). The same protection applies when a corrupt save could
 * not be copied away (storage full). Before every write the store also peeks at the stored `v`,
 * so another tab running a newer build is not overwritten either.
 */
export class SaveStore {
  /**
   * @param {{ storage: { getItem, setItem, removeItem }, key?: string, now?: () => number,
   *   version?: number, migrations?: object }} opts `version` and `migrations` are injectable for tests.
   */
  constructor({ storage, key = SAVE_KEY, now = Date.now, version = SAVE_VERSION, migrations = MIGRATIONS } = {}) {
    this.storage = storage || null;
    this.key = key;
    this.now = now;
    this.version = version;
    this.migrations = migrations;
    /** null, or why writing is refused ('newer' | 'corrupt'). */
    this.locked = null;
  }

  /** Key the text of an unreadable save is copied to. */
  get corruptKey() { return `${this.key}_corrupt`; }

  /** Loads the save: `{ state | null, status: 'new' | 'loaded' | 'migrated' | 'corrupt' | 'newer', error? }`. */
  load() {
    let raw;
    try {
      raw = this.storage ? this.storage.getItem(this.key) : null;
    } catch (err) {
      console.warn(`[LLW] storage is unavailable (${msg(err)}); starting a new game`);
      return { state: null, status: 'new', error: `storage unavailable: ${msg(err)}` };
    }
    if (raw === null || raw === undefined) {
      this.locked = null;
      return { state: null, status: 'new' };
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return this._corrupt(raw, `the save is unreadable (${msg(err)})`);
    }
    const v = isObj(parsed) ? parsed.v : undefined;
    if (Number.isInteger(v) && v > this.version) {
      this.locked = 'newer';
      const error = `the save is from a newer version of Last Light (save format ${v}, this build reads up to ${this.version}); it is kept and will not be overwritten`;
      console.warn(`[LLW] ${error}`);
      return { state: null, status: 'newer', error };
    }
    let state;
    try {
      state = migrate(parsed, { migrations: this.migrations, version: this.version });
    } catch (err) {
      return this._corrupt(raw, `the save could not be read (${msg(err)})`);
    }
    const check = validateSave(state);
    if (!check.ok) return this._corrupt(raw, `the save is damaged (${check.errors.join('; ')})`);
    this.locked = null;
    if (v === this.version) return { state, status: 'loaded' };
    try {
      this.storage.setItem(`${this.key}_v${v}`, raw);   // a migration bug must not cost the old save
    } catch (err) {
      console.warn(`[LLW] could not keep a copy of the version ${v} save: ${msg(err)}`);
    }
    console.info(`[LLW] save migrated from version ${v} to ${this.version}`);
    return { state, status: 'migrated' };
  }

  _corrupt(raw, error) {
    try {
      // never overwrite an earlier, different copy: a bug that rejects every save would otherwise
      // replace the real one with the new game's on the next load
      let key = this.corruptKey;
      const prev = this.storage.getItem(key);
      if (prev !== null && prev !== undefined && prev !== raw) key = `${this.corruptKey}_${this.now()}`;
      this.storage.setItem(key, raw);
      this.locked = null;
      console.warn(`[LLW] ${error}; it was copied to ${key} and a new game starts`);
      return { state: null, status: 'corrupt', error, backup: key };
    } catch (err) {
      this.locked = 'corrupt';
      const e = `${error}; it could not be copied to ${this.corruptKey} (${msg(err)}), so saving is paused to keep it`;
      console.warn(`[LLW] ${e}`);
      return { state: null, status: 'corrupt', error: e };
    }
  }

  /**
   * Writes `state` (stamps `v`, `savedAt` and, when missing, `version` on it): `{ ok, bytes,
   * error?, quota? }`, bytes = characters written. A quota error (or any failed write) returns
   * ok false and leaves the previous save in place.
   */
  save(state) {
    if (this.locked) return { ok: false, bytes: 0, error: this._lockedReason() };
    if (!isObj(state)) return { ok: false, bytes: 0, error: 'nothing to save' };
    if (!this.storage) return { ok: false, bytes: 0, error: 'no storage' };
    const stored = this._peekVersion();
    if (stored > this.version) {
      this.locked = 'newer';
      console.warn(`[LLW] a newer build saved under ${this.key}; not overwriting it`);
      return { ok: false, bytes: 0, error: this._lockedReason() };
    }
    state.v = this.version;
    state.savedAt = this.now();
    if (typeof state.version !== 'string') state.version = VERSION;
    let json;
    try {
      const { v, savedAt, ...rest } = state;
      json = JSON.stringify({ v, savedAt, ...rest });   // `v` first, so _peekVersion finds it cheaply
    } catch (err) {
      return { ok: false, bytes: 0, error: `the game state could not be written as JSON (${msg(err)})` };
    }
    try {
      this.storage.setItem(this.key, json);
    } catch (err) {
      const quota = isQuota(err);
      return { ok: false, bytes: json.length, quota, error: quota ? 'storage is full (quota exceeded); the previous save is kept' : `the save could not be written (${msg(err)}); the previous save is kept` };
    }
    return { ok: true, bytes: json.length };
  }

  /** Deletes the save (an explicit reset) and lifts any write protection; a 'newer' save is first copied to `<key>_newer`. Returns whether it worked. */
  clear() {
    if (!this.storage) return false;
    try {
      if (this.locked === 'newer') {
        const raw = this.storage.getItem(this.key);
        if (raw !== null && raw !== undefined) {
          // keep the newer build's save, or keep it where it is: never delete it without a copy
          try { this.storage.setItem(`${this.key}_newer`, raw); } catch (err) {
            console.warn(`[LLW] could not keep the newer save, so it stays where it is: ${msg(err)}`);
            return false;
          }
        }
      }
      this.storage.removeItem(this.key);
    } catch (err) {
      console.warn(`[LLW] could not clear the save: ${msg(err)}`);
      return false;
    }
    this.locked = null;
    return true;
  }

  /** True when something is stored under the key (readable or not). */
  hasSave() {
    try {
      const raw = this.storage ? this.storage.getItem(this.key) : null;
      return raw !== null && raw !== undefined;
    } catch {
      return false;
    }
  }

  _lockedReason() {
    return this.locked === 'newer'
      ? 'a save from a newer version of Last Light is stored; it is not overwritten (reset to start over)'
      : 'an unreadable save could not be backed up; it is not overwritten (reset to start over)';
  }

  // the stored save's `v` without parsing it (our saves start with {"v":N); 0 when unknown
  _peekVersion() {
    let raw;
    try { raw = this.storage.getItem(this.key); } catch { return 0; }
    if (typeof raw !== 'string') return 0;
    const m = /^\s*\{\s*"v"\s*:\s*(\d+)/.exec(raw.slice(0, 40));
    return m ? Number(m[1]) : 0;
  }
}

/**
 * Saves on a timer, when the page is hidden or unloaded, and soon after important events.
 *
 * - `win` is anything with `addEventListener` / `removeEventListener` and a `visibilityState`,
 *   on itself or on `win.document` (default: the global `window` when there is one; none in
 *   Node). `visibilitychange` is listened to on `win.document` when it can take listeners, else
 *   on `win`; `pagehide` on `win`.
 * - Timer functions are injectable (`setInterval`, `clearInterval`, `setTimeout`, `clearTimeout`;
 *   default: the globals) and so is `now` (default: the store's clock) for `lastSave`.
 * - `request(reason)` merges requests: one save `debounce` seconds (2) after the first.
 * - Every attempt emits `save { ok, reason, bytes, error? }` on the bus; a failure warns once per
 *   distinct error. `lastSave` = time of the last successful save (0 before any); `lastResult` =
 *   the last attempt's result plus `reason` and `at`.
 */
export class Autosaver {
  /**
   * @param {{ store: SaveStore, snapshot: () => object, interval?: number, win?: object,
   *   bus?: import('../core/events.js').EventBus, debounce?: number, now?: () => number,
   *   setInterval?: Function, clearInterval?: Function, setTimeout?: Function, clearTimeout?: Function }} opts
   */
  constructor({ store, snapshot, interval = AUTOSAVE_SEC, win, bus = null, debounce = 2, now,
    setInterval: si, clearInterval: ci, setTimeout: st, clearTimeout: ct } = {}) {
    if (!store || typeof snapshot !== 'function') throw new TypeError('[LLW] Autosaver needs a store and a snapshot function');
    this.store = store;
    this.snapshot = snapshot;
    this.interval = interval > 0 ? interval : AUTOSAVE_SEC;
    this.debounce = debounce >= 0 ? debounce : 2;
    this.bus = bus;
    this.win = win !== undefined ? win : typeof window !== 'undefined' ? window : null;
    // wrapped so browser timer functions are never called with the wrong `this`
    this._si = si || ((fn, ms) => globalThis.setInterval(fn, ms));
    this._ci = ci || ((id) => globalThis.clearInterval(id));
    this._st = st || ((fn, ms) => globalThis.setTimeout(fn, ms));
    this._ct = ct || ((id) => globalThis.clearTimeout(id));
    this._now = now || (() => (typeof store.now === 'function' ? store.now() : Date.now()));
    /** Time (ms, from `now`) of the last successful save; 0 before any. */
    this.lastSave = 0;
    /** The last attempt: `{ ok, bytes, error?, reason, at }`, or null. */
    this.lastResult = null;
    this._timer = null;
    this._pending = null;
    this._pendingReason = null;
    this._running = false;
    this._lastWarn = null;
    this._onVisibility = () => { if (this._visibility() === 'hidden') this.flush('hidden'); };
    this._onPageHide = () => this.flush('pagehide');
  }

  /** True between start() and stop(). */
  get running() { return this._running; }

  /** Starts the interval timer and the page listeners (idempotent). */
  start() {
    if (this._running) return this;
    this._running = true;
    this._timer = this._si(() => this.flush('interval'), this.interval * 1000);
    const doc = this._docTarget();
    if (doc) doc.addEventListener('visibilitychange', this._onVisibility);
    if (this.win && typeof this.win.addEventListener === 'function') this.win.addEventListener('pagehide', this._onPageHide);
    return this;
  }

  /** Asks for a save soon (after an important event): one save `debounce` seconds after the first request. */
  request(reason = 'request') {
    if (this._pending !== null) return;
    this._pendingReason = reason;
    this._pending = this._st(() => {
      this._pending = null;
      this.flush(this._pendingReason);
    }, this.debounce * 1000);
  }

  /** Saves now (cancelling a pending request) and returns the result. */
  flush(reason = 'flush') {
    if (this._pending !== null) {
      this._ct(this._pending);
      this._pending = null;
    }
    let res;
    try {
      res = this.store.save(this.snapshot());
    } catch (err) {
      console.error('[LLW] saving failed:', err);
      res = { ok: false, bytes: 0, error: msg(err) };
    }
    if (!res || typeof res !== 'object') res = { ok: false, bytes: 0, error: 'the store returned nothing' };
    const at = this._now();
    if (res.ok) {
      this.lastSave = at;
      this._lastWarn = null;
    } else if (res.error !== this._lastWarn) {
      this._lastWarn = res.error;
      console.warn(`[LLW] save (${reason}) failed: ${res.error}`);
    }
    this.lastResult = { ...res, reason, at };
    if (this.bus) this.bus.emit('save', { ok: !!res.ok, reason, bytes: res.bytes || 0, error: res.error });
    return this.lastResult;
  }

  /** Stops the timer, drops a pending request (without saving) and removes the page listeners. */
  stop() {
    if (this._timer !== null) {
      this._ci(this._timer);
      this._timer = null;
    }
    if (this._pending !== null) {
      this._ct(this._pending);
      this._pending = null;
    }
    const doc = this._docTarget();
    if (doc) doc.removeEventListener('visibilitychange', this._onVisibility);
    if (this.win && typeof this.win.removeEventListener === 'function') this.win.removeEventListener('pagehide', this._onPageHide);
    this._running = false;
  }

  _docTarget() {
    const w = this.win;
    if (!w) return null;
    if (w.document && typeof w.document.addEventListener === 'function') return w.document;
    return typeof w.addEventListener === 'function' ? w : null;
  }

  _visibility() {
    const w = this.win;
    if (!w) return 'visible';
    return (w.document && w.document.visibilityState) || w.visibilityState || 'visible';
  }
}
