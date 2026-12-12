import type { Point3 } from "./types.ts";

/** Exactly one owner of the EXISTING worker document instance; never an extra mesh. */
export type JourneyPaper =
  | { readonly owner: "grip"; readonly post: number }
  | { readonly owner: "hidden" }
  | { readonly owner: "free"; readonly pose: Readonly<PaperPose> };
export interface PaperPose extends Point3 {
  readonly pitch: number;
  readonly scale: number;
}
export const PAPER_ACTOR_SCALE = 0.6;
/** Shared by the real GLB grip solve, rendered document matrix and release sampler. */
export function workerPaperLocal(post = 0) {
  const u = Number.isFinite(post) ? Math.max(0, Math.min(1, post)) : 0;
  // Both byte-guarded high/low rigs reach this full posting arc without IK
  // clamping. A .16 extension exceeded the right arm; move the stand via this
  // shared transform instead of letting the claws detach from the paper.
  return { x: 0, y: 0.48 + 0.05 * u, z: 0.4 + 0.08 * u, pitch: -0.1 - 0.45 * u };
}
/** Chute release is deliberately from a zero-heading/zero-pitch settled root.
 * Its transform is the same root * documentLocal used by authored-worker-pose,
 * not an assumed GLB mesh origin. The two real grip sockets solve to this paper. */
export function releasedWorkerPaper(root: Readonly<Point3>): PaperPose {
  const local = workerPaperLocal(1),
    scale = PAPER_ACTOR_SCALE;
  return {
    x: root.x + local.x * scale,
    y: root.y + local.y * scale,
    z: root.z + local.z * scale,
    pitch: local.pitch,
    scale,
  };
}
