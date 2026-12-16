// The player's structures in 3D, and the placement ghost. Procedural placeholder art in the colony's
// style (rusted plating, hazard stripes, amber lamps, a banner in the allegiance's colours) until the
// asset slots in data/structures.json are delivered. Each structure is a handful of draw calls: the
// static parts of a kind are merged once and shared by every instance.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const PI = Math.PI;

function hazardTexture() {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 16;
  const g = c.getContext('2d');
  g.fillStyle = '#d9a21b';
  g.fillRect(0, 0, 64, 16);
  g.fillStyle = '#16130f';
  for (let x = -16; x < 80; x += 16) {
    g.beginPath(); g.moveTo(x, 16); g.lineTo(x + 8, 16); g.lineTo(x + 16, 0); g.lineTo(x + 8, 0); g.closePath(); g.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = THREE.RepeatWrapping;
  t.repeat.set(4, 1);
  return t;
}

/** A banner with the chevron emblem, in a faction's colours. */
function bannerTexture(primary, secondary) {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = primary;
  g.fillRect(0, 0, 64, 128);
  g.fillStyle = 'rgba(0,0,0,0.25)';
  g.fillRect(0, 0, 64, 6);
  g.fillStyle = secondary;
  for (const y of [40, 64]) {
    g.beginPath();
    g.moveTo(10, y); g.lineTo(32, y + 18); g.lineTo(54, y); g.lineTo(54, y + 10); g.lineTo(32, y + 28); g.lineTo(10, y + 10);
    g.closePath(); g.fill();
  }
  // a swallowtail cut at the bottom
  g.globalCompositeOperation = 'destination-out';
  g.beginPath(); g.moveTo(0, 128); g.lineTo(32, 108); g.lineTo(64, 128); g.closePath(); g.fill();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const at = (geo, x, y, z, rx = 0, ry = 0, rz = 0) => {
  geo.rotateX(rx); geo.rotateY(ry); geo.rotateZ(rz);
  geo.translate(x, y, z);
  return geo;
};

/** Static parts of a beacon: plinth, mast, struts and crossbar (dark steel); the hazard band. */
function beaconGeometry() {
  const steel = [
    at(new THREE.CylinderGeometry(1.25, 1.5, 0.45, 8), 0, 0.22, 0),
    at(new THREE.CylinderGeometry(0.16, 0.25, 7.4, 8), 0, 4.1, 0),
    at(new THREE.BoxGeometry(2.0, 0.18, 0.18), 0, 7.1, 0),
    at(new THREE.CylinderGeometry(0.34, 0.34, 0.55, 8), 0, 7.65, 0),
    at(new THREE.BoxGeometry(0.62, 0.9, 0.5), 0, 1.05, 0),
  ];
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * PI * 2 + PI / 6;
    const g = new THREE.CylinderGeometry(0.07, 0.08, 3.9, 5);
    g.translate(0, 1.95, 0);
    g.rotateZ(-0.33);
    g.rotateY(a);
    g.translate(Math.sin(a) * 1.15, 0.4, Math.cos(a) * 1.15);
    steel.push(g);
  }
  const band = at(new THREE.CylinderGeometry(1.32, 1.32, 0.14, 16, 1, true), 0, 0.42, 0);
  return { steel: mergeGeometries(steel), band };
}

/** Static parts of an extractor rig: base frame, derrick legs, motor housing; the hazard band. */
function extractorGeometry() {
  const steel = [
    at(new THREE.BoxGeometry(3.0, 0.35, 3.0), 0, 0.17, 0),
    at(new THREE.BoxGeometry(1.0, 0.55, 1.0), 0, 4.0, 0),
    at(new THREE.BoxGeometry(0.9, 1.1, 0.9), 1.75, 0.75, 0.55),
  ];
  for (const [sx, sz] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    const g = new THREE.BoxGeometry(0.14, 4.1, 0.14);
    g.translate(0, 2.05, 0);
    g.rotateX(sz * 0.24);
    g.rotateZ(-sx * 0.24);
    g.translate(sx * 1.25, 0.25, sz * 1.25);
    steel.push(g);
  }
  const band = at(new THREE.BoxGeometry(3.06, 0.12, 3.06), 0, 0.36, 0);
  return { steel: mergeGeometries(steel), band };
}

export class StructureView {
  /**
   * @param {object} o
   * @param {THREE.Scene} o.scene
   * @param {(x: number, z: number) => number} o.ground
   * @param {import('../game/build.js').BuildSystem} o.build
   * @param {import('../sim/factions.js').FactionSystem} o.factions
   * @param {object[]} [o.resources] resources.json entries (hopper colours)
   */
  constructor({ scene, ground, build, factions, resources = [] }) {
    this.scene = scene;
    this.ground = ground;
    this.build = build;
    this.factions = factions;
    this.resourceColor = Object.fromEntries(resources.map((r) => [r.id, r.color]));
    this.root = new THREE.Group();
    this.root.name = 'structures';
    scene.add(this.root);
    this._items = new Map();
    this._time = 0;

    const hz = hazardTexture();
    this.mat = {
      // rusted plating: little metalness, or it reads black away from the sky's reflection
      steel: new THREE.MeshStandardMaterial({ color: '#6e5c4f', metalness: 0.42, roughness: 0.64 }),
      dark: new THREE.MeshStandardMaterial({ color: '#3b332e', metalness: 0.38, roughness: 0.74 }),
      hazard: new THREE.MeshStandardMaterial({ map: hz, metalness: 0.2, roughness: 0.62, side: THREE.DoubleSide }),
      lamp: new THREE.MeshStandardMaterial({ color: '#3a2410', emissive: '#ff9f40', emissiveIntensity: 2.0 }),
      drill: new THREE.MeshStandardMaterial({ color: '#8d8177', metalness: 0.6, roughness: 0.4 }),
      banner: null,
    };
    this.geo = {
      beacon: beaconGeometry(),
      extractor: extractorGeometry(),
      lamp: new THREE.SphereGeometry(0.24, 12, 8),
      dish: new THREE.TorusGeometry(0.55, 0.05, 6, 20),
      banner: new THREE.PlaneGeometry(0.95, 1.9),
      drill: new THREE.CylinderGeometry(0.2, 0.2, 3.3, 8),
      bit: new THREE.ConeGeometry(0.32, 0.6, 8),
      ring: new THREE.TorusGeometry(0.3, 0.06, 5, 12),
      hopper: new THREE.BoxGeometry(0.72, 1, 0.72),
      strip: new THREE.BoxGeometry(1.06, 0.1, 1.06),
    };
    this._bannerKey = '';
    this.setColors();

    this.ghost = null;
    this._ghostKind = null;
    this._ghostMat = new THREE.MeshBasicMaterial({ color: '#5dff9a', transparent: true, opacity: 0.38, depthWrite: false });
    this._ringMat = new THREE.LineBasicMaterial({ color: '#5dff9a', transparent: true, opacity: 0.7 });
  }

  /** Banner colours follow the player's allegiance. Cheap when nothing changed. */
  setColors() {
    const id = this.factions.ownerOf('player');
    const def = this.factions.def(id) || {};
    const c = def.colors || { primary: '#b3261e', secondary: '#ffa94d' };
    const key = `${c.primary}|${c.secondary}`;
    if (key === this._bannerKey) return;
    this._bannerKey = key;
    const old = this.mat.banner;
    this.mat.banner = new THREE.MeshStandardMaterial({ map: bannerTexture(c.primary, c.secondary || '#ffa94d'), side: THREE.DoubleSide, roughness: 0.85, transparent: true, alphaTest: 0.5 });
    for (const it of this._items.values()) if (it.banner) it.banner.material = this.mat.banner;
    if (old) { old.map.dispose(); old.dispose(); }
  }

  _baseY(x, z, r) {
    let y = this.ground(x, z);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * PI * 2 + PI / 4;
      y = Math.min(y, this.ground(x + Math.sin(a) * r, z + Math.cos(a) * r));
    }
    return y;
  }

  _make(kind, ghost = false) {
    const g = new THREE.Group();
    const m = (geo, mat) => {
      const mesh = new THREE.Mesh(geo, ghost ? this._ghostMat : mat);
      if (!ghost) { mesh.castShadow = true; mesh.receiveShadow = true; }
      g.add(mesh);
      return mesh;
    };
    const it = { group: g, kind };
    if (kind === 'beacon') {
      m(this.geo.beacon.steel, this.mat.steel);
      m(this.geo.beacon.band, this.mat.hazard);
      it.lamp = m(this.geo.lamp, this.mat.lamp);
      it.lamp.position.y = 8.05;
      it.dish = m(this.geo.dish, this.mat.drill);
      it.dish.position.y = 7.6;
      it.dish.rotation.x = PI / 2;
      it.banner = m(this.geo.banner, this.mat.banner);
      it.banner.position.set(0.55, 6.05, 0.0);
      it.banner.castShadow = false;
    } else {
      m(this.geo.extractor.steel, this.mat.steel);
      m(this.geo.extractor.band, this.mat.hazard);
      it.drill = new THREE.Group();
      it.drill.position.y = 2.05;
      g.add(it.drill);
      const col = new THREE.Mesh(this.geo.drill, ghost ? this._ghostMat : this.mat.drill);
      it.drill.add(col);
      for (const y of [-1.1, -0.3, 0.5, 1.3]) {
        const r = new THREE.Mesh(this.geo.ring, ghost ? this._ghostMat : this.mat.dark);
        r.rotation.x = PI / 2; r.position.y = y; it.drill.add(r);
      }
      const bit = new THREE.Mesh(this.geo.bit, ghost ? this._ghostMat : this.mat.drill);
      bit.rotation.x = PI; bit.position.y = -1.85; it.drill.add(bit);
      if (!ghost) for (const o of it.drill.children) o.castShadow = true;
      it.lamp = m(this.geo.strip, this.mat.lamp);
      it.lamp.position.y = 4.0;   // a glowing band round the motor housing
      it.lampMat = ghost ? null : this.mat.lamp.clone();
      if (it.lampMat) it.lamp.material = it.lampMat;
      it.fill = m(this.geo.hopper, this.mat.dark);
      it.fill.position.set(1.75, 1.3, 0.55);
      it.fill.scale.set(0.95, 0.001, 0.95);
    }
    return it;
  }

  /** Matches the meshes to the structures that exist (call after build, dismantle or load). */
  refresh() {
    const live = new Set();
    for (const e of this.build.list()) {
      live.add(e.id);
      if (this._items.has(e.id)) continue;
      const it = this._make(e.kind);
      const def = this.build.def(e.kind);
      it.group.position.set(e.x, this._baseY(e.x, e.z, def ? def.radius : 1.5), e.z);
      it.group.rotation.y = e.rot || 0;
      it.id = e.id;
      if (it.fill) {
        const col = this.resourceColor[e.resource] || '#c07a45';
        it.fillMat = new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 0.35, roughness: 0.6 });
        it.fill.material = it.fillMat;
      }
      this.root.add(it.group);
      this._items.set(e.id, it);
    }
    for (const [id, it] of this._items) {
      if (live.has(id)) continue;
      this.root.remove(it.group);
      if (it.lampMat) it.lampMat.dispose();
      if (it.fillMat) it.fillMat.dispose();
      this._items.delete(id);
    }
  }

  /** Animation: lamps pulse, dishes turn, drills spin while they have room, hoppers fill. */
  update(dt) {
    this._time += dt;
    const t = this._time;
    for (const it of this._items.values()) {
      if (it.kind === 'beacon') {
        it.dish.rotation.z = t * 0.9;
        const s = 0.85 + 0.25 * Math.max(0, Math.sin(t * 2.4));
        it.lamp.scale.setScalar(s);
        it.banner.rotation.y = Math.sin(t * 1.3 + it.group.position.x) * 0.12;
      } else {
        const e = this.build.entities.get(it.id);
        const def = this.build.def(it.kind);
        const stock = e ? this.build.stockOf(e.id) : 0;
        const cap = def && def.extract ? def.extract.cap : 1;
        const full = stock >= cap;
        const dep = e && e.depositId ? this.build.entities.get(e.depositId) : null;
        const working = !full && !!dep;
        if (working) it.drill.rotation.y += dt * 5;
        it.drill.position.y = 2.05 + (working ? Math.sin(t * 6) * 0.05 : 0);
        const f = Math.max(0.001, stock / cap);
        it.fill.scale.y = f;
        it.fill.position.y = 0.3 + f * 0.5 + 0.2;
        if (it.lampMat) {
          it.lampMat.emissive.set(full ? '#ff3a24' : '#ff9f40');
          it.lampMat.emissiveIntensity = full ? 1.1 + Math.sin(t * 5) * 0.7 : working ? 1.8 : 0.35;
        }
      }
    }
    if (this.ghost && this.ghost.lamp) this.ghost.lamp.scale.setScalar(0.9 + 0.2 * Math.sin(t * 4));
  }

  /** Shows the placement ghost for `kind` at (x, z): green when it can be built, red when not. */
  setGhost(kind, x, z, rot, ok) {
    if (this._ghostKind !== kind) {
      this.clearGhost();
      this.ghost = this._make(kind, true);
      this._ghostKind = kind;
      this.root.add(this.ghost.group);
      const def = this.build.def(kind);
      if (def && def.claim) {
        // the claim radius, traced on the ground
        const n = 96;
        this._ringGeo = new THREE.BufferGeometry();
        this._ringGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
        this._ring = new THREE.LineLoop(this._ringGeo, this._ringMat);
        this._ring.frustumCulled = false;
        this._ringR = def.claim.radius;
        this.root.add(this._ring);
      }
    }
    const def = this.build.def(kind);
    this.ghost.group.position.set(x, this._baseY(x, z, def ? def.radius : 1.5), z);
    this.ghost.group.rotation.y = rot || 0;
    const col = ok ? '#5dff9a' : '#ff4d4d';
    this._ghostMat.color.set(col);
    this._ringMat.color.set(col);
    if (this._ring) {
      const p = this._ringGeo.attributes.position;
      const r = this._ringR;
      if (this._ringAt !== `${x.toFixed(1)},${z.toFixed(1)}`) {
        this._ringAt = `${x.toFixed(1)},${z.toFixed(1)}`;
        for (let i = 0; i < p.count; i++) {
          const a = (i / p.count) * PI * 2;
          const px = x + Math.sin(a) * r, pz = z + Math.cos(a) * r;
          p.setXYZ(i, px, this.ground(px, pz) + 0.6, pz);
        }
        p.needsUpdate = true;
      }
    }
  }

  clearGhost() {
    if (this.ghost) this.root.remove(this.ghost.group);
    this.ghost = null;
    this._ghostKind = null;
    if (this._ring) {
      this.root.remove(this._ring);
      this._ringGeo.dispose();
      this._ring = null;
      this._ringAt = '';
    }
  }

  stats() { return { structures: this._items.size, ghost: !!this.ghost }; }

  dispose() {
    this.clearGhost();
    for (const id of [...this._items.keys()]) {
      const it = this._items.get(id);
      this.root.remove(it.group);
      if (it.lampMat) it.lampMat.dispose();
      if (it.fillMat) it.fillMat.dispose();
    }
    this._items.clear();
    this.scene.remove(this.root);
    for (const g of [this.geo.beacon.steel, this.geo.beacon.band, this.geo.extractor.steel, this.geo.extractor.band, this.geo.lamp, this.geo.dish, this.geo.banner, this.geo.drill, this.geo.bit, this.geo.ring, this.geo.hopper, this.geo.strip]) g.dispose();
    for (const m of Object.values(this.mat)) if (m) { if (m.map) m.map.dispose(); m.dispose(); }
    this._ghostMat.dispose();
    this._ringMat.dispose();
  }
}
