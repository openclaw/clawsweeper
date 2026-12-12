import { workerSwingLift } from "./worker-foot-gesture.ts";
import { Matrix4, Vector3 } from "three";
import { supportHeight as groundHeight } from "../terrain.ts";
import { workerAnatomy } from "./worker-anatomy.ts";
import type { ActorPose } from "./types.ts";
import type { SandFootfallSink } from "./footprints.ts";
import {
  solveReachableWorkerFeet,
  type WorkerLegReach,
  type WorkerForecastScratch,
} from "./reachable-worker-feet.ts";

const TAU = Math.PI * 2;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const smooth = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
const angle = (v: number) => Math.atan2(Math.sin(v), Math.cos(v));
const renderScale = (p: Readonly<ActorPose>) => clamp(p.scale, 0, 4) * clamp(p.opacity, 0, 1);
function terrainTilt(p: Readonly<ActorPose>) {
  const e = 0.04;
  const dx = (groundHeight(p.x + e, p.z) - groundHeight(p.x - e, p.z)) / (2 * e);
  const dz = (groundHeight(p.x, p.z + e) - groundHeight(p.x, p.z - e)) / (2 * e);
  const c = Math.cos(p.heading),
    s = Math.sin(p.heading);
  return {
    pitch: clamp(-Math.atan(dx * s + dz * c), -0.55, 0.55),
    roll: clamp(Math.atan(dx * c - dz * s), -0.55, 0.55),
  };
}

/** Presentation clones must retain their original pose identity, not their array slot.
 * Weak associations contain no backend IDs and do not retain expired clones. */
const sources = new WeakMap<Readonly<ActorPose>, Readonly<ActorPose>>();
export function inheritWorkerMotionIdentity<T extends ActorPose>(
  derived: T,
  source: Readonly<ActorPose>,
): T {
  sources.set(derived, sources.get(source) ?? source);
  return derived;
}

interface GaitProfile {
  reach: number;
  lift: number;
  duration: number;
  groups: readonly (readonly number[])[];
  /** Smaller, still-distributed recoveries, tried only if every primary group fails. */
  recoveryGroups?: readonly (readonly number[])[];
  roll: number;
  bob: number;
  print: number;
}
/** Every index follows workerAnatomy: negative side front-to-rear, then positive.
 * Sparse bilateral recovery is an artistic initial schedule, not a measured gait.
 * No holding/grasping appendage is a foot. Hermit's loaded four-foot rig lifts one. */
function walkingGroups(
  variant: number,
  groups: readonly (readonly (readonly [number, number])[])[],
) {
  const roles = workerAnatomy(variant).legs;
  return groups.map((group) =>
    group.map(([side, rank]) => {
      const role = roles.find((leg) => leg.side === side && leg.rank === rank);
      if (!role) throw new Error("Invalid worker walking group");
      return role.index;
    }),
  );
}
export const WORKER_GAITS: readonly GaitProfile[] = [
  {
    reach: 0.1,
    lift: 0.13,
    duration: 0.17,
    // Alternating tetrapods: four distributed supports, two on either side.
    // Eight genuine walking legs; not a six-foot insect tripod schedule.
    groups: walkingGroups(0, [
      [
        [-1, 0],
        [-1, 2],
        [1, 1],
        [1, 3],
      ],
      [
        [-1, 1],
        [-1, 3],
        [1, 0],
        [1, 2],
      ],
    ]),
    roll: 0.022,
    bob: 0.019,
    print: 0.48,
  },
  {
    reach: 0.075,
    lift: 0.095,
    duration: 0.22,
    // Three distributed supports. Real loaded-COM stability still needs proof.
    groups: walkingGroups(1, [[[-1, 0]], [[1, 1]], [[-1, 1]], [[1, 0]]]),
    roll: 0.03,
    bob: 0.01,
    print: 0.6,
  },
  {
    reach: 0.095,
    lift: 0.105,
    duration: 0.18,
    // Alternating diagonal tetrapods retain two supports on each side and
    // two separated fore/aft ranks per side throughout a complete recovery.
    groups: walkingGroups(2, [
      [
        [-1, 0],
        [-1, 2],
        [1, 1],
        [1, 3],
      ],
      [
        [-1, 1],
        [-1, 3],
        [1, 0],
        [1, 2],
      ],
    ]),
    // On a ramp transition a four-foot arc can be inadmissible even while a
    // smaller offset pair has a valid landing and all six supports retain reach.
    recoveryGroups: walkingGroups(2, [
      [
        [-1, 3],
        [1, 1],
      ],
      [
        [-1, 2],
        [1, 0],
      ],
      [
        [-1, 1],
        [1, 3],
      ],
      [
        [-1, 0],
        [1, 2],
      ],
    ]),
    roll: 0.01,
    bob: 0.012,
    print: 0.52,
  },
  {
    reach: 0.08,
    lift: 0.15,
    duration: 0.125,
    groups: walkingGroups(3, [
      [
        [-1, 2],
        [1, 1],
      ],
      [
        [-1, 1],
        [1, 0],
      ],
      [
        [-1, 0],
        [1, 2],
      ],
    ]),
    roll: 0.014,
    bob: 0.023,
    print: 0.34,
  },
];

export interface WorkerFoot {
  /** Contact/endpoint in scene world and in the supplied render root respectively. */
  world: Vector3;
  local: Vector3;
  normal: Vector3;
  from: Vector3;
  to: Vector3;
  rest: Vector3;
  clearance: number;
  swing: boolean;
  progress: number;
  duration: number;
  /** World lift captured at admission; includes a validated high-step cue. */
  swingLift?: number;
  touchdown: boolean;
  stamped: boolean;
  travelled: boolean;
}
export interface WorkerMotionFrame {
  pose: Readonly<ActorPose>;
  time: number;
  dt: number;
  seen: number;
  x: number;
  y: number;
  z: number;
  heading: number;
  scale: number;
  variant: number;
  grounded: boolean;
  main: boolean;
  fresh: boolean;
  advancing: boolean;
  feetTime: number;
  distance: number;
  cycle: number;
  speed: number;
  travel: number;
  turn: number;
  vx: number;
  vz: number;
  amount: number;
  bob: number;
  pitch: number;
  roll: number;
  supportPitch: number;
  supportRoll: number;
  nextGroup: number;
  feet: WorkerFoot[];
  inverse: Matrix4;
  /** Numeric proof diagnostics, not status/evidence claims. */
  maxReach: number;
  overspeed: boolean;
  supportPlanFailures: number;
  supportUnreachable: number;
  supportMaxExcess: number;
  /** Physical two-link violations remain separate from conservative planning reserve. */
  supportPhysicalUnreachable: number;
  supportPhysicalMaxExcess: number;
  supportHomeFailures: number;
  supportReserveRecoveries: number;
  terrainSupportScratch?: {
    local: Vector3;
    candidate: Vector3;
    best: Vector3;
    landings: Vector3[];
  };
  supportScratch?: { origin: Vector3; prediction: Vector3; trial: Vector3; landing: Vector3 };
  forecastScratch?: WorkerForecastScratch;
}
/** Requested broom-side cue only, not actual airborne/contact state.
 * Do not use this request to suppress a support group or to move a planted toe. */
export function isLiftedWorkerFoot(p: Readonly<ActorPose>, index: number): boolean {
  return (
    !p.journey &&
    (p.personality?.legLift ?? 0) > 0.01 &&
    workerAnatomy(p.variant).legs[index]?.side === -1
  );
}
function grounded(p: Readonly<ActorPose>): boolean {
  const personality = p.journey ? undefined : p.personality;
  return (
    p.motion !== "float" &&
    p.motion !== "hammock" &&
    p.motion !== "burrow" &&
    Math.abs(p.y - groundHeight(p.x, p.z)) < 0.035 * Math.max(0.2, renderScale(p)) &&
    !(p.journey && (p.journey.tuck > 0.01 || p.journey.dig > 0.01 || p.journey.peek > 0.01)) &&
    !(personality?.shellHide && personality.shellHide > 0.01)
  );
}
function makeFrame(p: Readonly<ActorPose>, time: number, main: boolean): WorkerMotionFrame {
  const variant = ((Math.trunc(p.variant) % 4) + 4) % 4;
  const seed = (((p.phase % TAU) + TAU) % TAU) / TAU;
  const support = terrainTilt(p);
  return {
    pose: p,
    time,
    dt: 0,
    seen: 0,
    x: p.x,
    y: p.y,
    z: p.z,
    heading: p.heading,
    scale: renderScale(p),
    variant,
    grounded: grounded(p),
    main,
    fresh: true,
    advancing: false,
    feetTime: NaN,
    distance: 0,
    cycle: seed,
    speed: 0,
    travel: 0,
    turn: 0,
    vx: 0,
    vz: 0,
    amount: 0,
    bob: 0,
    pitch: 0,
    roll: 0,
    supportPitch: support.pitch,
    supportRoll: support.roll,
    nextGroup: Math.floor(seed * WORKER_GAITS[variant]!.groups.length),
    feet: [],
    inverse: new Matrix4(),
    maxReach: 0,
    overspeed: false,
    supportPlanFailures: 0,
    supportUnreachable: 0,
    supportMaxExcess: 0,
    supportPhysicalUnreachable: 0,
    supportPhysicalMaxExcess: 0,
    supportHomeFailures: 0,
    supportReserveRecoveries: 0,
  };
}

/** Owned by the crowd, NOT by the shared scratch rig. O(capacity * walking feet).
 * finish drops removed/invalid/culled actors; a new object never inherits a vacated slot. */
export class WorkerLocomotion {
  private readonly states = new Map<Readonly<ActorPose>, WorkerMotionFrame>();
  private generation = 0;
  private readonly capacity: number;
  constructor(capacity: number) {
    this.capacity = Number.isFinite(capacity) ? clamp(Math.floor(capacity), 0, 257) : 0;
  }
  get size(): number {
    return this.states.size;
  }
  begin(): void {
    this.generation++;
  }
  clear(): void {
    this.states.clear();
  }
  finish(): void {
    for (const [key, value] of this.states)
      if (value.seen !== this.generation) this.states.delete(key);
  }
  sample(p: Readonly<ActorPose>, time: number, main = true): WorkerMotionFrame | undefined {
    if (!this.capacity) return undefined;
    const key = sources.get(p) ?? p;
    let s = this.states.get(key);
    const finite = Number.isFinite(time);
    const now = finite ? time : 0;
    if (!s) {
      if (this.states.size >= this.capacity) {
        for (const [old, frame] of this.states)
          if (frame.seen !== this.generation) {
            this.states.delete(old);
            break;
          }
      }
      if (this.states.size >= this.capacity) return undefined;
      s = makeFrame(p, now, main);
      this.states.set(key, s);
    } else {
      const dt = now - s.time,
        dx = p.x - s.x,
        dz = p.z - s.z;
      const distance = Math.hypot(dx, dz),
        yaw = angle(p.heading - s.heading);
      const scale = renderScale(p);
      const onGround = grounded(p);
      const variant = ((Math.trunc(p.variant) % 4) + 4) % 4;
      const movedAtFrozenTime =
        dt === 0 && (distance > 1e-8 || Math.abs(p.y - s.y) > 1e-8 || Math.abs(yaw) > 1e-8);
      const reset =
        !finite ||
        dt < 0 ||
        dt > 0.25 ||
        movedAtFrozenTime ||
        distance > Math.max(0.06, scale * 0.8) ||
        Math.abs(yaw) > 0.75 ||
        Math.abs(scale - s.scale) > Math.max(0.001, s.scale * 0.035) ||
        onGround !== s.grounded ||
        variant !== s.variant;
      if (reset) {
        s = makeFrame(p, now, main);
        this.states.set(key, s);
      } else if (dt > 0) {
        const gait = WORKER_GAITS[variant]!;
        const localScale = Math.max(0.05, scale);
        const velocity = distance / dt;
        // Ignore the idle pose's millimetric breathing drift, not intentional small steps.
        const translating = onGround && velocity > 0.012 * localScale;
        const turning = onGround && Math.abs(yaw) / dt > 0.08;
        s.dt = dt;
        s.travel = translating ? distance : 0;
        s.turn = turning ? yaw : 0;
        s.vx = translating ? dx / dt : 0;
        s.vz = translating ? dz / dt : 0;
        const previousSpeed = s.speed;
        const response = 1 - Math.exp(-dt / 0.1);
        s.speed += ((translating ? velocity : 0) - s.speed) * response;
        s.amount += ((translating || turning ? 1 : 0) - s.amount) * (1 - Math.exp(-dt / 0.14));
        s.distance += s.travel;
        // Six reach-widths per decorative body-sway cycle, NOT six legs.
        // Keep the reach planner's forecast denominator identical.
        s.cycle += (s.travel / localScale + Math.abs(s.turn) * 0.55) / (gait.reach * 6);
        s.overspeed = velocity / localScale > 3;
        // Weight shift changes rigid transforms only; no shell/limb squash or root retiming.
        const pulse = s.cycle * TAU;
        s.bob = s.amount > 1e-6 ? (-0.35 + 0.65 * Math.cos(pulse * 2)) * gait.bob * s.amount : 0;
        const acceleration = (s.speed - previousSpeed) / dt;
        s.pitch = clamp((acceleration / localScale) * 0.0035, -0.026, 0.026) * s.amount;
        s.roll =
          Math.sin(pulse) * gait.roll * s.amount - clamp((s.turn / dt) * 0.012, -0.025, 0.025);
        const support = terrainTilt(p);
        s.supportPitch = support.pitch;
        s.supportRoll = support.roll;
        s.time = now;
        s.x = p.x;
        s.y = p.y;
        s.z = p.z;
        s.heading = p.heading;
        s.scale = scale;
        s.fresh = false;
        s.advancing = true;
      } else {
        s.advancing = false;
      }
    }
    s.pose = p;
    s.main = main;
    s.seen = this.generation;
    return s;
  }
}

function supportNormal(x: number, z: number, result: Vector3): void {
  const e = 0.025;
  result
    .set(
      groundHeight(x - e, z) - groundHeight(x + e, z),
      2 * e,
      groundHeight(x, z - e) - groundHeight(x, z + e),
    )
    .normalize();
}
function support(foot: WorkerFoot, target: Vector3): void {
  target.y = groundHeight(target.x, target.z) + foot.clearance;
  supportNormal(target.x, target.z, foot.normal);
}

/** Every rest point is in the render-root's units (WORKER_FIT already applied for GLB).
 * Stance endpoints remain fixed in WORLD, then transform back through the FULL root,
 * including body weight shift, pitch, yaw, and species scale. No yaw-only foot skating. */
export function solveWorkerFeet(
  s: WorkerMotionFrame,
  root: Matrix4,
  rest: readonly Vector3[],
  reach?: readonly WorkerLegReach[],
): readonly WorkerFoot[] {
  if (
    rest.length !== workerAnatomy(s.variant).legs.length ||
    (reach && reach.length !== rest.length)
  )
    throw new Error("Worker walking rig does not match its anatomy");
  if (reach) return solveReachableWorkerFeet(s, root, rest, reach, WORKER_GAITS[s.variant]!);
  const advance = s.advancing && s.feetTime !== s.time;
  const initialize = s.fresh || s.feet.length !== rest.length;
  const profile = WORKER_GAITS[s.variant]!;
  const scale = Math.max(0.05, s.scale);
  s.inverse.copy(root).invert();
  if (initialize) {
    s.feet = rest.map((point) => {
      const world = point.clone().applyMatrix4(root);
      const foot: WorkerFoot = {
        world,
        local: point.clone(),
        normal: new Vector3(0, 1, 0),
        from: world.clone(),
        to: world.clone(),
        rest: world.clone(),
        clearance: Math.max(0, point.y) * scale,
        swing: false,
        progress: 0,
        duration: profile.duration,
        touchdown: false,
        stamped: false,
        travelled: false,
      };
      if (s.grounded) support(foot, world);
      return foot;
    });
    s.fresh = false;
  }
  for (let i = 0; i < s.feet.length; i++) {
    const f = s.feet[i]!;
    f.rest.copy(rest[i]!).applyMatrix4(root);
    if (s.grounded) support(f, f.rest);
    if (advance || initialize) {
      f.touchdown = false;
      f.stamped = false;
    }
    if (!s.grounded) {
      // Air/burrow/taxi articulation remains entirely with the existing repertoire.
      f.world.copy(f.rest);
      f.swing = false;
      f.progress = 0;
    } else if (advance && f.swing) {
      f.travelled ||= s.travel > 0;
      // A stopped crab finishes its ONE airborne recovery; it never starts an idle cycle.
      f.progress = Math.min(1, f.progress + s.dt / f.duration);
      const u = smooth(f.progress);
      f.world.lerpVectors(f.from, f.to, u);
      const floor = groundHeight(f.world.x, f.world.z) + f.clearance;
      f.world.y =
        Math.max(f.world.y, floor) +
        Math.sin(Math.PI * f.progress) ** 2 * (f.swingLift ?? profile.lift * scale);
      if (f.progress >= 1) {
        f.world.copy(f.to);
        support(f, f.world);
        f.swing = false;
        f.touchdown = f.travelled && s.travel > 0 && !s.overspeed;
      }
    }
  }
  // Preserve the existing culling envelope even if a caller supplies an impossible root speed.
  // This is an explicit diagnostic discontinuity, never a catch-up burst of contacts.
  const outOfReach = s.feet.some(
    (f) => Math.hypot(f.world.x - f.rest.x, f.world.z - f.rest.z) > 0.6 * scale,
  );
  if (outOfReach && advance && s.grounded) {
    s.overspeed = true;
    for (const f of s.feet) {
      f.world.copy(f.rest);
      f.swing = false;
      f.touchdown = false;
    }
  }
  if (
    !initialize &&
    !outOfReach &&
    advance &&
    s.grounded &&
    (s.travel > 0 || s.turn !== 0) &&
    !s.feet.some((f) => f.swing)
  ) {
    const group = profile.groups[s.nextGroup % profile.groups.length]!;
    let error = 0;
    for (const index of group) {
      const f = s.feet[index]!;
      error = Math.max(error, Math.hypot(f.world.x - f.rest.x, f.world.z - f.rest.z));
    }
    if (error > profile.reach * scale) {
      const duration = clamp(
        (profile.reach * scale * 0.7) / Math.max(s.speed, 0.05),
        0.055,
        profile.duration,
      );
      for (const index of group) {
        const f = s.feet[index]!;
        // Broom-side accent participates in the normal distributed recovery;
        // an intent flag cannot immobilize every foot on that side.
        f.from.copy(f.world);
        f.to.copy(f.rest);
        // Conservative placement lead follows ACTUAL travel, including sideways crab travel.
        const lead = Math.min(0.13 * scale, s.speed * duration * 0.55);
        const speed = Math.hypot(s.vx, s.vz);
        if (speed > 1e-6) {
          f.to.x += (s.vx / speed) * lead;
          f.to.z += (s.vz / speed) * lead;
        }
        support(f, f.to);
        f.progress = 0;
        f.duration = duration;
        f.swingLift = workerSwingLift(s.pose, index, profile.lift) * scale;
        f.swing = true;
        f.touchdown = false;
        f.travelled = s.travel > 0;
      }
      s.nextGroup++;
    }
  }
  s.maxReach = 0;
  for (const f of s.feet) {
    s.maxReach = Math.max(
      s.maxReach,
      Math.hypot(f.world.x - f.rest.x, f.world.z - f.rest.z) / scale,
    );
    f.local.copy(f.world).applyMatrix4(s.inverse);
  }
  s.feetTime = s.time;
  return s.feet;
}

/** Call AFTER actual leg articulation, not when planning the landing.
 * Rejected/unreachable IK targets, lifted gags and duplicate evaluations cannot stamp.
 * Supply an owned normal snapshot from the existing terrain at the ACTUAL endpoint;
 * the shared renderer validates it and need not invent another heightfield. */
export function commitWorkerFootfall(
  s: WorkerMotionFrame | undefined,
  index: number,
  actual: Vector3,
  heading: number,
  sink?: SandFootfallSink,
): void {
  const foot = s?.feet[index];
  if (!s || !foot || !sink || !s.main || !s.grounded || !foot.touchdown || foot.stamped) return;
  const scale = Math.max(0.05, s.scale);
  const ground = groundHeight(actual.x, actual.z);
  supportNormal(actual.x, actual.z, foot.normal);
  if (
    actual.distanceTo(foot.world) > 0.025 * scale ||
    Math.abs(actual.y - ground - foot.clearance) > 0.018 * scale ||
    foot.normal.y < 0.55 ||
    !Number.isFinite(heading)
  )
    return;
  foot.stamped = true;
  sink(
    {
      x: actual.x,
      y: ground,
      z: actual.z,
      heading,
      size: 0.3 * scale,
      strength: Math.min(1, WORKER_GAITS[s.variant]!.print + 0.25),
      kind: "worker",
      normal: { x: foot.normal.x, y: foot.normal.y, z: foot.normal.z },
    },
    s.time,
  );
}

/** Fixed-length two-link knee for the existing procedural segment batches.
 * Scratch vectors are rig-owned, with no locomotion history shared between actors.
 * Mutates target only when unreachable, allowing the actual-contact gate to reject the print. */
export function createWorkerLegSolve(hip: Vector3, neutralKnee: Vector3, neutralFoot: Vector3) {
  const l1 = hip.distanceTo(neutralKnee),
    l2 = neutralKnee.distanceTo(neutralFoot);
  const direction = new Vector3(),
    bend = new Vector3();
  const neutralBend = neutralKnee.clone().sub(hip);
  return (target: Vector3, knee: Vector3): void => {
    direction.copy(target).sub(hip);
    const requested = direction.length();
    if (requested < 1e-7) {
      knee.copy(neutralKnee);
      target.copy(neutralFoot);
      return;
    }
    direction.multiplyScalar(1 / requested);
    const distance = clamp(requested, Math.abs(l1 - l2) + 1e-5, l1 + l2 - 1e-5);
    target.copy(hip).addScaledVector(direction, distance);
    bend.copy(neutralBend).addScaledVector(direction, -neutralBend.dot(direction));
    if (bend.lengthSq() < 1e-9) bend.set(0, 1, 0).addScaledVector(direction, -direction.y);
    if (bend.lengthSq() < 1e-9) bend.set(1, 0, 0);
    bend.normalize();
    const along = (l1 * l1 - l2 * l2 + distance * distance) / (2 * distance);
    knee
      .copy(hip)
      .addScaledVector(direction, along)
      .addScaledVector(bend, Math.sqrt(Math.max(0, l1 * l1 - along * along)));
  };
}
