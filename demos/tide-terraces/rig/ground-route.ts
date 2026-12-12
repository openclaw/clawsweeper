import { bodyTravelHeading, workerAnatomy, type GroundTravelMode } from "./worker-anatomy.ts";
import { groundHeight, lookoutHeight, TERRACE_PROFILE } from "./layout.ts";
import type { Point3 } from "./types.ts";
const clamp = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);
const ease = (n: number) => n * n * (3 - 2 * n);
const at = (x: number, z: number): Point3 => ({ x, z, y: groundHeight(x, z) });
function nearestRamp(x: number): number {
  return TERRACE_PROFILE.rampCenters.reduce((best, value) =>
    Math.abs(x - value) < Math.abs(x - best) ? value : best,
  );
}
/** Waypoints for presentation only. Status, endpoints, admission and clocks are untouched. */
export function terraceRoutePoints(a: Point3, b: Point3): readonly Point3[] {
  if (a.z >= TERRACE_PROFILE.end && b.z >= TERRACE_PROFILE.end) return [a, b];
  const toUpperLane = (p: Point3): Point3[] => {
    if (p.z <= TERRACE_PROFILE.sculptStart) return [p, at(p.x, 1.25)];
    const x = nearestRamp(p.x);
    return p.z >= TERRACE_PROFILE.end
      ? [p, at(x, 4.15), at(x, 1.25)]
      : [p, at(x, p.z), at(x, 1.25)];
  };
  const raw = [...toUpperLane(a), ...toUpperLane(b).reverse()];
  return raw.filter(
    (p, i) => i === 0 || Math.hypot(p.x - raw[i - 1]!.x, p.z - raw[i - 1]!.z) > 1e-8,
  );
}
/** Arc-length sampling prevents a short ramp from being crossed in a single fast leg.
 * A previously airborne/underground actor retains the existing smooth height recovery. */
export function sampleTerraceRoute(a: Point3, b: Point3, progress: number): Point3 {
  const t = clamp(progress);
  if (t === 0) return { ...a };
  if (t === 1) return at(b.x, b.z);
  const points = terraceRoutePoints(a, b);
  const lengths = points.slice(1).map((p, i) => Math.hypot(p.x - points[i]!.x, p.z - points[i]!.z));
  const total = lengths.reduce((sum, value) => sum + value, 0);
  let remaining = t * total,
    result = at(b.x, b.z);
  for (let i = 0; i < lengths.length; i++) {
    const length = lengths[i]!;
    if (remaining <= length || i === lengths.length - 1) {
      const u = length > 0 ? clamp(remaining / length) : 1;
      const start = points[i]!,
        end = points[i + 1]!;
      result = at(start.x + (end.x - start.x) * u, start.z + (end.z - start.z) * u);
      break;
    }
    remaining -= length;
  }
  result.y += (a.y - groundHeight(a.x, a.z)) * (1 - ease(clamp(t * 3)));
  return result;
}

/** Presentation pace only. Never use these seconds for source status or admission. */
// Retain the old translation ceiling; changed topology/facing still requires
// new actual-rig contact, swept-geometry and whole-scene occupancy proof.
export const WORKER_ROUTE_SPEED = 0.6;
// Small authored crabs travel laterally at the pace exercised with all eight
// contacts through the retained ramps at15/24/30/60Hz. Public status never waits.
export const CRAB_ROUTE_SPEED = 0.3;
const WORKER_ROUTE_RAMP = 0.32;
// The real-rig pivot probe covers roughly 1.57 rad/s at its peak. Keep
// ordinary planted turns below that range instead of outrunning foot recovery.
const WORKER_TURN_RATE = 1.4;
interface WorkerRouteLeg {
  from: Readonly<Point3>;
  to: Readonly<Point3>;
  length: number;
  heading: number;
  fromHeading: number;
  at: number;
  turnSeconds: number;
  rampSeconds: number;
  travelSeconds: number;
}
export interface WorkerRoute {
  readonly speed: number;
  readonly surface: "ground" | "lookout";
  readonly from: Readonly<Point3>;
  readonly to: Readonly<Point3>;
  readonly legs: readonly WorkerRouteLeg[];
  readonly length: number;
  readonly seconds: number;
  readonly arrivalAt: number;
  readonly arrivalSeconds: number;
  readonly initialHeading: number;
  readonly arrivalHeading: number;
  readonly finalHeading: number;
}
export interface WorkerRouteFrame {
  point: Point3;
  heading: number;
  /** Actual horizontal translation, not a workflow or animation-mode inference. */
  speed: number;
}
const shortestYaw = (from: number, to: number): number =>
  Math.atan2(Math.sin(to - from), Math.cos(to - from));
function turnSeconds(from: number, to: number, rate = WORKER_TURN_RATE): number {
  const angle = Math.abs(shortestYaw(from, to));
  // smoothstep's maximum derivative is 1.5: the true peak respects the yaw cap.
  return angle < 1e-6 ? 0 : Math.max(0.18, (1.5 * angle) / rate);
}
/** Exactly the old forward corridors; no corner cutting, spline overshoot or new endpoint. */
export function workerRoutePoints(a: Point3, b: Point3): readonly Point3[] {
  const points =
    a.z > 1.8 || b.z > 1.8 ? terraceRoutePoints(a, b) : [a, at(a.x, 1.25), at(b.x, 1.25), b];
  return points.filter(
    (p, i) => i === 0 || Math.hypot(p.x - points[i - 1]!.x, p.z - points[i - 1]!.z) > 1e-8,
  );
}
/** A short planted turn separates exact straight corridors. The root has zero speed
 * at a corner instead of changing velocity direction instantaneously. No new geometry
 * is justified without real rig/crowd clearance proof, so this deliberately is NOT a spline.
 * Captured once per observed forward event; repeated snapshots retain the same plan. */
export function planWorkerRoute(
  a: Point3,
  b: Point3,
  initialHeading: number,
  finalHeading: number,
  variant = 0,
): WorkerRoute {
  return planGroundRoute(workerRoutePoints(a, b), initialHeading, finalHeading, { variant });
}

export interface GroundRouteOptions {
  variant?: number;
  /** Only an explicitly authored forward work gesture may override crab lateral travel. */
  travel?: GroundTravelMode;
  speed?: number;
  turnRate?: number;
  surface?: "ground" | "lookout";
}
/** Preserve the caller's exact cleared polyline. Plan ONCE per event, not in RAF.
 * Every heading change consumes finite planted time, including the final facing. */
export function planGroundRoute(
  points: readonly Point3[],
  initialHeading: number,
  finalHeading: number | undefined = undefined,
  options: GroundRouteOptions = {},
): WorkerRoute {
  if (points.length === 0) throw new Error("Ground route needs an endpoint");
  const a = points[0]!,
    b = points[points.length - 1]!;
  const speed =
    options.speed ??
    (workerAnatomy(options.variant ?? 0).name === "crab" ? CRAB_ROUTE_SPEED : WORKER_ROUTE_SPEED);
  const rate = options.turnRate ?? WORKER_TURN_RATE;
  if (!(Number.isFinite(speed) && speed > 0 && Number.isFinite(rate) && rate > 0))
    throw new Error("Ground route needs finite positive pace limits");
  const travelMode = options.travel ?? workerAnatomy(options.variant ?? 0).travel;
  const surface = options.surface ?? "ground";
  const height = surface === "lookout" ? lookoutHeight : groundHeight;
  const legs: WorkerRouteLeg[] = [];
  let seconds = 0,
    length = 0,
    heading = initialHeading;
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1]!,
      to = points[i]!,
      span = Math.hypot(to.x - from.x, to.z - from.z);
    if (span <= 1e-8) continue;
    const nextHeading = bodyTravelHeading(to.x - from.x, to.z - from.z, travelMode, heading);
    const turn = turnSeconds(heading, nextHeading, rate);
    // The integral of each smooth speed ramp is half its rectangular area.
    // Short legs become two back-to-back ramps, never a high-speed catch-up leg.
    const ramp = Math.min(WORKER_ROUTE_RAMP, span / speed);
    const travel = span / speed + ramp;
    legs.push({
      from: { ...from },
      to: { ...to },
      length: span,
      heading: nextHeading,
      fromHeading: heading,
      at: seconds,
      turnSeconds: turn,
      rampSeconds: ramp,
      travelSeconds: travel,
    });
    seconds += turn + travel;
    length += span;
    heading = nextHeading;
  }
  const arrivalAt = seconds,
    arrivalHeading = heading,
    endHeading =
      finalHeading === undefined ? heading : heading + shortestYaw(heading, finalHeading),
    arrivalSeconds = turnSeconds(heading, endHeading, rate);
  return {
    speed,
    surface,
    from: { ...a },
    to: { ...b },
    legs,
    length,
    seconds: Math.max(
      length === 0 && Math.abs(a.y - height(a.x, a.z)) > 1e-8 ? 0.32 : 0.001,
      seconds + arrivalSeconds,
    ),
    arrivalAt,
    arrivalSeconds,
    initialHeading,
    arrivalHeading,
    finalHeading: endHeading,
  };
}
/** Analytic integral of smoothstep velocity; no per-frame accumulator or hidden clock. */
function rampDistance(seconds: number, duration: number, speed: number): number {
  const u = clamp(seconds / duration);
  return speed * duration * (u * u * u - (u * u * u * u) / 2);
}
export function sampleWorkerRoute(plan: WorkerRoute, elapsed: number): WorkerRouteFrame {
  const time = Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
  if (time === 0) return { point: { ...plan.from }, heading: plan.initialHeading, speed: 0 };
  const height = plan.surface === "lookout" ? lookoutHeight : groundHeight;
  let travelled = 0;
  const supported = (point: Point3, distance: number): Point3 => ({
    ...point,
    // Retain rendered interruption height; neither the turn nor the first frame snaps it.
    y:
      height(point.x, point.z) +
      (plan.from.y - height(plan.from.x, plan.from.z)) *
        (1 - ease(clamp(plan.length > 0 ? (distance / plan.length) * 3 : time / 0.32))),
  });
  for (const leg of plan.legs) {
    const local = time - leg.at;
    if (local < leg.turnSeconds) {
      const u = ease(clamp(local / leg.turnSeconds));
      return {
        point: supported({ ...leg.from }, travelled),
        heading: leg.fromHeading + (leg.heading - leg.fromHeading) * u,
        speed: 0,
      };
    }
    const move = local - leg.turnSeconds;
    if (move < leg.travelSeconds) {
      const ramp = leg.rampSeconds,
        remaining = leg.travelSeconds - move;
      const distance =
        move < ramp
          ? rampDistance(move, ramp, plan.speed)
          : remaining < ramp
            ? leg.length - rampDistance(remaining, ramp, plan.speed)
            : plan.speed * (move - ramp / 2);
      const u = clamp(distance / leg.length);
      return {
        point: supported(
          at(leg.from.x + (leg.to.x - leg.from.x) * u, leg.from.z + (leg.to.z - leg.from.z) * u),
          travelled + distance,
        ),
        heading: leg.heading,
        speed: plan.speed * ease(clamp(Math.min(move, remaining) / ramp)),
      };
    }
    travelled += leg.length;
  }
  const u =
    plan.arrivalSeconds > 0 ? ease(clamp((time - plan.arrivalAt) / plan.arrivalSeconds)) : 1;
  return {
    point: supported(at(plan.to.x, plan.to.z), plan.length),
    heading: plan.arrivalHeading + (plan.finalHeading - plan.arrivalHeading) * u,
    speed: 0,
  };
}
