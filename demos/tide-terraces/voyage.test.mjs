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
