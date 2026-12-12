import {
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  Object3D,
  Vector3,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { createDisposalScope } from "./lifecycle.ts";
import { createMasterEyePair } from "./master-eye-pair.ts";

export const assetName = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, "");
export interface RigidAsset {
  root: Group;
  find(name: string): Object3D;
  /** Original vertices, expressed in the requested retained node's neutral space. */
  samples(prefix: string, relativeTo: Object3D): Vector3[];
  triangles: number;
  calls: number;
  /** Update optional shader-owned render transforms without changing retained rig nodes. */
  syncRender?(): void;
  dispose(): void;
}

/** Validate BEFORE GLTFLoader: these authored files have one embedded BIN, no images/decoders. */
export function inspectRigidGlb(bytes: ArrayBuffer): void {
  if (bytes.byteLength < 28 || bytes.byteLength > 2_000_000) throw new Error("Bay GLB size");
  const d = new DataView(bytes);
  if (
    d.getUint32(0, true) !== 0x46546c67 ||
    d.getUint32(4, true) !== 2 ||
    d.getUint32(8, true) !== bytes.byteLength ||
    d.getUint32(16, true) !== 0x4e4f534a
  )
    throw new Error("Bay GLB header");
  const size = d.getUint32(12, true);
  if (20 + size > bytes.byteLength) throw new Error("Bay GLB JSON range");
  const j = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, size)));
  if (
    j.asset?.version !== "2.0" ||
    j.buffers?.length !== 1 ||
    j.buffers[0].uri ||
    j.images?.length ||
    j.textures?.length ||
    j.skins?.length ||
    j.animations?.length ||
    j.extensionsRequired?.length ||
    (j.extensionsUsed ?? []).some((e: string) => e !== "KHR_materials_specular") ||
    (j.meshes ?? []).some((m: { primitives: Array<{ mode?: number; targets?: unknown }> }) =>
      m.primitives.some((p) => (p.mode !== undefined && p.mode !== 4) || p.targets),
    )
  )
    throw new Error("Bay requires self-contained rigid, texture-free GLB");
}

/** Per-vertex base color/roughness/metalness preserve authored PBR families in one rigid draw.
 * The pinned Three shader hooks fail closed, rather than silently flattening glossy eyes.
 * Specular extension, side and other pipeline state remain material-level grouping keys.
 */
function batchedMaterial(source: MeshStandardMaterial): MeshStandardMaterial {
  const material = source.clone();
  material.color.setRGB(1, 1, 1);
  material.vertexColors = true;
  material.roughness = material.metalness = 1;
  material.forceSinglePass = true;
  material.onBeforeCompile = (shader) => {
    for (const anchor of ["#include <common>", "#include <begin_vertex>"])
      if (!shader.vertexShader.includes(anchor)) throw new Error("Bay rigid vertex shader changed");
    for (const anchor of [
      "#include <common>",
      "#include <roughnessmap_fragment>",
      "#include <metalnessmap_fragment>",
    ])
      if (!shader.fragmentShader.includes(anchor)) throw new Error("Bay rigid PBR shader changed");
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nattribute vec2 bayPbr; varying vec2 vBayPbr;",
      )
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvBayPbr = bayPbr;");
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
  };
  material.customProgramCacheKey = () => "bay-rigid-pbr-v1-three-186";
  return material;
}
function materialKey(m: MeshStandardMaterial): string {
  if (
    m.transparent ||
    m.opacity !== 1 ||
    m.alphaTest ||
    m.emissive.getHex() !== 0 ||
    Object.values(m).some((v) => v && typeof v === "object" && "isTexture" in v)
  )
    throw new Error("Unsupported Bay authored surface");
  const p = m instanceof MeshPhysicalMaterial ? m : null;
  if (p && (p.clearcoat || p.transmission || p.sheen || p.iridescence || p.anisotropy))
    throw new Error("Unsupported Bay physical surface");
  return JSON.stringify([
    m.type,
    m.side,
    m.flatShading,
    p?.ior,
    p?.specularIntensity,
    p?.specularColor.toArray(),
  ]);
}
/** Animated pivots are retained. Cap and eye-aim transforms are static in this slice:
 * their pieces bake through their original transforms into the nearest animated body pivot.
 * Their named nodes/sockets remain available, but must not be animated without rebatching.
 */
function movingPivot(o: Object3D): boolean {
  const n = assetName(o.name);
  return (
    n === "masterbodypivot" ||
    n === "propchairroot" ||
    n === "propbroomroot" ||
    (/^master(leg|arm)/.test(n) && /(hip|knee|shoulder|elbow|wrist|hinge)$/.test(n)) ||
    /^mastereye.*blink$/.test(n)
  );
}

/** Takes exclusive ownership of loader output; never traverses future caller additions. */
export function compileRigidAsset(
  source: Group,
  options: { pairMasterEyes?: boolean } = {},
): RigidAsset {
  const raw = new Set<{ dispose(): void }>();
  source.traverse((o) => {
    if (o instanceof Mesh) {
      raw.add(o.geometry);
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) raw.add(m);
    }
  });
  const scope = createDisposalScope(),
    temporary = createDisposalScope(),
    root = new Group();
  const nodes = new Map<string, Object3D>(),
    copies = new Map<Object3D, Group>();
  const samples: Array<{ name: string; node: Group; points: Vector3[] }> = [];
  const batches = new Map<
    string,
    { pivot: Group; material: MeshStandardMaterial; parts: BufferGeometry[] }
  >();
  let triangles = 0,
    calls = 0;
  root.name = source.name;
  root.userData = { ...source.userData };
  if (assetName(root.name)) nodes.set(assetName(root.name), root);
  try {
    source.updateWorldMatrix(true, true);
    const inverseRoot = source.matrixWorld.clone().invert();
    function copy(o: Object3D, parent: Group): void {
      const node = new Group();
      node.name = o.name;
      node.userData = { ...o.userData };
      node.position.copy(o.position);
      node.quaternion.copy(o.quaternion);
      node.scale.copy(o.scale);
      node.updateMatrix();
      parent.add(node);
      copies.set(o, node);
      const key = assetName(o.name);
      if (key && nodes.has(key)) throw new Error("Duplicate Bay node " + o.name);
      if (key) nodes.set(key, node);
      for (const child of o.children) copy(child, node);
    }
    for (const child of source.children) copy(child, root);
    root.updateWorldMatrix(true, true);
    source.traverse((o) => {
      if (!(o instanceof Mesh)) return;
      if (
        Array.isArray(o.material) ||
        !(o.material instanceof MeshStandardMaterial) ||
        o.geometry.morphAttributes.position?.length
      )
        throw new Error("Unsupported Bay primitive");
      let owner: Object3D | null = o.parent;
      while (owner && owner !== source && !movingPivot(owner)) owner = owner.parent;
      const pivot = owner && owner !== source ? copies.get(owner)! : root;
      const toPivot = pivot.matrixWorld
        .clone()
        .invert()
        .multiply(inverseRoot)
        .multiply(o.matrixWorld);
      const g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
      temporary.defer(() => g.dispose());
      // No UV/textures; use one compatible attribute layout for every material primitive.
      for (const name of Object.keys(g.attributes))
        if (name !== "position" && name !== "normal") g.deleteAttribute(name);
      if (!g.getAttribute("normal")) g.computeVertexNormals();
      g.applyMatrix4(toPivot);
      const count = g.getAttribute("position").count;
      const colors = new Float32Array(count * 3),
        pbr = new Float32Array(count * 2);
      for (let i = 0; i < count; i++) {
        colors.set(o.material.color.toArray(), i * 3);
        pbr.set([o.material.roughness, o.material.metalness], i * 2);
      }
      g.setAttribute("color", new Float32BufferAttribute(colors, 3));
      g.setAttribute("bayPbr", new Float32BufferAttribute(pbr, 2));
      const key = pivot.uuid + ":" + materialKey(o.material);
      let batch = batches.get(key);
      if (!batch) {
        const material = batchedMaterial(o.material);
        scope.defer(() => material.dispose());
        batch = { pivot, material, parts: [] };
        batches.set(key, batch);
      }
      batch.parts.push(g);
      triangles += count / 3;
      const points: Vector3[] = [],
        attr = o.geometry.getAttribute("position");
      for (let i = 0; i < attr.count; i++) points.push(new Vector3().fromBufferAttribute(attr, i));
      // GLTFLoader may split a multi-material authored mesh into children. bay_part
      // lives on its parent; preserve that identity for contact and provenance samples.
      samples.push({
        name: assetName(o.userData.bay_part ?? o.parent?.userData.bay_part ?? o.name),
        node: copies.get(o)!,
        points,
      });
    });
    const compiled: Array<Mesh<BufferGeometry, MeshStandardMaterial>> = [];
    for (const batch of batches.values()) {
      const geometry = mergeGeometries(batch.parts, false);
      if (!geometry) throw new Error("Bay rigid merge failed");
      scope.defer(() => geometry.dispose());
      geometry.computeBoundingBox();
      geometry.computeBoundingSphere();
      const mesh = new Mesh(geometry, batch.material);
      mesh.name = "bay-rigid-batch-" + batch.pivot.name;
      mesh.castShadow = mesh.receiveShadow = true;
      batch.pivot.add(mesh);
      compiled.push(mesh);
      calls++;
    }
    const eyePair = options.pairMasterEyes ? createMasterEyePair(root, compiled) : null;
    if (eyePair) {
      scope.defer(() => eyePair.dispose());
      calls--; // Two compatible, independently transformed source draws became one.
    }
    // Release temporary pieces on both success and failure, before any GPU upload.
    for (const batch of batches.values()) batch.parts.length = 0;
    copies.clear();
    batches.clear(); // do not retain the raw loader mesh forest
    root.userData.constructionTriangles = triangles;
    root.userData.rigidDrawCalls = calls;
    let disposed = false;
    return {
      root,
      triangles,
      calls,
      syncRender() {
        eyePair?.sync();
      },
      find(name) {
        const o = nodes.get(assetName(name));
        if (!o) throw new Error("Missing Bay pivot " + name);
        return o;
      },
      samples(prefix, relativeTo) {
        relativeTo.updateWorldMatrix(true, true);
        const inverse = relativeTo.matrixWorld.clone().invert();
        const wanted = assetName(prefix);
        return samples
          .filter((s) => s.name.startsWith(wanted))
          .flatMap((s) => {
            s.node.updateWorldMatrix(true, false);
            const matrix = inverse.clone().multiply(s.node.matrixWorld);
            return s.points.map((p) => p.clone().applyMatrix4(matrix));
          });
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        scope.dispose();
        samples.length = 0;
        nodes.clear();
        copies.clear();
        batches.clear();
        root.removeFromParent();
      },
    };
  } catch (error) {
    scope.dispose();
    throw error;
  } finally {
    temporary.dispose();
    for (const r of raw) r.dispose();
    raw.clear();
  }
}
export async function parseRigidAsset(bytes: ArrayBuffer): Promise<RigidAsset> {
  inspectRigidGlb(bytes);
  const gltf = await new GLTFLoader().parseAsync(bytes, "");
  return compileRigidAsset(gltf.scene, { pairMasterEyes: true });
}

/** Explicit per-scene owner: no module cache, clones, decoder paths, or background retry. */
export async function fetchRigidAsset(url: string, signal: AbortSignal): Promise<RigidAsset> {
  const bytes = Uint8Array.from(atob(url), c => c.charCodeAt(0)).buffer;
  signal.throwIfAborted();
  const asset = await parseRigidAsset(bytes);
  if (signal.aborted) {
    asset.dispose();
    signal.throwIfAborted();
  }
  return asset;
}
