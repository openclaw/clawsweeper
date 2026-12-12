import { workerAnatomy } from "./worker-anatomy.ts";
import {
  planGroundRoute,
  sampleWorkerRoute,
  CRAB_ROUTE_SPEED,
  WORKER_ROUTE_SPEED,
  type WorkerRoute,
} from "./ground-route.ts";
import {
  groundHeight,
  lookoutHeight,
  MASTER_REST,
  STAGE_CENTERS,
  TUNNEL_IN,
  TUNNEL_OUT,
  HAMMOCK,
} from "./layout.ts";
import type { BayItem, Point3 } from "./types.ts";
import {
  BREAK_NOTICE_SECONDS,
  BREAK_NOTICE_RISE_AT,
  BREAK_NOTICE_RISE_SECONDS,
  sampleBreakNotice,
} from "./handoff-personality.ts";
import { chuteObstacleClear } from "./chute-layout.ts";

export interface MasterActivity {
  walking: number;
  sweeping: number;
  resting: number;
  /** Explicit transport intent, including planted turns; not foot speed. */
  broomCarry?: number;
}
export interface MasterPose extends Point3 {
  heading: number;
  mode: "rest" | "ready" | "walk" | "sweep";
  blend: number;
  activity: MasterActivity;
}
export type EscortPhase = 0 | 1 | 2 | 3; // quiet, approach/READY, guide, empty return
const clamp = (n: number) => Math.max(0, Math.min(1, n));
const ease = (n: number) => {
  const t = clamp(n);
  return t * t * (3 - 2 * t);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const distance = (a: Point3, b: Point3) => Math.hypot(a.x - b.x, a.z - b.z);
const ground = (x: number, z: number): Point3 => ({ x, z, y: lookoutHeight(x, z) });
const point = (a: Point3, b: Point3, t: number): Point3 =>
  ground(mix(a.x, b.x, t), mix(a.z, b.z, t));
const standing: MasterActivity = { walking: 0, sweeping: 0, resting: 0, broomCarry: 1 };
function length(points: readonly Point3[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += distance(points[i - 1]!, points[i]!);
  return total;
}
/** Integral of a smooth velocity ramp: same endpoints/corridor and stop at every
 * corner, but a broad cruise rather than the old 1.5x mid-segment speed burst.
 * Peak speed is 1/(1-.18) = 1.2196 times mean, and acceleration is zero at joins.
 */
export function masterTravelEase(progress: number): number {
  const t = clamp(Number.isFinite(progress) ? progress : 0);
  const ramp = 0.18,
    speed = 1 / (1 - ramp);
  const lead = (u: number) => {
    const v = u / ramp;
    return speed * ramp * (v * v * v - 0.5 * v * v * v * v);
  };
  return t < ramp ? lead(t) : t > 1 - ramp ? 1 - lead(1 - t) : speed * (t - ramp / 2);
}

/** One measured sweep, a short loaded hold and a lighter recovery. Presentation
 * only; no event, work count or backend progress is inferred from this gesture.
 */
export function sampleMasterSweep(time: number) {
  const period = 3.8;
  const phase = ((((Number.isFinite(time) ? time : 0) % period) + period) % period) / period;
  const stroke = (p: number) =>
    p < 0.12
      ? -1
      : p < 0.62
        ? -1 + 2 * ease((p - 0.12) / 0.5)
        : p < 0.72
          ? 1
          : p < 0.96
            ? 1 - 2 * ease((p - 0.72) / 0.24)
            : -1;
  const delayed = (phase - 0.035 + 1) % 1;
  return {
    stroke: stroke(phase),
    follow: stroke(delayed),
    load: ease(phase / 0.12) * (1 - ease((phase - 0.58) / 0.14)),
  };
}

/** Authored polyline only: no smoothing outside its existing cleared segments. */
export function masterPath(points: readonly Point3[], progress: number): Point3 {
  let remaining = length(points) * clamp(progress);
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!,
      b = points[i]!,
      span = distance(a, b);
    if (remaining <= span && span > 0) return point(a, b, masterTravelEase(remaining / span));
    remaining -= span;
  }
  return { ...points[points.length - 1]! };
}
const STAND = ground(0, -1.75);
const RAMP = ground(-0.5, -0.8);
const TURN = ground(-0.5, 1.25);
const CORNER = ground(3.3, 1.25);
const EAST = ground(3.8, 0.6);
const PATROL_END = ground(4.3, -3.3);
const PATROL = [STAND, RAMP, TURN, CORNER, EAST, PATROL_END];
const MASTER_ROUTE_OPTIONS = { variant: 0, speed: 0.6, turnRate: 1, surface: "lookout" as const };
/** Forward chair egress is an explicit .85-unit work maneuver, NOT ordinary crab travel.
 * Unfold first; no body turn while seated. The lateral home approach below still
 * needs actual chair+cap+claw+broom swept proof before production integration. */
const CHAIR_OUT = planGroundRoute([ground(MASTER_REST.x, MASTER_REST.z), STAND], 0, 0, {
  ...MASTER_ROUTE_OPTIONS,
  travel: "forward",
  speed: 0.45,
});
const PATROL_OUT = planGroundRoute(PATROL, 0, 0, MASTER_ROUTE_OPTIONS);
const PATROL_BACK = planGroundRoute([...PATROL].reverse(), 0, Math.PI / 2, MASTER_ROUTE_OPTIONS);
const CHAIR_BACK = planGroundRoute(
  [STAND, ground(MASTER_REST.x, MASTER_REST.z)],
  PATROL_BACK.finalHeading,
  0,
  MASTER_ROUTE_OPTIONS,
);
export const MASTER_BEATS = Object.freeze({
  rise: 10,
  patrol: 10 + BREAK_NOTICE_RISE_SECONDS,
  sweep: 10 + BREAK_NOTICE_RISE_SECONDS + PATROL_OUT.seconds,
  returning: 20 + BREAK_NOTICE_RISE_SECONDS + PATROL_OUT.seconds,
  chair: 20 + BREAK_NOTICE_RISE_SECONDS + PATROL_OUT.seconds + PATROL_BACK.seconds,
  seated:
    20 +
    BREAK_NOTICE_RISE_SECONDS +
    PATROL_OUT.seconds +
    PATROL_BACK.seconds +
    CHAIR_BACK.seconds +
    1.4,
});
export const MASTER_CYCLE_SECONDS = MASTER_BEATS.seated + 3.2;
const BROOM_HANDOVER_SECONDS = 0.4;
function blendBroom(
  pose: MasterPose,
  from: MasterActivity,
  to: MasterActivity,
  seconds: number,
): MasterPose {
  const u = ease(seconds / BROOM_HANDOVER_SECONDS);
  pose.activity.sweeping = mix(from.sweeping, to.sweeping, u);
  pose.activity.broomCarry = mix(from.broomCarry ?? 0, to.broomCarry ?? 0, u);
  return pose;
}
function departBroom(pose: MasterPose, from: MasterActivity, seconds: number): MasterPose {
  return blendBroom(pose, from, { ...pose.activity }, seconds);
}
function routePose(route: WorkerRoute, seconds: number): MasterPose {
  const f = sampleWorkerRoute(route, seconds);
  return {
    ...f.point,
    heading: f.heading,
    mode: "walk",
    blend: 1,
    activity: { ...standing, walking: f.speed / route.speed },
  };
}
export function sampleMasterPatrol(time: number): MasterPose {
  const cycle =
    (((Number.isFinite(time) ? time : 0) % MASTER_CYCLE_SECONDS) + MASTER_CYCLE_SECONDS) %
    MASTER_CYCLE_SECONDS;
  if (cycle < MASTER_BEATS.rise || cycle >= MASTER_BEATS.seated)
    return {
      ...ground(MASTER_REST.x, MASTER_REST.z),
      heading: 0,
      mode: "rest",
      blend: 1,
      activity: { ...standing, resting: 1 },
    };
  if (cycle < MASTER_BEATS.patrol) {
    const age = cycle - MASTER_BEATS.rise;
    const f = routePose(CHAIR_OUT, Math.max(0, age - 1.2));
    return {
      ...f,
      mode: "ready",
      blend: ease(age / BREAK_NOTICE_RISE_SECONDS),
      activity: { ...f.activity, resting: 1 - ease(age / 1.2) },
    };
  }
  if (cycle < MASTER_BEATS.sweep) return routePose(PATROL_OUT, cycle - MASTER_BEATS.patrol);
  if (cycle < MASTER_BEATS.returning) {
    const blend =
      ease((cycle - MASTER_BEATS.sweep) / 0.5) * ease((MASTER_BEATS.returning - cycle) / 0.5);
    return {
      ...PATROL_END,
      heading: 0,
      mode: "sweep",
      blend,
      activity: { ...standing, sweeping: blend },
    };
  }
  if (cycle < MASTER_BEATS.chair) return routePose(PATROL_BACK, cycle - MASTER_BEATS.returning);
  const age = cycle - MASTER_BEATS.chair;
  const f = routePose(CHAIR_BACK, age);
  const resting = ease((age - CHAIR_BACK.seconds) / 1.4);
  return { ...f, mode: "ready", blend: 1 - resting, activity: { ...f.activity, resting } };
}

/** Additional conservative dynamic clearance for the EXISTING chair-to-STAND patrol segment. */
export function breakNoticeClear(obstacles: readonly Point3[]): boolean {
  if (obstacles.length > 320 || obstacles.some((p) => ![p.x, p.y, p.z].every(Number.isFinite)))
    return false;
  for (let i = 0; i <= 32; i++) {
    const p = sampleMasterPatrol(MASTER_BEATS.rise + (BREAK_NOTICE_RISE_SECONDS * i) / 32);
    if (obstacles.some((o) => distance(p, o) < 2.05)) return false;
  }
  return true;
}

// Keep the worker just beyond the existing +X broom fan, not inside the master's body.
// Offset stays in the already-cleared world corridor. Master guide alone is a
// deliberate slow forward broom gesture; regular approach/return are lateral.
// Changed yaw envelopes are NOT certified by this root-space predicate.
export const ESCORT_OFFSET = { x: 1.65, z: 0.55 };
export interface EscortPlan {
  origin: MasterPose;
  workerFrom: Point3;
  workerExit: Point3;
  approach: readonly Point3[];
  returning: readonly Point3[];
  approachSeconds: number;
  guideSeconds: number;
  returnSeconds: number;
  approachRoute: WorkerRoute;
  guideRoute: WorkerRoute;
  workerRoute: WorkerRoute;
  returnRoute: WorkerRoute;
  guideTurnSeconds: number;
  workerHeading: number;
}
function masterBeside(p: Point3): Point3 {
  return ground(p.x - ESCORT_OFFSET.x, p.z - ESCORT_OFFSET.z);
}
/** Conservative fixed obstacle envelopes include rig footprint, not only root points. */
export function escortPointClear(p: Point3, master: boolean): boolean {
  if (![p.x, p.y, p.z].every(Number.isFinite)) return false;
  if (p.x < 2.55 || p.x > 8.2 || p.z < -6.85 || p.z > -2.7) return false;
  if (Math.abs(p.y - groundHeight(p.x, p.z)) > 0.00001) return false;
  const radius = master ? 1.2 : 0.58;
  // The new persistent hatch is furniture, even when no chute gag is active.
  if (!chuteObstacleClear(p, radius)) return false;
  for (const center of Object.values(STAGE_CENTERS))
    if (Math.hypot(p.x - center.x, p.z - (center.z - 1.7)) < radius + 0.6) return false;
  for (const obstacle of [MASTER_REST, HAMMOCK, TUNNEL_IN, TUNNEL_OUT])
    if (distance(p, obstacle) < radius + 0.75) return false;
  return true;
}
function clear(points: readonly Point3[], master: boolean): boolean {
  for (let i = 1; i < points.length; i++)
    for (let j = 0; j <= 32; j++)
      if (!escortPointClear(point(points[i - 1]!, points[i]!, j / 32), master)) return false;
  return true;
}
/**
 * Deliberately partial: only an already-observed same-run publishing -> applying,
 * from the near publishing work ground, gets a short physical escort to the shared lane.
 * All other normal forward moves keep the cue + regular worker path. No dispatch/readiness logic.
 */
export function planMasterEscort(
  master: MasterPose,
  previous: BayItem,
  next: BayItem,
  from: Point3,
  workerHeading = 0,
  workerVariant = 0,
): EscortPlan | null {
  if (
    previous.key !== next.key ||
    previous.source !== "live" ||
    next.source !== "live" ||
    previous.retryScheduled ||
    next.retryScheduled ||
    previous.stage !== "publishing" ||
    next.stage !== "applying" ||
    next.outcome !== null ||
    previous.outcome !== null ||
    previous.runId === null ||
    previous.runId !== next.runId ||
    !previous.runRepository ||
    previous.runRepository !== next.runRepository ||
    (master.mode !== "walk" && master.mode !== "sweep") ||
    master.activity.resting !== 0 ||
    ![
      master.x,
      master.y,
      master.z,
      master.heading,
      master.blend,
      ...Object.values(master.activity),
      from.x,
      from.y,
      from.z,
    ].every(Number.isFinite) ||
    from.x < 4.25 ||
    from.x > 6.5 ||
    from.z < -6.2 ||
    from.z > -4.7 ||
    Math.abs(from.y - groundHeight(from.x, from.z)) > 0.00001 ||
    distance(master, from) > 4.5 ||
    !escortPointClear(master, true)
  )
    return null;
  const pickup = masterBeside(from),
    workerExit = ground(from.x, -3.3),
    drop = masterBeside(workerExit);
  const approach = [{ ...master }, ground(master.x, -3.3), ground(pickup.x, -3.3), pickup];
  const returning = [drop, ground(drop.x, -3.3), ground(master.x, -3.3), { ...master }];
  if (
    length(approach) > 5.5 ||
    !clear(approach, true) ||
    !clear([pickup, drop], true) ||
    !clear([from, workerExit], false) ||
    !clear(returning, true)
  )
    return null;
  const approachRoute = planGroundRoute(approach, master.heading, 0, MASTER_ROUTE_OPTIONS);
  // Synchronize both roots to the worker's species pace. A broom gesture is
  // never permission to outrun the crab contact ceiling established by proof.
  const guideSpeed = Math.min(
    0.45,
    workerAnatomy(workerVariant).travel === "lateral" ? CRAB_ROUTE_SPEED : WORKER_ROUTE_SPEED,
  );
  const workerRoute = planGroundRoute([from, workerExit], workerHeading, undefined, {
    variant: workerVariant,
    speed: guideSpeed,
  });
  // Worker turns while both roots wait. Then the pair translates on the exact
  // existing parallel lines; no rotated offset or hidden diagonal catch-up.
  const guideTurnSeconds = workerRoute.legs[0]?.turnSeconds ?? 0;
  const guideRoute = planGroundRoute([pickup, drop], 0, 0, {
    ...MASTER_ROUTE_OPTIONS,
    travel: "forward",
    speed: guideSpeed,
  });
  const returnRoute = planGroundRoute(returning, 0, master.heading, MASTER_ROUTE_OPTIONS);
  return {
    approachRoute,
    guideRoute,
    workerRoute,
    returnRoute,
    guideTurnSeconds,
    workerHeading,
    origin: { ...master, activity: { ...master.activity } },
    workerFrom: { ...from },
    workerExit,
    approach,
    returning,
    approachSeconds: approachRoute.seconds,
    guideSeconds: Math.max(workerRoute.seconds, guideTurnSeconds + guideRoute.seconds),
    returnSeconds: returnRoute.seconds + BROOM_HANDOVER_SECONDS,
  };
}
/** Snapshot-local visual clearance only; no future work or general avoidance simulation. */
export function escortClearOfActor(plan: EscortPlan, obstacle: Point3): boolean {
  if (![obstacle.x, obstacle.y, obstacle.z].every(Number.isFinite)) return false;
  for (const route of [
    plan.approach,
    [masterBeside(plan.workerFrom), masterBeside(plan.workerExit)],
    plan.returning,
  ])
    for (let i = 1; i < route.length; i++)
      for (let j = 0; j <= 32; j++)
        if (distance(point(route[i - 1]!, route[i]!, j / 32), obstacle) < 1.8) return false;
  for (let j = 0; j <= 32; j++)
    if (distance(point(plan.workerFrom, plan.workerExit, j / 32), obstacle) < 1.1) return false;
  return true;
}
export interface EscortSample {
  master: MasterPose;
  worker: Point3;
  workerHeading: number;
  phase: Exclude<EscortPhase, 0>;
  ready: number;
}
export function sampleMasterEscort(plan: EscortPlan, seconds: number): EscortSample {
  const t = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const returnAt = plan.approachSeconds + plan.guideSeconds;
  if (t < plan.approachSeconds)
    return {
      master:
        t === 0
          ? { ...plan.origin, activity: { ...plan.origin.activity } }
          : departBroom(routePose(plan.approachRoute, t), plan.origin.activity, t),
      worker: { ...plan.workerFrom },
      workerHeading: plan.workerHeading,
      phase: 1,
      ready: ease(t / 0.25) * ease((plan.approachSeconds - t) / 0.25),
    };
  if (t < returnAt) {
    const age = t - plan.approachSeconds;
    const worker = sampleWorkerRoute(plan.workerRoute, age);
    const master = routePose(plan.guideRoute, Math.max(0, age - plan.guideTurnSeconds));
    // The slow forward work gesture is confined to the already-authored guide.
    master.activity.sweeping = 0.7 * master.activity.walking;
    master.activity.broomCarry = 1 - master.activity.walking;
    return { master, worker: worker.point, workerHeading: worker.heading, phase: 2, ready: 0 };
  }
  const age = t - returnAt;
  const master = routePose(plan.returnRoute, age);
  if (age >= plan.returnRoute.seconds) {
    blendBroom(master, standing, plan.origin.activity, age - plan.returnRoute.seconds);
    if (age >= plan.returnSeconds) Object.assign(master, plan.origin);
  }
  return {
    master,
    worker: { ...plan.workerExit },
    workerHeading: plan.workerRoute.finalHeading,
    phase: 3,
    ready: 0,
  };
}

/** One hero slot, no queue; the ambient clock is held and resumed at its exact captured pose. */
export class BayMasterMotion {
  private offset = 0;
  private patrolTime = 0;
  private current = sampleMasterPatrol(0);
  private transfer: { plan: EscortPlan; at: number; patrolTime: number } | null = null;
  private returning: {
    from: MasterPose;
    arrivalActivity: MasterActivity;
    route: WorkerRoute;
    at: number;
    seconds: number;
    origin: MasterPose;
    patrolTime: number;
  } | null = null;
  private notice: { at: number; patrolTime: number; origin: MasterPose; progress: number } | null =
    null;
  private noticeReturn: {
    at: number;
    seconds: number;
    route: WorkerRoute;
    from: MasterPose;
    unfoldSeconds: number;
    patrolTime: number;
    origin: MasterPose;
  } | null = null;
  private noticeCueValue: ReturnType<typeof sampleBreakNotice> | null = null;
  private phaseValue: EscortPhase = 0;
  private workerValue: Point3 | null = null;
  private workerHeadingValue = 0;
  private readyValue = 0;
  get pose(): Readonly<MasterPose> {
    return this.current;
  }
  get phase(): EscortPhase {
    return this.phaseValue;
  }
  get worker(): Readonly<Point3> | null {
    return this.workerValue;
  }
  get workerHeading(): number {
    return this.workerHeadingValue;
  }
  get ready(): number {
    return this.readyValue;
  }
  get busy(): boolean {
    return (
      this.transfer !== null ||
      this.returning !== null ||
      this.notice !== null ||
      this.noticeReturn !== null
    );
  }
  get readyNoticeCue(): ReturnType<typeof sampleBreakNotice> | null {
    return this.noticeCueValue;
  }
  get readyNoticeActive(): boolean {
    return this.notice !== null;
  }
  /** Presentation bridge only. Caller must supply fresh accepted known-run evidence and clearance. */
  noticeObservedReady(now: number): boolean {
    if (
      !Number.isFinite(now) ||
      this.busy ||
      this.current.mode !== "rest" ||
      this.current.activity.resting < 0.999 ||
      this.current.activity.walking !== 0 ||
      distance(this.current, MASTER_REST) > 0.01
    )
      return false;
    this.notice = {
      at: now,
      patrolTime: this.patrolTime,
      origin: { ...this.current, activity: { ...this.current.activity } },
      progress: 0,
    };
    this.noticeCueValue = sampleBreakNotice(0);
    // No worker/READY flag is produced; this is NOT an escort admission.
    return true;
  }
  private cancelNotice(now: number): boolean {
    const notice = this.notice;
    if (!notice) return false;
    this.notice = null;
    this.noticeCueValue = null;
    if (notice.progress <= 0) {
      this.offset = now - notice.patrolTime;
      this.patrolTime = notice.patrolTime;
      this.current = notice.origin;
    } else {
      const from = { ...this.current, activity: { ...this.current.activity } };
      const route = planGroundRoute(
        [from, ground(MASTER_REST.x, MASTER_REST.z)],
        from.heading,
        0,
        MASTER_ROUTE_OPTIONS,
      );
      const unfoldSeconds = from.activity.resting * 1.2;
      this.noticeReturn = {
        at: now,
        seconds: unfoldSeconds + route.seconds + 1.4,
        route,
        from,
        unfoldSeconds,
        patrolTime: notice.patrolTime,
        origin: notice.origin,
      };
    }
    return true;
  }
  start(plan: EscortPlan, now: number): boolean {
    if (this.busy || !Number.isFinite(now)) return false;
    this.transfer = { plan, at: now, patrolTime: this.patrolTime };
    this.phaseValue = 1;
    this.workerValue = { ...plan.workerFrom };
    this.workerHeadingValue = plan.workerHeading;
    this.readyValue = 0;
    return true;
  }
  /** Cancel from the last rendered root, not an unseen future pose. Never replay the worker. */
  cancel(now: number): void {
    if (!Number.isFinite(now)) return;
    if (this.cancelNotice(now)) return;
    if (!this.transfer) return;
    const { plan, patrolTime } = this.transfer;
    const from = { ...this.current, activity: { ...this.current.activity } };
    const points = [from, ground(from.x, -3.3), ground(plan.origin.x, -3.3), plan.origin];
    const route = planGroundRoute(points, from.heading, plan.origin.heading, MASTER_ROUTE_OPTIONS);
    this.returning = {
      from,
      // A cancellation at home can have a route shorter than the departure
      // handover. Resume from its actual endpoint weights, not full carry.
      arrivalActivity: departBroom(routePose(route, route.seconds), from.activity, route.seconds)
        .activity,
      route,
      at: now,
      seconds: route.seconds + BROOM_HANDOVER_SECONDS,
      origin: plan.origin,
      patrolTime,
    };
    this.transfer = null;
    this.phaseValue = 3;
    this.workerValue = null;
    this.readyValue = 0;
  }
  update(now: number, motion: boolean): void {
    if (!motion || !Number.isFinite(now)) return;
    if (this.noticeReturn) {
      const back = this.noticeReturn;
      const age = Math.max(0, now - back.at);
      if (age < back.unfoldSeconds) {
        this.current = {
          ...back.from,
          activity: {
            ...back.from.activity,
            resting: back.from.activity.resting * (1 - ease(age / back.unfoldSeconds)),
          },
        };
      } else {
        this.current = routePose(back.route, age - back.unfoldSeconds);
        this.current.activity.resting = ease((age - back.unfoldSeconds - back.route.seconds) / 1.4);
      }
      if (now >= back.at + back.seconds) {
        this.offset = now - back.patrolTime;
        this.patrolTime = back.patrolTime;
        this.current = back.origin;
        this.noticeReturn = null;
      }
      return;
    }
    if (this.notice) {
      const notice = this.notice,
        age = Math.max(0, now - notice.at);
      this.noticeCueValue = sampleBreakNotice(age);
      notice.progress = clamp((age - BREAK_NOTICE_RISE_AT) / BREAK_NOTICE_RISE_SECONDS);
      this.current =
        age < BREAK_NOTICE_RISE_AT
          ? notice.origin
          : sampleMasterPatrol(MASTER_BEATS.rise + BREAK_NOTICE_RISE_SECONDS * notice.progress);
      if (age >= BREAK_NOTICE_SECONDS) {
        const cycle = Math.floor(notice.patrolTime / MASTER_CYCLE_SECONDS) * MASTER_CYCLE_SECONDS;
        const phase =
          ((notice.patrolTime % MASTER_CYCLE_SECONDS) + MASTER_CYCLE_SECONDS) %
          MASTER_CYCLE_SECONDS;
        this.patrolTime =
          cycle + (phase > MASTER_BEATS.rise ? MASTER_CYCLE_SECONDS : 0) + MASTER_BEATS.patrol;
        this.offset = now - this.patrolTime;
        this.current = sampleMasterPatrol(this.patrolTime);
        this.notice = null;
        this.noticeCueValue = null;
      }
      return;
    }
    if (this.returning) {
      const back = this.returning;
      this.current =
        now === back.at
          ? { ...back.from, activity: { ...back.from.activity } }
          : departBroom(routePose(back.route, now - back.at), back.from.activity, now - back.at);
      if (now >= back.at + back.route.seconds)
        blendBroom(
          this.current,
          back.arrivalActivity,
          back.origin.activity,
          now - back.at - back.route.seconds,
        );
      if (now < back.at + back.seconds) return;
      this.offset = now - back.patrolTime;
      this.current = back.origin;
      this.returning = null;
    } else if (this.transfer) {
      const { plan, at, patrolTime } = this.transfer;
      const sample = sampleMasterEscort(plan, now - at);
      this.current = sample.master;
      this.phaseValue = sample.phase;
      this.workerValue = sample.phase === 3 ? null : sample.worker;
      this.workerHeadingValue = sample.workerHeading;
      this.readyValue = sample.ready;
      if (now < at + (plan.approachSeconds + plan.guideSeconds + plan.returnSeconds)) return;
      this.offset = now - patrolTime;
      this.current = plan.origin;
      this.transfer = null;
    } else {
      this.patrolTime = now - this.offset;
      this.current = sampleMasterPatrol(this.patrolTime);
    }
    this.phaseValue = 0;
    this.workerValue = null;
    this.readyValue = 0;
  }
  dispose(): void {
    this.notice = null;
    this.noticeReturn = null;
    this.noticeCueValue = null;
    this.transfer = null;
    this.returning = null;
    this.workerValue = null;
    this.phaseValue = 0;
    this.readyValue = 0;
    this.offset = 0;
    this.patrolTime = 0;
    this.current = sampleMasterPatrol(0);
  }
}
