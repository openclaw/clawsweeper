import type { ActorPose } from "./types.ts";
import { workerAnatomy } from "./worker-anatomy.ts";
/** The broom cue requests a higher real recovery arc, never permission to move
 * a planted toe or strand an entire side. The accepted lift is captured for the
 * whole swing, so entering/leaving the cue cannot pop an airborne endpoint. */
export function workerSwingLift(p: Readonly<ActorPose>, index: number, ordinary: number): number {
  const raw = p.journey ? 0 : (p.personality?.legLift ?? 0);
  const cue = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
  return ordinary + (workerAnatomy(p.variant).legs[index]?.side === -1 ? 0.12 * cue : 0);
}
