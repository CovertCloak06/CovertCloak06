// Renderer, scene, sky, lights and post-processing for the world build.
// The sky is a dusk over an alien plain: a dark zenith, a warm horizon that matches the fog (so
// distant ground melts into it), a low orange sun that casts long shadows, stars, and a ringed
// planet. The sun's shadow box follows the player and snaps to whole texels, so edges don't crawl.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { CAMERA } from '../core/config.js';
import { makeNoise2D, fbm } from '../core/noise.js';
import { Rng } from '../core/rng.js';
import { clamp, lerp, smoothstep } from '../core/math.js';

const UP = new THREE.Vector3(0, 1, 0);
const DEFAULT_ATMOSPHERE = {
  skyTop: '#07080c', skyHorizon: '#3b2d27', fog: '#2a2627',
  sunDir: [-0.42, 0.32, -0.85], sunColor: '#ffb27a', sunIntensity: 2.4,
  ambient: '#6c7386', ambientIntensity: 0.85,
  planet: { dir: [0.35, 0.22, -0.91], size: 0.16, color: '#c77d4a', ring: true },
};

/**
 * Creates the renderer and everything that is not world content.
 * @param {{ canvas: HTMLCanvasElement, quality: object, atmosphere?: object }} opts
 * @returns {{ renderer, scene, camera, sun, setQuality(tier), resize(), render(), followShadow(x, z, aheadX?, aheadZ?), stats() }}
 */
export function createRenderer({ canvas, quality, atmosphere }) {
  const atmo = { ...DEFAULT_ATMOSPHERE, ...(atmosphere || {}) };
  let renderer;
  try {
    // antialias can't change after creation; the low tier starts without it
    renderer = new THREE.WebGLRenderer({ canvas, antialias: quality.antialias !== false, powerPreference: 'high-performance' });
  } catch (err) {
    throw new Error('WebGL is unavailable in this browser, so the 3D world cannot start.');
  }
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.3;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.info.autoReset = false;   // reset once a frame: the bloom composer renders several passes

  const fogColor = new THREE.Color(atmo.fog);
  const scene = new THREE.Scene();
  scene.background = fogColor.clone();
  scene.fog = new THREE.FogExp2(fogColor.getHex(), quality.fogDensity);

  const camera = new THREE.PerspectiveCamera(CAMERA.fov, 1, CAMERA.near, CAMERA.far);
  camera.position.set(0, 10, 20);

  const sunDir = new THREE.Vector3().fromArray(atmo.sunDir).normalize();
  const skyGroup = new THREE.Group();   // follows the camera so the sky has no parallax
  skyGroup.name = 'sky';
  scene.add(skyGroup);
  buildSky(skyGroup, atmo, sunDir);
  buildEnvironment(renderer, scene, atmo);

  // Lights: a dim cool hemisphere, the low warm sun (the only shadow caster) and a faint cool
  // fill from the opposite side so shadowed armour keeps its shape.
  const hemi = new THREE.HemisphereLight(new THREE.Color(atmo.ambient), new THREE.Color(0x3a2a20), atmo.ambientIntensity);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(new THREE.Color(atmo.sunColor), atmo.sunIntensity);
  sun.name = 'sun';
  sun.position.copy(sunDir).multiplyScalar(220);
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.05;
  scene.add(sun, sun.target);
  const fill = new THREE.DirectionalLight(0x8fa4c8, 0.32);
  fill.position.set(-sunDir.x, 0.6, -sunDir.z).normalize().multiplyScalar(100);
  scene.add(fill, fill.target);

  // The shadow box's axes in the light's frame, for snapping its centre to whole texels.
  const shU = new THREE.Vector3().crossVectors(UP, sunDir).normalize();
  const shV = new THREE.Vector3().crossVectors(sunDir, shU);
  const shCentre = new THREE.Vector3();
  let shadowTexel = 1;

  let composer = null, bloomPass = null;
  let tier = null;

  function applyShadows(q) {
    const on = !!(q.shadows && q.shadowMapSize > 0);
    const changed = renderer.shadowMap.enabled !== on || (on && sun.shadow.mapSize.x !== q.shadowMapSize);
    renderer.shadowMap.enabled = on;
    sun.castShadow = on;
    if (on) {
      sun.shadow.mapSize.set(q.shadowMapSize, q.shadowMapSize);
      const r = q.shadowRange;
      const sc = sun.shadow.camera;
      sc.left = -r; sc.right = r; sc.top = r; sc.bottom = -r;
      sc.near = 1; sc.far = 520;
      sc.updateProjectionMatrix();
      shadowTexel = (2 * r) / q.shadowMapSize;
    }
    if (changed) {
      if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
      // programs compiled with (or without) shadow code must be rebuilt
      scene.traverse((o) => {
        const m = o.material;
        if (!m) return;
        for (const mm of Array.isArray(m) ? m : [m]) mm.needsUpdate = true;
      });
    }
  }

  function applyBloom(q) {
    if (q.bloom && !composer) {
      const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
      composer = new EffectComposer(renderer, rt);
      composer.addPass(new RenderPass(scene, camera));
      bloomPass = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.55, 0.45, 0.62);
      composer.addPass(bloomPass);
      composer.addPass(new OutputPass());
    } else if (!q.bloom && composer) {
      composer.dispose();
      composer = null; bloomPass = null;
    }
  }

  function resize() {
    const w = Math.max(1, window.innerWidth), h = Math.max(1, window.innerHeight);
    const pr = Math.min(window.devicePixelRatio || 1, tier ? tier.pixelRatioMax : 1.5);
    renderer.setPixelRatio(pr);
    renderer.setSize(w, h, false);
    if (composer) { composer.setPixelRatio(pr); composer.setSize(w, h); }
    const aspect = w / h;
    camera.aspect = aspect;
    // portrait phones get a wider field of view so the character isn't cramped
    camera.fov = aspect < 1 ? lerp(72, CAMERA.fov, clamp((aspect - 0.45) / 0.55, 0, 1)) : CAMERA.fov;
    camera.updateProjectionMatrix();
  }

  function setQuality(q) {
    tier = q;
    scene.fog.density = q.fogDensity;
    applyShadows(q);
    applyBloom(q);
    resize();
  }

  /** Centres the sun's shadow box on (x, z), nudged toward where the camera looks. */
  function followShadow(x, z, aheadX = 0, aheadZ = 0) {
    if (!sun.castShadow) return;
    const r = tier ? tier.shadowRange : 40;
    shCentre.set(x + aheadX * r * 0.35, 0, z + aheadZ * r * 0.35);
    const a = Math.round(shCentre.dot(shU) / shadowTexel) * shadowTexel;
    const b = Math.round(shCentre.dot(shV) / shadowTexel) * shadowTexel;
    const c = shCentre.dot(sunDir);
    sun.target.position.copy(shU).multiplyScalar(a).addScaledVector(shV, b).addScaledVector(sunDir, c);
    sun.position.copy(sun.target.position).addScaledVector(sunDir, 260);
    sun.target.updateMatrixWorld();
  }

  function render() {
    skyGroup.position.copy(camera.position);
    renderer.info.reset();
    if (composer) composer.render();
    else renderer.render(scene, camera);
  }

  function stats() {
    const i = renderer.info;
    return { calls: i.render.calls, triangles: i.render.triangles, geometries: i.memory.geometries, textures: i.memory.textures, programs: i.programs ? i.programs.length : 0 };
  }

  setQuality(quality);
  return { renderer, scene, camera, sun, hemi, fill, sunDir, setQuality, resize, render, followShadow, stats, get composer() { return composer; } };
}

// ---------------------------------------------------------------------------------------------
// Sky: gradient dome with a sun glow, stars, and a crescent-lit ringed planet.

function buildSky(group, atmo, sunDir) {
  const dome = new THREE.Mesh(new THREE.SphereGeometry(2000, 32, 16), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: {
      cHorizon: { value: new THREE.Color(atmo.fog) },
      cMid: { value: new THREE.Color(atmo.skyHorizon) },
      cZenith: { value: new THREE.Color(atmo.skyTop) },
      cSun: { value: new THREE.Color(atmo.sunColor) },
      sunDir: { value: sunDir },
    },
    vertexShader: 'varying vec3 vDir; void main(){ vDir = position; vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0); gl_Position = p.xyww; }',
    fragmentShader: `uniform vec3 cHorizon, cMid, cZenith, cSun; uniform vec3 sunDir; varying vec3 vDir;
      void main(){
        vec3 d = normalize(vDir);
        float h = d.y;
        vec3 col = mix(cHorizon, cMid, smoothstep(-0.02, 0.12, h));
        col = mix(col, cZenith, smoothstep(0.08, 0.6, h));
        float g = max(dot(d, sunDir), 0.0);
        // a broad warm band along the horizon on the sun's side, a tight glow and the disc
        vec2 sh = normalize(sunDir.xz);
        float side = max(dot(d.xz, sh) / max(length(d.xz), 1e-4), 0.0);
        col += cSun * 0.20 * pow(side, 3.0) * (1.0 - smoothstep(0.0, 0.35, abs(h)));
        col += cSun * (pow(g, 24.0) * 0.9 + pow(g, 6.0) * 0.18);
        col += cSun * smoothstep(0.9993, 0.9997, g) * 4.0;
        col = mix(cHorizon, col, smoothstep(-0.08, 0.02, h));
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }));
  dome.renderOrder = -10; dome.frustumCulled = false; dome.name = 'sky_dome';
  group.add(dome);

  // Stars fade in above the dusk glow.
  const rng = new Rng(31337);
  for (const [count, size] of [[1600, 1.1], [500, 1.7], [90, 2.5]]) {
    const p = new Float32Array(count * 3), c = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const u = rng.next(), a = rng.next() * Math.PI * 2;
      const y = 0.12 + u * 0.86, s = Math.sqrt(1 - y * y);
      p[i * 3] = Math.cos(a) * s * 1800; p[i * 3 + 1] = y * 1800; p[i * 3 + 2] = Math.sin(a) * s * 1800;
      const t = rng.next(), b = (0.45 + rng.next() * 0.5) * smoothstep(0.12, 0.45, y);
      c[i * 3] = b * (t < 0.2 ? 1.0 : 0.82); c[i * 3 + 1] = b * 0.88; c[i * 3 + 2] = b * (t < 0.2 ? 0.75 : 1.0);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(p, 3));
    g.setAttribute('color', new THREE.BufferAttribute(c, 3));
    const pts = new THREE.Points(g, new THREE.PointsMaterial({ size, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: 0.9, depthWrite: false, fog: false, toneMapped: false }));
    pts.renderOrder = -9; pts.frustumCulled = false;
    group.add(pts);
  }

  const pl = atmo.planet;
  if (pl) {
    const dir = new THREE.Vector3().fromArray(pl.dir).normalize();
    const planet = new THREE.Group();
    planet.name = 'planet';
    const dist = 1500;
    const radius = (pl.size || 0.16) * dist * 0.5;
    planet.position.copy(dir).multiplyScalar(dist);
    planet.rotation.set(0.32, 0.4, -0.38);
    // light the planet from the real sun, so its lit crescent faces the sun's side of the sky
    const body = new THREE.Mesh(new THREE.SphereGeometry(radius, 64, 32), new THREE.ShaderMaterial({
      fog: false,
      uniforms: { map: { value: planetTexture(pl.color) }, sunDir: { value: sunDir }, atmo: { value: new THREE.Color(0x5ec8e0) } },
      vertexShader: 'varying vec3 vN; varying vec2 vUv; varying vec3 vW; void main(){ vUv = uv; vN = normalize(mat3(modelMatrix) * normal); vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
      fragmentShader: `uniform sampler2D map; uniform vec3 sunDir; uniform vec3 atmo; varying vec3 vN; varying vec2 vUv; varying vec3 vW;
        void main(){
          vec3 n = normalize(vN); vec3 v = normalize(cameraPosition - vW);
          float l = dot(n, sunDir);
          float day = smoothstep(-0.1, 0.5, l);
          vec3 col = texture2D(map, vUv).rgb * (0.02 + 0.7 * day);
          float rim = pow(1.0 - max(dot(n, v), 0.0), 2.6);
          col += atmo * rim * (0.04 + 0.4 * smoothstep(-0.25, 0.5, l));
          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    }));
    planet.add(body);
    if (pl.ring) {
      const inner = radius * 1.25, outer = radius * 2.15;
      const ring = new THREE.Mesh(new THREE.RingGeometry(inner, outer, 160, 1), new THREE.ShaderMaterial({
        fog: false, transparent: true, depthWrite: false, side: THREE.DoubleSide,
        uniforms: { map: { value: ringTexture() }, inner: { value: inner }, outer: { value: outer } },
        vertexShader: 'varying float vR; void main(){ vR = length(position.xy); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
        fragmentShader: `uniform sampler2D map; uniform float inner, outer; varying float vR;
          void main(){
            float t = (vR - inner) / (outer - inner);
            vec4 c = texture2D(map, vec2(t, 0.5));
            gl_FragColor = vec4(c.rgb * 0.45, c.a * 0.75);
            #include <tonemapping_fragment>
            #include <colorspace_fragment>
          }`,
      }));
      ring.rotation.x = -Math.PI / 2 + 0.12;
      planet.add(ring);
    }
    group.add(planet);
  }
}

function canvasTexture(c) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

function planetTexture(hex) {
  const W = 512, H = 256;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  const img = g.createImageData(W, H), d = img.data;
  const n = makeNoise2D(4242);
  const base = new THREE.Color(hex || '#c77d4a');
  const pal = [[34, 40, 46], [base.r * 255, base.g * 255, base.b * 255], [164, 146, 112], [96, 64, 48], [206, 182, 150], [70, 78, 86]];
  for (let y = 0; y < H; y++) {
    const lat = y / H;
    const pole = Math.sin(lat * Math.PI);
    for (let x = 0; x < W; x++) {
      const u = x / W;
      // bands warped by noise that wraps around the sphere
      const turb = fbm(n, Math.cos(u * Math.PI * 2) * 2 + 5, Math.sin(u * Math.PI * 2) * 2 + lat * 9, 4);
      const b = lat * 10 + turb * 1.8;
      const t1 = 0.5 + 0.5 * Math.sin(b * 3.1);
      const f = t1 * (pal.length - 1), i0 = Math.min(pal.length - 2, Math.floor(f)), w = smoothstep(0, 1, f - i0);
      const pa = pal[i0], pb = pal[i0 + 1];
      const shade = 0.55 + 0.45 * pole;
      const k = (y * W + x) * 4;
      d[k] = lerp(pa[0], pb[0], w) * shade; d[k + 1] = lerp(pa[1], pb[1], w) * shade; d[k + 2] = lerp(pa[2], pb[2], w) * shade; d[k + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return canvasTexture(c);
}

function ringTexture() {
  const W = 512;
  const c = document.createElement('canvas'); c.width = W; c.height = 4;
  const g = c.getContext('2d');
  const img = g.createImageData(W, 4), d = img.data;
  const n = makeNoise2D(777);
  for (let x = 0; x < W; x++) {
    const t = x / (W - 1);
    let a = 0.25 + 0.75 * (0.5 + 0.5 * fbm(n, t * 40, 0.5, 3));
    a *= smoothstep(0, 0.06, t) * (1 - smoothstep(0.9, 1, t));
    a *= 1 - 0.85 * Math.exp(-Math.pow((t - 0.63) / 0.025, 2));
    const warm = 0.5 + 0.5 * Math.sin(t * 30);
    for (let y = 0; y < 4; y++) {
      const k = (y * W + x) * 4;
      d[k] = lerp(150, 210, warm); d[k + 1] = lerp(140, 180, warm); d[k + 2] = lerp(130, 140, warm); d[k + 3] = a * 235;
    }
  }
  g.putImageData(img, 0, 0);
  return canvasTexture(c);
}

// A small dusk "room" rendered into a PMREM, so metal and glass pick up a warm horizon,
// a cool sky and a few bright glints instead of reflecting black.
function buildEnvironment(renderer, scene, atmo) {
  const env = new THREE.Scene();
  const sky = new THREE.Mesh(new THREE.SphereGeometry(50, 32, 16), new THREE.ShaderMaterial({
    side: THREE.BackSide,
    uniforms: {
      top: { value: new THREE.Color(0x1c2436) },
      mid: { value: new THREE.Color(atmo.skyHorizon).multiplyScalar(1.4) },
      bot: { value: new THREE.Color(0x140d09) },
    },
    vertexShader: 'varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: 'uniform vec3 top, mid, bot; varying vec3 vP; void main(){ float h = vP.y; vec3 c = h > 0.0 ? mix(mid, top, smoothstep(0.0, 0.7, h)) : mix(mid, bot, smoothstep(0.0, 0.4, -h)); gl_FragColor = vec4(c, 1.0); }',
  }));
  env.add(sky);
  const sunDir = new THREE.Vector3().fromArray(atmo.sunDir).normalize();
  const sunPatch = new THREE.Mesh(new THREE.CircleGeometry(7, 24), new THREE.MeshBasicMaterial({ color: new THREE.Color(atmo.sunColor).multiplyScalar(4) }));
  sunPatch.position.copy(sunDir).multiplyScalar(40);
  sunPatch.lookAt(0, 0, 0);
  env.add(sunPatch);
  const warm = new THREE.MeshBasicMaterial({ color: new THREE.Color(1.0, 0.55, 0.22).multiplyScalar(1.6) });
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + 0.3;
    const p = new THREE.Mesh(new THREE.PlaneGeometry(5 + (i % 3) * 2, 1.2), warm);
    p.position.set(Math.cos(a) * 30, 1.5 + (i % 2) * 2, Math.sin(a) * 30);
    p.lookAt(0, p.position.y, 0);
    env.add(p);
  }
  const pm = new THREE.PMREMGenerator(renderer);
  const rt = pm.fromScene(env, 0.03);
  scene.environment = rt.texture;
  scene.environmentIntensity = 0.45;
  pm.dispose();
  env.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
}
