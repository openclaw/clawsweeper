/** Stylized decapod roles, not a claim of taxon-specific measured gait timing.
 * Walking ranks run front to rear on each side in EVERY renderer. */
export type GroundTravelMode = "lateral" | "forward";
export interface WalkingLegRole {
  readonly side: -1 | 1;
  readonly rank: number;
  readonly index: number;
}
const makeLegs = (pairs: number): readonly WalkingLegRole[] =>
  Object.freeze(
    [-1, 1].flatMap((side, sideIndex) =>
      Array.from({ length: pairs }, (_, rank) =>
        Object.freeze({ side: side as -1 | 1, rank, index: sideIndex * pairs + rank }),
      ),
    ),
  );
export const WORKER_ANATOMY = Object.freeze([
  Object.freeze({
    name: "crab",
    walkingPairs: 4,
    graspingPairs: 1,
    reducedPairs: 0,
    travel: "lateral" as const,
    legs: makeLegs(4),
  }),
  Object.freeze({
    name: "hermit",
    walkingPairs: 2,
    graspingPairs: 1,
    reducedPairs: 2,
    travel: "forward" as const,
    legs: makeLegs(2),
  }),
  Object.freeze({
    name: "lobster",
    walkingPairs: 4,
    graspingPairs: 1,
    reducedPairs: 0,
    travel: "forward" as const,
    legs: makeLegs(4),
  }),
  // Caridean-like cartoon: two fine anterior grasping pairs, three walking pairs.
  Object.freeze({
    name: "shrimp",
    walkingPairs: 3,
    graspingPairs: 2,
    reducedPairs: 0,
    travel: "forward" as const,
    legs: makeLegs(3),
  }),
]);
export function workerAnatomy(variant: number) {
  const index = Number.isFinite(variant) ? ((Math.trunc(variant) % 4) + 4) % 4 : 0;
  return WORKER_ANATOMY[index]!;
}
export const wrappedYawDelta = (from: number, to: number): number =>
  Math.atan2(Math.sin(to - from), Math.cos(to - from));
/** Body yaw is independent of path bearing. Crab lateral reversals may retain
 * body facing; callers still own finite planted turns before translation. */
export function bodyTravelHeading(
  dx: number,
  dz: number,
  mode: GroundTravelMode,
  previous: number,
): number {
  if (!Number.isFinite(previous)) previous = 0;
  if (!Number.isFinite(dx) || !Number.isFinite(dz) || Math.hypot(dx, dz) < 1e-10) return previous;
  const tangent = Math.atan2(dx, dz);
  if (mode === "forward") return previous + wrappedYawDelta(previous, tangent);
  const a = wrappedYawDelta(previous, tangent + Math.PI / 2);
  const b = wrappedYawDelta(previous, tangent - Math.PI / 2);
  return previous + (Math.abs(a) <= Math.abs(b) ? a : b);
}
