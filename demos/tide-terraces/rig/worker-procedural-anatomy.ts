import { Ray, Vector3, type BufferGeometry } from "three";
import { carapaceGeometry } from "./creature-geometry.ts";
import { workerAnatomy, type WalkingLegRole } from "./worker-anatomy.ts";
import { createWorkerLegReach } from "./reachable-worker-feet.ts";
import { createWorkerLegSolve } from "./worker-locomotion.ts";

/** Baked into limb coordinates BEFORE measuring lengths. The visible face, shell,
 * tail and document keep their original shape-root scale in creatures.ts. */
export function proceduralWorkerShape(variant: number): Vector3 {
  const name = workerAnatomy(variant).name;
  return new Vector3(
    name === "shrimp" ? 0.82 : name === "lobster" ? 0.9 : 1,
    1,
    name === "shrimp" || name === "lobster" ? 1.16 : 1,
  );
}

function chain(hip: Vector3, knee: Vector3, foot: Vector3) {
  const baseHip = hip.clone();
  const upperLength = hip.distanceTo(knee);
  const lowerLength = knee.distanceTo(foot);
  const endOffset = foot.clone().sub(hip);
  const solve = createWorkerLegSolve(hip, knee, foot);
  return {
    hip,
    baseHip,
    knee,
    foot,
    upperLength,
    lowerLength,
    solve(target: Vector3, actualKnee: Vector3): void {
      // The shared solver's singular fallback contains absolute neutral points.
      // Supply its translated neutral direction instead when the hip has tucked.
      if (target.distanceToSquared(hip) < 1e-14) target.copy(hip).add(endOffset);
      solve(target, actualKnee);
    },
  };
}

/** Factory-time only. Intersect the actual indexed triangles, not the ideal
 * ellipsoid: six latitude rows plus the scalloped apron change this section.
 * At hip height the body stream's stalk/lip additions are above these rays. */
function makeHipSampler(geometry: BufferGeometry) {
  const ray = new Ray();
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3(),
    hit = new Vector3();
  const position = geometry.getAttribute("position"),
    indices = geometry.index;
  const count = indices?.count ?? position.count;
  return (side: -1 | 1, y: number, z: number): number => {
    ray.origin.set(0, y, z);
    ray.direction.set(side, 0, 0);
    let surface = Infinity;
    for (let index = 0; index < count; index += 3) {
      a.fromBufferAttribute(position, indices ? indices.getX(index) : index);
      b.fromBufferAttribute(position, indices ? indices.getX(index + 1) : index + 1);
      c.fromBufferAttribute(position, indices ? indices.getX(index + 2) : index + 2);
      if (ray.intersectTriangle(a, b, c, false, hit)) {
        surface = Math.min(surface, hit.x * side);
      }
    }
    // Fail closed for missing/too-narrow real torso sections. This is not a
    // contact tolerance; all hip/test/ground-contact thresholds stay unchanged.
    if (!Number.isFinite(surface) || surface <= 0.04) {
      throw new Error("No rendered carapace section for walking hip");
    }
    return Math.min(0.385, surface * 0.85);
  };
}

/** Factory-owned scratch geometry only; no per-actor motion history lives here.
 * The crowd supplies its actual rendered body geometry. Standalone fixtures own
 * a temporary copy of that same carapace, disposed after the hip measurements. */
export function createProceduralWorkerAnatomy(variant: number, bodyGeometry?: BufferGeometry) {
  const anatomy = workerAnatomy(variant);
  const shape = proceduralWorkerShape(variant);
  const point = (x: number, y: number, z: number) => new Vector3(x, y, z).multiply(shape);
  // Pereiopod roots, front to rear. All are under the cephalothorax, not the tail.
  // Hermit's wider fore/aft support interval carries the existing rear shell.
  const ranks =
    anatomy.name === "hermit"
      ? [0.14, -0.24]
      : anatomy.name === "shrimp"
        ? [-0.025, -0.135, -0.245]
        : anatomy.name === "lobster"
          ? [0.08, -0.03, -0.14, -0.25]
          : [0.115, -0.005, -0.125, -0.245];
  const walking = (() => {
    const geometry = bodyGeometry ?? carapaceGeometry();
    try {
      const sampleHip = makeHipSampler(geometry);
      return anatomy.legs.map((role: WalkingLegRole) => {
        const z = ranks[role.rank]!;
        const middle = role.rank > 0 && role.rank < anatomy.walkingPairs - 1;
        const hipX = sampleHip(role.side, 0.444, z);
        const limb = chain(
          point(role.side * hipX, 0.444, z),
          point(role.side * (middle ? 0.608 : 0.59), 0.31, z * 1.48),
          // Exact endpoint is the mesh's distal apex. No artificial toe clearance.
          point(role.side * (middle ? 0.742 : 0.73), 0, z * 1.87),
        );
        const reach = createWorkerLegReach(limb.hip, limb.knee, limb.foot);
        return { ...limb, ...role, reach };
      });
    } finally {
      if (!bodyGeometry) geometry.dispose();
    }
  })();
  const reduced = [-1, 1].flatMap((side) =>
    Array.from({ length: anatomy.reducedPairs }, (_, rank) => ({
      ...chain(
        point(side * 0.2, 0.46, -0.18 - rank * 0.05),
        point(side * 0.345, 0.51, -0.32 - rank * 0.05),
        point(side * 0.24, 0.59, -0.37 - rank * 0.05),
      ),
      side,
      rank,
      kind: "holding" as const,
    })),
  );
  // Primary graspers keep their established paper/personality sockets. This is
  // the independent SECOND fine anterior pair of the caridean-like shrimp.
  const grasping = [-1, 1].flatMap((side) =>
    Array.from({ length: anatomy.graspingPairs - 1 }, (_, rank) => ({
      ...chain(
        point(side * 0.285, 0.405, 0.09 - rank * 0.045),
        point(side * 0.38, 0.345, 0.24),
        point(side * 0.42, 0.31, 0.41),
      ),
      side,
      rank,
      kind: "grasping" as const,
    })),
  );
  const appendages = [...reduced, ...grasping];
  const reach = walking.map((leg) => leg.reach);
  const restFeet = reach.map((leg) => leg.home);
  const all = [...walking, ...appendages];
  return {
    anatomy,
    shape,
    walking,
    reduced,
    grasping,
    appendages,
    reach,
    restFeet,
    upperRadius: anatomy.name === "shrimp" ? 0.033 : anatomy.name === "lobster" ? 0.051 : 0.059,
    lowerRadius: anatomy.name === "shrimp" ? 0.025 : anatomy.name === "lobster" ? 0.036 : 0.042,
    jointRadius: anatomy.name === "shrimp" ? 0.035 : anatomy.name === "lobster" ? 0.052 : 0.058,
    poseTorso(hide: number, duck: number): void {
      const fit = 1 - 0.62 * hide;
      const y = 0.1 * hide - 0.1 * duck;
      const z = -0.24 * hide * shape.z;
      for (const limb of all) {
        limb.hip.copy(limb.baseHip).multiplyScalar(fit);
        limb.hip.y += y;
        limb.hip.z += z;
      }
      // Geometry lengths/home directions stay fixed; the current torso-attached
      // hip is the only changed planner input. No world plant is moved here.
      for (const leg of walking) leg.reach.hip.copy(leg.hip);
    },
  };
}
