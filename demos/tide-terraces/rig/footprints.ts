import * as THREE from "three";
import { createDisposalScope } from "./lifecycle.ts";
import type { Point3 } from "./types.ts";

/** Presentation-only touchdown, in world space; never a body breadcrumb or backend event. */
export interface SandFootfall extends Point3 {
  heading: number; // World yaw of the foot-forward axis.
  size: number; // World-space mark length, bounded by the renderer.
  strength: number; // 0..1.
  kind: "master" | "worker";
  normal?: Readonly<Point3>; // Actual support normal; absent means flat.
}
export type SandFootfallSink = (contact: Readonly<SandFootfall>, time: number) => void;

export const FOOTPRINT_LIMITS = {
  capacity: 384,
  lifetime: 5,
  hold: 0.65,
  peakOpacity: 0.68,
  // Keep quick six-legged contacts readable as scuffs rather than solid rails.
  // This thins real touchdowns only; the independent master lane is unchanged.
  workerBurst: 12,
  masterBurst: 8,
  workerRate: 24,
  masterRate: 12,
  maxRefillDelta: 0.1,
  lift: 0.006,
  minSize: 0.045,
  workerMaxSize: 0.24,
  masterMaxSize: 0.36,
} as const;

interface Candidate extends SandFootfall {
  normal: Point3; // Owned numeric copy, never an emitter-owned object.
  rank: number;
}
interface Lane {
  start: number;
  end: number;
  cursor: number;
  count: number;
  tokens: number;
  rate: number;
  limited: boolean;
  limitedFrames: number;
  pending: Candidate[];
}
const bounded = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));
const increment = (n: number) => Math.min(Number.MAX_SAFE_INTEGER, n + 1);

/** No sampled IDs. Spatial/time mixing prevents stable caller-order preference under load. */
function rankContact(contact: Readonly<SandFootfall>, time: number): number {
  let hash = 2166136261;
  for (const value of [contact.x, contact.y, contact.z, contact.heading, time]) {
    hash = Math.imul(hash ^ Math.round(value * 10_000), 16777619);
    hash ^= hash >>> 16;
  }
  return hash >>> 0;
}
function compareRank(a: Candidate, b: Readonly<SandFootfall>, rank: number): number {
  return a.rank - rank || a.x - b.x || a.y - b.y || a.z - b.z || a.heading - b.heading;
}
function sameContact(a: Candidate, b: Readonly<SandFootfall>): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z && a.heading === b.heading;
}

/**
 * One bounded, texture-free quad batch. Call stamp for actual contacts BEFORE
 * update(time), once per presentation frame. update seals that timestamp:
 * repeated/frozen renders cannot create another batch. Time is scene seconds,
 * never Date.now/performance.now. clear retains the sealed-clock watermark.
 *
 * Position is the emitter's actual world-space ground contact. An optional
 * actual support normal determines the receiving plane; omission means flat.
 * No heightfield lookup or body projection: grounding belongs to the emitter.
 */
export function createFootprints(requestedCapacity: number = FOOTPRINT_LIMITS.capacity) {
  const capacity = Number.isFinite(requestedCapacity)
    ? bounded(Math.floor(requestedCapacity), 0, FOOTPRINT_LIMITS.capacity)
    : FOOTPRINT_LIMITS.capacity;
  const masterCapacity = capacity === 0 ? 0 : Math.max(1, Math.floor(capacity / 6));
  const scope = createDisposalScope();
  try {
    const geometry = new THREE.PlaneGeometry(1, 1);
    scope.defer(() => geometry.dispose());
    geometry.rotateX(-Math.PI / 2);
    const opacities = new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1);
    opacities.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute("footOpacity", opacities);
    const material = new THREE.ShaderMaterial({
      name: "bay-two-toed-sand-indent",
      uniforms: {
        uCore: { value: new THREE.Color(0x554430) },
        uRim: { value: new THREE.Color(0x8b7250) },
      },
      vertexShader: /* glsl */ `
        attribute float footOpacity;
        varying vec2 vFoot;
        varying float vOpacity;
        void main() {
          // Rotated PlaneGeometry has +z forward at uv.y=0.
          vFoot = vec2(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
          vOpacity = footOpacity;
          gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uCore;
        uniform vec3 uRim;
        varying vec2 vFoot;
        varying float vOpacity;
        float oval(vec2 p, vec2 center, vec2 radius) {
          return (length((p - center) / radius) - 1.0) * min(radius.x, radius.y);
        }
        void main() {
          // Two long toes joining a compact heel: a split tip, not a glowing dot.
          vec2 p = vFoot * vec2(0.5, 0.7);
          float heel = oval(p, vec2(0.0, -0.30), vec2(0.32, 0.32));
          float leftToe = oval(p, vec2(-0.23, 0.20), vec2(0.19, 0.46));
          float rightToe = oval(p, vec2(0.23, 0.20), vec2(0.19, 0.46));
          float shape = min(heel, min(leftToe, rightToe));
          float aa = clamp(fwidth(shape), 0.012, 0.12);
          float mask = 1.0 - smoothstep(-aa, aa, shape);
          float inset = 1.0 - smoothstep(-0.085, -0.015, shape);
          float alpha = mask * vOpacity * mix(0.55, 1.0, inset);
          if (alpha < 0.001) discard;
          // The muted rim is INSIDE the foot silhouette, never a halo or emission.
          gl_FragColor = vec4(mix(uRim, uCore, inset), alpha);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: THREE.FrontSide,
      blending: THREE.NormalBlending,
      fog: false,
    });
    scope.defer(() => material.dispose());
    const mesh = new THREE.InstancedMesh(geometry, material, capacity);
    scope.defer(() => mesh.dispose());
    mesh.name = "bay-grounded-footprints";
    mesh.frustumCulled = false;
    mesh.renderOrder = 2; // After soft shadows; still depth-tested against opaque water/props.
    mesh.count = 0;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const born = new Float64Array(capacity);
    born.fill(-Infinity);
    const strength = new Float32Array(capacity);
    const normal = new THREE.Vector3();
    const forward = new THREE.Vector3();
    const right = new THREE.Vector3();
    const scale = new THREE.Vector3();
    const matrix = new THREE.Matrix4();
    function lane(start: number, end: number, burst: number, rate: number): Lane {
      const count = Math.min(end - start, burst);
      return {
        start,
        end,
        cursor: start,
        count: 0,
        tokens: count,
        rate: Math.min(rate, (end - start) / FOOTPRINT_LIMITS.lifetime),
        limited: false,
        limitedFrames: 0,
        pending: Array.from({ length: count }, (): Candidate => ({
          x: 0,
          y: 0,
          z: 0,
          heading: 0,
          size: 0,
          strength: 0,
          kind: "worker",
          normal: { x: 0, y: 1, z: 0 },
          rank: 0,
        })),
      };
    }
    const masters = lane(
      0,
      masterCapacity,
      FOOTPRINT_LIMITS.masterBurst,
      FOOTPRINT_LIMITS.masterRate,
    );
    const workers = lane(
      masterCapacity,
      capacity,
      FOOTPRINT_LIMITS.workerBurst,
      FOOTPRINT_LIMITS.workerRate,
    );
    const lanes = [masters, workers];
    let clock = -Infinity;
    let pendingTime = -Infinity;
    let accepted = 0;
    let active = 0;
    let masterActive = 0;
    let disposed = false;
    function readNormal(value: Readonly<Point3> | undefined): boolean {
      if (value === undefined) {
        normal.set(0, 1, 0);
        return true;
      }
      if (!value || ![value.x, value.y, value.z].every(Number.isFinite) || value.y <= 0)
        return false;
      // Scale before normalizing: valid large/small vectors must not overflow
      // or underflow Vector3.lengthSq(). Reject a lost upward component.
      const scale = Math.max(Math.abs(value.x), value.y, Math.abs(value.z));
      normal.set(value.x / scale, value.y / scale, value.z / scale);
      const length = Math.hypot(normal.x, normal.y, normal.z);
      normal.set(normal.x / length, normal.y / length, normal.z / length);
      return normal.y > 0;
    }

    function valid(contact: Readonly<SandFootfall>, time: number): boolean {
      if (!Number.isFinite(time) || time < 0 || time > 1e12) return false;
      if (contact.kind !== "worker" && contact.kind !== "master") return false;
      if (
        ![contact.x, contact.y, contact.z, contact.heading, contact.size, contact.strength].every(
          Number.isFinite,
        )
      )
        return false;
      if (Math.max(Math.abs(contact.x), Math.abs(contact.y), Math.abs(contact.z)) > 10_000)
        return false;
      if (contact.size <= 0 || contact.strength <= 0) return false;
      return readNormal(contact.normal);
    }
    function resetPending(): void {
      for (const queue of lanes) {
        queue.count = 0;
        queue.limited = false;
      }
      pendingTime = -Infinity;
    }
    function stamp(contact: Readonly<SandFootfall>, time: number): void {
      if (disposed || time <= clock || time < pendingTime || !valid(contact, time)) return;
      if (time !== pendingTime) {
        // A caller skipped update: drop its old batch, never replay it later.
        resetPending();
        pendingTime = time;
      }
      const queue = contact.kind === "master" ? masters : workers;
      if (queue.pending.length === 0) return;
      for (let i = 0; i < queue.count; i++) {
        if (sameContact(queue.pending[i]!, contact)) return;
      }
      const rank = rankContact(contact, time);
      let index = queue.count;
      if (queue.count === queue.pending.length) {
        queue.limited = true;
        index = 0;
        for (let i = 1; i < queue.count; i++) {
          if (compareRank(queue.pending[i]!, queue.pending[index]!, queue.pending[index]!.rank) > 0)
            index = i;
        }
        if (compareRank(queue.pending[index]!, contact, rank) <= 0) return;
      } else queue.count++;
      // Copy only numeric presentation fields. No retained contact objects/IDs.
      const target = queue.pending[index]!;
      target.x = contact.x;
      target.y = contact.y;
      target.z = contact.z;
      target.heading = contact.heading;
      target.size = contact.size;
      target.strength = contact.strength;
      target.kind = contact.kind;
      target.rank = rank;
      target.normal.x = normal.x;
      target.normal.y = normal.y;
      target.normal.z = normal.z;
    }
    function place(contact: Candidate, slot: number, time: number): boolean {
      normal.set(contact.normal.x, contact.normal.y, contact.normal.z);
      const heading = contact.heading % (Math.PI * 2);
      const sine = Math.sin(heading),
        cosine = Math.cos(heading);
      // The multiplied form avoids division by a nearly horizontal support
      // normal while retaining the foot's horizontal yaw in the tangent plane.
      forward.set(normal.y * sine, -(normal.x * sine + normal.z * cosine), normal.y * cosine);
      const length = Math.hypot(forward.x, forward.y, forward.z);
      if (!Number.isFinite(length) || length === 0) return false;
      forward.set(forward.x / length, forward.y / length, forward.z / length);
      right.crossVectors(normal, forward).normalize();
      const maxSize =
        contact.kind === "master" ? FOOTPRINT_LIMITS.masterMaxSize : FOOTPRINT_LIMITS.workerMaxSize;
      const size = bounded(contact.size, FOOTPRINT_LIMITS.minSize, maxSize);
      matrix.makeBasis(right, normal, forward);
      matrix.scale(scale.set(size * 0.72, 1, size));
      matrix.setPosition(
        contact.x + normal.x * FOOTPRINT_LIMITS.lift,
        contact.y + normal.y * FOOTPRINT_LIMITS.lift,
        contact.z + normal.z * FOOTPRINT_LIMITS.lift,
      );
      mesh.setMatrixAt(slot, matrix);
      born[slot] = time;
      strength[slot] = bounded(contact.strength, 0, 1);
      accepted = increment(accepted);
      return true;
    }
    function freeSlot(queue: Lane, time: number): number {
      for (let i = 0; i < queue.end - queue.start; i++) {
        const slot = queue.start + ((queue.cursor - queue.start + i) % (queue.end - queue.start));
        if (time - born[slot]! >= FOOTPRINT_LIMITS.lifetime) {
          queue.cursor = slot + 1 < queue.end ? slot + 1 : queue.start;
          return slot;
        }
      }
      return -1;
    }
    function update(time: number): void {
      if (disposed || !Number.isFinite(time) || time < 0 || time > 1e12 || time <= clock) return;
      const delta = Number.isFinite(clock)
        ? Math.min(time - clock, FOOTPRINT_LIMITS.maxRefillDelta)
        : 0;
      let matricesChanged = false;
      for (const queue of lanes) {
        queue.tokens = Math.min(queue.pending.length, queue.tokens + delta * queue.rate);
        if (pendingTime === time) {
          // At most 12/8 entries: select the lowest rank first without a new array.
          for (let i = 0; i < queue.count; i++) {
            let best = i;
            for (let j = i + 1; j < queue.count; j++) {
              if (
                compareRank(queue.pending[j]!, queue.pending[best]!, queue.pending[best]!.rank) < 0
              )
                best = j;
            }
            const candidate = queue.pending[best]!;
            queue.pending[best] = queue.pending[i]!;
            queue.pending[i] = candidate;
            if (queue.tokens < 1) {
              queue.limited = true;
              break;
            }
            const slot = freeSlot(queue, time);
            if (slot < 0) {
              queue.limited = true;
              break;
            }
            if (place(candidate, slot, time)) {
              queue.tokens -= 1;
              matricesChanged = true;
            }
          }
          if (queue.limited) queue.limitedFrames = increment(queue.limitedFrames);
        }
      }
      clock = time;
      // Expire skipped batches rather than generating late/catch-up contacts.
      if (pendingTime <= time) resetPending();
      active = masterActive = 0;
      let opacityChanged = false;
      for (let i = 0; i < capacity; i++) {
        const age = time - born[i]!;
        let alpha = 0;
        if (age >= 0 && age < FOOTPRINT_LIMITS.lifetime) {
          const t = bounded(
            (age - FOOTPRINT_LIMITS.hold) / (FOOTPRINT_LIMITS.lifetime - FOOTPRINT_LIMITS.hold),
            0,
            1,
          );
          alpha = FOOTPRINT_LIMITS.peakOpacity * strength[i]! * (1 - t * t * (3 - 2 * t));
          active++;
          if (i < masterCapacity) masterActive++;
        } else born[i] = -Infinity;
        const value = Math.fround(alpha);
        if (opacities.getX(i) !== value) {
          opacities.setX(i, value);
          opacityChanged = true;
        }
      }
      // Stable slot addressing: bounded max two triangles per slot, no history-sized data.
      mesh.count = active > 0 ? capacity : 0;
      if (matricesChanged) mesh.instanceMatrix.needsUpdate = true;
      if (opacityChanged) opacities.needsUpdate = true;
    }
    function clear(): void {
      if (disposed) return;
      // Seal an in-flight time too: clearing must not permit replay at that timestamp.
      clock = Math.max(clock, pendingTime);
      resetPending();
      born.fill(-Infinity);
      strength.fill(0);
      if (active > 0) {
        opacities.array.fill(0);
        opacities.needsUpdate = true;
      }
      active = masterActive = 0;
      mesh.count = 0;
      for (const queue of lanes) queue.tokens = 0;
    }
    return {
      mesh,
      stamp,
      update,
      clear,
      get stats() {
        return {
          capacity,
          active,
          masterActive,
          workerActive: active - masterActive,
          accepted,
          pending: masters.count + workers.count,
          masterCapacity,
          workerCapacity: capacity - masterCapacity,
          masterLimitedFrames: masters.limitedFrames,
          workerLimitedFrames: workers.limitedFrames,
          disposed,
        };
      },
      dispose(): void {
        if (disposed) return;
        clear();
        disposed = true;
        mesh.removeFromParent();
        scope.dispose();
      },
    };
  } catch (error) {
    scope.dispose();
    throw error;
  }
}
