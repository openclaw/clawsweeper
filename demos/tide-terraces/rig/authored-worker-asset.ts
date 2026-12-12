import {
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Matrix4,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  Object3D,
  Vector3,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { assetName, inspectRigidGlb } from "./authored-assets.ts";
import { createDisposalScope } from "./lifecycle.ts";
import { workerAnatomy } from "./worker-anatomy.ts";

export interface WorkerBone {
  name: string;
  node: Group;
  parent: number;
  neutral: Matrix4;
}
export interface WorkerPart {
  name: string;
  bone: number;
  start: number;
  count: number;
}
/** One CPU rig per asset, never one rig per actor. Vertices are in named pivot space. */
export interface WorkerAsset {
  root: Group;
  bones: WorkerBone[];
  parts: WorkerPart[];
  geometry: BufferGeometry;
  material: MeshStandardMaterial;
  pipeline: string;
  triangles: number;
  find(name: string): Group;
  samples(prefix: string, relativeTo: Object3D): Vector3[];
  dispose(): void;
}
function pipelineKey(m: MeshStandardMaterial): string {
  if (
    m.transparent ||
    m.opacity !== 1 ||
    m.alphaTest ||
    m.emissive.getHex() !== 0 ||
    m.flatShading ||
    Object.values(m).some((v) => v && typeof v === "object" && "isTexture" in v)
  )
    throw new Error("Unsupported authored worker surface");
  const p = m instanceof MeshPhysicalMaterial ? m : null;
  if (
    p &&
    (p.clearcoat || p.transmission || p.sheen || p.iridescence || p.anisotropy || p.dispersion)
  )
    throw new Error("Unsupported worker physical pipeline");
  return JSON.stringify([m.type, m.side, p?.ior, p?.specularIntensity, p?.specularColor.toArray()]);
}
/** Consumes exclusively-owned GLTFLoader output, including on any validation failure. */
export function compileWorkerAsset(source: Group): WorkerAsset {
  const raw = new Set<{ dispose(): void }>();
  source.traverse((o) => {
    if (o instanceof Mesh) {
      raw.add(o.geometry);
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) raw.add(m);
    }
  });
  const scope = createDisposalScope(),
    temp = createDisposalScope();
  const root = new Group(),
    bones: WorkerBone[] = [],
    parts: WorkerPart[] = [];
  const bySource = new Map<Object3D, number>(),
    names = new Map<string, Group>();
  const geometries: BufferGeometry[] = [];
  let triangles = 0,
    vertices = 0,
    pipeline = "",
    material: MeshStandardMaterial | undefined;
  try {
    source.updateWorldMatrix(true, true);
    const inverse = source.matrixWorld.clone().invert();
    // Stable named, parent-before-child palette layout across Blender exports/LOD.
    // Exporter sibling ordering is not an animation identity contract.
    const pivots: Object3D[] = [];
    source.traverse((o) => {
      if (o.userData.bay_rigid_pivot) pivots.push(o);
    });
    const depth = (o: Object3D): number => {
      let n = 0;
      for (let p = o.parent; p; p = p.parent) if (p.userData.bay_rigid_pivot) n++;
      return n;
    };
    pivots.sort(
      (a, b) => depth(a) - depth(b) || assetName(a.name).localeCompare(assetName(b.name)),
    );
    for (const o of pivots) {
      if (bones.length >= 64) throw new Error("Worker palette exceeds bounded 64 pivots");
      const name = assetName(o.name);
      if (!name || names.has(name)) throw new Error("Duplicate/missing worker pivot");
      let p = o.parent;
      while (p && !bySource.has(p)) p = p.parent;
      const parent = p ? bySource.get(p)! : -1;
      const local = p
        ? p.matrixWorld.clone().invert().multiply(o.matrixWorld)
        : inverse.clone().multiply(o.matrixWorld);
      if (!local.elements.every(Number.isFinite) || local.determinant() <= 1e-10)
        throw new Error("Worker pivot must have positive nonsingular transform");
      const node = new Group();
      node.name = o.name;
      node.userData = { ...o.userData };
      local.decompose(node.position, node.quaternion, node.scale);
      node.updateMatrix();
      (parent < 0 ? root : bones[parent]!.node).add(node);
      bySource.set(o, bones.length);
      names.set(name, node);
      bones.push({ name, node, parent, neutral: local });
    }
    if (!bones.length || !names.has("workerroot")) throw new Error("Missing worker rig");
    root.updateWorldMatrix(true, true);
    source.traverse((o) => {
      if (!(o instanceof Mesh)) return;
      if (
        Array.isArray(o.material) ||
        !(o.material instanceof MeshStandardMaterial) ||
        o.geometry.morphAttributes.position?.length ||
        "isSkinnedMesh" in o
      )
        throw new Error("Worker must use rigid standard PBR primitives");
      const key = pipelineKey(o.material);
      if (material && key !== pipeline)
        throw new Error("Worker needs more than one pipeline; rebatch explicitly");
      if (!material) {
        material = o.material.clone();
        scope.defer(() => material!.dispose());
        pipeline = key;
        material.color.setRGB(1, 1, 1);
        material.vertexColors = true;
        material.roughness = material.metalness = 1;
        material.forceSinglePass = true;
      }
      let p = o.parent;
      while (p && !bySource.has(p)) p = p.parent;
      if (!p) throw new Error("Worker primitive outside named pivot");
      const bone = bySource.get(p)!;
      const geometry: BufferGeometry = o.geometry.index
        ? o.geometry.toNonIndexed()
        : o.geometry.clone();
      temp.defer(() => geometry.dispose());
      const originalColors = geometry.getAttribute("color");
      if (!geometry.getAttribute("normal")) throw new Error("Authored worker normals are required");
      for (const name of Object.keys(geometry.attributes))
        if (name !== "position" && name !== "normal" && name !== "color")
          geometry.deleteAttribute(name);
      // applyMatrix4 transforms normals by inverse transpose (not by position matrix).
      geometry.applyMatrix4(p.matrixWorld.clone().invert().multiply(o.matrixWorld));
      const count = geometry.getAttribute("position").count;
      if (!count || count % 3) throw new Error("Malformed worker triangles");
      const colors = new Float32Array(count * 3),
        pbr = new Float32Array(count * 2),
        indices = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        colors.set(
          [
            o.material.color.r * (originalColors?.getX(i) ?? 1),
            o.material.color.g * (originalColors?.getY(i) ?? 1),
            o.material.color.b * (originalColors?.getZ(i) ?? 1),
          ],
          i * 3,
        );
        pbr.set([o.material.roughness, o.material.metalness], i * 2);
        indices[i] = bone;
      }
      geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
      geometry.setAttribute("bayPbr", new Float32BufferAttribute(pbr, 2));
      geometry.setAttribute("bayPart", new Float32BufferAttribute(indices, 1));
      for (const a of Object.values(geometry.attributes))
        if (!Array.from(a.array).every(Number.isFinite))
          throw new Error("Nonfinite worker attribute");
      const name = assetName(o.userData.bay_part ?? o.parent?.userData.bay_part ?? o.name);
      parts.push({ name, bone, start: vertices, count });
      geometries.push(geometry);
      vertices += count;
      triangles += count / 3;
    });
    if (!material || triangles > 3500) throw new Error("Missing/oversized worker geometry");
    const geometry = mergeGeometries(geometries, false);
    if (!geometry) throw new Error("Worker attribute merge failed");
    scope.defer(() => geometry.dispose());
    const asset: WorkerAsset = {
      root,
      bones,
      parts,
      geometry,
      material,
      pipeline,
      triangles,
      find(name) {
        const n = names.get(assetName(name));
        if (!n) throw new Error("Missing worker pivot " + name);
        return n;
      },
      samples(prefix, relativeTo) {
        root.updateWorldMatrix(true, true);
        relativeTo.updateWorldMatrix(true, false);
        const inv = relativeTo.matrixWorld.clone().invert(),
          attr = geometry.getAttribute("position"),
          output: Vector3[] = [];
        for (const part of parts)
          if (part.name.startsWith(assetName(prefix))) {
            const m = inv.clone().multiply(bones[part.bone]!.node.matrixWorld);
            for (let i = part.start; i < part.start + part.count; i++)
              output.push(new Vector3().fromBufferAttribute(attr, i).applyMatrix4(m));
          }
        return output;
      },
      dispose() {
        scope.dispose();
      },
    };
    // Fail BEFORE a renderer sees a bad rig; these are animation/socket identity contracts.
    asset.find("worker.body.pivot");
    for (const side of ["negX", "posX"]) {
      for (const suffix of ["shoulder", "elbow", "wrist", "finger.hinge"])
        asset.find("worker.arm." + side + "." + suffix);
      asset.find("worker.socket.grip." + side);
      asset.find("worker.eye." + side + ".blink");
    }
    const anatomy = workerAnatomy(0);
    if (
      bones.filter((b) => /^workerleg(negx|posx)[0-9]+hip$/.test(b.name)).length !==
      anatomy.legs.length
    )
      throw new Error("Worker walking topology changed");
    for (const leg of anatomy.legs) {
      const tag = "worker.leg." + (leg.side < 0 ? "negX" : "posX") + "." + leg.rank;
      const hip = asset.find(tag + ".hip"),
        knee = asset.find(tag + ".knee");
      for (const node of [hip, knee]) {
        const role = node.userData.bay_walking_leg;
        if (role?.role !== "walking" || role.side !== leg.side || role.rank !== leg.rank)
          throw new Error("Wrong authored walking role: " + tag);
      }
      if (knee.parent !== hip) throw new Error("Disconnected authored leg: " + tag);
      const end = knee.userData.bay_foot_contact;
      const points = asset.samples(tag + ".lower", knee);
      if (
        !Array.isArray(end) ||
        end.length !== 3 ||
        !end.every(Number.isFinite) ||
        !points.some((p) => p.distanceTo(new Vector3().fromArray(end)) < 1e-7) ||
        points.some((p) => p.y < end[1] - 1e-7)
      )
        throw new Error("Missing/mismatched authored toe: " + tag);
    }
    for (const name of [
      "worker.shell",
      "worker.badge.blue",
      "worker.badge.rim",
      "worker.smile.inset",
    ])
      if (!parts.some((p) => p.name === assetName(name)))
        throw new Error("Missing worker silhouette/detail " + name);
    return asset;
  } catch (error) {
    scope.dispose();
    throw error;
  } finally {
    temp.dispose();
    for (const r of raw) r.dispose();
  }
}
export async function parseWorkerAsset(bytes: ArrayBuffer): Promise<WorkerAsset> {
  inspectRigidGlb(bytes);
  return compileWorkerAsset((await new GLTFLoader().parseAsync(bytes, "")).scene);
}
export function assertWorkerLodPair(high: WorkerAsset, low: WorkerAsset): void {
  if (
    high === low ||
    high.triangles !== 3106 ||
    low.triangles < 1000 ||
    low.triangles > 1100 ||
    high.pipeline !== low.pipeline
  )
    throw new Error("Invalid worker V3/LOD pair");
  if (high.bones.length !== low.bones.length) throw new Error("LOD bone count changed");
  high.bones.forEach((b, i) => {
    const l = low.bones[i]!;
    if (
      b.name !== l.name ||
      b.parent !== l.parent ||
      b.neutral.elements.some((v, j) => Math.abs(v - l.neutral.elements[j]!) > 1e-6)
    )
      throw new Error("LOD changed pivot/socket transform: " + b.name);
  });
  const partNames = (asset: WorkerAsset) =>
    [...new Set(asset.parts.map((p) => p.name))].sort().join("|");
  if (partNames(high) !== partNames(low)) throw new Error("LOD dropped an authored part");
  for (const leg of workerAnatomy(0).legs) {
    const tag = "worker.leg." + (leg.side < 0 ? "negX" : "posX") + "." + leg.rank;
    const a = high.find(tag + ".knee"),
      b = low.find(tag + ".knee");
    const hi = high.samples(tag + ".lower", a),
      lo = low.samples(tag + ".lower", b);
    const tip = (points: Vector3[]) => points.reduce((a, b) => (a.y < b.y ? a : b));
    if (
      tip(hi).distanceTo(tip(lo)) > 1e-7 ||
      JSON.stringify(a.userData.bay_foot_contact) !== JSON.stringify(b.userData.bay_foot_contact)
    )
      throw new Error("LOD changed physical toe: " + tag);
  }
}
export async function fetchWorkerAsset(url: string, signal: AbortSignal): Promise<WorkerAsset> {
  const bytes = Uint8Array.from(atob(url), c => c.charCodeAt(0)).buffer;
  signal.throwIfAborted();
  const asset = await parseWorkerAsset(bytes);
  if (signal.aborted) {
    asset.dispose();
    signal.throwIfAborted();
  }
  return asset;
}
