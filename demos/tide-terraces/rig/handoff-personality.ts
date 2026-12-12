import { wrappedYawDelta } from "./worker-anatomy.ts";
import { planGroundRoute, sampleWorkerRoute, type WorkerRoute } from "./ground-route.ts";
import type { ActorPose, BayItem, Point3 } from "./types.ts";
import type { EscortPlan } from "./master-motion.ts";
import { groundHeight } from "./layout.ts";

const clamp = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);
const ease = (n: number) => {
  const t = clamp(n);
  return t * t * (3 - 2 * t);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const span = (a: Point3, b: Point3) => Math.hypot(a.x - b.x, a.z - b.z);
const finite = (p: Point3) => [p.x, p.y, p.z].every(Number.isFinite);
/** Supplementary narrowing only; original accept/escort gates remain authoritative. */
export function knownReadyHandoff(a: Readonly<BayItem>, b: Readonly<BayItem>): boolean {
  return (
    a.key === b.key &&
    a.repository === b.repository &&
    a.number === b.number &&
    a.source === "live" &&
    b.source === "live" &&
    a.stage === "publishing" &&
    b.stage === "applying" &&
    a.outcome === null &&
    b.outcome === null &&
    !a.retryScheduled &&
    !b.retryScheduled &&
    Number.isSafeInteger(a.runId) &&
    a.runId !== null &&
    a.runId > 0 &&
    a.runId === b.runId &&
    Boolean(a.runRepository) &&
    a.runRepository === b.runRepository
  );
}
export function handoffIdentity(item: Readonly<BayItem>): string {
  return JSON.stringify([
    item.key,
    item.repository,
    item.number,
    item.source,
    item.stage,
    item.runRepository ?? null,
    item.runId,
    item.outcome,
    item.retryScheduled,
  ]);
}
export interface ForgottenPaperArticulation {
  readonly owner: "ground" | "grip";
  /** Existing single document stream; local crowd units before WORKER_FIT. */
  readonly document: Readonly<Point3>;
  readonly reach: number;
  readonly duck: number;
  readonly look: number;
}
export interface PaperRetrievalPlan {
  readonly from: Readonly<Point3>;
  readonly pickup: Readonly<Point3>;
  readonly paper: Readonly<Point3>;
  readonly heading: number;
  readonly scale: number;
  readonly seconds: number;
  readonly transferAt: number;
  readonly outbound: WorkerRoute;
  readonly returning: WorkerRoute;
  readonly reachAt: number;
  readonly returnAt: number;
}
export interface PaperRetrievalFrame {
  readonly point: Point3;
  readonly heading: number;
  readonly motion: "idle" | "walk";
  readonly phase:
    | "remember"
    | "return-for-page"
    | "reach-page"
    | "pick-up-once"
    | "rejoin"
    | "carrying";
  readonly articulation: ForgottenPaperArticulation;
}
function toLocal(
  p: Readonly<Point3>,
  origin: Readonly<Point3>,
  heading: number,
  scale: number,
): Point3 {
  const dx = p.x - origin.x,
    dz = p.z - origin.z,
    c = Math.cos(heading),
    s = Math.sin(heading);
  return {
    x: (c * dx - s * dz) / scale,
    y: (p.y - origin.y) / scale,
    z: (s * dx + c * dz) / scale,
  };
}
/** Only call after the original plan has already been admitted. Consumes its EXISTING
 * waiting window, now distance/turn paced. Never changes status or backend admission. */
export function planPaperRetrieval(
  escort: Readonly<EscortPlan>,
  worker: Readonly<ActorPose>,
  obstacles: readonly Point3[],
  workerPointClear: (p: Point3) => boolean,
  masterAt: (seconds: number) => Readonly<Point3>,
): PaperRetrievalPlan | null {
  if (
    obstacles.length > 320 ||
    !finite(worker) ||
    !Number.isFinite(worker.heading) ||
    worker.variant !== 0 ||
    // Apply the existing physical-facing gate modulo complete turns; routes
    // deliberately retain unwrapped headings for continuous planted motion.
    Math.abs(wrappedYawDelta(0, worker.heading)) > 0.4 ||
    Math.abs(worker.scale - 0.6) > 0.0001 ||
    escort.approachSeconds < 2.22 ||
    !Number.isFinite(escort.approachSeconds) ||
    span(worker, escort.workerFrom) > 0.00001 ||
    Math.abs(worker.y - groundHeight(worker.x, worker.z)) > 0.00001
  )
    return null;
  const pickup = { x: worker.x + 0.36, y: worker.y, z: worker.z - 0.14 };
  pickup.y = groundHeight(pickup.x, pickup.z);
  const paper = {
    x: pickup.x + Math.sin(worker.heading) * 0.34 * worker.scale,
    y: 0,
    z: pickup.z + Math.cos(worker.heading) * 0.34 * worker.scale,
  };
  paper.y = groundHeight(paper.x, paper.z) + 0.008;
  const from = { x: worker.x, y: worker.y, z: worker.z };
  const outbound = planGroundRoute([from, pickup], worker.heading, worker.heading, {
    variant: worker.variant,
  });
  const returning = planGroundRoute([pickup, from], worker.heading, worker.heading, {
    variant: worker.variant,
  });
  const reachAt = 0.32 + outbound.seconds;
  const transferAt = reachAt + 0.44;
  const returnAt = transferAt + 0.44;
  const seconds = returnAt + returning.seconds;
  if (seconds + 0.12 > escort.approachSeconds) return null;
  const plan: PaperRetrievalPlan = {
    from: { x: worker.x, y: worker.y, z: worker.z },
    pickup,
    paper,
    heading: worker.heading,
    scale: worker.scale,
    seconds,
    outbound,
    returning,
    reachAt,
    returnAt,
    transferAt,
  };
  return paperRetrievalClear(plan, obstacles, workerPointClear, masterAt) ? plan : null;
}
export function paperRetrievalClear(
  plan: Readonly<PaperRetrievalPlan>,
  obstacles: readonly Point3[],
  workerPointClear: (p: Point3) => boolean,
  masterAt: (seconds: number) => Readonly<Point3>,
): boolean {
  const { paper, seconds } = plan;
  if (obstacles.length > 320 || !workerPointClear({ ...paper, y: groundHeight(paper.x, paper.z) }))
    return false;
  // Same worker/static corridor predicate as the admitted escort, with extra dynamic
  // master/neighbor sampling over the complete tiny detour. No general navigation.
  for (let i = 0; i <= 64; i++) {
    const t = (seconds * i) / 64,
      sample = samplePaperRetrieval(plan, t),
      master = masterAt(t);
    if (
      !workerPointClear(sample.point) ||
      !finite(master) ||
      span(sample.point, master) < 1.7 ||
      obstacles.some((o) => !finite(o) || span(sample.point, o) < 1.35 || span(paper, o) < 0.85)
    )
      return false;
  }
  return true;
}
/** Absolute-time pose; the director owns the one-way transfer latch and cancellation. */
export function samplePaperRetrieval(
  plan: Readonly<PaperRetrievalPlan>,
  seconds: number,
): PaperRetrievalFrame {
  const t = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const route = t < plan.returnAt ? plan.outbound : plan.returning;
  const age = t < plan.returnAt ? Math.max(0, t - 0.32) : t - plan.returnAt;
  const sample = sampleWorkerRoute(route, age);
  const out = sample.point,
    heading = sample.heading;
  // One world paper and current body yaw: do not use the captured initial yaw
  // after the worker has turned, and do not add a second paper draw stream.
  const groundDocument = toLocal(plan.paper, out, heading, plan.scale);
  const lifted = ease((t - plan.transferAt) / (plan.returnAt - plan.transferAt));
  const held = { x: 0, y: 0.48, z: 0.4 };
  const document =
    t < plan.transferAt
      ? groundDocument
      : {
          x: mix(groundDocument.x, held.x, lifted),
          y: mix(groundDocument.y, held.y, lifted),
          z: mix(groundDocument.z, held.z, lifted),
        };
  const phase =
    t < 0.32
      ? "remember"
      : t < plan.reachAt
        ? "return-for-page"
        : t < plan.transferAt
          ? "reach-page"
          : t < plan.returnAt
            ? "pick-up-once"
            : t < plan.seconds
              ? "rejoin"
              : "carrying";
  return {
    point: out,
    heading,
    motion: sample.speed > 1e-6 ? "walk" : "idle",
    phase,
    articulation: {
      owner: t < plan.transferAt ? "ground" : "grip",
      document,
      reach: ease((t - plan.reachAt) / 0.44),
      duck: ease((t - plan.reachAt) / 0.28) * (1 - ease((t - plan.transferAt) / 0.44)),
      look: 0.3 * (1 - ease((t - plan.reachAt) / 0.4)),
    },
  };
}
export const BREAK_NOTICE_RISE_SECONDS = 3.5;
export const BREAK_NOTICE_SECONDS = 2.8 + BREAK_NOTICE_RISE_SECONDS;
export const BREAK_NOTICE_RISE_AT = 2.8;
export interface BreakNoticeCue {
  readonly shade: number;
  readonly notice: number;
  readonly broomLook: number;
  readonly rise: number;
  readonly phase:
    | "adjust-visor"
    | "notice-observed-handoff"
    | "long-broom-look"
    | "get-up"
    | "patrol";
}
/** A response to observed work, not a clock-invented READY or an escort admission. */
export function sampleBreakNotice(seconds: number): BreakNoticeCue {
  const t = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  return {
    shade: ease(t / 0.25) * (1 - ease((t - 0.7) / 0.3)),
    notice: ease((t - 0.75) / 0.3) * (1 - ease((t - 1.45) / 0.35)),
    broomLook: ease((t - 1.35) / 0.4) * (1 - ease((t - 2.55) / 0.35)),
    rise: ease((t - BREAK_NOTICE_RISE_AT) / BREAK_NOTICE_RISE_SECONDS),
    phase:
      t < 0.8
        ? "adjust-visor"
        : t < 1.5
          ? "notice-observed-handoff"
          : t < BREAK_NOTICE_RISE_AT
            ? "long-broom-look"
            : t < BREAK_NOTICE_SECONDS
              ? "get-up"
              : "patrol",
  };
}
