import { Euler, Matrix4, Object3D, Quaternion, Vector3 } from "three";
import type { ActorPose } from "./types.ts";
import type { WorkerAsset } from "./authored-worker-asset.ts";
import { workerPaperLocal } from "./worker-paper.ts";
import {
  solveWorkerFeet,
  commitWorkerFootfall,
  type WorkerMotionFrame,
} from "./worker-locomotion.ts";
import type { SandFootfallSink } from "./footprints.ts";
import { supportHeight as groundHeight } from "../terrain.ts";
import { createWorkerLegReach } from "./reachable-worker-feet.ts";
import { workerAnatomy } from "./worker-anatomy.ts";

/** Uniform mount only: original volume/aspect is never squashed to the old crab. */
export const WORKER_FIT = 0.76;
const Y = new Vector3(0, 1, 0);
/** Local-space two-link solve; only the single scratch rig is mutated. */
function chain(a: Object3D, b: Object3D, end: Vector3) {
  const p0 = new Vector3(),
    p1 = new Vector3(),
    p2 = new Vector3(),
    dir = new Vector3(),
    bend = new Vector3();
  const knee = new Vector3(),
    from = new Vector3(),
    to = new Vector3();
  const delta = new Quaternion(),
    desired = new Quaternion(),
    parent = new Quaternion();
  const aq = a.quaternion.clone(),
    bq = b.quaternion.clone();
  function rotate(o: Object3D, q: Quaternion) {
    o.quaternion.copy(o.parent!.getWorldQuaternion(parent).invert()).multiply(q);
    o.updateMatrix();
    o.updateWorldMatrix(false, true);
  }
  return (destination: Vector3, pole: Vector3): number => {
    a.quaternion.copy(aq);
    b.quaternion.copy(bq);
    a.updateWorldMatrix(true, true);
    a.getWorldPosition(p0);
    b.getWorldPosition(p1);
    p2.copy(end).applyMatrix4(b.matrixWorld);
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
    rotate(a, desired);
    b.getWorldPosition(p1);
    p2.copy(end).applyMatrix4(b.matrixWorld);
    delta.setFromUnitVectors(
      from.subVectors(p2, p1).normalize(),
      to.subVectors(destination, p1).normalize(),
    );
    b.getWorldQuaternion(desired).premultiply(delta);
    rotate(b, desired);
    return p2.copy(end).applyMatrix4(b.matrixWorld).distanceTo(destination);
  };
}
export function createWorkerPose(asset: WorkerAsset) {
  const neutral = asset.bones.map((b) => ({
    o: b.node,
    p: b.node.position.clone(),
    q: b.node.quaternion.clone(),
    s: b.node.scale.clone(),
  }));
  const base = new Map<Object3D, (typeof neutral)[number]>(neutral.map((n) => [n.o, n]));
  const target = new Vector3(),
    pole = new Vector3(),
    sample = new Vector3(),
    wristTarget = new Vector3(),
    neutralWrist = new Vector3();
  const euler = new Euler(),
    rotation = new Quaternion(),
    parentQ = new Quaternion(),
    wristQ = new Quaternion();
  const documentLocal = new Matrix4().makeRotationX(-0.1).setPosition(0, 0.48, 0.4);
  const documentMatrix = new Matrix4();
  const gripMatrices = { left: new Matrix4(), right: new Matrix4() };
  const mounted = new Matrix4(),
    fitMatrix = new Matrix4().makeScale(WORKER_FIT, WORKER_FIT, WORKER_FIT);
  const legs = workerAnatomy(0).legs.map(({ side: sign, rank: index }) => {
    const tag = "worker.leg." + (sign < 0 ? "negX" : "posX") + "." + index;
    const hip = asset.find(tag + ".hip"),
      knee = asset.find(tag + ".knee");
    const points = asset.samples(tag + ".lower", knee);
    if (!points.length) throw new Error("Worker foot has no authored vertices");
    const end = new Vector3().fromArray(knee.userData.bay_foot_contact);
    const standing = end.clone().applyMatrix4(knee.matrixWorld);
    return { sign, index, standing, end, hip, knee, solve: chain(hip, knee, end) };
  });
  const legReach = legs.map((leg) =>
    createWorkerLegReach(
      leg.hip.getWorldPosition(new Vector3()).multiplyScalar(WORKER_FIT),
      leg.knee.getWorldPosition(new Vector3()).multiplyScalar(WORKER_FIT),
      leg.standing.clone().multiplyScalar(WORKER_FIT),
    ),
  );
  const restFeet = legReach.map((leg) => leg.home);
  const contact = new Vector3(),
    kneeWorld = new Vector3();
  const arms = [-1, 1].map((sign) => {
    const side = sign < 0 ? "negX" : "posX",
      tag = "worker.arm." + side;
    const shoulder = asset.find(tag + ".shoulder"),
      elbow = asset.find(tag + ".elbow"),
      wrist = asset.find(tag + ".wrist");
    const grip = asset.find("worker.socket.grip." + side);
    const gripLocal = new Matrix4().copy(wrist.matrixWorld).invert().multiply(grip.matrixWorld);
    // Fixed, bounded 90-degree shoulder fold in the rig's frontal plane. Capture
    // the target in parent space, rather than assuming Blender/local pivot axes.
    // All existing arm descendants follow, including the right claw's badge.
    const peekShoulder = shoulder
      .getWorldQuaternion(new Quaternion())
      .premultiply(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), (-sign * Math.PI) / 2))
      .premultiply(shoulder.parent!.getWorldQuaternion(new Quaternion()).invert());
    return {
      sign,
      peekShoulder,
      shoulder,
      elbow,
      wrist,
      grip,
      gripP: new Vector3().setFromMatrixPosition(gripLocal),
      finger: asset.find(tag + ".finger.hinge"),
      solve: chain(shoulder, elbow, wrist.position.clone()),
    };
  });
  const eyes = [asset.find("worker.eye.negX.blink"), asset.find("worker.eye.posX.blink")];
  const authoredRoot = asset.find("worker.root");
  const weight = (n = 0) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);
  const diagnostics = {
    armError: 0,
    gripError: 0,
    legError: 0,
    footPenetration: 0,
    stanceError: 0,
  };
  function offset(o: Object3D, x: number, y: number, z: number) {
    euler.set(x, y, z);
    rotation.setFromEuler(euler);
    o.quaternion.copy(base.get(o)!.q).multiply(rotation);
  }
  return {
    documentMatrix,
    gripMatrices,
    diagnostics,
    /** Read-only geometry-derived posture metadata for the controlled rig witness probe. */
    legReach,
    update(
      pose: Readonly<ActorPose>,
      now: number,
      rootMatrix: Matrix4,
      motion?: WorkerMotionFrame,
      footfalls?: SandFootfallSink,
    ) {
      // Scratch bones are stateless. All locomotion history belongs to the calling crowd/actor.
      for (const n of neutral) {
        n.o.position.copy(n.p);
        n.o.quaternion.copy(n.q);
        n.o.scale.copy(n.s);
      }
      const phase = pose.phase % (Math.PI * 2),
        walking = Boolean(motion?.grounded && motion.amount > 0.01);
      const floating = pose.motion === "float" || pose.motion === "hammock";
      const paper = pose.journey?.paper;
      const handoff = pose.journey ? undefined : pose.handoff;
      const carrying = paper
        ? paper.owner === "grip"
        : (pose.journey?.papers ??
          (handoff
            ? handoff.reach > 0
            : pose.motion === "carry" ||
              pose.motion === "hammock" ||
              Boolean(pose.personality?.paper)));
      // Grip ownership wins even for overlapping/malformed presentation accents.
      const peek = carrying ? 0 : weight(pose.journey?.peek);
      const paperLocal = workerPaperLocal(paper?.owner === "grip" ? paper.post : 0);
      documentLocal
        .makeRotationX(handoff ? -0.1 : paperLocal.pitch)
        .setPosition(
          handoff?.document.x ?? paperLocal.x,
          handoff?.document.y ?? paperLocal.y,
          handoff?.document.z ?? paperLocal.z,
        );
      const personality = pose.journey ? undefined : pose.personality;
      const duck = weight(personality?.duck);
      const finderWave = weight(personality?.finderWave);
      authoredRoot.position.y -= 0.12 * duck + 0.19 * weight(handoff?.duck);
      const gait = (motion?.cycle ?? 0) * Math.PI * 2;
      const cycle = (((now + phase * 0.67) % 5.7) + 5.7) % 5.7;
      const blink = cycle < 0.14 ? Math.max(0.1, Math.abs(cycle - 0.07) / 0.07) : 1;
      for (const eye of eyes) {
        eye.scale.y *= pose.journey?.peek ? 1 : blink;
        offset(
          eye,
          duck * 0.16,
          Math.max(-1, Math.min(1, personality?.look ?? 0)) * 0.23 +
            Math.max(-0.35, Math.min(0.35, personality?.glanceYaw ?? 0)) +
            (handoff?.look ?? 0),
          0,
        );
      }
      asset.root.updateWorldMatrix(true, true);
      diagnostics.armError =
        diagnostics.gripError =
        diagnostics.legError =
        diagnostics.footPenetration =
        diagnostics.stanceError =
          0;
      // Hips include current duck/handoff joint posture; never guess a universal stride radius.
      for (let index = 0; index < legs.length; index++)
        legs[index]!.hip.getWorldPosition(legReach[index]!.hip).multiplyScalar(WORKER_FIT);
      const feet = motion ? solveWorkerFeet(motion, rootMatrix, restFeet, legReach) : undefined;
      mounted.multiplyMatrices(rootMatrix, fitMatrix);
      for (let index = 0; index < legs.length; index++) {
        const leg = legs[index]!;
        target.copy(leg.standing);
        if (motion?.grounded && feet) {
          target.copy(feet[index]!.local).multiplyScalar(1 / WORKER_FIT);
        } else if (pose.motion === "burrow") {
          // Digging is an explicit stationary gag, not locomotion or a sand footfall.
          const digStep = Math.sin(
            now * 11 + phase + leg.index * 2.1 + (leg.sign < 0 ? Math.PI : 0),
          );
          target.z += digStep * 0.045;
          target.y += Math.max(0, digStep) * 0.075;
        } else if (floating && !pose.journey) {
          target.z += Math.sin(now * 2 + phase + leg.index) * 0.035;
          target.y += 0.13;
        }
        if (pose.journey && !motion?.grounded) target.y += pose.journey.tuck * 0.16;
        // Broom high-steps already belong to the validated recovery arc.
        // Never offset a world-planted target after the contact solver.
        pole.set(leg.sign * 1.2, 0.45, target.z);
        diagnostics.legError = Math.max(diagnostics.legError, leg.solve(target, pole));
        sample.copy(leg.end).applyMatrix4(leg.knee.matrixWorld);
        contact.copy(sample).applyMatrix4(mounted);
        if (motion?.grounded && feet && !feet[index]!.swing)
          diagnostics.stanceError = Math.max(
            diagnostics.stanceError,
            contact.distanceTo(feet[index]!.world),
          );
        diagnostics.footPenetration = Math.max(
          diagnostics.footPenetration,
          motion?.grounded ? groundHeight(contact.x, contact.z) - contact.y : 0,
        );
        leg.knee.getWorldPosition(kneeWorld).applyMatrix4(mounted);
        commitWorkerFootfall(
          motion,
          index,
          contact,
          Math.atan2(contact.x - kneeWorld.x, contact.z - kneeWorld.z),
          footfalls,
        );
      }
      for (const arm of arms) {
        const requestedGrip = arm.sign > 0 ? personality?.rightGrip : personality?.leftGrip;
        if (carrying) {
          arm.wrist.getWorldPosition(neutralWrist);
          // Preserve the pre-crouch neutral hand in rig space while the body lowers.
          if (handoff) neutralWrist.y += 0.19 * weight(handoff.duck);
          arm.wrist.getWorldQuaternion(parentQ);
          // Existing single paper stream, same logical carry state. Its endpoints are
          // placed from this shared local document transform, not guessed GLB origins.
          target
            .set(arm.sign * 0.2, 0.058, 0)
            .applyMatrix4(documentLocal)
            .multiplyScalar(1 / WORKER_FIT);
          euler.set(0.12, 0, (arm.sign * Math.PI) / 2);
          wristQ.setFromEuler(euler);
          arm.wrist.getWorldScale(sample);
          wristTarget
            .copy(arm.gripP)
            .multiply(sample)
            .applyQuaternion(wristQ)
            .multiplyScalar(-1)
            .add(target);
          if (handoff && handoff.reach < 1) {
            const amount = weight(handoff.reach);
            wristTarget.lerp(neutralWrist, 1 - amount);
            rotation.copy(wristQ);
            wristQ.copy(parentQ).slerp(rotation, amount);
            target.copy(arm.gripP).multiply(sample).applyQuaternion(wristQ).add(wristTarget);
          }
          pole.set(arm.sign * 0.96, 0.75, 0.28);
          diagnostics.armError = Math.max(diagnostics.armError, arm.solve(wristTarget, pole));
          arm.wrist.quaternion
            .copy(arm.wrist.parent!.getWorldQuaternion(parentQ).invert())
            .multiply(wristQ);
          arm.wrist.updateWorldMatrix(false, true);
          arm.grip.getWorldPosition(sample);
          diagnostics.gripError = Math.max(diagnostics.gripError, sample.distanceTo(target));
          // Carrying keeps BOTH wrist/socket contacts. The outer pincer gives a small acknowledgment.
          offset(
            arm.finger,
            0,
            0,
            -arm.sign * 0.025 +
              (arm.sign > 0 ? finderWave * 0.22 : 0) +
              (handoff ? -arm.sign * 0.4 * weight(handoff.duck) : 0),
          );
        } else if (pose.journey && pose.journey.dig > 0) {
          // Rotate existing authored pivots only: alternating low scoops, not a new rig.
          const amount = pose.journey.dig,
            scoop = Math.sin(now * 10 + arm.sign * 1.6);
          offset(arm.shoulder, amount * (0.3 + scoop * 0.28), 0, -arm.sign * amount * 0.12);
          offset(arm.elbow, amount * 0.25, 0, 0);
          offset(arm.wrist, -amount * 0.22, 0, 0);
          offset(arm.finger, 0, 0, arm.sign * amount * (0.14 + scoop * 0.11));
        } else if (
          requestedGrip &&
          [requestedGrip.x, requestedGrip.y, requestedGrip.z].every(Number.isFinite)
        ) {
          const strength = weight(requestedGrip.weight ?? 1);
          target
            .set(requestedGrip.x, requestedGrip.y, requestedGrip.z)
            .multiplyScalar(1 / WORKER_FIT);
          arm.wrist.getWorldPosition(neutralWrist);
          arm.wrist.getWorldQuaternion(parentQ);
          euler.set(0.12, 0, (arm.sign * Math.PI) / 2);
          wristQ.setFromEuler(euler);
          arm.wrist.getWorldScale(sample);
          wristTarget
            .copy(arm.gripP)
            .multiply(sample)
            .applyQuaternion(wristQ)
            .multiplyScalar(-1)
            .add(target);
          // Interpolate reachable WRIST endpoints, not a guessed shared grip neutral.
          // The real socket follows this prescribed rigid wrist pose until contact.
          wristTarget.lerp(neutralWrist, 1 - strength);
          rotation.copy(wristQ);
          wristQ.copy(parentQ).slerp(rotation, strength);
          target.copy(arm.gripP).multiply(sample).applyQuaternion(wristQ).add(wristTarget);
          pole.set(arm.sign * 0.96, 0.75, 0.28);
          diagnostics.armError = Math.max(diagnostics.armError, arm.solve(wristTarget, pole));
          arm.wrist.quaternion
            .copy(arm.wrist.parent!.getWorldQuaternion(parentQ).invert())
            .multiply(wristQ);
          arm.wrist.updateWorldMatrix(false, true);
          arm.grip.getWorldPosition(sample);
          diagnostics.gripError = Math.max(diagnostics.gripError, sample.distanceTo(target));
          offset(arm.finger, 0, 0, -arm.sign * 0.025);
        } else {
          const wave =
            pose.motion === "gesture" && arm.sign > 0 ? Math.sin(now * 3.6 + phase) * 0.11 : 0;
          const selected = arm.sign > 0 ? finderWave : 0;
          offset(
            arm.shoulder,
            (walking ? Math.sin(gait + arm.sign) * 0.055 * (motion?.amount ?? 0) : 0) -
              selected * 0.22,
            0,
            wave + selected * 0.64,
          );
          offset(arm.elbow, -selected * 0.2, 0, wave * 0.25 + selected * 0.3);
          offset(
            arm.finger,
            0,
            0,
            walking ? arm.sign * Math.sin(gait) * 0.018 * (motion?.amount ?? 0) : 0,
          );
        }
        if (peek > 0) {
          // Additive presentation layer AFTER the existing dig/idle solve, never
          // an either/or branch that pops to digging at emerge's first frame.
          // At a full hold both hands use a time-independent tucked endpoint;
          // the existing smooth peek envelope restores digging during emergence.
          arm.shoulder.quaternion.slerp(arm.peekShoulder, peek);
          arm.elbow.quaternion.slerp(base.get(arm.elbow)!.q, peek);
          arm.wrist.quaternion.slerp(base.get(arm.wrist)!.q, peek);
          arm.finger.quaternion.slerp(base.get(arm.finger)!.q, peek);
        }
      }
      asset.root.updateWorldMatrix(true, true);
      documentMatrix.multiplyMatrices(rootMatrix, documentLocal);
      mounted.multiplyMatrices(rootMatrix, fitMatrix);
      for (const arm of arms)
        (arm.sign < 0 ? gripMatrices.left : gripMatrices.right).multiplyMatrices(
          mounted,
          arm.grip.matrixWorld,
        );
    },
  };
}
