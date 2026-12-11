import assert from "node:assert/strict";
import test from "node:test";

import { githubLinkNextPath } from "../dist/clawsweeper-github-execution.js";
import { isPublicOpenClawReadOnlyRequest } from "../dist/github-public-read.js";
import { summarizeGhArgs } from "../dist/github-retry.js";

const firstPage =
  "repos/openclaw/openclaw/issues?state=open&sort=created&direction=asc&per_page=100";
const link =
  '<https://api.github.com/repositories/1103012935/issues?state=open&sort=created&direction=asc&per_page=100&page=100&after=Y3Vyc29y%3D>; rel="next", ' +
  '<https://api.github.com/repositories/1103012935/issues?state=open&per_page=100&page=98&before=Y3Vyc29y%3D>; rel="prev"';

test("cursor continuations stay on the named repository path the public-read policy checks", () => {
  const next = githubLinkNextPath(link, firstPage);
  assert.equal(
    next,
    "repos/openclaw/openclaw/issues?state=open&sort=created&direction=asc&per_page=100&page=100&after=Y3Vyc29y%3D",
  );
  for (const path of [firstPage, next!]) {
    const args = ["api", "-i", path, "--jq", ".[] | {number}"];
    assert.equal(isPublicOpenClawReadOnlyRequest(args), true);
    assert.equal(summarizeGhArgs(args), `gh api ${path}`);
  }
});

test("the last page has no continuation and a link to another resource fails closed", () => {
  assert.equal(githubLinkNextPath(undefined, firstPage), null);
  assert.equal(githubLinkNextPath(link.split(", ")[1], firstPage), null);
  assert.throws(
    () =>
      githubLinkNextPath(
        '<https://api.github.com/repositories/1/pulls?after=x>; rel="next"',
        firstPage,
      ),
    /does not continue repos\/openclaw\/openclaw\/issues/,
  );
});
