import { Euler, Group, Matrix4, Object3D, Quaternion, Vector3 } from "three";
import type { MasterModel } from "./creatures.ts";
import type { RigidAsset } from "./authored-assets.ts";
import type { SandFootfallSink } from "./footprints.ts";
import { sampleMasterSweep } from "./master-motion.ts";
import { workerAnatomy } from "./worker-anatomy.ts";

export const CHAIR_FIT = 1.22;
export type TerrainHeight = (x: number, z: number) => number;
const weight = (n: number): number => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);
const Y = new Vector3(0, 1, 0);
// Planning horizons, not a replacement clock or render cadence. Reserve one
// supported 15Hz observation; integrate only the caller's actual elapsed dt.
const SUPPORT_OBSERVATION_SECONDS = 1 / 15;
const MIN_RECOVERY_WINDOW_SECONDS = 1 / 120;
const RECOVERY_SECONDS = 0.18;
const LANDING_LEAD_FRACTIONS = [1, 0.5, 0] as const;

/** Reusable analytic two-link solver. Only pivot quaternions change, never an actor root. */
function chain(a: Object3D, b: Object3D, endpoint: Vector3) {
  const aq = a.quaternion.clone(),
    bq = b.quaternion.clone();
  const p0 = new Vector3(),
    p1 = new Vector3(),
    p2 = new Vector3();
  const dir = new Vector3(),
    bend = new Vector3(),
    knee = new Vector3(),
    from = new Vector3(),
    to = new Vector3();
  const delta = new Quaternion(),
    desired = new Quaternion(),
    parent = new Quaternion();
  function rotateWorld(o: Object3D, q: Quaternion): void {
    if (o.parent) o.quaternion.copy(o.parent.getWorldQuaternion(parent).invert()).multiply(q);
    else o.quaternion.copy(q);
    o.updateMatrix();
    o.updateWorldMatrix(false, true);
  }
  return {
    b,
    end: endpoint.clone(),
    solve(destination: Vector3, pole: Vector3): number {
      a.quaternion.copy(aq);
      b.quaternion.copy(bq);
      a.updateMatrix();
      b.updateMatrix();
      a.updateWorldMatrix(true, true);
      a.getWorldPosition(p0);
      b.getWorldPosition(p1);
      p2.copy(endpoint).applyMatrix4(b.matrixWorld);
      const l1 = p0.distanceTo(p1),
        l2 = p1.distanceTo(p2);
      dir.subVectors(destination, p0);
      const requested = dir.length();
      if (requested < 1e-7 || l1 < 1e-7 || l2 < 1e-7) return requested;
      const distance = Math.max(Math.abs(l1 - l2) + 1e-5, Math.min(l1 + l2 - 1e-5, requested));
      dir.multiplyScalar(1 / requested);
      bend.subVectors(pole, p0).addScaledVector(dir, -bend.dot(dir));
      if (bend.lengthSq() < 1e-9) bend.copy(Y).addScaledVector(dir, -Y.dot(dir));
      if (bend.lengthSq() < 1e-9) bend.set(1, 0, 0);
      bend.normalize();
      const along = (l1 * l1 - l2 * l2 + distance * distance) / (2 * distance);
      knee
        .copy(p0)
        .addScaledVector(dir, along)
        .addScaledVector(bend, Math.sqrt(Math.max(0, l1 * l1 - along * along)));
      delta.setFromUnitVectors(
        from.subVectors(p1, p0).normalize(),
        to.subVectors(knee, p0).normalize(),
      );
      a.getWorldQuaternion(desired).premultiply(delta);
      rotateWorld(a, desired);
      b.getWorldPosition(p1);
      p2.copy(endpoint).applyMatrix4(b.matrixWorld);
      delta.setFromUnitVectors(
        from.subVectors(p2, p1).normalize(),
        to.subVectors(destination, p1).normalize(),
      );
      b.getWorldQuaternion(desired).premultiply(delta);
      rotateWorld(b, desired);
      return p2.copy(endpoint).applyMatrix4(b.matrixWorld).distanceTo(destination);
    },
  };
}

/** Articulation observes caller placement; it never writes that placement. Eight
 * bounded contact memories hold stance toes in WORLD space, not under the root.
 * No route, backend event, chair chasing or disposal traversal is introduced.
 * Call once after mounting individual roots, BEFORE caller world placement.
 */
export function createHeroArticulation(
  group: Group,
  visual: Group,
  broom: Group,
  chair: Group,
  masterAsset: RigidAsset,
  propsAsset: RigidAsset,
  terrain: TerrainHeight,
  footfall?: SandFootfallSink,
) {
  const find = (name: string) => masterAsset.find(name);
  const body = find("master.body.pivot");
  // Capture only authored descendants; group is the caller-owned placement contract.
  const neutral: Array<{ o: Object3D; p: Vector3; q: Quaternion; s: Vector3 }> = [];
  visual.traverse((o) =>
    neutral.push({ o, p: o.position.clone(), q: o.quaternion.clone(), s: o.scale.clone() }),
  );
  const byNode = new Map(neutral.map((s) => [s.o, s]));
  const euler = new Euler(),
    rotation = new Quaternion(),
    parentQ = new Quaternion();
  const target = new Vector3(),
    pole = new Vector3(),
    sample = new Vector3();
  const matrix = new Matrix4(),
    inverse = new Matrix4(),
    rootQ = new Quaternion(),
    rootS = new Vector3();
  const wristQ = new Quaternion(),
    gripQ = new Quaternion(),
    propScale = new Vector3();
  const intended = new Vector3(),
    wristTarget = new Vector3(),
    actual = new Vector3();
  const gripMatrix = new Matrix4(),
    attachMatrix = new Matrix4();
  const diagnostics = {
    gripSeparation: 0,
    gripAngle: 0,
    armTargetError: 0,
    bristleGap: 0,
    /** Predicted from the activity-owned wrist target, before actual grip attach. */
    bristleTargetGap: 0,
    footPenetration: 0,
    legTargetError: 0,
    seatContactError: 0,
    footPlantInset: 0,
    broomPlantInset: 0,
    rootSpeed: 0,
    traveledDistance: 0,
    stanceFootDrift: 0,
    stanceContactGap: 0,
    plantedFeet: 0,
    swingFeet: 0,
    touchdowns: 0,
    footfallsEmitted: 0,
    contactResets: 0,
    lastResetReason: 0,
    minimumStanceReserve: 0,
    minimumSupportSeconds: 0,
    reachDrivenRecoveries: 0,
  };
  const crab = workerAnatomy(0);
  const cohortCount = crab.walkingPairs;
  const legs = crab.legs.map(({ side: sign, rank: index }) => {
    const tag = "master.leg." + (sign < 0 ? "negX" : "posX") + "." + index;
    const hip = find(tag + ".hip"),
      knee = find(tag + ".knee");
    const points = masterAsset.samples(tag + ".lower", knee);
    if (!points.length) throw new Error("Missing authored foot vertices");
    const endpoint = knee.userData.bay_foot_contact;
    const role = knee.userData.bay_walking_leg;
    if (
      !Array.isArray(endpoint) ||
      endpoint.length !== 3 ||
      !endpoint.every(Number.isFinite) ||
      role?.role !== "walking" ||
      role.side !== sign ||
      role.rank !== index ||
      knee.parent !== hip
    )
      throw new Error("Invalid authored master leg: " + tag);
    const end = new Vector3().fromArray(endpoint);
    if (!points.some((p) => p.distanceTo(end) < 1e-7) || points.some((p) => p.y < end.y - 1e-7))
      throw new Error("Master toe is not on rendered support geometry: " + tag);
    group.updateWorldMatrix(true, true);
    const standing = end.clone().applyMatrix4(knee.matrixWorld);
    group.worldToLocal(standing);
    const hipWorld = hip.getWorldPosition(new Vector3());
    const kneeWorld = knee.getWorldPosition(new Vector3());
    const tipWorld = end.clone().applyMatrix4(knee.matrixWorld);
    const upperLength = hipWorld.distanceTo(kneeWorld);
    const lowerLength = kneeWorld.distanceTo(tipWorld);
    return {
      sign,
      index,
      // Two diagonally separated feet recover at once; six distributed supports.
      // Four front-to-rear wave groups, not an insect-style pair of tripods.
      cohort: (index + (sign < 0 ? 0 : 2)) % cohortCount,
      standing,
      hip,
      hipWorld,
      previousHip: hipWorld.clone(),
      hipVelocity: new Vector3(),
      minimumReach: Math.abs(upperLength - lowerLength),
      maximumReach: upperLength + lowerLength,
      supportSeconds: 1e6,
      reserve: 0,
      chain: chain(hip, knee, end),
      home: new Vector3(),
      stanceHome: new Vector3(),
      homeInset: 0,
      landingInset: 0,
      plant: new Vector3(),
      from: new Vector3(),
      to: new Vector3(),
      previous: new Vector3(),
      swing: false,
      touchdown: false,
      airborneSeen: false,
      wasPlanted: false,
      seed: true,
      generation: 0,
      touchdownTravel: 0,
    };
  });
  const arms = [-1, 1].map((sign) => {
    const tag = "master.arm." + (sign < 0 ? "negX" : "posX");
    const shoulder = find(tag + ".shoulder"),
      elbow = find(tag + ".elbow"),
      wrist = find(tag + ".wrist");
    const grip = find("master.socket.grip." + (sign < 0 ? "negX" : "posX"));
    const local = new Matrix4().copy(wrist.matrixWorld).invert().multiply(grip.matrixWorld);
    return {
      sign,
      shoulder,
      elbow,
      wrist,
      grip,
      finger: find(tag + ".finger.hinge"),
      chain: chain(shoulder, elbow, wrist.position),
      gripP: new Vector3().setFromMatrixPosition(local),
      inverseGripQ: new Quaternion()
        .setFromRotationMatrix(new Matrix4().extractRotation(local))
        .invert(),
    };
  });
  // Bind original samples to their retained part nodes, including the moving
  // pincer hinge. Never infer contact from the claw pivot or a guessed radius.
  const freeClawParts: Array<{ node: Object3D; points: Vector3[] }> = [];
  arms[0]!.wrist.traverse((node) => {
    if (typeof node.userData.bay_part === "string") {
      const points = masterAsset.samples(node.userData.bay_part, node);
      if (points.length) freeClawParts.push({ node, points });
    }
  });
  if (!freeClawParts.length) throw new Error("Missing free-claw contact geometry");

  const eyes = [find("master.eye.negX.blink"), find("master.eye.posX.blink")];
  const hand = arms[1]!;
  const broomGrip = propsAsset.find("prop.broom.socket.grip");
  const propLocal = new Matrix4().copy(broom.matrixWorld).invert().multiply(broomGrip.matrixWorld);
  const propInverse = propLocal.clone().invert();
  const bristles = propsAsset.samples("prop.broom.straw", broom);
  const belly = masterAsset.samples("master.cream_belly", visual);
  if (!bristles.length || !belly.length) throw new Error("Missing authored contact vertices");
  const recline = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -0.1);
  let minimum = Infinity,
    bellyContact = new Vector3();
  for (const p of belly) {
    sample.copy(p).applyQuaternion(recline);
    if (sample.y < minimum) {
      minimum = sample.y;
      bellyContact.copy(p);
    }
  }
  const seat = propsAsset.find("prop.chair.socket.seat");
  seat.getWorldPosition(target);
  chair.worldToLocal(target);
  const dockContact = target
    .clone()
    .add(new Vector3(0, -0.066, 0.2))
    .multiplyScalar(CHAIR_FIT);
  const seatedOffset = dockContact.clone().sub(bellyContact.clone().applyQuaternion(recline));
  const contactInBody = bellyContact.clone();
  visual.localToWorld(contactInBody);
  body.worldToLocal(contactInBody);
  const bodyBase = byNode.get(body)!;
  function offset(o: Object3D, x: number, y: number, z: number): void {
    euler.set(x, y, z);
    rotation.setFromEuler(euler);
    o.quaternion.copy(byNode.get(o)!.q).multiply(rotation);
  }
  function ground(x: number, z: number): number {
    const h = terrain(x, z);
    if (!Number.isFinite(h)) throw new Error("Invalid Bay terrain contact");
    return h;
  }
  function gap(transform: Matrix4): number {
    let result = Infinity;
    for (const p of bristles) {
      sample.copy(p).applyMatrix4(transform);
      result = Math.min(result, sample.y - ground(sample.x, sample.z));
    }
    return result;
  }
  const plantOrigin = new Vector3(),
    plantCenter = new Vector3(),
    plantBest = new Vector3(),
    broomOrigin = new Vector3();
  const personalityAnchors = { freeGrip: new Matrix4(), broom: new Matrix4() };
  // Fixed eight-record trace for real-rig proof. These report SOLVED endpoint positions,
  // never just intended targets or body-centre breadcrumbs. No backend identifiers.
  const footContacts = legs.map((leg) => ({
    side: leg.sign,
    rank: leg.index,
    x: 0,
    y: 0,
    z: 0,
    targetX: 0,
    targetY: 0,
    targetZ: 0,
    normalX: 0,
    normalY: 1,
    normalZ: 0,
    heading: 0,
    generation: 0,
    reachReserve: 0,
    supportSeconds: 0,
    hipX: 0,
    hipY: 0,
    hipZ: 0,
    minimumReach: 0,
    maximumReach: 0,
    phase: "docked" as "docked" | "unsupported" | "stance" | "swing",
  }));
  const previousRoot = new Vector3(),
    previousQ = new Quaternion();
  const velocity = new Vector3(),
    measured = new Vector3(),
    localVelocity = new Vector3();
  const forward = new Vector3(),
    direction = new Vector3(),
    normal = new Vector3(),
    reachPoint = new Vector3(),
    reachBest = new Vector3(),
    reachDelta = new Vector3();
  let lastTime: number | null = null,
    previousScale = 1,
    previousRest = 1,
    previousSupported = true;
  let activeCohort = -1,
    nextCohort = 0,
    swingProgress = 0,
    swingTravel = 0;
  let continuousTravel = 0,
    continuousTime = 0,
    settle = 0,
    turn = 0;
  /** Call on visibility/motion/context discontinuities. The frozen rendered pose is
   * left intact; only the next evaluation rebases and suppresses old touchdown debt.
   */
  function resetMotion(): void {
    lastTime = null;
    activeCohort = -1;
    nextCohort = 0;
    swingProgress = swingTravel = continuousTravel = continuousTime = settle = turn = 0;
    velocity.set(0, 0, 0);
    for (const leg of legs) {
      leg.swing = leg.touchdown = leg.wasPlanted = leg.airborneSeen = false;
      leg.seed = true;
    }
  }
  type HeroLeg = (typeof legs)[number];
  // Reach is measured from this ORIGINAL rig. No fixed assumed bone lengths and
  // no scaling a limb to meet a target. A small reserve covers body counter-motion.
  function reachReserve(leg: HeroLeg, point: Vector3, ahead = 0): number {
    reachDelta
      .copy(leg.hipVelocity)
      .multiplyScalar(ahead)
      .clampLength(0, 0.4 * rootS.x);
    reachPoint.copy(leg.hipWorld).add(reachDelta);
    const d = reachPoint.distanceTo(point);
    return Math.min(leg.maximumReach * rootS.x - d, d - leg.minimumReach * rootS.x);
  }
  function supportSeconds(leg: HeroLeg): number {
    // Exact outer-sphere ray intersection for the measured hip velocity. It is a
    // prediction for scheduling only, not a replacement for actual solved contact.
    reachDelta.subVectors(leg.hipWorld, leg.plant);
    const radius = leg.maximumReach * rootS.x - 0.025 * rootS.x;
    const c = reachDelta.lengthSq() - radius * radius;
    if (c >= 0) return 0;
    const a = leg.hipVelocity.lengthSq();
    if (a < 1e-10) return 1e6;
    const b = reachDelta.dot(leg.hipVelocity);
    return Math.max(0, (-b + Math.sqrt(Math.max(0, b * b - a * c))) / a);
  }
  function reserveLanding(leg: HeroLeg, point: Vector3, record = true): number {
    // This is called ONLY for a new seed or an airborne landing goal, never for
    // an existing plant. Search the old <=0.18 inward correction envelope, but
    // choose BEND RESERVE instead of its first barely-reachable boundary.
    const x = point.x,
      z = point.z;
    const dx = plantCenter.x - x,
      dz = plantCenter.z - z;
    const span = Math.hypot(dx, dz);
    const limit = Math.min(0.25, 0.18 / Math.max(0.001, span));
    let best = -Infinity;
    reachBest.copy(point);
    for (let i = 0; i <= 12; i++) {
      const fraction = (limit * i) / 12;
      point.set(x + dx * fraction, 0, z + dz * fraction);
      point.y = ground(point.x, point.z) + 0.009;
      const score = Math.min(reachReserve(leg, point), reachReserve(leg, point, 0.2));
      if (score > best) {
        best = score;
        reachBest.copy(point);
      }
      // Sufficient loaded reserve: do not tuck a healthy authored stance farther
      // inward merely because a maximum-score point exists nearer the root.
      if (score >= 0.12 * rootS.x) break;
    }
    point.copy(reachBest);
    const inset = Math.hypot(point.x - x, point.z - z);
    if (record) diagnostics.footPlantInset = Math.max(diagnostics.footPlantInset, inset);
    return inset;
  }
  function supportNormal(x: number, z: number): Vector3 {
    const e = 0.015;
    return normal
      .set(
        -(ground(x + e, z) - ground(x - e, z)) / (2 * e),
        1,
        -(ground(x, z + e) - ground(x, z - e)) / (2 * e),
      )
      .normalize();
  }
  const bodyParts: Array<{ node: Object3D; points: Vector3[] }> = [];
  function captureBodyParts(node: Object3D): void {
    const name = node.name.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (
      node !== body &&
      ((/^master(leg|arm)/.test(name) && /(hip|knee|shoulder|elbow|wrist|hinge)$/.test(name)) ||
        /^mastereye.*blink$/.test(name))
    )
      return;
    if (typeof node.userData.bay_part === "string") {
      const points = masterAsset.samples(node.userData.bay_part, node);
      if (points.length) bodyParts.push({ node, points });
    }
    for (const child of node.children) captureBodyParts(child);
  }
  captureBodyParts(body);
  if (!bodyParts.length) throw new Error("Missing master body clearance geometry");
  function clearBodyTerrain(rest: number): void {
    if (rest !== 0) return;
    group.updateWorldMatrix(true, true);
    let clearance = Infinity;
    for (const part of bodyParts)
      for (const point of part.points) {
        sample.copy(point).applyMatrix4(part.node.matrixWorld);
        clearance = Math.min(clearance, sample.y - ground(sample.x, sample.z));
      }
    if (clearance < 0.006) {
      visual.position.y += (0.006 - clearance) / rootS.x;
      group.updateWorldMatrix(true, true);
    }
  }

  // Ground-following posture is an internal rigid mount. Caller roots, terrain,
  // chair, geometry scale and existing WORLD stance targets remain untouched.
  const terrainPoint = new Vector3(),
    terrainUp = new Vector3();
  const terrainQ = new Quaternion(),
    terrainInverse = new Quaternion(),
    terrainWorldQ = new Quaternion();
  const terrainMount = new Matrix4(),
    terrainLocal = new Matrix4();
  const terrainOffset = new Vector3(),
    terrainUnit = new Vector3(1, 1, 1);
  function terrainPosture(rest: number): void {
    terrainMount.copy(group.matrixWorld);
    terrainWorldQ.copy(rootQ);
    if (rest === 1) return;
    let sx = 0,
      sz = 0,
      sh = 0,
      sxx = 0,
      sxz = 0,
      szz = 0,
      sxh = 0,
      szh = 0;
    for (const leg of legs) {
      terrainPoint.copy(leg.standing).applyMatrix4(group.matrixWorld);
      const x = terrainPoint.x - plantCenter.x,
        z = terrainPoint.z - plantCenter.z;
      const h = ground(terrainPoint.x, terrainPoint.z) - plantCenter.y;
      sx += x;
      sz += z;
      sh += h;
      sxx += x * x;
      sxz += x * z;
      szz += z * z;
      sxh += x * h;
      szh += z * h;
    }
    const count = legs.length;
    const xx = sxx - (sx * sx) / count,
      xz = sxz - (sx * sz) / count,
      zz = szz - (sz * sz) / count;
    const xh = sxh - (sx * sh) / count,
      zh = szh - (sz * sh) / count;
    const determinant = xx * zz - xz * xz;
    if (determinant <= 1e-10) throw new Error("Degenerate master support footprint");
    const dx = (xh * zz - zh * xz) / determinant,
      dz = (zh * xx - xh * xz) / determinant;
    const height = (sh - dx * sx - dz * sz) / count;
    terrainInverse.copy(rootQ).invert();
    terrainUp.set(-dx, 1, -dz).normalize().applyQuaternion(terrainInverse);
    terrainQ.setFromUnitVectors(Y, terrainUp);
    visual.quaternion.copy(terrainQ).slerp(recline, rest);
    terrainQ.slerp(terrainInverse.identity(), rest);
    terrainWorldQ.copy(rootQ).multiply(terrainQ);
    terrainOffset.set(0, (height / rootS.x) * (1 - rest), 0);
    terrainLocal.compose(terrainOffset, terrainQ, terrainUnit);
    terrainMount.multiplyMatrices(group.matrixWorld, terrainLocal);
    visual.position.y += (height / rootS.x) * (1 - rest);
  }

  const update: MasterModel["update"] = (
    time,
    mode,
    blend = 1,
    _observed = 0,
    activity,
    personality,
  ) => {
    const inspect = weight(personality?.inspect ?? 0),
      brush = weight(personality?.brush ?? 0);
    const shade = weight(personality?.shade ?? 0),
      notice = weight(personality?.notice ?? 0),
      broomLook = weight(personality?.broomLook ?? 0);
    let freeArmError = 0;
    const clock = Number.isFinite(time) ? time : 0,
      now = clock % 10000,
      amount = Number.isFinite(blend) ? weight(blend) : 1;
    // Broom transport height is the established activity contract, not gait
    // effort. A stationary walk hold may carry its broom while its feet stay still.
    const walkingActivity = activity ? weight(activity.walking) : mode === "walk" ? amount : 0;
    const sweep =
      (activity ? weight(activity.sweeping) : mode === "sweep" ? amount : 0) * (1 - brush);
    const carry = weight(activity?.broomCarry ?? 0) * (1 - sweep);
    const rest = activity
      ? weight(activity.resting)
      : mode === "rest"
        ? 1
        : mode === "ready"
          ? 1 - amount
          : 0;
    for (const s of neutral) {
      s.o.position.copy(s.p);
      s.o.quaternion.copy(s.q);
      s.o.scale.copy(s.s);
    }
    // This internal mount is the only seated offset. It never writes group TRS.
    visual.position.copy(seatedOffset).multiplyScalar(rest);
    visual.quaternion.identity().slerp(recline, rest);
    group.updateWorldMatrix(true, true);
    group.getWorldScale(rootS);
    group.getWorldQuaternion(rootQ);
    group.getWorldPosition(plantCenter);
    if (rootS.x <= 0 || Math.abs(rootS.x - rootS.y) > 1e-4 || Math.abs(rootS.x - rootS.z) > 1e-4)
      throw new Error("Bay hero requires positive uniform scale");
    terrainPosture(rest);
    clearBodyTerrain(rest);
    group.updateWorldMatrix(true, true);
    const supported =
      Math.abs(plantCenter.y - ground(plantCenter.x, plantCenter.z)) < 0.08 * rootS.x;
    const grounded = rest === 0 && supported;
    const elapsed = lastTime === null ? 0 : clock - lastTime;
    measured.subVectors(plantCenter, previousRoot);
    const traveled = Math.hypot(measured.x, measured.z);
    const turned = rootQ.angleTo(previousQ);
    const changedAtSameTime = elapsed === 0 && (measured.length() > 1e-7 || turned > 1e-7);
    // Bitmask makes unexpected contact resets traceable without changing any
    // existing discontinuity thresholds. Rest/support boundaries are explicit.
    const resetReason =
      (lastTime === null ? 1 : 0) |
      (!Number.isFinite(time) ? 2 : 0) |
      (elapsed < 0 ? 4 : 0) |
      (elapsed > 0.25 ? 8 : 0) |
      (changedAtSameTime ? 16 : 0) |
      (measured.length() > 0.6 * rootS.x ? 32 : 0) |
      (elapsed > 0 && traveled / elapsed > 6 * rootS.x ? 64 : 0) |
      (turned > 0.7 ? 128 : 0) |
      (Math.abs(previousScale - rootS.x) > 1e-6 ? 256 : 0) |
      ((previousRest === 0) !== (rest === 0) ? 512 : 0) |
      (previousSupported !== supported ? 1024 : 0);
    const discontinuity = resetReason !== 0;
    diagnostics.lastResetReason = resetReason;
    const dt = discontinuity ? 0 : elapsed;
    if (discontinuity) {
      resetMotion();
      diagnostics.contactResets++;
    }
    diagnostics.footPlantInset = 0;
    for (const leg of legs) {
      leg.hip.getWorldPosition(leg.hipWorld);
      if (dt > 0 && grounded)
        leg.hipVelocity.subVectors(leg.hipWorld, leg.previousHip).multiplyScalar(1 / dt);
      else if (discontinuity || !grounded) leg.hipVelocity.set(0, 0, 0);
      leg.home.copy(leg.standing).applyMatrix4(visual.matrixWorld);
      leg.home.y = ground(leg.home.x, leg.home.z) + 0.009;
      leg.touchdown = false;
      leg.stanceHome.copy(leg.home);
      leg.homeInset = grounded ? reserveLanding(leg, leg.stanceHome, false) : 0;
      if (leg.seed || !grounded) {
        leg.plant.copy(leg.stanceHome);
        leg.landingInset = leg.homeInset;
        if (grounded)
          diagnostics.footPlantInset = Math.max(diagnostics.footPlantInset, leg.homeInset);
        leg.from.copy(leg.plant);
        leg.to.copy(leg.plant);
        leg.swing = false;
        leg.airborneSeen = false;
        leg.wasPlanted = false;
      }
    }
    for (const leg of legs) {
      leg.reserve = reachReserve(leg, leg.plant);
      leg.supportSeconds = grounded ? supportSeconds(leg) : 1e6;
    }
    const speed =
      dt > 0 && grounded ? traveled / dt : dt === 0 && !discontinuity ? diagnostics.rootSpeed : 0;
    const moving = grounded && dt > 0 && (speed > 0.008 * rootS.x || turned > 0.0001);
    diagnostics.rootSpeed = speed;
    if (dt > 0) {
      if (grounded) {
        measured.y = 0;
        measured.multiplyScalar(1 / dt);
        velocity.lerp(measured, 1 - Math.exp(-dt * 11));
        forward.set(0, 0, 1).applyQuaternion(rootQ);
        direction.set(0, 0, 1).applyQuaternion(previousQ);
        const yaw = Math.atan2(
          forward.x * direction.z - forward.z * direction.x,
          forward.x * direction.x + forward.z * direction.z,
        );
        turn += (Math.max(-2, Math.min(2, yaw / dt)) - turn) * (1 - Math.exp(-dt * 8));
        continuousTravel += traveled;
        continuousTime += dt;
        diagnostics.traveledDistance += traveled;
      } else {
        velocity.set(0, 0, 0);
        activeCohort = -1;
        continuousTime = continuousTravel = 0;
        turn = 0;
      }
      settle *= Math.exp(-dt * 18);
    }
    localVelocity
      .copy(velocity)
      .applyQuaternion(rotation.copy(rootQ).invert())
      .multiplyScalar(1 / rootS.x);
    // Motion intent comes from travel, never a walk enum. Body and gaze settle even
    // if an observed escort retains walk mode after arriving at a hold.
    const energy = weight(velocity.length() / (0.8 * rootS.x));
    if (grounded && dt > 0) {
      // A completed recovery can hand unused elapsed time to ONE next recovery.
      // The old planner inserted an empty observation between serial pairs.
      let remaining = dt,
        completedMask = 0;
      for (let handover = 0; handover < 2 && remaining > 1e-9; handover++) {
        let beganRecovery = false;
        if (activeCohort < 0 && moving) {
          // Earliest reach-limited pair wins; cyclic order breaks near-ties.
          // Existing stance plants never move to conceal delayed recovery.
          let chosen = -1,
            soonest = 1e6,
            drift = 0;
          for (let step = 0; step < cohortCount; step++) {
            const candidate = (nextCohort + step) % cohortCount;
            if (completedMask & (1 << candidate)) continue;
            let support = 1e6;
            for (const leg of legs)
              if (leg.cohort === candidate) support = Math.min(support, leg.supportSeconds);
            if (chosen < 0 || support + 0.025 < soonest) {
              chosen = candidate;
              soonest = support;
            }
          }
          const urgent = soonest < 0.35;
          for (const leg of legs)
            if (leg.cohort === chosen)
              drift = Math.max(
                drift,
                Math.hypot(leg.stanceHome.x - leg.plant.x, leg.stanceHome.z - leg.plant.z),
              );
          if (drift > 0.075 * rootS.x || urgent) {
            activeCohort = chosen;
            beganRecovery = true;
            nextCohort = (chosen + 1) % cohortCount;
            if (urgent) diagnostics.reachDrivenRecoveries++;
            swingProgress = swingTravel = 0;
            for (const leg of legs)
              if (leg.cohort === activeCohort) {
                leg.swing = true;
                leg.airborneSeen = false;
                leg.from.copy(leg.plant);
                leg.to.copy(leg.stanceHome);
                leg.landingInset = leg.homeInset;
                diagnostics.footPlantInset = Math.max(diagnostics.footPlantInset, leg.homeInset);
              }
          }
        }
        if (activeCohort >= 0) {
          const advance = (traveled + turned * 0.55 * rootS.x) * (remaining / dt);

          let supportTime = 1e6;
          for (const leg of legs)
            if (!leg.swing) supportTime = Math.min(supportTime, leg.supportSeconds);
          // Complete recovery before ANY other loaded pair exhausts its measured
          // workspace. Reserve a consistent future observation, rather than allowing
          // a smaller render dt to consume the physical planning margin.
          // This changes AIRBORNE progress, never a stance world target.
          const reachAdvance = moving
            ? ((1 - swingProgress) * remaining) /
              Math.max(MIN_RECOVERY_WINDOW_SECONDS, 0.7 * supportTime - SUPPORT_OBSERVATION_SECONDS)
            : 0;
          const priorProgress = swingProgress;
          // Every recovery must have a real solved airborne observation. A large
          // reach-driven increment must not begin and finish a step in one render.
          const increment = Math.max(
            advance / (0.14 * rootS.x),
            remaining / RECOVERY_SECONDS,
            reachAdvance,
          );
          swingProgress = Math.min(
            beganRecovery || legs.some((leg) => leg.swing && !leg.airborneSeen) ? 0.5 : 1,
            swingProgress + increment,
          );
          const consumed = swingProgress === 1 ? Math.min(1, (1 - priorProgress) / increment) : 1;
          swingTravel += traveled * (remaining / dt) * consumed;
          // Re-evaluate the AIRBORNE goal through touchdown. Freezing at 70%
          // left a toe behind after a variable-cadence corner restart; the next
          // loaded frame then exceeded reach. Existing plants remain immutable.
          {
            direction.copy(velocity);
            direction.y = 0;
            const lead = Math.min(0.22 * rootS.x, direction.length() * 0.12);
            direction.normalize().multiplyScalar(lead);
            for (const leg of legs)
              if (leg.swing) {
                // A forward lead can cross a descending shoulder. Prefer real
                // current reach; retry less lead rather than stamp a clamped toe.
                for (const fraction of LANDING_LEAD_FRACTIONS) {
                  leg.to.copy(leg.home).addScaledVector(direction, fraction);
                  leg.to.y = ground(leg.to.x, leg.to.z) + 0.009;
                  leg.landingInset = reserveLanding(leg, leg.to);
                  if (reachReserve(leg, leg.to) > 0.035 * rootS.x) break;
                }
              }
          }
          if (swingProgress === 1) {
            for (const leg of legs)
              if (leg.swing) {
                leg.swing = false;
                leg.touchdown = true;
                leg.plant.copy(leg.to);
                // The next pair may start below; it cannot overwrite this
                // completed step's distance gate before actual-contact emission.
                leg.touchdownTravel = swingTravel;
                completedMask |= 1 << leg.cohort;
                leg.supportSeconds = supportSeconds(leg);
                leg.generation++;
              }
            activeCohort = -1;
            remaining *= Math.max(0, 1 - (1 - priorProgress) / increment);
            settle = 0.01 * energy;
          }
        }
        if (activeCohort >= 0 || beganRecovery) break;
      }
    }
    const travelX = Math.max(-1, Math.min(1, localVelocity.x / 1.4));
    const travelZ = Math.max(-1, Math.min(1, localVelocity.z / 1.4));
    const sweepPose = sampleMasterSweep(now);
    const personal = Math.max(inspect, brush, shade, notice, broomLook);
    const secondary = (1 - rest) * (1 - personal);
    const transfer = activeCohort < 0 ? 0 : Math.sin(swingProgress * Math.PI);
    // Only the retained body pivot moves: original cap/spots/button/eye aim batches
    // remain attached. No squash, head replacement, or animation of baked sockets.
    body.position.y =
      bodyBase.p.y +
      (0.003 * Math.sin(now * 1.6) - 0.014 * transfer * energy - settle) * (1 - rest);
    body.position.z += 0.035 * rest * (1 - rest);
    offset(
      body,
      0.1 * rest * (1 - rest) + secondary * (travelZ * 0.026 - sweepPose.load * sweep * 0.012),
      secondary * (travelX * 0.018 + turn * 0.012 - sweepPose.stroke * sweep * 0.014),
      secondary *
        (-travelX * 0.024 + (activeCohort % 2 === 0 ? 1 : -1) * transfer * energy * 0.009),
    );
    const cycle = ((now % 5.8) + 5.8) % 5.8;
    const blink = cycle < 0.19 ? 0.1 + (0.9 * Math.abs(cycle - 0.095)) / 0.095 : 1;
    for (const eye of eyes) {
      // Bay-camera presentation, local only. Rebased each frame, never compounded.
      offset(
        eye,
        -0.4 + inspect * 0.32 + brush * 0.17 + broomLook * 0.32,
        inspect * 0.24 +
          notice * 0.32 +
          broomLook * 0.2 +
          secondary * (travelX * 0.16 + turn * 0.06),
        0,
      );
      eye.scale.y *= blink * (1 - rest * 0.2);
    }
    group.updateWorldMatrix(true, true);
    clearBodyTerrain(rest);
    diagnostics.footPenetration = diagnostics.legTargetError = 0;
    diagnostics.minimumStanceReserve = diagnostics.minimumSupportSeconds = 1e6;
    diagnostics.stanceFootDrift =
      diagnostics.stanceContactGap =
      diagnostics.plantedFeet =
      diagnostics.swingFeet =
        0;
    for (let legIndex = 0; legIndex < legs.length; legIndex++) {
      const leg = legs[legIndex]!;
      if (leg.swing) {
        const u = swingProgress * swingProgress * (3 - 2 * swingProgress);
        target.copy(leg.from).lerp(leg.to, u);
        target.y =
          ground(target.x, target.z) + 0.009 + 0.115 * rootS.x * Math.sin(swingProgress * Math.PI);
      } else target.copy(leg.plant);
      sample
        .set(
          leg.sign * (0.82 - 0.05 * leg.index),
          0.29 + (0.08 * leg.index) / (cohortCount - 1),
          0.72 - (0.57 * leg.index) / (cohortCount - 1),
        )
        .applyMatrix4(visual.matrixWorld);
      target.lerp(sample, rest);
      pole
        .set(leg.sign * 1.4, 0.7, 0.36 - (0.48 * leg.index) / (cohortCount - 1))
        .applyMatrix4(visual.matrixWorld);
      let legError = leg.chain.solve(target, pole);
      if (rest === 0 && legError > 0.001 && (leg.seed || leg.swing || leg.touchdown)) {
        // On the existing ramp, a broad flat-ground stance can place a toe beyond
        // reach on the lower level. Replant inward ON the real terrain, not in air.
        // This changes a local foot target only; no caller root or corridor moves.
        plantOrigin.copy(target);
        const dx = plantCenter.x - target.x,
          dz = plantCenter.z - target.z;
        // Reserve fitting and fallback share the SAME old 0.18-world-unit
        // envelope; do not conceal two consecutive inward corrections.
        const remainingInset = Math.max(0, 0.18 - leg.landingInset);
        const limit = Math.min(0.25, remainingInset / Math.max(0.001, Math.hypot(dx, dz)));
        const clearance = target.y - ground(target.x, target.z);
        const plant = (fraction: number) => {
          target.set(plantOrigin.x + dx * fraction, 0, plantOrigin.z + dz * fraction);
          target.y = ground(target.x, target.z) + clearance;
          return leg.chain.solve(target, pole);
        };
        if (plant(limit) < 0.001) {
          let lo = 0,
            hi = limit;
          for (let i = 0; i < 9; i++) {
            const mid = (lo + hi) / 2;
            if (plant(mid) < 0.001) hi = mid;
            else lo = mid;
          }
          legError = plant(hi);
          plantBest.copy(target);
          diagnostics.footPlantInset = Math.max(
            diagnostics.footPlantInset,
            leg.landingInset + Math.hypot(plantBest.x - plantOrigin.x, plantBest.z - plantOrigin.z),
          );
        } else {
          target.copy(plantOrigin);
          legError = leg.chain.solve(target, pole);
        }
      }
      // A terrain reach inset may be chosen at seeding or touchdown, never by
      // dragging an already planted toe each frame. Preserve it as the new anchor.
      if (grounded && !leg.swing && (leg.seed || leg.touchdown)) leg.plant.copy(target);
      diagnostics.legTargetError = Math.max(diagnostics.legTargetError, legError);
      sample.copy(leg.chain.end).applyMatrix4(leg.chain.b.matrixWorld);
      const height = ground(sample.x, sample.z);
      const contact = footContacts[legIndex]!;
      contact.x = sample.x;
      contact.y = sample.y;
      contact.z = sample.z;
      contact.targetX = target.x;
      contact.targetY = target.y;
      contact.targetZ = target.z;
      supportNormal(sample.x, sample.z);
      contact.normalX = normal.x;
      contact.normalY = normal.y;
      contact.normalZ = normal.z;
      leg.chain.b.getWorldPosition(direction);
      direction.subVectors(sample, direction);
      // Project the real distal leg axis onto support; yaw is world yaw (+Z=0).
      direction.addScaledVector(normal, -direction.dot(normal));
      contact.heading = Math.atan2(direction.x, direction.z);
      contact.generation = leg.generation;
      leg.hip.getWorldPosition(reachPoint);
      contact.hipX = reachPoint.x;
      contact.hipY = reachPoint.y;
      contact.hipZ = reachPoint.z;
      contact.minimumReach = leg.minimumReach * rootS.x;
      contact.maximumReach = leg.maximumReach * rootS.x;
      const solvedDistance = reachPoint.distanceTo(target);
      contact.reachReserve = Math.min(
        leg.maximumReach * rootS.x - solvedDistance,
        solvedDistance - leg.minimumReach * rootS.x,
      );
      contact.supportSeconds = leg.supportSeconds;
      const contacting =
        grounded && !leg.swing && legError < 0.003 && Math.abs(sample.y - height - 0.009) < 0.012;
      contact.phase =
        rest > 0
          ? "docked"
          : !supported
            ? "unsupported"
            : leg.swing
              ? "swing"
              : contacting
                ? "stance"
                : "unsupported";
      if (leg.swing && sample.y - height > 0.02 * rootS.x) leg.airborneSeen = true;
      diagnostics.footPenetration = Math.max(diagnostics.footPenetration, height - sample.y);
      if (grounded && !leg.swing) {
        diagnostics.minimumStanceReserve = Math.min(
          diagnostics.minimumStanceReserve,
          contact.reachReserve,
        );
        diagnostics.minimumSupportSeconds = Math.min(
          diagnostics.minimumSupportSeconds,
          leg.supportSeconds,
        );
        if (contacting) diagnostics.plantedFeet++;
        diagnostics.stanceContactGap = Math.max(
          diagnostics.stanceContactGap,
          Math.abs(sample.y - height - 0.009),
        );
        if (leg.wasPlanted && !leg.seed && !leg.touchdown)
          diagnostics.stanceFootDrift = Math.max(
            diagnostics.stanceFootDrift,
            sample.distanceTo(leg.previous),
          );
      } else if (grounded) diagnostics.swingFeet++;
      if (leg.touchdown && leg.airborneSeen && contacting) {
        diagnostics.touchdowns++;
        // No birth on pose samples, initial seeding, turn-in-place, stopped recovery,
        // seating, unsupported roots, or reset/resume/teleport catch-up frames.
        if (
          footfall &&
          moving &&
          speed > 0.008 * rootS.x &&
          continuousTime >= 0.08 &&
          continuousTravel > 0.04 * rootS.x &&
          leg.touchdownTravel > 0.025 * rootS.x &&
          grounded &&
          legError < 0.003 &&
          Math.abs(sample.y - height - 0.009) < 0.012 &&
          normal.y > 0.7
        ) {
          footfall(
            {
              x: sample.x,
              y: height,
              z: sample.z,
              heading: contact.heading,
              // A short toe scuff, not a body-sized footprint. The original
              // sub-pixel mark disappeared at the fixed mobile scene scale.
              size: 0.3 * rootS.x,
              strength: 0.8 + 0.15 * energy,
              kind: "master",
              normal: { x: normal.x, y: normal.y, z: normal.z },
            },
            clock,
          );
          diagnostics.footfallsEmitted++;
        }
      }
      if (leg.touchdown) leg.airborneSeen = false;
      leg.previous.copy(sample);
      leg.wasPlanted = grounded && !leg.swing;
      leg.seed = false;
      leg.previousHip.copy(leg.hipWorld);
    }
    const free = arms[0]!;
    offset(
      free.shoulder,
      -0.09 * (1 - rest) - 0.78 * rest + secondary * (travelZ * -0.045 + transfer * energy * 0.035),
      free.sign * -0.08 * rest,
      free.sign * 0.3 * rest,
    );
    offset(free.elbow, -0.5 * rest, 0, free.sign * -0.12 * rest);
    offset(free.wrist, 0.38 * rest, 0, free.sign * 0.35 * rest);
    if (inspect > 0.001 || brush > 0.001 || shade > 0.001) {
      free.wrist.updateWorldMatrix(true, true);
      free.grip.getWorldPosition(intended);
      if (brush > 0.001) {
        target.set(-0.77 + Math.sin(now * 6) * 0.035, 0, 0.62).applyMatrix4(group.matrixWorld);
        target.y = ground(target.x, target.z) + 0.278 * rootS.x;
      } else if (shade > 0.001) target.set(-0.55, 1.37, 0.48).applyMatrix4(visual.matrixWorld);
      else target.set(-0.48, 1.05, 0.68).applyMatrix4(visual.matrixWorld);
      target.lerp(intended, 1 - Math.max(inspect, brush, shade));
      // Keep the actual neutral free grip orientation; props borrow the solved socket.
      // Forcing rootQ at 4% blend previously moved the wrist beyond its reach.
      free.grip.getWorldQuaternion(gripQ);
      wristQ.copy(gripQ).multiply(free.inverseGripQ);
      free.wrist.getWorldScale(sample);
      wristTarget
        .copy(free.gripP)
        .multiply(sample)
        .applyQuaternion(wristQ)
        .multiplyScalar(-1)
        .add(target);
      pole.set(-1.2, 0.75, 0.45).applyMatrix4(visual.matrixWorld);
      freeArmError = free.chain.solve(wristTarget, pole);
      free.wrist.quaternion
        .copy(free.wrist.parent!.getWorldQuaternion(parentQ).invert())
        .multiply(wristQ);
      offset(free.finger, 0, 0, 0.035);
    }
    // A terrain-aligned shell can bring the low free pincer toward an uphill
    // patch. Raise its real wrist endpoint through the SAME fixed-length IK;
    // retain wrist orientation and every finger pose, never scale/hide a claw.
    free.wrist.updateWorldMatrix(true, true);
    let clawGap = Infinity;
    for (const part of freeClawParts)
      for (const point of part.points) {
        sample.copy(point).applyMatrix4(part.node.matrixWorld);
        clawGap = Math.min(clawGap, sample.y - ground(sample.x, sample.z));
      }
    if (rest === 0 && clawGap < 0.006) {
      free.wrist.getWorldPosition(wristTarget);
      free.wrist.getWorldQuaternion(wristQ);
      wristTarget.y += 0.006 - clawGap;
      pole.set(-1.2, 0.75, 0.45).applyMatrix4(visual.matrixWorld);
      freeArmError = Math.max(freeArmError, free.chain.solve(wristTarget, pole));
      free.wrist.quaternion
        .copy(free.wrist.parent!.getWorldQuaternion(parentQ).invert())
        .multiply(wristQ);
      free.wrist.updateWorldMatrix(false, true);
    }

    free.grip.updateWorldMatrix(true, false);
    personalityAnchors.freeGrip.copy(free.grip.matrixWorld);
    // The production slice always carries the broom, including rest; no fixture park/teleport.
    const arc = sweepPose.stroke * sweep;
    intended.set(
      0.96 + 0.095 * arc - 0.04 * rest - secondary * travelX * 0.022,
      0,
      0.6 +
        0.24 * sweep +
        0.085 * sweepPose.follow * sweep -
        0.08 * rest -
        secondary * travelZ * 0.025,
    );
    intended.applyMatrix4(terrainMount);
    // The brush lags the loaded stroke. Its actual grip/IK and straw clearance
    // still own the final prop matrix, including on ramps and during personality.
    euler.set(
      -0.35 * sweep,
      sweepPose.follow * sweep * 0.065,
      -0.08 + 0.055 * arc + secondary * travelX * 0.012,
    );
    rotation.setFromEuler(euler).premultiply(terrainWorldQ);
    propScale.copy(rootS);
    matrix.compose(intended, rotation, propScale);
    const broomClearance = 0.006 + 0.05 * walkingActivity * (1 - sweep);
    intended.y += broomClearance - gap(matrix);
    matrix.compose(intended, rotation, propScale);
    gripMatrix.multiplyMatrices(matrix, propLocal);
    gripMatrix.decompose(target, gripQ, propScale);
    wristQ.copy(gripQ).multiply(hand.inverseGripQ);
    hand.wrist.getWorldScale(sample);
    wristTarget
      .copy(hand.gripP)
      .multiply(sample)
      .applyQuaternion(wristQ)
      .multiplyScalar(-1)
      .add(target);
    target.set(1.04, 0.9, 0.48).applyMatrix4(visual.matrixWorld);
    wristTarget.lerp(target, carry);
    pole.set(1.2, 0.83, 0.37).applyMatrix4(visual.matrixWorld);
    let broomArmError = hand.chain.solve(wristTarget, pole);
    diagnostics.broomPlantInset = 0;
    if (broomArmError > 0.001) {
      // Same measured ramp issue as feet: move the actual broom contact slightly
      // inward on the terrain, never clamp the wrist while leaving straw elsewhere.
      broomOrigin.copy(intended);
      const dx = plantCenter.x - intended.x,
        dz = plantCenter.z - intended.z;
      const limit = Math.min(0.25, 0.18 / Math.max(0.001, Math.hypot(dx, dz)));
      const clearance = broomClearance;
      const plantBroom = (fraction: number) => {
        intended.set(broomOrigin.x + dx * fraction, plantCenter.y, broomOrigin.z + dz * fraction);
        propScale.copy(rootS);
        matrix.compose(intended, rotation, propScale);
        intended.y += clearance - gap(matrix);
        matrix.compose(intended, rotation, propScale);
        gripMatrix.multiplyMatrices(matrix, propLocal);
        gripMatrix.decompose(target, gripQ, propScale);
        wristQ.copy(gripQ).multiply(hand.inverseGripQ);
        hand.wrist.getWorldScale(sample);
        wristTarget
          .copy(hand.gripP)
          .multiply(sample)
          .applyQuaternion(wristQ)
          .multiplyScalar(-1)
          .add(target);
        target.set(1.04, 0.9, 0.48).applyMatrix4(visual.matrixWorld);
        wristTarget.lerp(target, carry);
        return hand.chain.solve(wristTarget, pole);
      };
      if (plantBroom(limit) < 0.001) {
        let lo = 0,
          hi = limit;
        for (let i = 0; i < 9; i++) {
          const mid = (lo + hi) / 2;
          if (plantBroom(mid) < 0.001) hi = mid;
          else lo = mid;
        }
        broomArmError = plantBroom(hi);
        diagnostics.broomPlantInset = Math.hypot(
          intended.x - broomOrigin.x,
          intended.z - broomOrigin.z,
        );
      } else broomArmError = plantBroom(0);
    }
    diagnostics.armTargetError = Math.max(freeArmError, broomArmError);
    // Carry rotates the held implement about its REAL wrist; no impossible
    // floor-constrained translated grip, and no limb length/scale changes.
    direction.set(1, 0, 0).applyQuaternion(terrainWorldQ);
    rotation.setFromAxisAngle(direction, -1.45 * carry);
    wristQ.premultiply(rotation);
    hand.wrist.getWorldScale(sample);
    target.copy(hand.gripP).multiply(sample).applyQuaternion(wristQ).add(wristTarget);
    rotation.copy(hand.inverseGripQ).invert();
    gripQ.copy(wristQ).multiply(rotation);
    gripMatrix.compose(target, gripQ, propScale);
    attachMatrix.multiplyMatrices(gripMatrix, propInverse);
    diagnostics.bristleTargetGap = gap(attachMatrix);
    hand.wrist.quaternion
      .copy(hand.wrist.parent!.getWorldQuaternion(parentQ).invert())
      .multiply(wristQ);
    offset(hand.finger, 0, 0, -0.035);
    hand.wrist.updateWorldMatrix(true, true);
    hand.grip.getWorldPosition(actual);
    hand.grip.getWorldQuaternion(gripQ);
    gripMatrix.compose(actual, gripQ, propScale);
    attachMatrix.multiplyMatrices(gripMatrix, propInverse);
    inverse.copy(broom.parent!.matrixWorld).invert();
    attachMatrix.premultiply(inverse);
    attachMatrix.decompose(broom.position, broom.quaternion, broom.scale);
    broom.updateWorldMatrix(false, true);
    personalityAnchors.broom.copy(broom.matrixWorld);
    broomGrip.getWorldPosition(sample);
    diagnostics.gripSeparation = sample.distanceTo(actual);
    broomGrip.getWorldQuaternion(rotation);
    diagnostics.gripAngle = rotation.angleTo(gripQ);
    diagnostics.bristleGap = gap(broom.matrixWorld);
    sample.copy(contactInBody).applyMatrix4(body.matrixWorld);
    target.copy(dockContact).applyMatrix4(group.matrixWorld);
    diagnostics.seatContactError = rest === 1 ? sample.distanceTo(target) : 0;
    previousRoot.copy(plantCenter);
    previousQ.copy(rootQ);
    previousScale = rootS.x;
    previousRest = rest;
    previousSupported = supported;
    lastTime = clock;
  };
  return { update, diagnostics, personalityAnchors, footContacts, resetMotion };
}
