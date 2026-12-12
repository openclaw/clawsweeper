import { groundHeight, TUNNEL_OUT } from "./layout.ts";
import type { Point3 } from "./types.ts";
import { PAPER_ACTOR_SCALE, workerPaperLocal } from "./worker-paper.ts";
const grounded = (x: number, z: number): Readonly<Point3> =>
  Object.freeze({ x, y: groundHeight(x, z), z });
/** New module-owned transforms; original anchors and patrol stay unchanged.
 * The first proposed inlet blocked the existing master pickup/return corridor.
 * This measured empty western pocket preserves that established feature; both
 * wells are a small paired facility, not an obstruction beside the lookout. */
export const CHUTE_ENTRY = grounded(-13.25, -1.8);
export const CHUTE_EXIT = grounded(TUNNEL_OUT.x - 1, TUNNEL_OUT.z + 1.55);
export const CHUTE_RIM_HEIGHT = 0.3;
export const CHUTE_THROAT_HEIGHT = 0.27;
/** Parent measured real shell top .48450212, eyes >=.62713497 at the .6/.76 mount.
 * Keep the proven .56 cover depth, measured from this raised dark throat plane. */
export const CHUTE_PEEK_DEPTH = 0.56 - CHUTE_THROAT_HEIGHT;
export const CHUTE_OBSTACLE_RADIUS = 0.48;
const reach = workerPaperLocal(1).z * PAPER_ACTOR_SCALE;
export const CHUTE_ENTRY_STAND = grounded(CHUTE_ENTRY.x, CHUTE_ENTRY.z - reach);
export const CHUTE_EXIT_STAND = grounded(CHUTE_EXIT.x, CHUTE_EXIT.z - reach);
export const CHUTE_TRANSFORMS = Object.freeze({
  entry: CHUTE_ENTRY,
  outlet: CHUTE_EXIT,
  entryStand: CHUTE_ENTRY_STAND,
  outletStand: CHUTE_EXIT_STAND,
  heading: 0,
  rimHeight: CHUTE_RIM_HEIGHT,
  throatHeight: CHUTE_THROAT_HEIGHT,
  obstacleRadius: CHUTE_OBSTACLE_RADIUS,
  title: "Lost-property chute",
  intent: "landmark",
  caption: "A paperwork shortcut: an observed-retry joke, never discarded backend work or results.",
} as const);
export function chuteObstacleClear(point: Readonly<Point3>, radius: number): boolean {
  return [CHUTE_ENTRY, CHUTE_EXIT].every(
    (p) => Math.hypot(point.x - p.x, point.z - p.z) >= radius + CHUTE_OBSTACLE_RADIUS,
  );
}
/** Burial line on the current dry lane; the surface seam is only a facility cue. */
export function chuteLink(progress: number): Point3 {
  const u = Math.max(0, Math.min(1, progress));
  const x = CHUTE_ENTRY.x + (CHUTE_EXIT.x - CHUTE_ENTRY.x) * u;
  const bend = Math.min(
    2.5,
    Math.hypot(CHUTE_EXIT.x - CHUTE_ENTRY.x, CHUTE_EXIT.z - CHUTE_ENTRY.z) * 0.22,
  );
  const z = CHUTE_ENTRY.z + (CHUTE_EXIT.z - CHUTE_ENTRY.z) * u + Math.sin(Math.PI * u) * bend;
  return { x, z, y: groundHeight(x, z) };
}
