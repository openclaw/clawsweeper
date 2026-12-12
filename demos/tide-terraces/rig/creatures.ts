import {
  Box3,
  BufferGeometry,
  Color,
  DataTexture,
  DynamicDrawUsage,
  DoubleSide,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshToonMaterial,
  NearestFilter,
  NoColorSpace,
  Object3D,
  RedFormat,
  Sphere,
  Vector3,
} from "three";
import {
  ModelResources,
  antennaGeometry,
  bellyGeometry,
  bellySeamsGeometry,
  carapaceGeometry,
  clawGeometry,
  documentGeometry,
  ellipsoid,
  hermitShellGeometry,
  mergeParts,
  smileGeometry,
  taperedTube,
  tint,
  triangleCount,
  unitSphere,
} from "./creature-geometry.ts";
import { createBroom, disposeProp } from "./props.ts";
import { observedPennantGeometry } from "./observed-pennant.ts";
import type { ActorPose } from "./types.ts";
import type { MasterActivity } from "./master-motion.ts";
import type { MasterPersonality } from "./personality.ts";
import {
  WorkerLocomotion,
  solveWorkerFeet,
  commitWorkerFootfall,
  type WorkerMotionFrame,
} from "./worker-locomotion.ts";
import type { SandFootfallSink } from "./footprints.ts";
import { createProceduralWorkerAnatomy } from "./worker-procedural-anatomy.ts";

const TAU = Math.PI * 2;
const MAX_CROWD = 256;
const UP = new Vector3(0, 1, 0);

type CharacterMaterial = MeshToonMaterial | MeshBasicMaterial;

/** One eight-texel, three-band lighting ramp per model, shared by every lit surface. */
function characterMaterials(resources: ModelResources) {
  // Linear lighting coefficients, not sRGB colors. Nearest sampling preserves
  // three broad direct-light bands without faceting normals or adding an outline pass.
  // The bright band begins at N·L=.75, not the stock three-texel .33: the
  // elevated camera/key otherwise put almost every visible shell in one band.
  const gradient = resources.own(
    new DataTexture(new Uint8Array([40, 40, 40, 40, 140, 140, 140, 240]), 8, 1, RedFormat),
  );
  gradient.name = "bay-character-three-band-ramp";
  gradient.colorSpace = NoColorSpace;
  gradient.minFilter = NearestFilter;
  gradient.magFilter = NearestFilter;
  gradient.generateMipmaps = false;
  gradient.needsUpdate = true;
  function lit(color: number, vertexColors = false): MeshToonMaterial {
    const material = resources.own(
      new MeshToonMaterial({
        color,
        vertexColors,
        gradientMap: gradient,
        // A restrained cool floor keeps the warm shell/cream readable at night.
        // The existing warm key, cool fill and hemisphere still light the rig.
        emissive: 0x18344f,
        emissiveIntensity: 0.18,
      }),
    );
    // The environment's broad hemisphere fill is deliberately softer on
    // characters: otherwise it overwhelms the toon bands and flattens shells.
    material.onBeforeCompile = (shader) => {
      const anchor = "#include <lights_fragment_end>";
      if (!shader.fragmentShader.includes(anchor))
        throw new Error("Unsupported toon lighting shader");
      shader.fragmentShader = shader.fragmentShader.replace(
        anchor,
        anchor + "\nreflectedLight.indirectDiffuse *= 0.25;\nreflectedLight.directDiffuse *= 0.95;",
      );
    };
    material.customProgramCacheKey = () => "bay-character-toon-contrast-v3";
    return material;
  }
  function ink(color: number): MeshBasicMaterial {
    // Pupils, catchlights and the existing smile/brows must not acquire a
    // specular hotspot or disappear when the character turns away from the key.
    return resources.own(new MeshBasicMaterial({ color }));
  }
  return { lit, ink };
}

/** One instance stream per sculpted component, never one draw call per actor. */
class PartBatch {
  readonly mesh: InstancedMesh;
  readonly capacity: number;
  private used = 0;
  private readonly matrixRange = { start: 0, count: 0 };
  private readonly colorRange = { start: 0, count: 0 };

  constructor(
    parent: Group,
    resources: ModelResources,
    name: string,
    geometry: BufferGeometry,
    material: CharacterMaterial,
    capacity: number,
    bounds: Sphere,
    box: Box3,
    colored = false,
  ) {
    this.capacity = capacity;
    this.mesh = resources.own(new InstancedMesh(geometry, material, Math.max(1, capacity)));
    this.mesh.name = name;
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    if (colored) {
      this.mesh.setColorAt(0, new Color(0xffffff));
      this.mesh.instanceColor?.setUsage(DynamicDrawUsage);
    }
    this.mesh.boundingSphere = bounds;
    this.mesh.boundingBox = box;
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    parent.add(this.mesh);
  }

  begin(): void {
    this.used = 0;
  }

  put(matrix: Matrix4, color?: Color): void {
    if (this.used >= this.capacity) return;
    this.mesh.setMatrixAt(this.used, matrix);
    if (color) this.mesh.setColorAt(this.used, color);
    this.used++;
  }

  finish(): void {
    this.mesh.count = this.used;
    this.mesh.visible = this.used > 0;
    this.mesh.instanceMatrix.clearUpdateRanges();
    this.matrixRange.count = this.used * 16;
    if (this.used > 0) this.mesh.instanceMatrix.updateRanges.push(this.matrixRange);
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) {
      this.mesh.instanceColor.clearUpdateRanges();
      this.colorRange.count = this.used * 3;
      if (this.used > 0) this.mesh.instanceColor.updateRanges.push(this.colorRange);
      this.mesh.instanceColor.needsUpdate = true;
    }
  }
}

/** Scratch transforms are factory-owned and reused through every animation frame. */
class Articulator {
  readonly root = new Object3D();
  readonly local = new Object3D();
  readonly matrix = new Matrix4();
  private readonly direction = new Vector3();

  part(
    batch: PartBatch,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    rx = 0,
    ry = 0,
    rz = 0,
    color?: Color,
  ): void {
    this.local.position.set(x, y, z);
    this.local.rotation.set(rx, ry, rz);
    this.local.scale.set(sx, sy, sz);
    this.local.updateMatrix();
    this.matrix.multiplyMatrices(this.root.matrix, this.local.matrix);
    batch.put(this.matrix, color);
  }

  segment(
    batch: PartBatch,
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    radius: number,
    color?: Color,
  ): void {
    this.direction.set(bx - ax, by - ay, bz - az);
    const length = this.direction.length();
    this.local.position.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
    this.local.quaternion.setFromUnitVectors(
      UP,
      this.direction.multiplyScalar(1 / Math.max(length, 0.0001)),
    );
    this.local.scale.set(radius, length, radius);
    this.local.updateMatrix();
    this.matrix.multiplyMatrices(this.root.matrix, this.local.matrix);
    batch.put(this.matrix, color);
  }
}

function jointGeometry(master = false): BufferGeometry {
  return tint(unitSphere(master ? 6 : 4, master ? 3 : 2), 0xffffff);
}

function limbGeometry(master = false): BufferGeometry {
  // Five smooth-shaded radial samples fund the extra appendages, not fewer feet.
  // Worker endpoints are exactly +/-0.5; the segment transform maps them to joints.
  // Keep the legacy procedural master's mesh unchanged.
  const geometry = unitSphere(master ? 8 : 5, master ? 4 : 2);
  const halfLength = master ? 0.55 : 0.5;
  const position = geometry.getAttribute("position");
  const normal = geometry.getAttribute("normal");
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i);
    const y = position.getY(i);
    const z = position.getZ(i);
    const radius = 0.9 - y * 0.22;
    position.setXYZ(i, x * radius, y * halfLength, z * radius);
    const nx = x / radius;
    const ny = y / halfLength;
    const nz = z / radius;
    const magnitude = Math.hypot(nx, ny, nz);
    normal.setXYZ(i, nx / magnitude, ny / magnitude, nz / magnitude);
  }
  return tint(geometry, 0xffffff);
}

function blinkAt(time: number, phase: number): number {
  const cycle = (((time + phase * 0.67) % 5.7) + 5.7) % 5.7;
  return cycle < 0.14 ? Math.max(0.1, Math.abs(cycle - 0.07) / 0.07) : 1;
}

/** Optional regular-crab renderer; exclusively owned by createCrowd on entry. */
export interface RegularWorkerStream {
  group: Group;
  readonly trianglesPerActor: number;
  readonly documentMatrix: Matrix4;
  readonly gripMatrices?: { left: Matrix4; right: Matrix4 };
  begin(inputSlots: number): void;
  put(
    pose: Readonly<ActorPose>,
    time: number,
    root: Matrix4,
    motion?: WorkerMotionFrame,
    footfalls?: SandFootfallSink,
  ): void;
  finish(bounds: Sphere, box: Box3): void;
  dispose(): void;
}

export interface CrowdModel {
  group: Group;
  /** Borrowed frame-local matrices; only selected prop holders, never owned by effects. */
  personalityGrips: ReadonlyMap<string, { left: Matrix4; right: Matrix4 }>;
  update(poses: readonly ActorPose[], time: number, helper?: Readonly<ActorPose> | null): void;
  dispose(): void;
}

/**
 * Authored +Z-forward workers, ground-rooted, ~1.7 wide / 1.05 tall at scale 1.
 * variant modulo 4: crab, hermit, lobster, shrimp. No worker wears a hat.
 * Opacity is a scale-out rather than per-instance transparency/sorting.
 */
export function createCrowd(
  capacity: number,
  regular?: RegularWorkerStream,
  footfalls?: SandFootfallSink,
): CrowdModel {
  const resources = new ModelResources();
  if (regular) resources.own(regular); // owns the extension even if construction fails
  try {
    return buildCrowd(capacity, resources, regular, footfalls);
  } catch (error) {
    resources.dispose();
    throw error;
  }
}

function buildCrowd(
  capacity: number,
  resources: ModelResources,
  regular?: RegularWorkerStream,
  footfalls?: SandFootfallSink,
): CrowdModel {
  const limit = Number.isFinite(capacity)
    ? Math.max(0, Math.min(MAX_CROWD, Math.floor(capacity)))
    : 0;
  const group = new Group();
  group.name = "bay-articulated-worker-crowd";
  group.userData.capacity = limit;
  if (regular) {
    group.add(regular.group);
    group.userData.authoredWorkers = regular.group.userData.authoredWorkers;
  }
  const { lit, ink } = characterMaterials(resources);
  const shell = lit(0xffffff, true);
  const cream = lit(0xe0c49a);
  const seam = lit(0xb8936d);
  const dark = ink(0x172a3e);
  const white = lit(0xfff9e9);
  const pupil = ink(0x101923);
  const shine = ink(0xfff9e9);
  const colored = lit(0xffffff, true);
  const palette = [
    new Color(0xe77249),
    new Color(0xd66c49),
    new Color(0xcd5c43),
    new Color(0xec9064),
  ];
  const bounds = new Sphere(new Vector3(), 0);
  const box = new Box3();
  const batches: PartBatch[] = [];
  function batch(
    name: string,
    geometry: BufferGeometry,
    material: CharacterMaterial,
    perActor = 1,
    tintable = false,
  ): PartBatch {
    const result = new PartBatch(
      group,
      resources,
      name,
      resources.own(geometry),
      material,
      (limit + 1) * perActor,
      bounds,
      box,
      tintable,
    );
    batches.push(result);
    return result;
  }
  const bodies = batch(
    "worker-carapaces-stalks-and-lips",
    mergeParts([carapaceGeometry(), tint(smileGeometry().translate(0, -0.017, -0.001), "#ffe0bf")]),
    shell,
    1,
    true,
  );
  const bellies = batch("worker-cream-abdomens", bellyGeometry(), cream);
  const seams = batch("worker-abdomen-ridges", bellySeamsGeometry(), seam);
  const smiles = batch("worker-sculpted-smiles", smileGeometry(), dark);
  const eyes = batch("worker-eye-whites", unitSphere(8, 4), white, 2);
  const pupils = batch("worker-black-pupils", unitSphere(6, 3), pupil, 2);
  const glints = batch("worker-eye-catchlights", unitSphere(4, 2), shine, 2);
  // Shrimp: 12 walking + 4 primary arm + 4 secondary arm + 4 fine finger segments.
  const limbs = batch("worker-jointed-leg-and-arm-segments", limbGeometry(), shell, 24, true);
  const joints = batch("worker-knuckles-and-tail-plates", jointGeometry(), shell, 22, true);
  const claws = batch("worker-open-pincers", clawGeometry(), shell, 2, true);
  const hermits = batch("worker-spiral-hermit-shells", hermitShellGeometry(), colored);
  const antennae = batch("worker-crustacean-feelers", antennaGeometry(), shell, 1, true);
  const documents = batch("worker-carried-review-pages", documentGeometry(), colored);
  const rig = new Articulator();
  const locomotion = new WorkerLocomotion(limit + 1);
  const limbRig = new Articulator();
  const speciesRigs = [0, 1, 2, 3].map((variant) =>
    createProceduralWorkerAnatomy(variant, bodies.mesh.geometry),
  );
  const footTarget = new Vector3(),
    kneeTarget = new Vector3();
  const actualFoot = new Vector3(),
    actualKnee = new Vector3();
  const motionStats = { actors: 0, maxReach: 0, overspeed: 0 };
  group.userData.workerLocomotion = motionStats;
  const personalityGrips = new Map<string, { left: Matrix4; right: Matrix4 }>();
  const gripPool: Array<{ left: Matrix4; right: Matrix4 }> = [];
  group.userData.drawCallBudget = batches.length + (regular ? 1 : 0);
  const sharedTriangles =
    triangleCount(bodies.mesh.geometry) +
    triangleCount(bellies.mesh.geometry) +
    triangleCount(seams.mesh.geometry) +
    triangleCount(smiles.mesh.geometry) +
    2 * triangleCount(eyes.mesh.geometry) +
    2 * triangleCount(pupils.mesh.geometry) +
    2 * triangleCount(glints.mesh.geometry) +
    4 * triangleCount(limbs.mesh.geometry) +
    6 * triangleCount(joints.mesh.geometry) +
    2 * triangleCount(claws.mesh.geometry);
  group.userData.trianglesPerActor = speciesRigs.map((species, variant) => {
    const walking = species.walking.length;
    const reduced = species.reduced.length;
    const extraGrasping = species.grasping.length;
    return (
      sharedTriangles +
      (2 * walking + 2 * reduced + 4 * extraGrasping) * triangleCount(limbs.mesh.geometry) +
      (walking + reduced + extraGrasping + (variant > 1 ? 8 : 0)) *
        triangleCount(joints.mesh.geometry) +
      (variant === 1 ? triangleCount(hermits.mesh.geometry) : 0) +
      (variant > 1 ? triangleCount(antennae.mesh.geometry) : 0)
    );
  });
  if (regular) group.userData.trianglesPerActor[0] = regular.trianglesPerActor;
  group.userData.decorativeHelperTriangles = group.userData.trianglesPerActor[1];
  group.userData.decorativeHelperCapacity = 1;
  group.userData.carriedDocumentTriangles = triangleCount(documents.mesh.geometry);
  let disposed = false;

  function update(
    poses: readonly ActorPose[],
    time: number,
    helper: Readonly<ActorPose> | null = null,
  ): void {
    if (disposed) return;
    const now = Number.isFinite(time) ? time % 10000 : 0;
    for (const part of batches) part.begin();
    box.makeEmpty();
    // Bound iteration by input slots, including invalid slots; never scan an unbounded feed.
    const count = Math.min(limit, poses.length);
    regular?.begin(count + (helper ? 1 : 0));
    locomotion.begin();
    motionStats.maxReach = motionStats.overspeed = 0;
    personalityGrips.clear();
    let usedGrips = 0;
    // The extra slot cannot consume a sampled-job slot, and shares all existing draws.
    for (let i = 0; i < count + (helper ? 1 : 0); i++) {
      const pose = i < count ? poses[i] : helper;
      if (
        !pose ||
        !Number.isFinite(pose.x) ||
        !Number.isFinite(pose.y) ||
        !Number.isFinite(pose.z) ||
        !Number.isFinite(pose.heading) ||
        !Number.isFinite(pose.phase) ||
        !Number.isFinite(pose.scale) ||
        !Number.isFinite(pose.opacity) ||
        !Number.isFinite(pose.variant)
      )
        continue;
      if (Math.abs(pose.x) > 10000 || Math.abs(pose.y) > 10000 || Math.abs(pose.z) > 10000)
        continue;
      const scale = Math.min(4, Math.max(0, pose.scale)) * Math.min(1, Math.max(0, pose.opacity));
      if (scale < 0.001) continue;
      const variant = ((Math.trunc(pose.variant) % 4) + 4) % 4;
      const color = palette[variant]!;
      const phase = pose.phase % TAU;
      const motion = locomotion.sample(pose, time, i < count);
      const walking = Boolean(motion?.grounded && motion.amount > 0.01);
      const paper = pose.journey?.paper;
      const handoff = pose.journey ? undefined : pose.handoff;
      const carrying = paper
        ? paper.owner === "grip"
        : (pose.journey?.papers ??
          (handoff
            ? handoff.owner === "grip"
            : pose.motion === "carry" ||
              pose.motion === "hammock" ||
              Boolean(pose.personality?.paper)));
      const personality = pose.journey ? undefined : pose.personality;
      const weight = (n = 0) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);
      const peek = carrying ? 0 : weight(pose.journey?.peek);
      const hide = variant === 1 ? weight(personality?.shellHide) : 0;
      const duck = weight(personality?.duck);
      const token = personality?.gripToken;
      let gripPair: { left: Matrix4; right: Matrix4 } | undefined;
      if (token && usedGrips < 3) {
        gripPair = gripPool[usedGrips] ??= { left: new Matrix4(), right: new Matrix4() };
        usedGrips++;
        personalityGrips.set(token, gripPair);
      }
      const floating = pose.motion === "float" || pose.motion === "hammock";
      const gait = (motion?.cycle ?? 0) * TAU;
      const breathe = Math.sin(now * 2.1 + phase);
      const bob =
        pose.journey || handoff || personality
          ? 0
          : motion?.grounded
            ? motion.bob * scale
            : floating
              ? Math.sin(now * 2 + phase) * 0.04
              : 0;
      rig.root.position.set(pose.x, pose.y + bob, pose.z);
      rig.root.rotation.set(
        handoff
          ? 0
          : (pose.journey?.pitch ??
              (floating
                ? -0.16
                : pose.motion === "burrow"
                  ? 0.22
                  : personality
                    ? 0
                    : (motion?.pitch ?? 0))) + (motion?.grounded ? motion.supportPitch : 0),
        pose.heading % TAU,
        handoff
          ? 0
          : (pose.journey?.roll ??
              (floating ? breathe * 0.09 : personality ? 0 : (motion?.roll ?? 0))) +
              (motion?.grounded ? motion.supportRoll : 0),
        "YXZ",
      );
      rig.root.scale.set(
        scale * (variant === 3 ? 0.82 : variant === 2 ? 0.9 : 1),
        scale,
        scale * (variant > 1 ? 1.16 : 1),
      );
      rig.root.updateMatrix();
      if (regular && variant === 0) {
        regular.put(pose, now, rig.root.matrix, motion, footfalls);
        if (gripPair && regular.gripMatrices) {
          gripPair.left.copy(regular.gripMatrices.left);
          gripPair.right.copy(regular.gripMatrices.right);
        }
      } else {
        const species = speciesRigs[variant]!;
        species.poseTorso(hide, duck);
        // Keep the old anisotropic visual root for face/shell/tail/paper. Limbs
        // have that same species shape baked BEFORE length/reach construction.
        // Prediction and IK consequently share an actually uniform root.
        limbRig.root.position.copy(rig.root.position);
        limbRig.root.quaternion.copy(rig.root.quaternion);
        limbRig.root.scale.setScalar(scale);
        limbRig.root.updateMatrix();
        const feet = motion
          ? solveWorkerFeet(motion, limbRig.root.matrix, species.restFeet, species.reach)
          : undefined;
        const secondary = !pose.journey && !personality && !handoff ? (motion?.amount ?? 0) : 0;
        const tailLag = secondary * Math.max(-0.06, Math.min(0.06, -(motion?.pitch ?? 0) * 1.8));
        // Retract only the hermit torso. Shell and watching eyes remain outside.
        const tuckY = 0.1 * hide - 0.1 * duck,
          tuckZ = -0.24 * hide,
          fit = 1 - 0.62 * hide;
        rig.part(bodies, 0, tuckY, tuckZ, fit, fit, fit, 0, 0, 0, color);
        rig.part(bellies, 0, tuckY, tuckZ, fit, fit, fit);
        rig.part(seams, 0, tuckY, tuckZ, fit, fit, fit);
        rig.part(smiles, 0, tuckY, tuckZ, fit, fit, fit);
        if (variant === 1) {
          if (peek > 0) {
            // Fold the existing shell around its front attachment, rather than
            // sinking/scaling the whole animal or lifting substitute eyes.
            const angle = -0.3 * peek,
              c = Math.cos(angle),
              s = Math.sin(angle);
            rig.part(
              hermits,
              0,
              0.45 - 0.45 * c + 0.05 * s,
              0.05 - 0.45 * s - 0.05 * c,
              1,
              1,
              1,
              angle,
            );
          } else {
            // Rock the load about its existing front attachment, not the character scale.
            const lag = secondary * Math.sin(gait - 0.55) * 0.018;
            rig.part(hermits, 0, 0.45 - 0.45 * Math.cos(lag), -0.45 * Math.sin(lag), 1, 1, 1, lag);
          }
        }
        if (variant > 1) {
          const stretch = variant === 3 ? weight(personality?.feelers) : 0;
          // Both original feeler bases share y=.78/z=.22. Hinge forward at that
          // attachment during a peek; do not translate their bases off the head.
          const feelerLag =
            secondary *
            Math.max(
              -0.035,
              Math.min(
                0.035,
                ((motion?.turn ?? 0) / Math.max(0.016, motion?.dt ?? 0.016)) * -0.018,
              ),
            );
          const fold =
              (Math.PI / 3) * peek +
              secondary * (variant === 3 ? 0.055 : 0.022) * Math.sin(gait - 0.6),
            fc = Math.cos(fold),
            fs = Math.sin(fold);
          rig.part(
            antennae,
            0,
            0.78 - 0.78 * fc + 0.22 * fs,
            0.22 - 0.78 * fs - 0.22 * fc,
            1,
            1 + 0.1 * stretch,
            1,
            fold - 0.28 * stretch,
            0.38 * stretch + feelerLag,
            0,
            color,
          );
        }
        const blink = pose.journey?.peek ? 1 : blinkAt(now, phase);
        for (let side = -1; side <= 1; side += 2) {
          const ex = side * 0.203;
          const eyeY = 0.945 - 0.1 * duck;
          rig.part(eyes, ex, eyeY, 0.163, 0.097, 0.101 * blink, 0.088);
          const look =
            (pose.motion === "gesture" ? Math.sin(now * 1.3 + phase) * 0.019 : 0.013) +
            Math.max(-1, Math.min(1, personality?.look ?? 0)) * 0.035 +
            Math.max(-0.35, Math.min(0.35, personality?.glanceYaw ?? 0)) * 0.12;
          rig.part(pupils, ex + look, eyeY + 0.006 * blink, 0.242, 0.049, 0.057 * blink, 0.025);
          rig.part(
            glints,
            ex + look - 0.013,
            eyeY + 0.028 * blink,
            0.264,
            0.016,
            0.019 * blink,
            0.007,
          );
          // The second catchlight is subpixel in the crowd; retain the primary glint.
          for (const neutral of species.walking) {
            if (neutral.side !== side) continue;
            const { index, rank: leg } = neutral;
            const step =
              pose.motion === "burrow"
                ? Math.sin(now * 11 + phase + leg * 2.1 + (side < 0 ? Math.PI : 0))
                : floating
                  ? Math.sin(now * 2 + leg + phase) * 0.45
                  : 0;
            footTarget.copy(neutral.foot);
            if (motion?.grounded && feet) footTarget.copy(feet[index]!.local);
            else {
              const tuck = weight(pose.journey?.tuck);
              footTarget.y +=
                Math.max(0, step) * 0.09 + (floating ? 0.13 : 0) + 0.08 * hide + 0.2 * tuck;
              footTarget.x -= side * (0.16 * hide + 0.12 * tuck) * species.shape.x;
              footTarget.z += (step * 0.095 - 0.1 * hide) * species.shape.z;
            }
            // Broom-side height is already owned by the validated swing arc.
            // SAME rigid lengths on sand, in air, digging, ducking and hiding.
            // A rejected target is clamped by IK; only the real endpoint may stamp.
            neutral.solve(footTarget, kneeTarget);
            limbRig.segment(
              limbs,
              neutral.hip.x,
              neutral.hip.y,
              neutral.hip.z,
              kneeTarget.x,
              kneeTarget.y,
              kneeTarget.z,
              species.upperRadius,
              color,
            );
            limbRig.segment(
              limbs,
              kneeTarget.x,
              kneeTarget.y,
              kneeTarget.z,
              footTarget.x,
              footTarget.y,
              footTarget.z,
              species.lowerRadius,
              color,
            );
            limbRig.part(
              joints,
              kneeTarget.x,
              kneeTarget.y,
              kneeTarget.z,
              species.jointRadius,
              species.jointRadius,
              species.jointRadius,
              0,
              0,
              0,
              color,
            );
            actualFoot.copy(footTarget).applyMatrix4(limbRig.root.matrix);
            actualKnee.copy(kneeTarget).applyMatrix4(limbRig.root.matrix);
            commitWorkerFootfall(
              motion,
              index,
              actualFoot,
              Math.atan2(actualFoot.x - actualKnee.x, actualFoot.z - actualKnee.z),
              footfalls,
            );
          }
          // Reduced shell-holding pairs and the shrimp's extra fine graspers
          // never enter restFeet/reach, gait groups or footprint submission.
          for (const appendage of species.appendages) {
            if (appendage.side !== side) continue;
            footTarget.copy(appendage.foot);
            if (appendage.kind === "grasping") {
              footTarget.y += Math.sin(now * 2.4 + phase + side) * 0.012;
              footTarget.z += (floating ? -0.045 : 0) * species.shape.z;
            }
            appendage.solve(footTarget, kneeTarget);
            const radius = appendage.kind === "holding" ? 0.025 : 0.018;
            limbRig.segment(
              limbs,
              appendage.hip.x,
              appendage.hip.y,
              appendage.hip.z,
              kneeTarget.x,
              kneeTarget.y,
              kneeTarget.z,
              radius,
              color,
            );
            limbRig.segment(
              limbs,
              kneeTarget.x,
              kneeTarget.y,
              kneeTarget.z,
              footTarget.x,
              footTarget.y,
              footTarget.z,
              radius * 0.72,
              color,
            );
            limbRig.part(
              joints,
              kneeTarget.x,
              kneeTarget.y,
              kneeTarget.z,
              radius,
              radius,
              radius,
              0,
              0,
              0,
              color,
            );
            if (appendage.kind === "grasping") {
              // Two short separated fingers make a fine chela, not a seventh foot.
              for (let finger = -1; finger <= 1; finger += 2) {
                limbRig.segment(
                  limbs,
                  footTarget.x,
                  footTarget.y,
                  footTarget.z,
                  footTarget.x + finger * 0.017,
                  footTarget.y + 0.016,
                  footTarget.z + 0.045,
                  0.009,
                  color,
                );
              }
            }
          }
          const wave =
            (pose.motion === "gesture" && side > 0 ? 0.5 + Math.sin(now * 3.6 + phase) * 0.23 : 0) +
            (!carrying && side > 0 ? weight(personality?.finderWave) * 1.4 : 0);
          const grip = !carrying
            ? side > 0
              ? personality?.rightGrip
              : personality?.leftGrip
            : undefined;
          const strength = weight(grip?.weight ?? 1);
          const baseX = side * (carrying ? 0.3 : 0.65 + wave * 0.04 - 0.42 * hide);
          const wristX = baseX + ((grip?.x ?? baseX) - baseX) * strength;
          const digging = pose.journey?.dig ?? 0;
          const baseY =
            (carrying ? 0.46 : side > 0 ? 0.56 + wave * 0.22 : 0.45) -
            digging * (0.16 + Math.sin(now * 10 + side) * 0.12);
          const baseZ =
            (carrying
              ? 0.53
              : 0.3 +
                (walking
                  ? Math.sin(gait + side) * (variant === 2 ? 0.035 : 0.018) * secondary
                  : 0)) -
            0.35 * hide +
            digging * (0.12 + Math.cos(now * 10 + side) * 0.12);
          const wristY = baseY + ((grip?.y ?? baseY) - baseY) * strength;
          const wristZ = baseZ + ((grip?.z ?? baseZ) - baseZ) * strength;
          if (gripPair) {
            rig.local.position.set(wristX, wristY, wristZ);
            rig.local.rotation.set(0, 0, 0);
            rig.local.scale.setScalar(1);
            rig.local.updateMatrix();
            (side < 0 ? gripPair.left : gripPair.right).multiplyMatrices(
              rig.root.matrix,
              rig.local.matrix,
            );
          }
          const elbowX = side * (carrying ? 0.49 : 0.53);
          const elbowY = 0.47 + wave * 0.08;
          rig.segment(limbs, side * 0.4, 0.53, 0.13, elbowX, elbowY, 0.245, 0.068, color);
          rig.segment(limbs, elbowX, elbowY, 0.245, wristX, wristY, wristZ, 0.061, color);
          rig.part(joints, side * 0.4, 0.53, 0.13, 0.07, 0.073, 0.07, 0, 0, 0, color);
          rig.part(joints, elbowX, elbowY, 0.245, 0.065, 0.066, 0.065, 0, 0, 0, color);
          rig.part(joints, wristX, wristY, wristZ, 0.063, 0.062, 0.061, 0, 0, 0, color);
          const clawScale = variant === 3 ? 0.48 : variant === 2 ? 1.06 : 1;
          const angle = carrying
            ? -side * 1.25
            : side > 0
              ? -0.7 - wave * 0.6
              : 2.76 + (walking ? Math.sin(gait - 0.4) * 0.025 * secondary : 0);
          rig.part(
            claws,
            wristX,
            wristY,
            wristZ + 0.022,
            clawScale,
            clawScale,
            clawScale,
            carrying ? 0.8 : 0,
            side < 0 ? Math.PI : 0,
            angle,
            color,
          );
        }
        if (variant > 1) {
          // Overlapping abdominal plates and a three-leaf tail fan share the joint stream.
          for (let plate = 0; plate < 5; plate++) {
            rig.part(
              joints,
              0,
              0.35 + (variant === 3 ? plate * 0.042 : -plate * 0.014) + tailLag * plate * 0.04,
              -0.31 - plate * 0.108,
              0.265 - plate * 0.028,
              0.1,
              0.106,
              0.1,
              0,
              0,
              color,
            );
          }
          for (let fin = -1; fin <= 1; fin++) {
            rig.part(
              joints,
              fin * 0.092,
              (variant === 3 ? 0.53 : 0.28) + tailLag * 0.2,
              -0.855,
              0.085,
              0.031,
              0.14,
              (variant === 3 ? -0.35 : 0) + tailLag,
              -fin * 0.35,
              0,
              color,
            );
          }
        }
      } // Species keep original face/shell/tail/prop streams; walking roles are explicit.
      // One and only one paper instance whether the handoff owns it on sand or in grips.
      if (carrying || handoff) {
        if (regular && variant === 0) documents.put(regular.documentMatrix);
        else rig.part(documents, 0, 0.48, 0.57, 1, 1, 1, -0.1);
      } else if (paper?.owner === "free") {
        // Exclusive ownership transfer in the EXISTING document batch: no second mesh.
        const free = paper.pose;
        rig.local.position.set(free.x, free.y, free.z);
        rig.local.rotation.set(free.pitch, 0, 0);
        rig.local.scale.setScalar(free.scale);
        rig.local.updateMatrix();
        documents.put(rig.local.matrix);
        // Detached scroll can be above a buried actor; include it in shared culling bounds.
        box.min.x = Math.min(box.min.x, free.x - 0.3);
        box.min.y = Math.min(box.min.y, free.y - 0.3);
        box.min.z = Math.min(box.min.z, free.z - 0.3);
        box.max.x = Math.max(box.max.x, free.x + 0.3);
        box.max.y = Math.max(box.max.y, free.y + 0.3);
        box.max.z = Math.max(box.max.z, free.z + 0.3);
      }
      if (motion) {
        motionStats.maxReach = Math.max(motionStats.maxReach, motion.maxReach);
        if (motion.overspeed) motionStats.overspeed++;
      }
      // A generous local bound includes the shrimp tail, feelers and every gesture.
      const radius = scale * 1.85;
      box.min.x = Math.min(box.min.x, pose.x - radius);
      box.min.y = Math.min(box.min.y, pose.y - radius);
      box.min.z = Math.min(box.min.z, pose.z - radius);
      box.max.x = Math.max(box.max.x, pose.x + radius);
      box.max.y = Math.max(box.max.y, pose.y + radius);
      box.max.z = Math.max(box.max.z, pose.z + radius);
    }
    if (box.isEmpty()) {
      box.min.set(0, 0, 0);
      box.max.set(0, 0, 0);
    }
    box.getBoundingSphere(bounds);
    for (const part of batches) part.finish();
    regular?.finish(bounds, box);
    locomotion.finish();
    motionStats.actors = locomotion.size;
    if (regular) group.userData.trianglesPerActor[0] = regular.trianglesPerActor;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    resources.dispose();
    group.removeFromParent();
    group.clear();
    locomotion.clear();
    personalityGrips.clear();
  }
  return { group, update, dispose, personalityGrips };
}

export interface MasterModel {
  group: Group;
  broom: Group;
  pennant: Mesh;
  update(
    time: number,
    mode: "rest" | "ready" | "walk" | "sweep",
    blend?: number,
    observedHandoff?: number,
    activity?: MasterActivity,
    personality?: Readonly<MasterPersonality>,
  ): void;
  dispose(): void;
}

/** Pear-shell master, cap permanently authored into the rig; root remains caller-owned. */
export function createMaster(): MasterModel {
  const resources = new ModelResources();
  try {
    return buildMaster(resources);
  } catch (error) {
    resources.dispose();
    throw error;
  }
}

function buildMaster(resources: ModelResources): MasterModel {
  const group = new Group();
  group.name = "bay-original-master";
  const body = new Group();
  body.name = "master-breathing-torso";
  group.add(body);
  const { lit, ink } = characterMaterials(resources);
  const orange = lit(0xef7b4f, true);
  const cream = lit(0xe4caa2);
  const navy = lit(0x1f2d3e);
  const ivory = lit(0xf0dfc4);
  const gold = lit(0xdca54a);
  const white = lit(0xfffaed);
  const black = ink(0x101923);
  const glint = ink(0xfff9e9);
  function mesh(
    parent: Group,
    name: string,
    geometry: BufferGeometry,
    surface: CharacterMaterial,
  ): Mesh {
    const result = new Mesh(resources.own(geometry), surface);
    result.name = name;
    result.castShadow = true;
    result.receiveShadow = true;
    parent.add(result);
    return result;
  }
  mesh(
    body,
    "master-spotted-pear-carapace",
    mergeParts([
      carapaceGeometry(true),
      tint(smileGeometry(true).translate(0, -0.025, -0.006), "#ffe3c5"),
      ellipsoid(-0.227, 1.469, 0.542, 0.184, 0.192, 0.17, 10),
      ellipsoid(0.227, 1.469, 0.542, 0.184, 0.192, 0.17, 10),
      ellipsoid(-0.227, 1.385, 0.425, 0.11, 0.15, 0.14, 8),
      ellipsoid(0.227, 1.385, 0.425, 0.11, 0.15, 0.14, 8),
    ]),
    orange,
  );
  mesh(body, "master-cream-belly", bellyGeometry(true), cream);
  mesh(body, "master-abdomen-seams", bellySeamsGeometry(true), lit(0xa9865f));
  mesh(body, "master-familiar-smile", smileGeometry(true), ink(0x172a3e));
  const eyes = new Group();
  eyes.name = "master-blinking-eyes";
  // The approved master has open, readable eyes in front of the cap brim.
  eyes.position.set(0, 1.481, 0.14);
  body.add(eyes);
  mesh(
    eyes,
    "master-eye-whites",
    mergeParts([-1, 1].map((side) => ellipsoid(side * 0.227, 0, 0.474, 0.156, 0.168, 0.128, 12))),
    white,
  );
  mesh(
    eyes,
    "master-black-pupils",
    mergeParts(
      [-1, 1].map((side) => ellipsoid(side * 0.227 + 0.009, 0.004, 0.586, 0.075, 0.095, 0.033, 10)),
    ),
    black,
  );
  mesh(
    eyes,
    "master-eye-catchlights",
    mergeParts(
      [-1, 1].flatMap((side) => [
        ellipsoid(side * 0.227 - 0.014, 0.038, 0.613, 0.026, 0.029, 0.009, 4, 2),
        ellipsoid(side * 0.227 + 0.032, -0.025, 0.618, 0.009, 0.011, 0.005, 4, 2),
      ]),
    ),
    glint,
  );
  mesh(
    body,
    "master-friendly-brows",
    mergeParts(
      [-1, 1].map((side) => {
        const x = side * 0.227;
        return taperedTube(
          [
            [x - 0.1, 1.7, 0.66],
            [x - 0.045, 1.745, 0.67],
            [x + 0.045, 1.745, 0.67],
            [x + 0.1, 1.7, 0.66],
          ],
          [0.021, 0.032, 0.021],
          4,
          4,
        );
      }),
    ),
    black,
  );
  const cap = new Group();
  cap.name = "master-permanent-cream-cap";
  cap.position.set(0, 1.77, -0.05);
  cap.rotation.z = 0.08;
  body.add(cap);
  mesh(
    cap,
    "cap-cream-crown",
    mergeParts([
      ellipsoid(0, 0.075, -0.025, 0.619, 0.263, 0.411, 16),
      ellipsoid(0, -0.01, 0, 0.65, 0.076, 0.431, 16),
    ]),
    ivory,
  );
  mesh(
    cap,
    "cap-navy-band-and-visor",
    mergeParts([
      ellipsoid(0, -0.092, 0.005, 0.551, 0.086, 0.346, 14),
      ellipsoid(0, -0.135, 0.304, 0.494, 0.044, 0.246, 14),
    ]),
    navy,
  );
  mesh(cap, "cap-gold-button", ellipsoid(0, -0.025, 0.429, 0.077, 0.08, 0.032, 8), gold);
  mesh(
    cap,
    "cap-crown-seam",
    taperedTube(
      [
        [-0.505, 0.12, 0.152],
        [-0.35, 0.246, 0.115],
        [0, 0.324, 0.033],
        [0.35, 0.246, 0.115],
        [0.505, 0.12, 0.152],
      ],
      [0.008, 0.009, 0.008],
      10,
      4,
    ),
    cream,
  );

  const bounds = new Sphere(new Vector3(0, 1, 0), 2.7);
  const box = new Box3(new Vector3(-2, -0.2, -1.3), new Vector3(2, 2.3, 1.5));
  const limbs = new PartBatch(
    group,
    resources,
    "master-jointed-limbs",
    resources.own(limbGeometry(true)),
    orange,
    16,
    bounds,
    box,
  );
  const joints = new PartBatch(
    group,
    resources,
    "master-leg-and-claw-joints",
    resources.own(jointGeometry(true)),
    orange,
    12,
    bounds,
    box,
  );
  const claws = new PartBatch(
    group,
    resources,
    "master-sculpted-pincers",
    resources.own(clawGeometry(true)),
    orange,
    2,
    bounds,
    box,
  );
  const rig = new Articulator();
  const broom = createBroom();
  // The prop factory retains its own resources; release it once on success OR
  // a later construction failure, without recursively owning caller additions.
  resources.own({ dispose: () => disposeProp(broom) });
  group.add(broom);
  const pennantMaterial = lit(0xffffff, true);
  pennantMaterial.side = DoubleSide;
  const pennant = mesh(
    broom,
    "observed-handoff-ready-pennant",
    observedPennantGeometry(),
    pennantMaterial,
  );
  pennant.position.set(0.065, 1.6, 0.04);
  pennant.visible = false;
  group.userData.observedPennantTriangles = triangleCount(pennant.geometry);
  let disposed = false;

  function update(
    time: number,
    mode: "rest" | "ready" | "walk" | "sweep",
    blend = 1,
    observedHandoff = 0,
    activity?: MasterActivity,
  ): void {
    if (disposed) return;
    const now = Number.isFinite(time) ? time % 10000 : 0;
    const amount = Number.isFinite(blend) ? Math.min(1, Math.max(0, blend)) : 1;
    const acknowledgment = Number.isFinite(observedHandoff)
      ? Math.min(1, Math.max(0, observedHandoff))
      : 0;
    pennant.visible = acknowledgment > 0.001;
    pennant.scale.setScalar(acknowledgment);
    const weight = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);
    // Optional caller-owned blend allows a walking broom escort without a new rig.
    const walking = activity ? weight(activity.walking) : mode === "walk" ? amount : 0;
    const sweeping = activity ? weight(activity.sweeping) : mode === "sweep" ? amount : 0;
    const resting = activity
      ? weight(activity.resting)
      : mode === "rest"
        ? 1
        : mode === "ready"
          ? 1 - amount
          : 0;
    const breath = Math.sin(now * 1.6) * 0.012;
    const bob = breath + Math.abs(Math.sin(now * 6.2)) * walking * 0.034;
    // At matched master/chair scales and ground roots, belly rests near the .75 seat.
    const seatLift = resting * 0.54;
    body.position.set(0, bob + seatLift, resting * 0.12);
    body.rotation.z = Math.sin(now * 3) * sweeping * 0.035;
    body.rotation.x = sweeping * 0.045 - resting * 0.12;
    eyes.scale.y = blinkAt(now, 2.2);
    rig.root.position.set(0, bob + seatLift, resting * 0.12);
    rig.root.rotation.set(0, 0, 0);
    rig.root.scale.set(1, 1, 1);
    rig.root.updateMatrix();
    limbs.begin();
    joints.begin();
    claws.begin();
    for (let side = -1; side <= 1; side += 2) {
      for (let leg = 0; leg < 3; leg++) {
        const step = Math.sin(now * 6.2 + leg * 2.1 + (side < 0 ? Math.PI : 0)) * walking;
        const hipZ = (leg - 1) * 0.285 - 0.09;
        const kneeX = side * (0.99 + (leg === 1 ? 0.03 : 0) - resting * 0.16);
        const kneeY = 0.47 + Math.max(0, step) * 0.07 - resting * 0.08;
        const kneeZ = hipZ * 1.25 + step * 0.1 + resting * 0.18;
        rig.segment(limbs, side * 0.65, 0.69, hipZ, kneeX, kneeY, kneeZ, 0.101);
        rig.segment(
          limbs,
          kneeX,
          kneeY,
          kneeZ,
          side * (1.23 - resting * 0.22),
          0.047 + Math.max(0, step) * 0.14 - resting * 0.25,
          hipZ * 1.66 + step * 0.15 + resting * 0.36,
          0.068,
        );
        rig.part(joints, kneeX, kneeY, kneeZ, 0.093, 0.101, 0.097);
      }
      const sweep = side > 0 ? Math.sin(now * 3.0) * sweeping : 0;
      const wristX = side > 0 ? 1.02 + sweep * 0.26 : -1.01;
      const wristY =
        side > 0 ? 0.7 + sweeping * 0.15 + acknowledgment * 0.14 : 0.61 + resting * 0.12;
      const wristZ = side > 0 ? 0.47 + sweeping * 0.2 : 0.47;
      const elbowX = side * 0.89;
      rig.segment(limbs, side * 0.64, 0.88, 0.25, elbowX, 0.69, 0.32, 0.119);
      rig.segment(limbs, elbowX, 0.69, 0.32, wristX, wristY, wristZ, 0.1);
      rig.part(joints, side * 0.64, 0.88, 0.25, 0.12, 0.125, 0.12);
      rig.part(joints, elbowX, 0.69, 0.32, 0.106, 0.11, 0.1);
      rig.part(joints, wristX, wristY, wristZ, 0.096, 0.101, 0.098);
      rig.part(
        claws,
        wristX,
        wristY,
        wristZ + 0.02,
        1.57,
        1.57,
        1.57,
        0.04,
        side < 0 ? Math.PI : 0,
        side > 0 ? -2.65 + sweeping * 1.85 + sweep * 0.15 : 2.76,
      );
      if (side > 0) {
        const angle =
          -0.26 + resting * 0.46 + sweeping * 0.54 + sweep * 0.38 + acknowledgment * 0.28;
        // Preserve the grip point while sweeping the actual broom volume around it.
        const pitch = sweeping * -0.19;
        const brushY =
          0.025 +
          Math.abs(Math.sin(angle)) * 0.24 +
          Math.abs(Math.sin(pitch)) * 0.08 +
          walking * 0.1;
        const grip = (wristY + seatLift - brushY) / (Math.cos(angle) * Math.cos(pitch));
        broom.rotation.set(pitch, 0, angle);
        broom.position.set(
          wristX + Math.sin(angle) * grip,
          brushY + bob,
          wristZ + resting * 0.12 + 0.045 - Math.sin(pitch) * Math.cos(angle) * grip,
        );
      }
    }
    limbs.finish();
    joints.finish();
    claws.finish();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    pennant.removeFromParent(); // The scene may temporarily anchor the one pennant over a held worker.
    resources.dispose();
    group.removeFromParent();
    group.clear();
  }
  update(0, "rest");
  group.userData.restSeatHeight = 0.75;
  let constructionTriangles = 0;
  group.traverse((object) => {
    if (object instanceof Mesh) {
      constructionTriangles +=
        triangleCount(object.geometry) * (object instanceof InstancedMesh ? object.count : 1);
    }
  });
  group.userData.constructionTriangles = constructionTriangles;
  return { group, broom, pennant, update, dispose };
}
