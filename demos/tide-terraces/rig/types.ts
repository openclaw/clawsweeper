import type { WorkerPersonality } from "./personality.ts";
import type { ForgottenPaperArticulation } from "./handoff-personality.ts";

import type { JourneyPaper } from "./worker-paper.ts";

/** Public visual state only. Never import private queue state into the client. */
export const ACTIVE_STAGES = [
  "arriving",
  "setting-up",
  "reviewing",
  "publishing",
  "applying",
  "repairing",
] as const;
export type ActiveStage = (typeof ACTIVE_STAGES)[number];
export type BayStage = ActiveStage | "completed" | "failed";
export type CountState = "complete" | "partial" | "unavailable";
export type QueueDisposition = "parked_exhausted" | "parked" | "retry_scheduled";
export interface BayItem {
  key: string;
  stage: BayStage;
  source: "queue" | "live" | "terminal";
  runId: number | null;
  /** Independently validated workflow host; it may differ from the target repository. */
  runRepository?: string | null;
  /** Public direct/legacy reference identity, stable across a recorded terminal event. */
  referenceKey?: string;
  outcome: "success" | "failure" | "cancelled" | null;
  retryScheduled: boolean;
  /** Closed public queue status; absent for live and terminal records. */
  queueDisposition?: QueueDisposition;
  /** Observed queue/run origin, never inferred stage-entry time. Missing means unknown. */
  startedAt?: number | null;
  timingKind?: "queue" | "run" | null;
  /** Public identifier; never a raw failure or backend key. */
  repository: string;
  number: number;
}
export interface BaySnapshot {
  state: CountState;
  observedAt: number | null;
  expiresAt?: number;
  reason: string;
  counts: Record<BayStage, number | null>;
  items: BayItem[];
  tideGeneration: number | null;
  terminalAvailable: boolean;
  recentlyWashed: BayItem[];
}
export interface Point3 {
  x: number;
  y: number;
  z: number;
}
export type ActorMotion = "idle" | "walk" | "carry" | "gesture" | "burrow" | "hammock" | "float";
/** Optional presentation-only rigid pose accents; never workflow state. */
export interface JourneyArticulation {
  /** A single existing document instance: grip, detached, or depth-hidden. */
  paper?: JourneyPaper;
  pitch: number;
  roll: number;
  tuck: number;
  dig: number;
  peek: number;
  papers: boolean;
}
export interface ActorPose extends Point3 {
  handoff?: Readonly<ForgottenPaperArticulation>;
  /** Local articulation only; never authoritative status or world placement. */
  personality?: Readonly<WorkerPersonality>;
  journey?: Readonly<JourneyArticulation>;
  heading: number;
  phase: number;
  motion: ActorMotion;
  scale: number;
  opacity: number;
  variant: number;
}
export interface SceneQuality {
  mobile: boolean;
  maxActors: number;
  pixelBudget: number;
  maxDpr: number;
}
