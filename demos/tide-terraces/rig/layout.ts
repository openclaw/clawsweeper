import type { BayStage, Point3 } from "./types.ts";
export const STAGE_ORDER: BayStage[] = [
  "arriving",
  "setting-up",
  "reviewing",
  "publishing",
  "applying",
  "repairing",
  "completed",
  "failed",
];
export const STAGE_LABELS: Record<BayStage, string> = {
  arriving: "Arriving",
  "setting-up": "Setting up",
  reviewing: "Reviewing",
  publishing: "Publishing",
  applying: "Applying & writing",
  repairing: "Repair & attention",
  completed: "Completed",
  failed: "Failed / cancelled",
};
export const STAGE_CENTERS: Record<BayStage, Point3> = {
  arriving: { x: -10, y: 1.25, z: -5 },
  "setting-up": { x: -4.5, y: 1.25, z: -5.5 },
  reviewing: { x: -7, y: 1.25, z: -0.1 },
  publishing: { x: 5, y: 1.25, z: -5.5 },
  applying: { x: 7, y: 1.25, z: -0.2 },
  repairing: { x: 11.4, y: 1.25, z: -1.8 },
  completed: { x: -6, y: 0.12, z: 5.0 },
  failed: { x: 6, y: 0.12, z: 5.0 },
};
/** Rendering caps protect each work ground; authoritative workload counts are never capped. */
export const STAGE_RENDER_LIMITS: Record<BayStage, number> = {
  arriving: 12,
  "setting-up": 12,
  reviewing: 20,
  publishing: 12,
  applying: 10,
  repairing: 8,
  completed: 20,
  failed: 20,
};
export const MASTER_REST = { x: 0, y: 1.9, z: -2.6 };
export const HAMMOCK = { x: -12.4, y: 1.25, z: -7.1 };
export const TUNNEL_IN = { x: 1.6, y: 1.25, z: -0.5 };
export const TUNNEL_OUT = { x: -10.7, y: 1.25, z: -4.1 };
/** Shared CPU/shader profile: reshape only the empty shoulder, never active floors.
 * Two retaining faces and a broad middle ledge remain continuous. The three
 * route apertures preserve the OLD linear surface exactly, not approximately. */
export const TERRACE_PROFILE = {
  sculptStart: 1.8,
  end: 3.8,
  upper: 1.25,
  lower: 0.12,
  rampCenters: [-6.4, 0, 6.4],
  rampCore: 1.35,
  rampFeather: 2.15,
  firstStart: 0.12,
  firstEnd: 0.27,
  secondStart: 0.65,
  secondEnd: 0.83,
  firstDrop: 0.46,
} as const;
const terrainClamp = (n: number): number => Math.max(0, Math.min(1, n));
export function terraceShoulderStart(x: number): number {
  return 1.8 + 0.28 * Math.sin(x * 0.38) + 0.16 * Math.cos(x * 0.72);
}
export function terraceRampWeight(x: number): number {
  let weight = 0;
  for (const center of TERRACE_PROFILE.rampCenters) {
    const u = terrainClamp(
      (Math.abs(x - center) - TERRACE_PROFILE.rampCore) /
        (TERRACE_PROFILE.rampFeather - TERRACE_PROFILE.rampCore),
    );
    weight = Math.max(weight, 1 - u * u * (3 - 2 * u));
  }
  return weight;
}
/** Contour offsets only: original floors, shoulder start and ramp cores stay exact. */
export const TERRACE_ORGANIC = {
  fadeStart: 15.5,
  fadeEnd: 18,
  firstSway: 0.085,
  firstFrequency: 0.53,
  firstPhase: 0.3,
  firstDetail: 0.025,
  firstDetailFrequency: 0.91,
  firstRoundWidth: 0.03,
  secondInset: 0.05,
  secondSway: 0.035,
  secondFrequency: 0.5,
  secondPhase: 0.8,
  secondRoundWidth: 0.02,
} as const;
const terrainEase = (a: number, b: number, value: number): number => {
  const t = terrainClamp((value - a) / (b - a));
  return t * t * (3 - 2 * t);
};
/** Fractions along the existing bend..end strip, shared by heightfield and mesh.
 * Different broad phases curve the two contours rather than shifting a rigid bar.
 * The lower toe only retreats inland; it never raises the terminal-facing edge. */
export function terraceShoulderBands(x: number) {
  const p = TERRACE_PROFILE,
    o = TERRACE_ORGANIC;
  const weight = 1 - terrainEase(o.fadeStart, o.fadeEnd, Math.abs(x));
  const firstStart =
    p.firstStart +
    weight *
      (o.firstSway * Math.sin(x * o.firstFrequency + o.firstPhase) +
        o.firstDetail * Math.sin(x * o.firstDetailFrequency));
  const firstEnd = firstStart + (p.firstEnd - p.firstStart) + weight * o.firstRoundWidth;
  const secondEnd =
    p.secondEnd -
    weight * (o.secondInset + o.secondSway * Math.sin(x * o.secondFrequency + o.secondPhase));
  const secondStart = secondEnd - (p.secondEnd - p.secondStart) - weight * o.secondRoundWidth;
  return { weight, firstStart, firstEnd, secondStart, secondEnd };
}
export function groundHeight(x: number, z: number): number {
  const p = TERRACE_PROFILE;
  const start = terraceShoulderStart(x);
  if (z <= start) return p.upper;
  if (z >= p.end) return p.lower;
  const old = p.upper - ((z - start) / (p.end - start)) * (p.upper - p.lower);
  const bend = Math.max(p.sculptStart, start);
  if (z <= bend) return old;
  const ramp = terraceRampWeight(x);
  if (ramp === 1) return old;
  const top = p.upper - ((bend - start) / (p.end - start)) * (p.upper - p.lower);
  const t = terrainClamp((z - bend) / (p.end - bend));
  const beforeDrop =
    p.firstDrop * terrainClamp((t - p.firstStart) / (p.firstEnd - p.firstStart)) +
    (1 - p.firstDrop) * terrainClamp((t - p.secondStart) / (p.secondEnd - p.secondStart));
  const bands = terraceShoulderBands(x);
  const roundedDrop =
    p.firstDrop * terrainEase(bands.firstStart, bands.firstEnd, t) +
    (1 - p.firstDrop) * terrainEase(bands.secondStart, bands.secondEnd, t);
  const drop = beforeDrop + (roundedDrop - beforeDrop) * bands.weight;
  const stepped = top - (top - p.lower) * drop;
  // Unchanged linear ramp and original height bounds; no new collision facade.
  return Math.max(p.lower, Math.min(p.upper, stepped + (old - stepped) * ramp));
}

/** Same profile constants and arithmetic injected into the EXISTING water shader. */
export function groundHeightGlsl(): string {
  const p = TERRACE_PROFILE,
    o = TERRACE_ORGANIC;
  const f = (n: number) => n.toFixed(8);
  const ramps = p.rampCenters
    .map(
      (center) =>
        "ramp = max(ramp, 1.0 - smoothstep(" +
        f(p.rampCore) +
        ", " +
        f(p.rampFeather) +
        ", abs(x - (" +
        f(center) +
        "))));",
    )
    .join(" ");
  return `float bayGroundHeight(vec2 point) {
    float x = point.x;
    float z = point.y;
    float start = 1.8 + 0.28 * sin(x * 0.38) + 0.16 * cos(x * 0.72);
    if (z <= start) return ${f(p.upper)};
    if (z >= ${f(p.end)}) return ${f(p.lower)};
    float old = ${f(p.upper)} - ((z - start) / (${f(p.end)} - start)) * ${f(p.upper - p.lower)};
    float bend = max(${f(p.sculptStart)}, start);
    if (z <= bend) return old;
    float ramp = 0.0;
    ${ramps}
    if (ramp >= 1.0) return old;
    float top = ${f(p.upper)} - ((bend - start) / (${f(p.end)} - start)) * ${f(p.upper - p.lower)};
    float t = clamp((z - bend) / (${f(p.end)} - bend), 0.0, 1.0);
    float beforeDrop = ${f(p.firstDrop)} * clamp((t - ${f(p.firstStart)}) / ${f(p.firstEnd - p.firstStart)}, 0.0, 1.0)
      + ${f(1 - p.firstDrop)} * clamp((t - ${f(p.secondStart)}) / ${f(p.secondEnd - p.secondStart)}, 0.0, 1.0);
    float organic = 1.0 - smoothstep(${f(o.fadeStart)}, ${f(o.fadeEnd)}, abs(x));
    float firstStart = ${f(p.firstStart)} + organic * (
      ${f(o.firstSway)} * sin(x * ${f(o.firstFrequency)} + ${f(o.firstPhase)})
      + ${f(o.firstDetail)} * sin(x * ${f(o.firstDetailFrequency)}));
    float firstEnd = firstStart + ${f(p.firstEnd - p.firstStart)} + organic * ${f(o.firstRoundWidth)};
    float secondEnd = ${f(p.secondEnd)} - organic * (
      ${f(o.secondInset)} + ${f(o.secondSway)} * sin(x * ${f(o.secondFrequency)} + ${f(o.secondPhase)}));
    float secondStart = secondEnd - ${f(p.secondEnd - p.secondStart)} - organic * ${f(o.secondRoundWidth)};
    float roundedDrop = ${f(p.firstDrop)} * smoothstep(firstStart, firstEnd, t)
      + ${f(1 - p.firstDrop)} * smoothstep(secondStart, secondEnd, t);
    float drop = beforeDrop + (roundedDrop - beforeDrop) * organic;
    float stepped = top - (top - ${f(p.lower)}) * drop;
    return clamp(mix(stepped, old, ramp), ${f(p.lower)}, ${f(p.upper)});
  }`;
}
export function hashKey(key: string): number {
  let value = 2166136261;
  for (let i = 0; i < key.length; i++) value = Math.imul(value ^ key.charCodeAt(i), 16777619);
  return value >>> 0;
}
/** Authored blue-noise root offsets, not rows, rings or per-status platforms.
 * Tables cover the unchanged STAGE_RENDER_LIMITS. No runtime packing/allocation.
 * Key variation stays <= .015 per axis, preserving the authored separation.
 * The upper lane z=1.25 and both lower ramps are kept outside idle footprints.
 */
const ORGANIC_SLOTS: Record<BayStage, readonly (readonly [number, number])[]> = {
  arriving: [
    [-0.518, -0.134],
    [1.402, 1.144],
    [-2.201, -0.633],
    [1.126, -1.448],
    [2.186, -0.431],
    [-2.188, 0.972],
    [-1.103, -1.402],
    [0.825, -0.149],
    [0.144, 1.589],
    [2.324, 0.613],
    [-1.521, 0.194],
    [2.237, -1.45],
  ],
  "setting-up": [
    [-0.56, 0.002],
    [0.687, 0.79],
    [1.971, 0.383],
    [-1.986, 0.481],
    [-1.175, 1.562],
    [1.044, -1.044],
    [-1.771, -1.042],
    [1.656, 1.691],
    [-0.019, 1.626],
    [2.091, -0.739],
    [-0.738, -1.008],
    [0.44, -0.199],
  ],
  reviewing: [
    [-0.505, 0.074],
    [-3.103, -1.435],
    [2.295, -1.511],
    [1.105, 0.37],
    [-2.014, -0.718],
    [1.043, -1.7],
    [2.343, -0.291],
    [-2.972, 0.656],
    [-1.025, -1.75],
    [-1.25, 0.68],
    [0.525, -0.528],
    [1.511, -0.711],
    [3.06, -0.941],
    [3.046, 0.659],
    [-1.108, -0.72],
    [0.24, 0.68],
    [-2.238, -1.75],
    [-2.878, -0.404],
    [-2.108, 0.341],
    [1.971, 0.68],
  ],
  publishing: [
    [-0.55, 0],
    [0.655, 1.347],
    [1.551, -0.54],
    [-1.018, 1.255],
    [-1.927, -0.727],
    [1.973, 1.546],
    [-2.188, 0.58],
    [0.374, -0.714],
    [2.341, 0.376],
    [-2.083, 1.695],
    [-0.867, -1.026],
    [0.818, 0.296],
  ],
  applying: [
    [-0.526, -0.032],
    [0.731, -0.5],
    [-2.065, 0.343],
    [2.05, 0.772],
    [-1.842, -1.057],
    [2.05, -1.146],
    [0.537, 0.771],
    [-0.753, -1.036],
    [-1.143, 0.78],
    [1.702, -0.187],
  ],
  repairing: [
    [-0.671, 0.117],
    [0.933, 1.021],
    [1.252, -1.215],
    [-1.045, -1.23],
    [-1.181, 1.042],
    [0.73, -0.059],
    [-0.135, 0.985],
    [-0.062, -0.702],
  ],
  completed: [
    [-0.55, 0.15],
    [3.505, -0.62],
    [2.194, 1.343],
    [-2.811, 0.847],
    [0.878, -0.075],
    [-3.321, -0.601],
    [3.474, 1.38],
    [-1.925, -0.803],
    [0.714, 1.231],
    [2.139, -0.798],
    [-1.322, 1.365],
    [-1.836, 0.329],
    [2.731, 0.065],
    [-0.916, -0.95],
    [-0.304, 1.296],
    [1.773, 0.414],
    [3.7, 0.385],
    [0.074, -0.703],
    [-3.7, 0.346],
    [-3.7, 1.366],
  ],
  failed: [
    [-0.568, 0.175],
    [2.567, 0.57],
    [0.998, -0.427],
    [-3.193, -0.011],
    [1.197, 1.38],
    [-1.802, -0.262],
    [3.197, -0.949],
    [-1.517, 1.151],
    [3.558, 1.332],
    [-3.009, 1.38],
    [-0.108, 1.361],
    [3.624, 0.146],
    [1.992, -0.907],
    [-0.973, -0.95],
    [-2.651, -0.944],
    [-3.681, -0.907],
    [0.007, -0.668],
    [0.437, 0.499],
    [1.557, 0.426],
    [-2.367, 0.587],
  ],
};

/** Area occupancy grows without moving landmarks or using a history-sized array. */
export function actorSlot(stage: BayStage, key: string, ordinal: number, count: number): Point3 {
  const center = STAGE_CENTERS[stage],
    seed = hashKey(key);
  const slot = ORGANIC_SLOTS[stage][ordinal];
  if (count > 1 && slot) {
    const x = center.x + slot[0] + ((seed % 101) / 100 - 0.5) * 0.03;
    const z = center.z + slot[1] + (((seed >>> 8) % 101) / 100 - 0.5) * 0.03;
    return { x, y: groundHeight(x, z), z };
  }
  // Preserve the exact one-worker position/jitter used by the nearby escort
  // fixture. Out-of-contract ordinals retain the old finite fallback too.
  const terminal = stage === "completed" || stage === "failed";
  const columns =
    terminal && count > 10
      ? count > 15
        ? 7
        : 6
      : Math.min(stage === "reviewing" ? 7 : 5, Math.max(2, Math.ceil(Math.sqrt(count * 1.35))));
  const rows = Math.ceil(count / columns),
    column = ordinal % columns,
    row = Math.floor(ordinal / columns);
  const stride = stage === "reviewing" ? 1.18 : 1.1;
  const x = center.x + (column - (columns - 1) / 2) * stride + ((seed % 101) / 100 - 0.5) * 0.28;
  const z =
    center.z +
    (terminal ? 0.15 : 0) +
    (row - (rows - 1) / 2) * stride +
    (((seed >>> 8) % 101) / 100 - 0.5) * 0.28;
  return { x, y: groundHeight(x, z), z };
}

/** The low lookout joins the unoccupied inland shoulder; actor ground stays unchanged. */
export function lookoutHeight(x: number, z: number): number {
  const smooth = (a: number, b: number, value: number) => {
    const t = Math.max(0, Math.min(1, (value - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  const distance = Math.hypot(x - MASTER_REST.x, z - MASTER_REST.z);
  const disk = 1 - smooth(1.24, 2.03, distance);
  const ramp =
    z >= MASTER_REST.z && z <= 0.7
      ? (1 - smooth(-1.8, 0.7, z)) *
        (1 - smooth(x < 0 ? 1.85 : 1.3, x < 0 ? 2.35 : 1.5, Math.abs(x)))
      : 0;
  const rise = MASTER_REST.y - groundHeight(MASTER_REST.x, MASTER_REST.z);
  // Minimal matched terrain/motion change: keep the exact front disk, ramp,
  // MASTER_REST and patrol heights, but continue the back of the rise inland.
  // Active actors remain outside |x| < 2.03, z < -2.6. Broaden only beyond -8.2.
  const inlandHalfWidth = 2.03 + (1 - smooth(-13, -8.2, z)) * 4.5;
  const across = Math.min(1, Math.abs(x - MASTER_REST.x) / inlandHalfWidth);
  // A rounded, fading dune connection: not a flat raised ribbon with parallel walls.
  const inland =
    z < MASTER_REST.z
      ? (1 - across * across) ** 2 *
        Math.exp((z - MASTER_REST.z) / 6) *
        (1 - smooth(MASTER_REST.z - 1.2, MASTER_REST.z, z))
      : 0;
  // Lower only the unoccupied rear connection, never the chair disk/front ramp.
  // This reveals the existing round rear skirt without making a pedestal/island.
  // Support: -8.2 < z < -3.8, |x| < 2.03; the connection remains >=48% of itself.
  const rearShoulder = smooth(-8.2, -5.2, z) * (1 - smooth(-4.2, -3.8, z));
  return groundHeight(x, z) + rise * Math.max(disk, ramp, inland * (1 - 0.52 * rearShoulder));
}
