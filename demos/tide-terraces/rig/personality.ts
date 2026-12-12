import type { Point3 } from "./types.ts";
export interface WorkerPersonality {
  /** Grip targets in the existing crowd's local units, before WORKER_FIT. */
  rightGrip?: Point3 & { weight?: number };
  leftGrip?: Point3 & { weight?: number };
  /** Private per-frame prop socket token, never emitted to the DOM. */
  gripToken?: string;
  duck?: number;
  look?: number;
  legLift?: number;
  feelers?: number;
  shellHide?: number;
  /** Keeps existing shared paper stream; its two-hand IK takes precedence. */
  paper?: boolean;
  /** Explicit-selection-only additive finder reaction; never a locomotion override. */
  finderWave?: number;
  glanceYaw?: number;
}
export interface MasterPersonality {
  inspect: number;
  brush: number;
  shade?: number;
  notice?: number;
  broomLook?: number;
}
