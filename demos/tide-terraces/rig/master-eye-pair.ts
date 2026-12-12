import {
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Material,
  Matrix3,
  Matrix4,
  Mesh,
  MeshDepthMaterial,
  MeshDistanceMaterial,
  MeshStandardMaterial,
  Object3D,
  RGBADepthPacking,
} from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { createDisposalScope } from "./lifecycle.ts";

const EYES = ["mastereyenegxblink", "mastereyeposxblink"] as const;
const canonical = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
type EyeMesh = Mesh<BufferGeometry, MeshStandardMaterial>;

/** Compare full serialized render state, NOT just the compiler's PBR family key.
 * Names/UUIDs are provenance, not appearance. Baked color/PBR attributes are retained.
 */
function renderState(material: MeshStandardMaterial): string {
  const json: Record<string, unknown> = { ...material.toJSON() };
  delete json.uuid;
  delete json.name;
  delete json.metadata;
  return JSON.stringify(json);
}
function assertMaterial(a: MeshStandardMaterial, b: MeshStandardMaterial): void {
  for (const material of [a, b]) {
    if (
      material.transparent ||
      material.opacity !== 1 ||
      material.alphaTest !== 0 ||
      material.flatShading ||
      material.clippingPlanes?.length ||
      material.wireframe ||
      !material.visible ||
      Object.values(material).some((v) => v && typeof v === "object" && "isTexture" in v)
    )
      throw new Error("Master eye pair requires opaque, smooth, texture-free source state");
  }
  if (
    renderState(a) !== renderState(b) ||
    a.customProgramCacheKey() !== b.customProgramCacheKey() ||
    a.onBeforeCompile.toString() !== b.onBeforeCompile.toString() ||
    a.onBeforeRender !== b.onBeforeRender
  )
    throw new Error("Master eye pair has incompatible material state");
}

/** Exactly two original eye transforms, not a common midpoint or shared gaze pivot.
 * Source coordinates stay in each ORIGINAL blink pivot's local space.
 */
function patch(
  material: Material,
  matrices: Matrix4[],
  normals: Matrix3[],
  lit: boolean,
): () => void {
  const compile = material.onBeforeCompile;
  const cacheKey = material.customProgramCacheKey;
  const originalKey = cacheKey.call(material);
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    for (const anchor of [
      "#include <common>",
      "#include <begin_vertex>",
      ...(lit ? ["#include <beginnormal_vertex>"] : []),
    ]) {
      if (!shader.vertexShader.includes(anchor))
        throw new Error("Master eye pair shader anchor changed");
    }
    shader.uniforms.bayEyeMatrices = { value: matrices };
    shader.uniforms.bayEyeNormals = { value: normals };
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nattribute float bayEye;\nuniform mat4 bayEyeMatrices[2];\nuniform mat3 bayEyeNormals[2];",
      )
      .replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\ntransformed = (((bayEye < 0.5) ? bayEyeMatrices[0] : bayEyeMatrices[1]) * vec4(transformed, 1.0)).xyz;",
      );
    if (lit)
      shader.vertexShader = shader.vertexShader.replace(
        "#include <beginnormal_vertex>",
        "#include <beginnormal_vertex>\nobjectNormal = ((bayEye < 0.5) ? bayEyeNormals[0] : bayEyeNormals[1]) * objectNormal;",
      );
  };
  material.customProgramCacheKey = () =>
    originalKey + "|bay-independent-eye-pair-r186-v1-" + (lit ? "lit" : "depth");
  material.needsUpdate = true;
  return () => {
    material.onBeforeCompile = compile;
    material.customProgramCacheKey = cacheKey;
    material.needsUpdate = true;
  };
}

/** Compiler-only, owned by the same RigidAsset. No samples/named nodes are removed.
 * With neither eye present (props) there is nothing to batch. Partial/multiple eyes
 * fail closed; this path never papers over incompatible state or a missing part.
 * Original mesh resources remain compiler-owned and are disposed exactly once there.
 */
export function createMasterEyePair(root: Group, compiled: readonly EyeMesh[]) {
  const found = EYES.map((name) =>
    compiled.filter((mesh) => canonical(mesh.parent?.name ?? "") === name),
  );
  if (found.every((list) => list.length === 0)) return null;
  if (found.some((list) => list.length !== 1))
    throw new Error("Master eye pair requires exactly one batch per eye");
  const eyes = [found[0]![0]!, found[1]![0]!] as const;
  const pivots = eyes.map((eye) => eye.parent!);
  assertMaterial(eyes[0].material, eyes[1].material);
  const identity = new Matrix4();
  for (const eye of eyes) {
    eye.updateMatrix();
    if (
      !eye.matrix.equals(identity) ||
      !eye.visible ||
      eye.geometry.index ||
      eye.geometry.groups.length ||
      Object.keys(eye.geometry.morphAttributes).length ||
      eye.geometry.drawRange.start !== 0 ||
      eye.geometry.drawRange.count !== Infinity ||
      eye.customDepthMaterial ||
      eye.customDistanceMaterial ||
      eye.onBeforeRender !== Object3D.prototype.onBeforeRender ||
      eye.onBeforeShadow !== Object3D.prototype.onBeforeShadow ||
      eye.material.vertexColors !== true ||
      Object.keys(eye.geometry.attributes).sort().join(",") !== "bayPbr,color,normal,position"
    )
      throw new Error("Master eye pair source mesh contract changed");
    if (
      eye.layers.mask !== eyes[0].layers.mask ||
      eye.renderOrder !== eyes[0].renderOrder ||
      eye.castShadow !== eyes[0].castShadow ||
      eye.receiveShadow !== eyes[0].receiveShadow
    )
      throw new Error("Master eye pair has incompatible render routing");
  }
  const scope = createDisposalScope();
  const temporary = createDisposalScope();
  let disposed = false;
  try {
    const parts = eyes.map((eye, index) => {
      const geometry = eye.geometry.clone();
      temporary.defer(() => geometry.dispose());
      const count = geometry.getAttribute("position").count;
      for (const [name, size] of [
        ["position", 3],
        ["normal", 3],
        ["color", 3],
        ["bayPbr", 2],
      ] as const) {
        const attr = geometry.getAttribute(name);
        if (attr.count !== count || attr.itemSize !== size || attr.normalized)
          throw new Error("Master eye pair source attribute contract changed");
      }
      if (count === 0 || count % 3) throw new Error("Master eye pair requires complete triangles");
      geometry.setAttribute(
        "bayEye",
        new Float32BufferAttribute(new Float32Array(count).fill(index), 1),
      );
      return geometry;
    });
    const geometry = mergeGeometries(parts, false);
    if (!geometry) throw new Error("Master eye pair attribute merge failed");
    scope.defer(() => geometry.dispose());
    const matrices = [new Matrix4(), new Matrix4()];
    const normals = [new Matrix3(), new Matrix3()];
    const inverse = new Matrix4();
    const material = eyes[0].material; // Never clone away the existing PBR shader callback.
    scope.defer(patch(material, matrices, normals, true));
    const depth = new MeshDepthMaterial({ depthPacking: RGBADepthPacking, side: material.side });
    scope.defer(() => depth.dispose());
    patch(depth, matrices, normals, false);
    const distance = new MeshDistanceMaterial({ side: material.side });
    scope.defer(() => distance.dispose());
    patch(distance, matrices, normals, false);
    const mesh = new Mesh(geometry, material);
    mesh.name = "bay-master-independent-eye-pair";
    mesh.layers.mask = eyes[0].layers.mask;
    mesh.renderOrder = eyes[0].renderOrder;
    mesh.castShadow = eyes[0].castShadow;
    mesh.receiveShadow = eyes[0].receiveShadow;
    mesh.customDepthMaterial = depth;
    mesh.customDistanceMaterial = distance;
    // Raw geometry is in two pivot frames; generic CPU bounds would be wrong.
    // The fixed-camera master eyes are always active. Do not cull a live eye away.
    mesh.frustumCulled = false;
    mesh.userData.independentEyePair = {
      drawsSaved: 1,
      vertices: geometry.getAttribute("position").count,
      uniformFloats: 50,
      selectorBytes: geometry.getAttribute("bayEye").array.byteLength,
    };
    const sync = () => {
      if (disposed) return;
      root.updateWorldMatrix(true, false);
      const determinant = root.matrixWorld.determinant();
      if (!Number.isFinite(determinant) || determinant <= 1e-12)
        throw new Error("Master eye pair requires positive nonsingular placement");
      inverse.copy(root.matrixWorld).invert();
      for (let i = 0; i < 2; i++) {
        const pivot = pivots[i]!;
        let ancestor: Object3D | null = pivot;
        while (ancestor && ancestor !== root) {
          if (!ancestor.visible) throw new Error("Master eye pair source branch became hidden");
          ancestor = ancestor.parent;
        }
        if (ancestor !== root) throw new Error("Master eye pair source pivot was detached");
        pivot.updateWorldMatrix(true, false);
        matrices[i]!.multiplyMatrices(inverse, pivot.matrixWorld);
        const d = matrices[i]!.determinant();
        if (!Number.isFinite(d) || d <= 1e-12 || !matrices[i]!.elements.every(Number.isFinite))
          throw new Error("Master eye pair requires positive nonsingular eye transform");
        normals[i]!.getNormalMatrix(matrices[i]!);
      }
    };
    // Explicit asset sync serves paused/first-frame proofs; both renderer passes
    // also refresh their own palette before submission, including shadow-only use.
    mesh.onBeforeRender = sync;
    mesh.onBeforeShadow = sync;
    sync(); // Validate before replacing any render node.
    eyes[0].removeFromParent();
    eyes[1].removeFromParent();
    root.add(mesh);
    scope.defer(() => mesh.removeFromParent());
    return {
      mesh,
      sync,
      dispose() {
        if (disposed) return;
        disposed = true;
        mesh.onBeforeRender = mesh.onBeforeShadow = () => {};
        scope.dispose();
      },
    };
  } catch (error) {
    scope.dispose();
    throw error;
  } finally {
    temporary.dispose();
  }
}
