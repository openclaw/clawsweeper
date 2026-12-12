import test from "node:test";
import assert from "node:assert/strict";
import { snapshot, starts, total, beats } from "./voyage.ts";

test("replay: one intake, retry at dock, veto, guarded close, witnessed tide", () => {
  assert.equal(beats.length, 20);
  const dock = snapshot(starts[4] + 3);
  assert.equal(dock.items.filter((x) => x.id === "reef#184").length, 1);
  assert.equal(dock.map.get("reef#184").tag, "backoff");
  assert.equal(dock.map.get("reef#184").area, "publish");
  const end = snapshot(total - 1);
  for (const id of [184, 407, 408, 512, 513])
    assert.equal(end.map.get("reef#" + id).area, "washed");
  assert.equal(end.map.get("reef#407").result, "closed");
  assert.equal(end.map.get("reef#408").result, "open");
  assert.equal(end.map.get("reef#310").area, "hold");
  assert.equal(snapshot(0, "surge").items.length, 68);
});

test("missing references do not create jobs and only explicit departures clear the shore", () => {
  const empty = snapshot(0, "quiet");
  assert.equal(empty.map.has("reef#271"), false);
  assert.equal(snapshot(starts[15] - 0.1).map.get("reef#512").area, "return");
  assert.equal(snapshot(starts[13] + 2.7).map.get("reef#408").tag, "withheld");
  assert.equal(snapshot(starts[13] + 4.7).map.get("reef#408").result, "open");
  assert.equal(snapshot(starts[6] + 0.5).map.get("reef#273").journey, "hammock");
});

import { readFileSync } from "node:fs";
import { supportHeight, groundY } from "./terrain.ts";
test("workers use the dock plane at publication and sand below the pier", () => {
  assert.equal(supportHeight(4.61, 0), 1.0975);
  assert.equal(supportHeight(4.59, 0), groundY(4.59, 0));
  assert.equal(supportHeight(8.64, 0.48), 1.0975);
  assert.equal(supportHeight(7.27, 0.23), 1.0975);
  assert.equal(supportHeight(7.2, 2.5), groundY(7.2, 2.5));
});
for (const asset of ["worker-v3", "worker-v3-low"])
  test(asset + ": every vertex and index is valid", () => {
    const data = Buffer.from(
      JSON.parse(readFileSync(new URL("./art/" + asset + ".glb.json", import.meta.url), "utf8")),
      "base64",
    );
    const length = data.readUInt32LE(12);
    const gltf = JSON.parse(data.toString("utf8", 20, 20 + length));
    for (const mesh of gltf.meshes)
      for (const { attributes, indices } of mesh.primitives) {
        const a = gltf.accessors[attributes.POSITION];
        const view = gltf.bufferViews[a.bufferView];
        assert.equal(a.count, gltf.accessors[attributes.NORMAL].count);
        const index = gltf.accessors[indices];
        const indexView = gltf.bufferViews[index.bufferView];
        assert.equal(index.componentType, 5123);
        const start = 28 + length + (index.byteOffset ?? 0) + (indexView.byteOffset ?? 0);
        for (let i = 0; i < index.count; i++) assert.ok(data.readUInt16LE(start + 2 * i) < a.count);
        assert.equal(a.componentType, 5126);
        assert.equal(a.type, "VEC3");
        for (let v = 0; v < a.count; v++)
          for (let i = 0; i < 3; i++) {
            const n = data.readFloatLE(
              28 +
                length +
                (view.byteOffset ?? 0) +
                (a.byteOffset ?? 0) +
                v * (view.byteStride ?? 12) +
                4 * i,
            );
            assert.ok(a.min[i] <= n && n <= a.max[i]);
          }
      }
  });

import { Matrix4, Vector3 } from "three";
import { WorkerLocomotion, solveWorkerFeet } from "./rig/worker-locomotion.ts";
import { createWorkerLegReach } from "./rig/reachable-worker-feet.ts";
test("a fast pier crossing recovers physical support without a spurious footprint", () => {
  const actor = {
    x: 6,
    y: supportHeight(6, 0),
    z: 0,
    heading: 0,
    phase: 0,
    motion: "walk",
    scale: 1,
    opacity: 1,
    variant: 0,
  };
  const rig = new WorkerLocomotion(1);
  const legs = Array.from({ length: 8 }, (_, i) => {
    const side = i % 2 ? 1 : -1,
      z = 0.1 * Math.floor(i / 2);
    return createWorkerLegReach(
      new Vector3(side * 0.14, 0.15, z),
      new Vector3(side * 0.27, 0.22, z),
      new Vector3(side * 0.37, 0, z),
    );
  });
  function sample(time) {
    rig.begin();
    const state = rig.sample(actor, time);
    const feet = solveWorkerFeet(
      state,
      new Matrix4().makeTranslation(actor.x, actor.y, actor.z),
      legs.map((l) => l.home),
      legs,
    );
    rig.finish();
    return { state, feet };
  }
  sample(0);
  actor.x += 0.54;
  const moved = sample(0.06);
  assert(moved.state.overspeed);
  const { feet } = sample(0.12);
  for (const foot of feet) {
    assert(!foot.touchdown);
    assert(!foot.swing);
    assert(foot.world.distanceTo(foot.rest) < 0.001);
  }
});
