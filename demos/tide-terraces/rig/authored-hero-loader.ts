import masterUrl from "../art/master-v3.glb.json";
import propsUrl from "../art/props-v3.glb.json";
import { fetchRigidAsset } from "./authored-assets.ts";
import { loadHeroAssets } from "./authored-hero.ts";
import type { TerrainHeight } from "./authored-articulation.ts";
import type { SandFootfallSink } from "./footprints.ts";
export function loadAuthoredHero(
  signal: AbortSignal,
  terrain: TerrainHeight,
  footfall?: SandFootfallSink,
) {
  return loadHeroAssets(
    (kind, ownSignal) => fetchRigidAsset(kind === "master" ? masterUrl : propsUrl, ownSignal),
    signal,
    terrain,
    footfall,
  );
}
