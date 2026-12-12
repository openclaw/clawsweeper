import {
  Box3,
  DataTexture,
  DynamicDrawUsage,
  FloatType,
  Group,
  InstancedMesh,
  Material,
  Matrix3,
  Matrix4,
  MeshDepthMaterial,
  MeshDistanceMaterial,
  NearestFilter,
  NoColorSpace,
  RGBAFormat,
  RGBADepthPacking,
  Sphere,
  Vector3,
} from "three";
import { createCrowd, type CrowdModel, type RegularWorkerStream } from "./creatures.ts";
import { createDisposalScope } from "./lifecycle.ts";
import { assertWorkerLodPair, type WorkerAsset } from "./authored-worker-asset.ts";
import { createWorkerPose, WORKER_FIT } from "./authored-worker-pose.ts";
import type { ActorPose } from "./types.ts";
import type { WorkerMotionFrame } from "./worker-locomotion.ts";
import type { SandFootfallSink } from "./footprints.ts";

const DECLARATIONS = `
attribute float bayPart;
uniform highp sampler2D bayPalette;
vec4 bayTexel(int column) {
  return texelFetch(bayPalette, ivec2(int(bayPart + 0.5) * 7 + column, gl_InstanceID), 0);
}
mat4 bayBoneMatrix() { return mat4(bayTexel(0),bayTexel(1),bayTexel(2),bayTexel(3)); }
mat3 bayBoneNormal() { return mat3(bayTexel(4).xyz,bayTexel(5).xyz,bayTexel(6).xyz); }
`;
/** Three r186/WebGL2 shader patch. Main, directional depth and point depth share deformation. */
function paletteMaterial(material: Material, palette: DataTexture, pbr: boolean): void {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.bayPalette = { value: palette };
    for (const anchor of ["#include <common>", "#include <begin_vertex>"])
      if (!shader.vertexShader.includes(anchor))
        throw new Error("Worker vertex shader anchor changed");
    if (pbr && !shader.vertexShader.includes("#include <beginnormal_vertex>"))
      throw new Error("Worker normal shader anchor changed");
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\n" +
          DECLARATIONS +
          (pbr ? "\nattribute vec2 bayPbr; varying vec2 vBayPbr;" : ""),
      )
      .replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\ntransformed = (bayBoneMatrix() * vec4(transformed, 1.0)).xyz;" +
          (pbr ? "\nvBayPbr = bayPbr;" : ""),
      );
    // Blink is nonuniform scaling. A 3x3 extracted from the position matrix is WRONG.
    // These three texels are the CPU inverse-transpose of the final bone transform.
    shader.vertexShader = shader.vertexShader.replace(
      "#include <beginnormal_vertex>",
      "#include <beginnormal_vertex>\nobjectNormal = bayBoneNormal() * objectNormal;",
    );
    if (pbr) {
      for (const anchor of [
        "#include <common>",
        "#include <roughnessmap_fragment>",
        "#include <metalnessmap_fragment>",
      ])
        if (!shader.fragmentShader.includes(anchor))
          throw new Error("Worker PBR shader anchor changed");
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", "#include <common>\nvarying vec2 vBayPbr;")
        .replace(
          "#include <roughnessmap_fragment>",
          "#include <roughnessmap_fragment>\nroughnessFactor = vBayPbr.x;",
        )
        .replace(
          "#include <metalnessmap_fragment>",
          "#include <metalnessmap_fragment>\nmetalnessFactor = vBayPbr.y;",
        );
    }
  };
  material.customProgramCacheKey = () =>
    "bay-worker-rigid-palette-r186-v1-" + (pbr ? "pbr" : "depth");
  material.needsUpdate = true;
}

export interface AuthoredCrowd extends CrowdModel {
  /** Swaps only geometry/material; not an actor, director, clock or route reset. */
  setMobile(mobile: boolean): void;
}
/** Takes exclusive high/low ownership even when a later constructor step throws. */
function workerStream(
  capacity: number,
  high: WorkerAsset,
  low: WorkerAsset,
): RegularWorkerStream & { setMobile(value: boolean): void } {
  const scope = createDisposalScope();
  scope.defer(() => high.dispose());
  scope.defer(() => low.dispose());
  try {
    assertWorkerLodPair(high, low);
    const limit = Number.isFinite(capacity) ? Math.max(0, Math.min(256, Math.floor(capacity))) : 0;
    const rows = limit + 1,
      width = high.bones.length * 7;
    const data = new Float32Array(width * rows * 4);
    const palette = new DataTexture(data, width, rows, RGBAFormat, FloatType);
    scope.defer(() => palette.dispose());
    palette.name = "bay-worker-rigid-bone-palette";
    palette.colorSpace = NoColorSpace;
    palette.minFilter = palette.magFilter = NearestFilter;
    palette.generateMipmaps = false;
    palette.flipY = false;
    palette.needsUpdate = true;
    paletteMaterial(high.material, palette, true);
    paletteMaterial(low.material, palette, true);
    const mesh = new InstancedMesh(low.geometry, low.material, rows);
    scope.defer(() => mesh.dispose());
    const depth = new MeshDepthMaterial({
      depthPacking: RGBADepthPacking,
      side: high.material.side,
    });
    scope.defer(() => depth.dispose());
    const distance = new MeshDistanceMaterial({ side: high.material.side });
    scope.defer(() => distance.dispose());
    paletteMaterial(depth, palette, false);
    paletteMaterial(distance, palette, false);
    mesh.customDepthMaterial = depth;
    mesh.customDistanceMaterial = distance;
    mesh.name = "worker-authored-rigid-palette";
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    mesh.count = 0;
    mesh.visible = false;
    mesh.castShadow = mesh.receiveShadow = true;
    const group = new Group();
    group.name = "bay-authored-regular-worker-stream";
    group.add(mesh);
    scope.defer(() => {
      group.removeFromParent();
      group.clear();
    });
    const pose = createWorkerPose(high),
      matrix = new Matrix4(),
      fit = new Vector3(WORKER_FIT, WORKER_FIT, WORKER_FIT),
      normal = new Matrix3();
    const bounds = new Sphere(),
      box = new Box3();
    mesh.boundingSphere = bounds;
    mesh.boundingBox = box;
    const range = { start: 0, count: 0 };
    let used = 0,
      slots = 0,
      mobile = true,
      disposed = false,
      selected = low;
    const stats = {
      lod: "low",
      instances: 0,
      trianglesPerActor: low.triangles,
      bones: high.bones.length,
      paletteBytes: data.byteLength,
      paletteWidth: width,
      paletteHeight: rows,
      armError: 0,
      gripError: 0,
      legError: 0,
      footPenetration: 0,
      stanceError: 0,
    };
    group.userData.authoredWorkers = stats;
    // Public numeric renderer diagnostics only; no actor keys or statuses enter this layer.
    function chooseLod() {
      // Do not assume 1/4 crab distribution: choreography makes roughly 9/13 regular.
      // Sparse desktop scenes may use V3; crowded desktop and ALL mobile use authored LOD.
      // This is a conservative local policy, NOT proof of the whole-scene triangle gates.
      selected = !mobile && used <= 10 && slots <= 24 ? high : low;
      mesh.geometry = selected.geometry;
      mesh.material = selected.material;
      stats.lod = selected === high ? "high" : "low";
      stats.trianglesPerActor = selected.triangles;
    }
    return {
      group,
      documentMatrix: pose.documentMatrix,
      gripMatrices: pose.gripMatrices,
      get trianglesPerActor() {
        return selected.triangles;
      },
      setMobile(value) {
        if (disposed) return;
        mobile = value;
        chooseLod();
      },
      begin(inputSlots) {
        used = 0;
        slots = inputSlots;
        stats.armError =
          stats.gripError =
          stats.legError =
          stats.footPenetration =
          stats.stanceError =
            0;
      },
      put(
        actor: Readonly<ActorPose>,
        time: number,
        root: Matrix4,
        motion?: WorkerMotionFrame,
        footfalls?: SandFootfallSink,
      ) {
        if (disposed) return;
        if (used >= rows) throw new Error("Authored worker stream overflow");
        pose.update(actor, time, root, motion, footfalls);
        matrix.copy(root).scale(fit);
        mesh.setMatrixAt(used, matrix);
        for (let bone = 0; bone < high.bones.length; bone++) {
          const transform = high.bones[bone]!.node.matrixWorld,
            at = (used * width + bone * 7) * 4;
          transform.toArray(data, at);
          normal.getNormalMatrix(transform);
          const n = normal.elements;
          for (let column = 0; column < 3; column++) {
            const i = at + 16 + column * 4;
            data[i] = n[column * 3]!;
            data[i + 1] = n[column * 3 + 1]!;
            data[i + 2] = n[column * 3 + 2]!;
            data[i + 3] = 0;
          }
        }
        for (const key of [
          "armError",
          "gripError",
          "legError",
          "footPenetration",
          "stanceError",
        ] as const)
          stats[key] = Math.max(stats[key], pose.diagnostics[key]);
        used++;
      },
      finish(sphere, sourceBox) {
        if (disposed) return;
        chooseLod();
        mesh.count = used;
        mesh.visible = used > 0;
        stats.instances = used;
        bounds.copy(sphere);
        box.copy(sourceBox);
        mesh.instanceMatrix.clearUpdateRanges();
        range.count = used * 16;
        if (used) {
          mesh.instanceMatrix.updateRanges.push(range);
          mesh.instanceMatrix.needsUpdate = true;
          palette.needsUpdate = true;
        }
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        scope.dispose();
      },
    };
  } catch (error) {
    scope.dispose();
    throw error;
  }
}
export function createAuthoredCrowd(
  capacity: number,
  high: WorkerAsset,
  low: WorkerAsset,
  footfalls?: SandFootfallSink,
): AuthoredCrowd {
  const stream = workerStream(capacity, high, low); // owns on both success and failure
  // createCrowd's optional extension takes ownership before allocating legacy resources.
  const crowd = createCrowd(capacity, stream, footfalls);
  return {
    ...crowd,
    setMobile(value) {
      stream.setMobile(value);
      crowd.group.userData.trianglesPerActor[0] = stream.trianglesPerActor;
    },
  };
}
/** No module cache or background retries; a partial/rejected pair releases the first asset. */
export async function loadWorkerAssets(
  load: (lod: "high" | "low", signal: AbortSignal) => Promise<WorkerAsset>,
  signal: AbortSignal,
  capacity = 160,
  footfalls?: SandFootfallSink,
): Promise<AuthoredCrowd> {
  let high: WorkerAsset | undefined, low: WorkerAsset | undefined;
  try {
    signal.throwIfAborted();
    high = await load("high", signal);
    signal.throwIfAborted();
    low = await load("low", signal);
    signal.throwIfAborted();
    const a = high,
      b = low;
    high = low = undefined;
    return createAuthoredCrowd(capacity, a, b, footfalls);
  } finally {
    high?.dispose();
    low?.dispose();
  }
}
