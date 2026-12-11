import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { aggregateRecords, combineCorpus } from "../dashboard-site/scripts/records.ts";

// One timing sample is kept per reviewed record, so a large repository carries
// hundreds of thousands of samples. Combining them must not pass the samples as
// call arguments, which overflows the stack long before memory runs out.
test("combining the corpus accepts per-repository timing samples at production scale", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "corpus-combine-scale-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = Date.parse("2026-12-11T00:00:00Z");
  const repo = "example/large";
  const dir = join(root, "example-large", "items");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "1.md"),
    [
      "---",
      `repository: ${repo}`,
      "number: 1",
      "type: issue",
      'title: "Large repository record"',
      "reviewed_at: 2026-12-10T00:00:00Z",
      `review_record: ${JSON.stringify({ version: 1, decision: { decision: "keep_open" } })}`,
      "---",
    ].join("\n"),
  );
  const cache = await aggregateRecords(
    root,
    { [repo]: { public: true, checkedAt: new Date(now).toISOString() } },
    undefined,
    now,
  );
  const [part] = cache.repositories;
  assert(part);
  const samples = 1_000_000;
  part.codexMs = Array.from({ length: samples }, (_, index) => index + 1);
  part.createdToReviewHours = Array.from({ length: samples }, (_, index) => index + 1);

  const output = combineCorpus(cache, () => true);

  assert.equal(output.timings.codexMs.count, samples);
  assert.equal(output.timings.createdToReviewHours.count, samples);
});
