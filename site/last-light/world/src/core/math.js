// Small math helpers shared by every module. Pure; allocation-free unless a function returns
// a new array (the hex helpers, which run at load time only).

export const TAU = Math.PI * 2;
export const DEG = Math.PI / 180;

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const saturate = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const invLerp = (a, b, v) => (a === b ? 0 : (v - a) / (b - a));

/** Hermite step from 0 at e0 to 1 at e1 (e0 > e1 gives the falling version). */
export function smoothstep(e0, e1, x) {
  const t = saturate((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

/** Angle wrapped to (-PI, PI]. */
export function wrapAngle(a) {
  a = (a + Math.PI) % TAU;
  if (a <= 0) a += TAU;
  return a - Math.PI;
}

/** Interpolates angles the short way round. */
export const angleLerp = (a, b, t) => a + wrapAngle(b - a) * t;

/** Squared distance between two points on the ground plane. */
export function dist2(ax, az, bx, bz) {
  const dx = bx - ax, dz = bz - az;
  return dx * dx + dz * dz;
}

/** Compass bearing in degrees of the direction (dx, dz): 0 = north (-Z), 90 = east (+X). */
export function bearingDeg(dx, dz) {
  const b = Math.atan2(dx, -dz) / DEG;
  return b < 0 ? b + 360 : b;
}

/** Yaw that faces the direction (dx, dz) (forward = (sin yaw, cos yaw)). */
export const yawTo = (dx, dz) => Math.atan2(dx, dz);

/** One sRGB channel (0..1) to linear. */
export function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** '#rrggbb' (or 'rrggbb') to [r, g, b] in 0..1, sRGB. */
export function hexToRgb(hex) {
  const s = String(hex).replace('#', '');
  const n = parseInt(s.length === 3 ? s.replace(/./g, '$&$&') : s, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** '#rrggbb' to [r, g, b] linear (for vertex colours and shader inputs). */
export function hexToLinear(hex) {
  return hexToRgb(hex).map(srgbToLinear);
}

/**
 * Squared distance from point P to segment AB on the ground plane, and where along AB the nearest
 * point lies (t in 0..1). Writes into `out` (pass one in hot paths) and returns it.
 */
export function distToSegment2(px, pz, ax, az, bx, bz, out = { d2: 0, t: 0 }) {
  const abx = bx - ax, abz = bz - az;
  const len2 = abx * abx + abz * abz;
  let t = len2 > 0 ? ((px - ax) * abx + (pz - az) * abz) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const dx = ax + abx * t - px, dz = az + abz * t - pz;
  out.d2 = dx * dx + dz * dz;
  out.t = t;
  return out;
}
