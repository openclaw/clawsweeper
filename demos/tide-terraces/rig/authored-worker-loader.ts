import highUrl from "../art/worker-v3.glb.json";
import lowUrl from "../art/worker-v3-low.glb.json";
import { fetchWorkerAsset } from "./authored-worker-asset.ts";
import { loadWorkerAssets } from "./authored-worker-crowd.ts";
import type { SandFootfallSink } from "./footprints.ts";
export function loadAuthoredCrowd(signal: AbortSignal, footfalls?: SandFootfallSink) {
  return loadWorkerAssets(
    (lod, ownSignal) => fetchWorkerAsset(lod === "high" ? highUrl : lowUrl, ownSignal),
    signal,
    160,
    footfalls,
  );
}
