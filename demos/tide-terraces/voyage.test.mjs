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
  assert.equal(supportHeight(8.64, 0.48), 1.098);
  assert.equal(supportHeight(7.27, 0.23), 1.098);
  assert.equal(supportHeight(7.2, 2.5), groundY(7.2, 2.5));
});
test("low-detail worker position bounds include every vertex", () => {
  const data = Buffer.from(
    JSON.parse(readFileSync(new URL("./art/worker-v3-low.glb.json", import.meta.url), "utf8")),
    "base64",
  );
  const length = data.readUInt32LE(12);
  const gltf = JSON.parse(data.toString("utf8", 20, 20 + length));
  for (const mesh of gltf.meshes)
    for (const { attributes } of mesh.primitives) {
      const a = gltf.accessors[attributes.POSITION];
      const view = gltf.bufferViews[a.bufferView];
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
