// A tiny publish/subscribe bus. Modules announce what happened (a discovery, a reputation change,
// a world-sim event) without knowing who listens; the HUD, the autosaver and the tests subscribe.

export class EventBus {
  constructor() { this._m = new Map(); }

  /** Subscribes fn to type; returns a function that unsubscribes it. */
  on(type, fn) {
    let set = this._m.get(type);
    if (!set) this._m.set(type, (set = new Set()));
    set.add(fn);
    return () => this.off(type, fn);
  }

  off(type, fn) {
    const set = this._m.get(type);
    if (set) set.delete(fn);
  }

  once(type, fn) {
    const off = this.on(type, (payload) => { off(); fn(payload); });
    return off;
  }

  /** Calls every listener of type; one that throws is logged and the rest still run. */
  emit(type, payload) {
    const set = this._m.get(type);
    if (!set || set.size === 0) return;
    for (const fn of [...set]) {
      try { fn(payload); } catch (err) { console.error(`[LLW] a "${type}" listener failed:`, err); }
    }
  }
}
