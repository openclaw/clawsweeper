import { DoubleSide, Group, Mesh, MeshBasicMaterial } from "three";
import type { MasterModel } from "./creatures.ts";
import type { SandFootfallSink } from "./footprints.ts";
import type { RigidAsset } from "./authored-assets.ts";
import { CHAIR_FIT, createHeroArticulation, type TerrainHeight } from "./authored-articulation.ts";
import { createDisposalScope } from "./lifecycle.ts";
import { observedPennantGeometry } from "./observed-pennant.ts";

export interface AuthoredHero extends MasterModel {
  chair: Group;
  /** Suppress stale contacts after a presentation discontinuity; never moves roots. */
  resetMotion(): void;
  footContacts: ReturnType<typeof createHeroArticulation>["footContacts"];
  diagnostics: ReturnType<typeof createHeroArticulation>["diagnostics"];
  personalityAnchors: ReturnType<typeof createHeroArticulation>["personalityAnchors"];
}
/** Consumes two EXCLUSIVELY owned assets, including on construction failure.
 * One props pack is split once; no forest cloning and no shared/global lifetime.
 * All methods and placement roots retain the existing MasterModel contract.
 */
export function createAuthoredHero(
  masterAsset: RigidAsset,
  propsAsset: RigidAsset,
  terrain: TerrainHeight,
  footfall?: SandFootfallSink,
): AuthoredHero {
  const scope = createDisposalScope();
  scope.defer(() => masterAsset.dispose());
  scope.defer(() => propsAsset.dispose());
  const group = new Group(),
    broom = new Group(),
    chair = new Group();
  group.name = "bay-authored-master-v3";
  broom.name = "bay-authored-broom";
  chair.name = "bay-authored-chair";
  scope.defer(() => group.removeFromParent());
  scope.defer(() => chair.removeFromParent());
  scope.defer(() => broom.removeFromParent());
  try {
    const broomRoot = propsAsset.find("prop.broom.root"),
      chairRoot = propsAsset.find("prop.chair.root");
    // The props GLB's X offsets are side-by-side catalog placement, not internal art.
    // Reset only those named mount roots; keep every authored child transform/socket.
    broomRoot.position.set(0, 0, 0);
    chairRoot.position.set(0, 0, 0);
    broom.add(broomRoot);
    chair.add(chairRoot);
    group.add(masterAsset.root, broom);
    group.updateWorldMatrix(true, true);
    chair.updateWorldMatrix(true, true);
    const pose = createHeroArticulation(
      group,
      masterAsset.root,
      broom,
      chair,
      masterAsset,
      propsAsset,
      terrain,
      footfall,
    );
    const geometry = observedPennantGeometry();
    scope.defer(() => geometry.dispose());
    const material = new MeshBasicMaterial({
      color: 0xffffff,
      vertexColors: true,
      side: DoubleSide,
    });
    scope.defer(() => material.dispose());
    const pennant = new Mesh(geometry, material);
    pennant.name = "observed-handoff-ready-pennant";
    pennant.position.set(0.065, 1.6, 0.04);
    pennant.visible = false;
    broom.add(pennant);
    scope.defer(() => pennant.removeFromParent());
    group.userData.observedPennantTriangles = geometry.getAttribute("position").count / 3;
    // Explicit measured parts, not the old 8k combined procedural-master assertion.
    group.userData.authoredMasterTriangles = masterAsset.triangles;
    group.userData.authoredPropsTriangles = propsAsset.triangles;
    group.userData.heroAndPropsTriangles =
      masterAsset.triangles + propsAsset.triangles + group.userData.observedPennantTriangles;
    group.userData.heroAndPropsCalls = masterAsset.calls + propsAsset.calls + 1;
    chair.scale.setScalar(CHAIR_FIT);
    const seat = propsAsset.find("prop.chair.socket.seat");
    chair.userData.seatHeight = seat.position.y;
    let disposed = false;
    return {
      group,
      broom,
      chair,
      pennant,
      diagnostics: pose.diagnostics,
      footContacts: pose.footContacts,
      resetMotion: pose.resetMotion,
      personalityAnchors: pose.personalityAnchors,
      update(time, mode, blend = 1, observed = 0, activity, personality) {
        if (disposed) return;
        pose.update(time, mode, blend, observed, activity, personality);
        masterAsset.syncRender?.();
        const cue = Number.isFinite(observed) ? Math.max(0, Math.min(1, observed)) : 0;
        pennant.visible = cue > 0.001;
        pennant.scale.setScalar(cue);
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

/** Load ordering is intentional: the first asset has an owner before the second can fail. */
export async function loadHeroAssets(
  load: (kind: "master" | "props", signal: AbortSignal) => Promise<RigidAsset>,
  signal: AbortSignal,
  terrain: TerrainHeight,
  footfall?: SandFootfallSink,
): Promise<AuthoredHero> {
  let master: RigidAsset | undefined, props: RigidAsset | undefined;
  try {
    signal.throwIfAborted();
    master = await load("master", signal);
    signal.throwIfAborted();
    props = await load("props", signal);
    signal.throwIfAborted();
    const a = master,
      b = props;
    master = props = undefined; // ownership transfers, including throw
    return createAuthoredHero(a, b, terrain, footfall);
  } finally {
    master?.dispose();
    props?.dispose();
  }
}
