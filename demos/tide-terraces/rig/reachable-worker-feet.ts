import { workerSwingLift } from "./worker-foot-gesture.ts";
import { Euler, Matrix4, Quaternion, Vector3 } from "three";
import { supportHeight as groundHeight } from "../terrain.ts";
import type { WorkerFoot, WorkerMotionFrame } from "./worker-locomotion.ts";

export const REACH_FORECAST_CACHE_LIMIT = 64;
/** Actor-owned scratch, reset logically for EVERY solve invocation. No forecast
 * survives a root/pose change, and exact times are never rounded or quantized. */
export interface WorkerForecastScratch {
  root: Matrix4;
  rotation: Quaternion;
  euler: Euler;
  position: Vector3;
  scale: Vector3;
  times: Float64Array;
  matrices: Matrix4[];
  used: number;
  requests: number;
  hits: number;
  compositions: number;
  overflow: number;
}

/** Root-local units, with WORKER_FIT already applied. No mesh or link is rescaled. */
export interface WorkerLegReach {
  hip: Vector3;
  readonly authored: Vector3;
  readonly home: Vector3;
  readonly minimum: number;
  readonly maximum: number;
  /** Actual two-link bounds, distinct from the conservative planning envelope. */
  readonly physicalMinimum: number;
  readonly physicalMaximum: number;
  readonly reserve: number;
}
/** Establish a bent, reachable support posture before any travel. The old authored
 * endpoint remains the non-locomotion pose. Only hip/knee rotations change. */
export function createWorkerLegReach(hip: Vector3, knee: Vector3, toe: Vector3): WorkerLegReach {
  const l1 = hip.distanceTo(knee),
    l2 = knee.distanceTo(toe);
  const maximum = l1 + l2 - Math.min(0.04, (l1 + l2) * 0.08);
  const minimum = Math.abs(l1 - l2) + 0.002;
  const vertical = hip.y - toe.y;
  const radius = Math.sqrt(Math.max(0, maximum * maximum - vertical * vertical));
  const inner = Math.sqrt(Math.max(0, minimum * minimum - vertical * vertical));
  const dx = toe.x - hip.x,
    dz = toe.z - hip.z;
  const original = Math.hypot(dx, dz);
  // Reserve a disk around the home contact, not a generic .6-distance cutoff.
  // Keep each leg's authored direction; bend joints instead of shortening geometry.
  const spread = Math.max(inner, Math.min(original, inner + Math.max(0, radius - inner) * 0.42));
  const home = toe.clone();
  if (original > 1e-8) {
    home.x = hip.x + (dx * spread) / original;
    home.z = hip.z + (dz * spread) / original;
  }
  return {
    hip: hip.clone(),
    authored: toe.clone(),
    home,
    minimum,
    maximum,
    // Root-unit guard is at least the unchanged IK solver's 1e-5 rig-unit guard.
    physicalMinimum: Math.abs(l1 - l2) + 1e-5,
    physicalMaximum: l1 + l2 - 1e-5,
    reserve: Math.max(0, Math.min(radius - spread, inner > 0 ? spread - inner : radius)),
  };
}

const ease = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
function ground(foot: WorkerFoot, point: Vector3): void {
  point.y = groundHeight(point.x, point.z) + foot.clearance;
  const e = 0.025;
  foot.normal
    .set(
      groundHeight(point.x - e, point.z) - groundHeight(point.x + e, point.z),
      2 * e,
      groundHeight(point.x, point.z - e) - groundHeight(point.x, point.z + e),
    )
    .normalize();
}

/** A bounded scratch planner. Actor history remains in s; no target is rebased.
 * Homes/landings use bounded same-side footholds within the original limb reach,
 * before first contact or during a real swing, never during planted stance. */
export function solveReachableWorkerFeet(
  s: WorkerMotionFrame,
  root: Matrix4,
  rest: readonly Vector3[],
  reach: readonly WorkerLegReach[],
  profile: {
    reach: number;
    lift: number;
    bob: number;
    roll: number;
    duration: number;
    groups: readonly (readonly number[])[];
    recoveryGroups?: readonly (readonly number[])[];
  },
  /** Test/profiling control; false preserves identical samples with no forecast reuse. */
  cacheForecasts = true,
): readonly WorkerFoot[] {
  const advance = s.advancing && s.feetTime !== s.time;
  const initialize = s.fresh || s.feet.length !== rest.length;
  const scale = Math.max(0.05, s.scale);
  const scratch = (s.supportScratch ??= {
    origin: new Vector3(),
    prediction: new Vector3(),
    trial: new Vector3(),
    landing: new Vector3(),
  });
  const terrain = (s.terrainSupportScratch ??= {
    local: new Vector3(),
    candidate: new Vector3(),
    best: new Vector3(),
    landings: rest.map(() => new Vector3()),
  });
  if (terrain.landings.length !== rest.length) terrain.landings = rest.map(() => new Vector3());
  const { origin, prediction, trial } = scratch;
  origin.setFromMatrixPosition(root);
  const yawRate = s.dt > 0 ? s.turn / s.dt : 0;
  const moving = s.travel > 0 || s.turn !== 0;
  s.inverse.copy(root).invert();
  if (advance || initialize) {
    s.supportPlanFailures = 0;
    s.supportHomeFailures = 0;
    s.supportReserveRecoveries = 0;
  }
  s.supportUnreachable = s.supportPhysicalUnreachable = 0;
  s.supportMaxExcess = s.supportPhysicalMaxExcess = 0;

  // Forecast the same body-cycle bob, roll and point-sampled terrain tilt used
  // by the caller. Freezing these at admission consumes reserve as the body rises.
  // This changes only hypothetical transforms, never actor roots or planted feet.
  const forecast = (s.forecastScratch ??= {
    root: new Matrix4(),
    rotation: new Quaternion(),
    euler: new Euler(0, 0, 0, "YXZ"),
    position: new Vector3(),
    scale: new Vector3(),
    times: new Float64Array(REACH_FORECAST_CACHE_LIMIT),
    matrices: [],
    used: 0,
    requests: 0,
    hits: 0,
    compositions: 0,
    overflow: 0,
  });
  forecast.used = forecast.requests = forecast.hits = forecast.compositions = forecast.overflow = 0;
  forecast.scale.set(scale, scale, scale);
  const baseGround = groundHeight(s.x, s.z);
  // These are the same transform ownership branches as createCrowd: a
  // presentation may suppress ordinary sway or own pitch/roll explicitly.
  const journey = s.pose.journey;
  const handoff = journey ? undefined : s.pose.handoff;
  const personality = journey ? undefined : s.pose.personality;
  const ordinarySway = !journey && !handoff && !personality;
  const cycleRate = Math.hypot(s.vx, s.vz) / scale + Math.abs(yawRate) * 0.55;
  const {
    rotation: predictedRotation,
    euler: predictedEuler,
    position: predictedPosition,
    scale: predictedScale,
  } = forecast;
  function predict(local: Vector3, seconds: number, out: Vector3): Vector3 {
    if (seconds === 0) return out.copy(local).applyMatrix4(root);
    forecast.requests++;
    if (cacheForecasts) {
      for (let i = 0; i < forecast.used; i++) {
        if (forecast.times[i] === seconds) {
          forecast.hits++;
          return out.copy(local).applyMatrix4(forecast.matrices[i]!);
        }
      }
    }
    let predictedRoot = forecast.root;
    if (cacheForecasts && forecast.used < REACH_FORECAST_CACHE_LIMIT) {
      const index = forecast.used++;
      forecast.times[index] = seconds;
      predictedRoot = forecast.matrices[index] ??= new Matrix4();
    } else if (cacheForecasts) forecast.overflow++;
    forecast.compositions++;
    const x = s.x + s.vx * seconds,
      z = s.z + s.vz * seconds,
      heading = s.heading + yawRate * seconds;
    // Six reach-widths per decorative body-sway cycle, independent of walking
    // count or recovery-group count. Keep the exact arithmetic in sync with
    // WorkerLocomotion.sample; this is not an individual foot stride length.
    const cycle = s.cycle + (cycleRate * seconds) / (profile.reach * 6);
    const pulse = cycle * Math.PI * 2;
    const amount = s.amount + (moving ? 1 - s.amount : -s.amount) * (1 - Math.exp(-seconds / 0.14));
    const bob = (-0.35 + 0.65 * Math.cos(pulse * 2)) * profile.bob * amount;
    const roll =
      Math.sin(pulse) * profile.roll * amount - Math.max(-0.025, Math.min(0.025, yawRate * 0.012));
    const e = 0.04,
      dx = (groundHeight(x + e, z) - groundHeight(x - e, z)) / (2 * e),
      dz = (groundHeight(x, z + e) - groundHeight(x, z - e)) / (2 * e);
    const c = Math.cos(heading),
      sn = Math.sin(heading);
    const pitch = Math.max(-0.55, Math.min(0.55, -Math.atan(dx * sn + dz * c)));
    const tilt = Math.max(-0.55, Math.min(0.55, Math.atan(dx * c - dz * sn)));
    predictedPosition.set(
      x,
      s.y + groundHeight(x, z) - baseGround + (ordinarySway ? bob * scale : 0),
      z,
    );
    const bodyPitch = handoff ? 0 : (journey?.pitch ?? (personality ? 0 : s.pitch)) + pitch;
    const bodyRoll = handoff ? 0 : (journey?.roll ?? (personality ? 0 : roll)) + tilt;
    predictedRotation.setFromEuler(predictedEuler.set(bodyPitch, heading, bodyRoll, "YXZ"));
    predictedRoot.compose(predictedPosition, predictedRotation, predictedScale);
    return out.copy(local).applyMatrix4(predictedRoot);
  }
  function margin(index: number, point: Vector3, seconds: number, physical = false): number {
    const leg = reach[index]!;
    const distance = point.distanceTo(predict(leg.hip, seconds, prediction)) / scale;
    const minimum = physical ? leg.physicalMinimum : leg.minimum;
    const maximum = physical ? leg.physicalMaximum : leg.maximum;
    return Math.min(distance - minimum, maximum - distance);
  }
  function supportMargin(index: number, point: Vector3, from: number, through: number): number {
    let minimum = Infinity;
    // Validate the actual grounded point against future hips, not against a flat disk.
    const samples = through > from ? 4 : 0;
    for (let sample = 0; sample <= samples; sample++) {
      const time = samples ? from + ((through - from) * sample) / samples : from;
      minimum = Math.min(minimum, margin(index, point, time));
    }
    return minimum;
  }
  function arc(
    foot: WorkerFoot,
    destination: Vector3,
    u: number,
    out: Vector3,
    from = foot.from,
    lift = foot.swingLift ?? profile.lift * scale,
  ): Vector3 {
    out.lerpVectors(from, destination, ease(u));
    out.y =
      Math.max(out.y, groundHeight(out.x, out.z) + foot.clearance) +
      Math.sin(Math.PI * u) ** 2 * lift;
    return out;
  }
  function swingValid(
    index: number,
    foot: WorkerFoot,
    destination: Vector3,
    seconds: number,
  ): boolean {
    const debt = Math.max(0, -margin(index, foot.world, 0));
    for (let sample = 0; sample <= 8; sample++) {
      const u = sample / 8;
      arc(
        foot,
        destination,
        u,
        trial,
        foot.world,
        workerSwingLift(s.pose, index, profile.lift) * scale,
      );
      // The zero-time sample stays. A planning-margin miss is NOT physical loss.
      // Only the lifting foot may repay its existing debt during this swing;
      // debt cannot increase and must be zero at landing. No margin is changed.
      if (
        margin(index, trial, seconds * u, true) < -1e-7 ||
        margin(index, trial, seconds * u) < -debt * (1 - u) - 1e-7
      )
        return false;
    }
    return true;
  }
  function terrainHome(
    index: number,
    foot: WorkerFoot,
    placement: number,
    from: number,
    through: number,
    out: Vector3,
    swingSeconds?: number,
  ): boolean {
    const leg = reach[index]!,
      home = rest[index]!;
    let bestMargin = -Infinity;
    // Preserve the nine existing home-to-hip samples. A hip projection is not
    // a workspace boundary: its ground may already consume all vertical reserve.
    // Four extra inboard samples use no more lateral excursion than the original
    // authored outward toe. Preserve fore/aft leg order and never cross the body.
    for (let inward = 0; inward <= 12; inward++) {
      if (inward <= 8) {
        const u = inward / 8;
        terrain.local.set(
          home.x + (leg.hip.x - home.x) * u,
          home.y,
          home.z + (leg.hip.z - home.z) * u,
        );
      } else {
        const fraction = (inward - 8) / 4;
        terrain.local.set(leg.hip.x - (leg.authored.x - leg.hip.x) * fraction, home.y, home.z);
        if (terrain.local.x * leg.hip.x <= 0) continue;
      }
      predict(terrain.local, placement, terrain.candidate);
      terrain.candidate.y = groundHeight(terrain.candidate.x, terrain.candidate.z) + foot.clearance;
      const available = supportMargin(index, terrain.candidate, from, through);
      if (available < -1e-7) continue;
      if (swingSeconds !== undefined && !swingValid(index, foot, terrain.candidate, swingSeconds))
        continue;
      if (available > bestMargin) {
        bestMargin = available;
        terrain.best.copy(terrain.candidate);
      }
      // Preserve the nominal flat posture where its real terrain/horizon has
      // reserve. Otherwise look inward; prefer the smallest sufficient move.
      if (available >= Math.min(0.015, leg.reserve * 0.2)) break;
    }
    if (bestMargin >= -1e-7) {
      out.copy(terrain.best);
      return true;
    }
    // Caller records failure. This nominal output is only for first appearance
    // or rest diagnostics; a rejected landing is NEVER installed on a live foot.
    predict(home, placement, out);
    out.y = groundHeight(out.x, out.z) + foot.clearance;
    return false;
  }

  if (initialize) {
    s.feet = rest.map((local) => {
      const world = local.clone().applyMatrix4(root);
      return {
        world,
        local: local.clone(),
        normal: new Vector3(0, 1, 0),
        from: world.clone(),
        to: world.clone(),
        rest: world.clone(),
        clearance: Math.max(0, local.y) * scale,
        swing: false,
        progress: 0,
        duration: profile.duration,
        touchdown: false,
        stamped: false,
        travelled: false,
      };
    });
    s.fresh = false;
  }
  for (let index = 0; index < s.feet.length; index++) {
    const foot = s.feet[index]!;
    foot.rest.copy(rest[index]!).applyMatrix4(root);
    if (s.grounded) {
      const supported = terrainHome(index, foot, 0, 0, 0, foot.rest);
      if (!supported && (advance || initialize)) s.supportHomeFailures++;
      // Initial stance. The discontinuity below handles physical contact loss.
      if (initialize) {
        foot.world.copy(foot.rest);
        foot.from.copy(foot.world);
        foot.to.copy(foot.world);
        ground(foot, foot.world);
      }
    }
    if (initialize || advance) {
      foot.touchdown = false;
      foot.stamped = false;
    }
    if (!s.grounded) {
      foot.world.copy(foot.rest);
      foot.swing = false;
      foot.progress = 0;
    } else if (advance && foot.swing) {
      foot.travelled ||= s.travel > 0;
      const progress = foot.progress + s.dt / foot.duration;
      // 24Hz witness retained a whole extra frame at 0.9999999999999574.
      // Snap only sub-nanosecond arithmetic residue, not a physical tolerance.
      foot.progress = progress >= 1 - 1e-10 ? 1 : Math.min(1, progress);
      arc(foot, foot.to, foot.progress, foot.world);
      if (foot.progress >= 1) {
        foot.world.copy(foot.to);
        ground(foot, foot.world);
        foot.swing = false;
        foot.touchdown = foot.travelled && s.travel > 0 && !s.overspeed;
      }
    }
  }
  // A lost physical contact cannot be the start of a valid recovery arc.
  // Reset like the ordinary solver, without reporting a landing or footprint.
  const lostContact =
    !initialize &&
    advance &&
    s.grounded &&
    s.feet.some((foot, index) => margin(index, foot.world, 0, true) < -1e-7);
  if (lostContact) {
    s.overspeed = true;
    for (const foot of s.feet) {
      foot.world.copy(foot.rest);
      ground(foot, foot.world);
      foot.from.copy(foot.world);
      foot.to.copy(foot.world);
      foot.swing = false;
      foot.touchdown = false;
      foot.travelled = false;
      foot.progress = 0;
    }
  }
  if (
    !initialize &&
    !lostContact &&
    advance &&
    s.grounded &&
    moving &&
    !s.feet.some((foot) => foot.swing)
  ) {
    const reserve = Math.min(...reach.map((leg) => leg.reserve)) * scale;
    const outer = Math.max(...rest.map((point) => Math.hypot(point.x, point.z))) * scale;
    const contactSpeed = Math.hypot(s.vx, s.vz) + Math.abs(yawRate) * outer;
    const minimumDuration = Math.max(0.06, s.dt * 2);
    const duration = Math.max(
      minimumDuration,
      Math.min(profile.duration, (reserve * 0.36) / Math.max(0.02, contactSpeed)),
    );
    const horizon = profile.groups.length * (duration + s.dt);
    const ranked = profile.groups.map((_, order) => {
      const groupIndex = (s.nextGroup + order) % profile.groups.length;
      let urgency = 0,
        error = 0;
      for (const index of profile.groups[groupIndex]!) {
        const foot = s.feet[index]!,
          leg = reach[index]!;
        for (const future of [0, horizon / 2, horizon]) {
          const distance = foot.world.distanceTo(predict(leg.hip, future, prediction)) / scale;
          // Both the folded and extended limit are support constraints.
          urgency = Math.max(
            urgency,
            distance / leg.maximum,
            leg.minimum / Math.max(1e-8, distance),
          );
        }
        error = Math.max(error, Math.hypot(foot.world.x - foot.rest.x, foot.world.z - foot.rest.z));
      }
      return { groupIndex, urgency, error };
    });
    ranked.sort((a, b) => b.urgency - a.urgency);
    if (ranked.some((row) => row.urgency > 0.9 || row.error > profile.reach * scale)) {
      let accepted = false;
      const candidates = [duration, Math.max(minimumDuration, duration * 0.75), minimumDuration];
      // Bounded primary groups, then explicitly authored reduced recoveries.
      // Every candidate retains the same 13 footholds, 5 support times and
      // 9 arc/support checks. A smaller group never relaxes a contact constraint.
      const recoveryCount = ranked.length + (profile.recoveryGroups?.length ?? 0);
      for (let recovery = 0; recovery < recoveryCount; recovery++) {
        if (accepted) break;
        const primary = ranked[recovery];
        const group = primary
          ? profile.groups[primary.groupIndex]!
          : profile.recoveryGroups![recovery - ranked.length]!;
        const nextGroup = primary ? (primary.groupIndex + 1) % profile.groups.length : s.nextGroup;
        for (const seconds of candidates) {
          if (accepted) break;
          for (const lead of [0.5, 0.25, 0]) {
            let valid = true;
            for (let index = 0; index < s.feet.length && valid; index++) {
              const foot = s.feet[index]!;
              const swinging = group.includes(index);
              if (swinging) {
                valid = terrainHome(
                  index,
                  foot,
                  seconds * (1 + lead),
                  seconds,
                  2 * seconds + 2 * s.dt,
                  terrain.landings[index]!,
                  seconds,
                );
              } else {
                // A different tripod is tried only if ALL retained supports
                // remain physically valid. No planning debt on planted feet.
                for (let sample = 0; sample <= 8; sample++) {
                  if (margin(index, foot.world, (seconds * sample) / 8) < -1e-7) {
                    valid = false;
                    break;
                  }
                }
              }
            }
            if (!valid) continue;
            for (const index of group) {
              const foot = s.feet[index]!;
              if (margin(index, foot.world, 0) < -1e-7) s.supportReserveRecoveries++;
              foot.from.copy(foot.world);
              foot.to.copy(terrain.landings[index]!);
              foot.duration = seconds;
              foot.swingLift = workerSwingLift(s.pose, index, profile.lift) * scale;
              foot.progress = 0;
              foot.swing = true;
              foot.touchdown = false;
              foot.travelled = s.travel > 0;
            }
            s.nextGroup = nextGroup;
            accepted = true;
            break;
          }
        }
      }
      if (!accepted) s.supportPlanFailures++;
    }
  }
  s.maxReach = 0;
  for (let index = 0; index < s.feet.length; index++) {
    const foot = s.feet[index]!;
    const missed = Math.max(0, -margin(index, foot.world, 0));
    const physical = Math.max(0, -margin(index, foot.world, 0, true));
    if (s.grounded && missed > 1e-7) s.supportUnreachable++;
    if (s.grounded && physical > 1e-7) s.supportPhysicalUnreachable++;
    s.supportMaxExcess = Math.max(s.supportMaxExcess, missed);
    s.supportPhysicalMaxExcess = Math.max(s.supportPhysicalMaxExcess, physical);
    s.maxReach = Math.max(
      s.maxReach,
      Math.hypot(foot.world.x - foot.rest.x, foot.world.z - foot.rest.z) / scale,
    );
    foot.local.copy(foot.world).applyMatrix4(s.inverse);
  }
  s.feetTime = s.time;
  return s.feet;
}
