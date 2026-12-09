// Supporting scenario for manual-review-publication.mjs run-scheduled-stale.
// Only upstream GitHub data/model output is synthetic. No queue receipts,
// publication outcomes, activity cursors, or closure outcomes are seeded.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const boundary = "merge-risk: 🚨 security-boundary";
const old = "2026-05-01T00:00:00Z";
const scenarios = [
  { number: 81, name: "ordinary-unlabelled", closeReason: "abandoned_pr", closes: true },
  { number: 82, name: "boundary-only", closeReason: "abandoned_pr", closes: true },
  { number: 83, name: "current-security-finding", closeReason: "abandoned_pr", closes: false },
  { number: 84, name: "another-protected-label", closeReason: "abandoned_pr", closes: false },
  { number: 85, name: "recent-human-activity", closeReason: "abandoned_pr", closes: false },
  {
    number: 86,
    name: "boundary-stalled-unproven",
    closeReason: "stalled_unproven_pr",
    closes: true,
  },
];

export function scheduledStaleFixture({ repo, items, pulls, comments }) {
  const numbers = scenarios.map(({ number }) => number);
  const effects = [];
  const ordinaryMetadataEffects = [];
  const catalog = new Map();
  const allowedLabels = new Set(["rating: 🦪 silver shellfish", "status: 📣 needs proof", "P2"]);
  for (const { number, name } of scenarios) {
    const item = {
      number,
      title: `Synthetic scheduled stale PR: ${name}`,
      body: "Fix an existing bug; the old branch remains unproven.",
      html_url: `https://github.com/${repo}/pull/${number}`,
      state: "open",
      locked: false,
      user: { login: "fixture-author", type: "User" },
      author_association: "CONTRIBUTOR",
      labels: number === 81 ? [] : [{ name: boundary }],
      assignees: [],
      created_at: old,
      updated_at: old,
      closed_at: null,
      comments: 0,
      pull_request: { url: `https://api.github.com/repos/${repo}/pulls/${number}` },
    };
    items.set(number, item);
    pulls.set(number, {
      ...item,
      id: number,
      node_id: `PR_fixture${number}`,
      draft: false,
      merged: false,
      merged_at: null,
      mergeable: true,
      mergeable_state: "clean",
      changed_files: 1,
      commits: 1,
      review_comments: 0,
      requested_reviewers: [],
      requested_teams: [],
      head: {
        sha: number.toString(16).padStart(40, "0"),
        ref: `fixture-${number}`,
        repo: { full_name: "fixture/openclaw", id: 9999 },
      },
      base: { sha: "b".repeat(40), ref: "main", repo: { full_name: repo } },
    });
    comments.set(number, []);
    if (number === 85) {
      const at = new Date(Date.now() - 86400000).toISOString();
      comments.get(number).push({
        id: 9085,
        node_id: "IC_fixture_9085",
        user: { login: "fixture-author", type: "User" },
        author_association: "CONTRIBUTOR",
        body: "I am still working on this branch and its proof.",
        created_at: at,
        updated_at: at,
        html_url: `https://github.com/${repo}/pull/${number}#issuecomment-9085`,
      });
      item.updated_at = at;
      pulls.get(number).updated_at = at;
      item.comments = 1;
    }
  }
  return {
    numbers,
    effects,
    ordinaryMetadataEffects,
    handle({ req, path, url, body, send, entry }) {
      const reply = (value) => {
        send(value);
        return true;
      };
      if (path === "/meta" && req.method === "GET") return reply({ installed_version: "3.18.0" });
      if (path === `/repos/${repo}/labels`) {
        if (req.method === "GET") return reply([...catalog.values()]);
        assert.equal(req.method, "POST");
        assert.ok(allowedLabels.has(body.name), `unexpected label: ${body.name}`);
        const label = { ...body, id: catalog.size + 1, node_id: `L_fixture${catalog.size + 1}` };
        catalog.set(body.name, label);
        ordinaryMetadataEffects.push({ effect: "label-definition", name: body.name });
        return reply(label);
      }
      if (
        path === "/repos/openclaw/clawsweeper/actions/workflows/repair-comment-router.yml" &&
        req.method === "GET"
      )
        return reply({
          id: 2342,
          name: "fixture router",
          path: ".github/workflows/repair-comment-router.yml",
          state: "active",
        });
      if (
        [
          "/repos/openclaw/clawsweeper/actions/workflows/2342/dispatches",
          "/repos/openclaw/clawsweeper/actions/workflows/repair-comment-router.yml/dispatches",
        ].includes(path)
      ) {
        assert.equal(req.method, "POST");
        assert.equal(body.ref, "main");
        assert.equal(body.inputs.target_repo, repo);
        assert.equal(body.inputs.item_numbers, "81");
        ordinaryMetadataEffects.push({ effect: "ordinary-router-dispatch", body });
        send({}, 204);
        return true;
      }
      if (req.method === "GET" && path === `/repos/${repo}/issues`)
        return reply(url.searchParams.get("page") === "1" ? numbers.map((n) => items.get(n)) : []);
      if (req.method === "GET" && path === `/repos/${repo}/actions/runs`) {
        const pull = [...pulls.values()].find(
          (p) => p.head.sha === url.searchParams.get("head_sha"),
        );
        assert.ok(pull && numbers.includes(pull.number));
        return reply({
          workflow_runs: [
            {
              event: "pull_request",
              created_at: old,
              head_sha: pull.head.sha,
              head_branch: pull.head.ref,
              head_repository: pull.head.repo,
              pull_requests: [{ number: pull.number }],
            },
          ],
        });
      }
      const commit = path.match(
        new RegExp(`^/repos/${repo}/commits/([a-f0-9]{40})(?:/(check-runs|status))?$`),
      );
      if (commit && [...numbers].some((n) => pulls.get(n).head.sha === commit[1])) {
        assert.equal(req.method, "GET");
        if (commit[2] === "check-runs")
          return reply({
            total_count: 1,
            check_runs: [
              {
                id: 1,
                name: "fixture-ci",
                status: "completed",
                conclusion: "failure",
                head_sha: commit[1],
                started_at: old,
                completed_at: old,
              },
            ],
          });
        if (commit[2] === "status")
          return reply({ state: "failure", sha: commit[1], total_count: 0, statuses: [] });
        return reply({ sha: commit[1], commit: { committer: { date: old } } });
      }
      const timeline = path.match(new RegExp(`^/repos/${repo}/issues/(\\d+)/timeline$`));
      if (timeline && numbers.includes(Number(timeline[1]))) {
        assert.equal(req.method, "GET");
        return reply(
          Number(timeline[1]) === 86
            ? [
                {
                  id: 9086,
                  event: "labeled",
                  label: { name: "triage: needs-real-behavior-proof" },
                  created_at: "2026-05-10T00:00:00Z",
                  actor: { login: "clawsweeper[bot]", type: "Bot" },
                },
              ]
            : [],
        );
      }
      if (path !== "/api/graphql" || req.method !== "POST") return false;
      const query = String(body.query).replace(/\s+/g, " ").trim();
      if (
        query ===
        'query Issue_fields{Issue: __type(name: "Issue"){fields(includeDeprecated: true){name}}}'
      ) {
        entry.readOnlyGraphql = true;
        return reply({
          data: {
            Issue: {
              fields: [
                "id",
                "number",
                "title",
                "state",
                "url",
                "labels",
                "closedByPullRequestsReferences",
              ].map((name) => ({ name })),
            },
          },
        });
      }
      if (query.startsWith("query IssueByNumber(") && query.includes("labels")) {
        assert.equal(Number(body.variables.number), 81);
        entry.readOnlyGraphql = true;
        return reply({
          data: {
            repository: {
              hasIssuesEnabled: true,
              issue: {
                __typename: "PullRequest",
                id: "PR_fixture81",
                number: 81,
                labels: {
                  nodes: items
                    .get(81)
                    .labels.map((l) => ({ id: catalog.get(l.name)?.node_id, name: l.name })),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        });
      }
      if (
        !query.includes("mutation") &&
        query.includes("labels(") &&
        !query.includes("issueOrPullRequest")
      ) {
        assert.equal(body.variables.owner, "openclaw");
        entry.readOnlyGraphql = true;
        return reply({
          data: {
            repository: {
              labels: {
                nodes: [...catalog.values()].map((l) => ({ id: l.node_id, name: l.name })),
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      }
      if (query.startsWith("mutation LabelAdd(")) {
        assert.equal(body.variables.input.labelableId, "PR_fixture81");
        for (const id of body.variables.input.labelIds) {
          const label = [...catalog.values()].find((l) => l.node_id === id);
          assert.ok(label && allowedLabels.has(label.name));
          if (!items.get(81).labels.some((l) => l.name === label.name))
            items.get(81).labels.push({ name: label.name });
        }
        pulls.get(81).labels = items.get(81).labels;
        ordinaryMetadataEffects.push({
          effect: "ordinary-labels",
          labels: structuredClone(items.get(81).labels),
        });
        entry.ordinaryMetadata = true;
        return reply({
          data: { addLabelsToLabelable: { __typename: "AddLabelsToLabelablePayload" } },
        });
      }
      // The default handler owns the bounded review cursor and issue lookup.
      if (
        query.startsWith("query ReviewedPrActivityCursorV2") ||
        query.startsWith("query IssueByNumber")
      )
        return false;
      if (query.includes("nodes(ids:")) {
        assert.ok(!query.includes("mutation"), "unexpected edit-history mutation");
        const ids = JSON.parse(query.split("nodes(ids:")[1].split(")")[0]);
        for (const id of ids)
          assert.ok([...comments.values()].flat().some((comment) => comment.node_id === id));
        entry.readOnlyGraphql = true;
        return reply({
          data: {
            nodes: ids.map((id) => ({
              id,
              lastEditedAt: null,
              userContentEdits: {
                totalCount: 0,
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            })),
          },
        });
      }
      if (query.includes("HEAD_REF_FORCE_PUSHED_EVENT")) {
        assert.ok(numbers.includes(Number(body.variables.number)));
        assert.ok(!query.includes("mutation"));
        entry.readOnlyGraphql = true;
        return reply({
          data: {
            repository: {
              pullRequest: {
                timelineItems: {
                  nodes: [],
                  pageInfo: { hasPreviousPage: false, startCursor: null },
                },
              },
            },
          },
        });
      }
      if (query.includes("pullRequest(number:$number){id lastEditedAt}")) {
        const number = Number(body.variables.number);
        assert.ok(numbers.includes(number));
        entry.readOnlyGraphql = true;
        return reply({
          data: {
            repository: {
              pullRequest: {
                id: pulls.get(number).node_id,
                lastEditedAt: null,
              },
            },
          },
        });
      }
      // Stock gh pr close fetches the PR by number, then sends this mutation.
      if (query.startsWith("query PullRequestByNumber(")) {
        const number = Number(body.variables.pr_number);
        assert.ok(numbers.includes(number), JSON.stringify(body.variables));
        entry.readOnlyGraphql = true;
        return reply({
          data: {
            repository: {
              pullRequest: {
                id: pulls.get(number).node_id,
                number,
                state: items.get(number).state.toUpperCase(),
                title: items.get(number).title,
                url: items.get(number).html_url,
                headRefName: pulls.get(number).head.ref,
                headRefOid: pulls.get(number).head.sha,
                baseRefName: "main",
                isCrossRepository: true,
                isDraft: false,
                headRepository: { name: "openclaw", owner: { login: "fixture" } },
                baseRepository: { name: "openclaw", owner: { login: "openclaw" } },
              },
            },
          },
        });
      }
      if (query.startsWith("mutation PullRequestClose(")) {
        const number = numbers.find(
          (n) => pulls.get(n).node_id === body.variables.input?.pullRequestId,
        );
        assert.ok(scenarios.find((s) => s.number === number)?.closes, "held fixture cannot close");
        assert.equal(items.get(number).state, "open");
        const closeouts = comments
          .get(number)
          .filter((comment) => comment.body.includes("clawsweeper-close-applied"));
        assert.equal(closeouts.length, 1, "one closeout comment must precede close");
        assert.equal(
          comments
            .get(number)
            .filter((comment) => comment.body.includes("clawsweeper-review-version")).length,
          1,
        );
        items.get(number).state = "closed";
        pulls.get(number).state = "closed";
        items.get(number).closed_at = new Date().toISOString();
        effects.push({ number, effect: "close", closeoutCommentId: closeouts[0].id });
        entry.fixtureClose = number;
        return reply({
          data: {
            closePullRequest: { pullRequest: { id: pulls.get(number).node_id } },
          },
        });
      }
      return false;
    },
  };
}

export async function proveScheduledStaleClosure(ctx) {
  const {
    source,
    root,
    output,
    repo,
    identity,
    expected,
    classification,
    sourceIdentity,
    command,
    post,
    wait,
    trace,
    observations,
    dispatches,
    items,
    pulls,
    comments,
    reviewCounts,
    requestReviewCounts,
    fixture,
    baseUrl,
    secret,
  } = ctx;
  const { default: YAML } = await import("yaml");
  const { withReviewRecord } = await import(pathToFileURL(join(source, "test/helpers.ts")));
  const { itemSourceRevisionSha256, itemSnapshotHash } = await import(
    pathToFileURL(join(source, "dist/clawsweeper-source-revision.js"))
  );
  const { reviewedPrActivityCursorV2Query, reviewedPrActivityCursorsV2FromGraphql } = await import(
    pathToFileURL(join(source, "dist/review-activity-cursor.js"))
  );
  const { isExplicitReviewRequest } = await import(
    pathToFileURL(join(source, "dist/maintainer-review-policy.js"))
  );
  const sweep = YAML.parse(readFileSync(join(source, ".github/workflows/sweep.yml"), "utf8"));
  const lifecycle = Object.values(sweep.jobs)
    .flatMap((job) => job.steps || [])
    .find((step) => step.id === "finalize-direct-exact-review-lifecycle");
  assert.ok(lifecycle);
  const capabilities = await post("exact-review/admission-capabilities", {});
  assert.ok(
    JSON.stringify(capabilities).includes("stale_pr_only_v1"),
    JSON.stringify(capabilities),
  );
  const readCanonical = async (number) => {
    const response = await fetch(
      `${baseUrl}/queue/internal/state/records/openclaw-openclaw/items/${number}`,
      {
        headers: {
          "x-clawsweeper-exact-review-signature": `sha256=${createHmac("sha256", secret).update("").digest("hex")}`,
        },
      },
    );
    assert.equal(response.status, 200);
    return response.json();
  };
  // Both planners run normally: no injected candidate lists, no manual request.
  for (const hot of [false, true]) {
    const args = [
      join(source, "dist/clawsweeper.js"),
      "plan",
      "--target-repo",
      repo,
      "--max-pages",
      "2",
      "--batch-size",
      "10",
      "--shard-count",
      "1",
      "--items-dir",
      join(root, "empty-records"),
      ...(hot ? ["--hot-intake"] : []),
    ];
    const baseline = JSON.parse((await command(process.execPath, args)).stdout);
    assert.deepEqual(baseline.candidates.map((c) => c.number).sort(), [81]);
    const plan = JSON.parse(
      (await command(process.execPath, [...args, "--scheduled-read-only-advisory"])).stdout,
    );
    assert.deepEqual(plan.candidates.map((c) => c.number).sort(), fixture.numbers);
    writeFileSync(
      join(output, hot ? "stale-hot-plan.json" : "stale-normal-plan.json"),
      JSON.stringify(plan, null, 2),
    );
  }
  const enqueuedAt = Date.now();
  let admitted = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const enqueued = await command(process.execPath, [
      join(source, "dist/repair/scheduled-review-enqueue.js"),
      "--plan",
      join(output, "stale-normal-plan.json"),
      "--lane",
      "normal_backfill",
      "--target-repo",
      repo,
      "--target-branch",
      "main",
      "--delivery-prefix",
      `stale-pr-runtime-proof-${attempt}`,
      "--queue-url",
      "https://manual-queue.invalid",
    ]);
    const summary = JSON.parse(enqueued.stdout);
    observations.push({
      scenario: "actual scheduled stale admission",
      capabilities,
      attempt,
      summary,
    });
    assert.equal(summary.rejected, 0);
    if (summary.shed === 0 && summary.deferred === 0) {
      assert.equal(summary.queued + summary.deduped, fixture.numbers.length);
      admitted = true;
      break;
    }
    assert.equal(summary.backpressured, 0, "unexpected queue capacity pressure");
    const queue = await fetch(`${baseUrl}/queue/api/exact-review-queue`).then((r) => r.json());
    const rate = queue.scheduled_feed.lanes.normal_backfill.target_rate_per_hour;
    assert.ok(Number.isFinite(rate) && rate > 0);
    // Respect the native token bucket. Re-offer the original plan with a new
    // delivery ID; the real coordinator deduplicates already admitted items.
    await wait(Math.ceil(3_600_000 / rate) + 1000);
  }
  assert.ok(admitted, "scheduled plan did not fit the native admission budget");
  // Preserve the production ten-minute quiet window; never seed a completed review
  // or backdate a coordinator observation to make the proof faster.
  for (let attempt = 0; attempt < 780 && dispatches.length < fixture.numbers.length; attempt++) {
    if (attempt % 60 === 0)
      console.log(`scheduled stale proof: awaiting real queue quiet window (${attempt}s)`);
    await wait(1000);
  }
  assert.deepEqual(dispatches.map((d) => d.item_number).sort(), fixture.numbers);
  assert.ok(
    Date.now() - enqueuedAt >= 600000,
    "ordinary automatic review quiet window was bypassed",
  );
  const records = [];
  for (const scenario of scenarios) {
    const { number, closeReason } = scenario;
    const dispatch = dispatches.find((d) => d.item_number === number);
    const runId = String(4000 + number);
    const tuple = {
      item_key: dispatch.queue_claim.item_key,
      lease_id: dispatch.queue_lease_id,
      lease_revision: dispatch.queue_claim.lease_revision,
      run_id: runId,
      run_attempt: 1,
    };
    const claimed = await post("exact-review/claim", tuple);
    assert.equal(claimed.claimed, true);
    tuple.claim_generation = claimed.claim_generation;
    const decision = claimed.decision;
    assert.equal(decision.sourceAction, "scheduled_normal_backfill");
    assert.equal(isExplicitReviewRequest(decision), false);
    assert.equal(decision.publicationPolicy, number === 81 ? undefined : "scheduled_stale_pr_only");
    const work = join(root, String(number));
    mkdirSync(join(work, "artifacts/event"), { recursive: true });
    for (const name of ["scripts", "src", "dist"])
      symlinkSync(join(source, name), join(work, name));
    const env = {
      GITHUB_RUN_ID: runId,
      EXACT_REVIEW_ITEM_KEY: tuple.item_key,
      EXACT_REVIEW_LEASE_ID: tuple.lease_id,
      EXACT_REVIEW_LEASE_REVISION: String(tuple.lease_revision),
      EXACT_REVIEW_CLAIM_GENERATION: String(tuple.claim_generation),
      EXACT_REVIEW_DECISION: JSON.stringify(decision),
      TARGET_REPO: repo,
      ITEM_NUMBER: String(number),
      EXACT_REVIEW_WORK_ROOT: work,
      CLAWSWEEPER_CODE_ROOT: source,
      EXACT_EVENT_PUBLICATION: "true",
      EXACT_REVIEW_BATCH_ITEM_KEY: tuple.item_key,
      EXACT_REVIEW_BATCH_REVISION: String(tuple.lease_revision),
      EXACT_REVIEW_BATCH_CLAIM_GENERATION: String(tuple.claim_generation),
      EXACT_REVIEW_BATCH_MUTATION_OUTPUT: join(work, "direct.json"),
      EXACT_REVIEW_PUBLICATION_ARTIFACT_DIR: ".artifacts/exact-review-bundle/review",
      REVIEW_ONLY: "true",
    };
    const live = await command(
      process.execPath,
      [join(source, "dist/repair/workflow-utils.js"), "exact-review-admission"],
      {
        ...env,
        CLAIM_DECISION: JSON.stringify(decision),
        CLAIM_TARGET_BRANCH: "main",
        CLAWSWEEPER_PUBLIC_GH_TOKEN: "synthetic-only-token",
      },
      work,
    );
    assert.match(live.stdout, /^proceed=true$/m);
    const lease = JSON.parse(
      (
        await command(
          process.execPath,
          [
            join(source, "dist/clawsweeper.js"),
            "reserve-review-lease",
            "--target-repo",
            repo,
            "--item-number",
            String(number),
            "--review-timeout-ms",
            "60000",
          ],
          env,
          work,
        )
      ).stdout,
    );
    assert.equal(lease.status, "posted");
    const read = async (path) => JSON.parse((await command("gh", ["api", path], env, work)).stdout);
    const issue = await read(`repos/${repo}/issues/${number}`);
    const pull = await read(`repos/${repo}/pulls/${number}`);
    const issueComments = await read(`repos/${repo}/issues/${number}/comments`);
    const timeline = await read(`repos/${repo}/issues/${number}/timeline`);
    const query = reviewedPrActivityCursorV2Query(...repo.split("/"), [number]);
    const activity = JSON.parse(
      (await command("gh", ["api", "graphql", "-f", `query=${query}`], env, work)).stdout,
    );
    const parsed = reviewedPrActivityCursorsV2FromGraphql(activity, [number]);
    assert.deepEqual(parsed.failures, {});
    const cursor = parsed.cursors[String(number)];
    assert.ok(cursor);
    const reviewedAt = new Date().toISOString();
    const revision = itemSourceRevisionSha256(issue, issueComments);
    const readReceipt = {
      number,
      observedAt: reviewedAt,
      issue,
      pull,
      comments: issueComments,
      timeline,
      activity,
      revision,
      cursor,
    };
    writeFileSync(
      join(output, `stale-${number}-review-reads.json`),
      JSON.stringify(readReceipt, null, 2),
    );
    const fields = {
      number,
      repository: repo,
      type: "pull_request",
      title: issue.title,
      reviewed_at: reviewedAt,
      item_created_at: issue.created_at,
      item_updated_at: issue.updated_at,
      state_at_review: "open",
      review_status: "complete",
      local_checkout_access: "verified",
      local_checkout_access_source: "runner_preflight_v1",
      decision: "close",
      close_reason: closeReason,
      action_taken: "proposed_close",
      confidence: "high",
      triage_priority: "P2",
      author_association: issue.author_association,
      labels: JSON.stringify(issue.labels.map((l) => l.name)),
      item_source_revision: revision,
      // Derive the synthetic model report's snapshot from the captured reads;
      // the real publisher still requires and validates its ordinary evidence.
      item_snapshot_hash: itemSnapshotHash(
        {
          repo,
          number,
          kind: "pull_request",
          title: issue.title,
          url: issue.html_url,
          createdAt: issue.created_at,
          updatedAt: issue.updated_at,
          author: issue.user.login,
          labels: issue.labels.map((label) => label.name),
        },
        { issue, pull, comments: issueComments, timeline, activity },
      ),
      review_activity_cursor: cursor,
      pull_head_sha: pull.head.sha,
      review_lease_owner: lease.owner,
      review_lease_comment_id: lease.commentId,
      ...(decision.publicationPolicy ? { publication_policy: decision.publicationPolicy } : {}),
      work_candidate: "none",
      work_status: "none",
      item_category: "bug",
    };
    const closeComment = `Closing this synthetic PR under ${closeReason}: its old failing branch has not received the requested proof or fixes.`;
    const report = withReviewRecord(
      `---\n${Object.entries(fields)
        .map(([k, v]) => `${k}: ${v}`)
        .join(
          "\n",
        )}\n---\n\n## Summary\n\nOld failing branch without proof.\n\n## Close Comment\n\n${closeComment}\n`,
      {
        decision: "close",
        closeReason,
        confidence: "high",
        itemCategory: "bug",
        summary: "Old failing branch without proof.",
        localCheckoutAccess: "verified",
        workCandidate: "none",
        workConfidence: "high",
        closeComment,
        evidence: [
          {
            repo,
            label: "inactivity",
            file: null,
            line: null,
            command: null,
            sha: null,
            detail:
              "Old source-linked workflow and failing current-head checks; dated proof request for the stalled-unproven case.",
          },
        ],
        realBehaviorProof: {
          status: "missing",
          evidenceKind: "not_applicable",
          needsContributorAction: true,
          summary: "The old branch still has no requested real-behavior proof.",
        },
        prRating: {
          overallTier: "D",
          proofTier: "F",
          patchTier: "D",
          summary: "Stalled branch with failing checks and no proof.",
          nextSteps: ["Provide real-behavior proof and green checks."],
        },
      },
    );
    const reportPath = join(work, `artifacts/event/${number}.md`);
    writeFileSync(reportPath, report);
    writeFileSync(join(output, `stale-${number}-producer.md`), report);
    reviewCounts.set(number, 1);
    requestReviewCounts.set(runId, 1);
    const bundleDir = join(work, ".artifacts/exact-review-bundle");
    await command(
      process.execPath,
      [join(source, "dist/repair/exact-review-bundle-cli.js"), "create"],
      {
        ...env,
        EXACT_REVIEW_BUNDLE_DIR: bundleDir,
        EXACT_REVIEW_REPORT_PATH: reportPath,
        EXACT_REVIEW_GENERATION_ATTEMPT: "1",
        EXACT_REVIEW_PRODUCER_JOB: "event-review-apply",
        EXACT_REVIEW_PROTOCOL_VERSION: "2",
        EXACT_REVIEW_TARGET_REPO: repo,
        EXACT_REVIEW_TARGET_BRANCH: "main",
        EXACT_REVIEW_ITEM_NUMBER: String(number),
        EXACT_REVIEW_ITEM_KIND: "pull_request",
        EXACT_REVIEW_LIVE_PROCEEDED: "true",
        EXACT_REVIEW_LIVE_TERMINAL_NOOP: "false",
        EXACT_REVIEW_LIVE_TERMINAL_MISSING: "false",
        EXACT_REVIEW_LIVE_GUARDED_OPEN: "false",
      },
    );
    const published = await command(
      process.execPath,
      [join(source, "dist/repair/publish-event-result.js")],
      env,
      work,
    );
    const mutation = JSON.parse(readFileSync(env.EXACT_REVIEW_BATCH_MUTATION_OUTPUT, "utf8"));
    assert.equal(mutation.kind, "eligible", JSON.stringify(mutation));
    assert.equal(items.get(number).state, "open", "review publisher must not close");
    assert.equal(fixture.effects.length, 0);
    const completion = comments
      .get(number)
      .filter((c) => c.body.includes("clawsweeper-review-version"));
    assert.equal(completion.length, 1);
    assert.ok(completion[0].body.includes(`sha=${pull.head.sha}`));
    assert.ok(completion[0].body.includes(`source_revision=${revision}`));
    assert.equal(
      comments.get(number).filter((c) => c.body.includes("clawsweeper-close-applied")).length,
      0,
    );
    const githubOutput = join(work, "canonical-output");
    await command(
      process.execPath,
      [join(source, "dist/repair/exact-review-direct-publication.js")],
      {
        ...env,
        EXACT_REVIEW_DIRECT_MUTATION_OUTPUT: env.EXACT_REVIEW_BATCH_MUTATION_OUTPUT,
        EXACT_REVIEW_DIRECT_REVISION: String(tuple.lease_revision),
        EXACT_REVIEW_DIRECT_SOURCE_ACTION: decision.sourceAction,
        GITHUB_OUTPUT: githubOutput,
      },
    );
    const receipt = readFileSync(githubOutput, "utf8");
    assert.match(receipt, /^accepted=true$/m);
    assert.match(receipt, /^superseded=false$/m);
    assert.match(receipt, /^fallback=false$/m);
    const lifecycleScript = join(output, `stale-${number}-lifecycle.sh`);
    writeFileSync(lifecycleScript, lifecycle.run);
    await command(
      "bash",
      [lifecycleScript],
      {
        ...env,
        TARGET_BRANCH: "main",
        FENCE_KEY: tuple.item_key,
        REVISION: String(tuple.lease_revision),
        CLAIM_DECISION: JSON.stringify(decision),
        CLAWSWEEPER_COMMENT_LOOKBACK_MINUTES: "180",
        CLAWSWEEPER_COMMENT_MAX_COMMENTS: "1000",
        DIRECT_PUBLICATION_SUPERSEDED: "false",
        DIRECT_OUTCOME: env.EXACT_REVIEW_BATCH_MUTATION_OUTPUT,
        GITHUB_OUTPUT: join(work, "lifecycle-output"),
      },
      work,
    );
    const canonical = await readCanonical(number);
    for (const line of [
      `pull_head_sha: ${pull.head.sha}`,
      `item_source_revision: ${revision}`,
      `review_activity_cursor: ${cursor}`,
      `review_comment_id: ${completion[0].id}`,
      ...(decision.publicationPolicy ? [`publication_policy: ${decision.publicationPolicy}`] : []),
    ])
      assert.ok(canonical.content.split("\n").includes(line), line);
    writeFileSync(join(output, `stale-${number}-canonical.md`), canonical.content);
    writeFileSync(join(output, `stale-${number}-review-comment.md`), completion[0].body);
    const repeated = await post("exact-review/enqueue", {
      delivery_id: `stale-completed-review-${number}`,
      decision,
    });
    assert.equal(repeated.deduped, true);
    assert.equal(repeated.dedupe_reason, "review_request_required");
    records.push({
      ...scenario,
      work,
      canonical,
      decision,
      tuple,
      reviewedAt,
      revision,
      cursor,
      completionId: completion[0].id,
    });
    observations.push({
      scenario: "scheduled stale review publication",
      number,
      publicationPolicy: decision.publicationPolicy ?? "ordinary",
      tuple,
      receipt,
      repeatedOffer: repeated,
      publisher: published,
      closeDuringPublication: false,
    });
  }
  assert.equal(fixture.effects.length, 0);
  // These arrive after valid publication: apply must independently re-read both
  // protections rather than rely on the review-time snapshot.
  comments.get(83).push({
    id: 9083,
    node_id: "IC_fixture_9083",
    user: { login: "clawsweeper[bot]", type: "Bot" },
    author_association: "NONE",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    body: `<!-- clawsweeper-security:security-sensitive item=83 sha=${pulls.get(83).head.sha} -->`,
  });
  items.get(84).labels.push({ name: "no-stale" });
  pulls.get(84).labels = items.get(84).labels;
  // This is the ordinary background apply, without exact-event publication,
  // manual authority, dry-run, or any human-signoff grant.
  const scenarioFailures = [];
  for (const record of records) {
    const { number, work, closes, name, closeReason } = record;
    try {
      const applyRoot = join(work, "background");
      const itemsDir = join(applyRoot, "items");
      const closedDir = join(applyRoot, "closed");
      mkdirSync(itemsDir, { recursive: true });
      writeFileSync(join(itemsDir, `${number}.md`), record.canonical.content);
      const applyReport = join(applyRoot, "apply-report.json");
      const traceStart = trace.length;
      const applied = await command(
        process.execPath,
        [
          join(source, "dist/clawsweeper.js"),
          "apply-decisions",
          "--target-repo",
          repo,
          "--items-dir",
          itemsDir,
          "--closed-dir",
          closedDir,
          "--plans-dir",
          join(applyRoot, "plans"),
          "--report-path",
          applyReport,
          "--item-number",
          String(number),
          "--apply-kind",
          "pull_request",
          "--apply-close-reasons",
          "abandoned_pr,stalled_unproven_pr",
          "--limit",
          "1",
          "--skip-dashboard",
          "--close-delay-ms",
          "0",
        ],
        {},
        work,
      );
      const entries = JSON.parse(readFileSync(applyReport, "utf8"));
      writeFileSync(
        join(output, `stale-${number}-apply.json`),
        JSON.stringify({ entries, command: applied }, null, 2),
      );
      assert.equal(items.get(number).state, closes ? "closed" : "open", JSON.stringify(entries));
      assert.equal(pulls.get(number).merged, false);
      assert.equal(existsSync(join(closedDir, `${number}.md`)), closes, JSON.stringify(entries));
      const closeouts = comments
        .get(number)
        .filter((c) => c.body.includes("clawsweeper-close-applied"));
      assert.equal(closeouts.length, closes ? 1 : 0);
      assert.equal(
        comments.get(number).filter((c) => c.body.includes("clawsweeper-review-version")).length,
        1,
      );
      assert.equal(dispatches.filter((d) => d.item_number === number).length, 1);
      if (closes) {
        assert.ok(
          entries.some((e) => e.action === "closed"),
          JSON.stringify(entries),
        );
        assert.equal(existsSync(join(itemsDir, `${number}.md`)), false);
        const archived = readFileSync(join(closedDir, `${number}.md`), "utf8");
        writeFileSync(join(output, `stale-${number}-archived.md`), archived);
        writeFileSync(join(output, `stale-${number}-closeout.md`), closeouts[0].body);
        assert.match(archived, /^action_taken: closed$/m);
        assert.match(archived, /^applied_at: /m);
      } else {
        const reason = entries.map((e) => e.reason).join("\n");
        assert.match(
          reason,
          number === 83 || number === 84
            ? /^stale PR close is outside the reviewed scope or has an independent hold$/
            : /human|activity/i,
        );
      }
      const reads = trace
        .slice(traceStart)
        .filter((entry) => entry.method === "GET" || entry.readOnlyGraphql);
      assert.ok(
        reads.some((entry) => entry.path === `/repos/${repo}/issues/${number}`),
        "background apply must re-read the live item",
      );
      if (closes) {
        assert.ok(reads.some((entry) => entry.path === `/repos/${repo}/pulls/${number}`));
        assert.ok(reads.some((entry) => entry.path === `/repos/${repo}/issues/${number}/comments`));
        assert.ok(reads.some((entry) => entry.path.endsWith("/actions/runs")));
        assert.ok(reads.some((entry) => entry.path.endsWith("/check-runs")));
      }
      observations.push({
        scenario: "automatic scheduled stale apply",
        number,
        name,
        closeReason,
        publicationPolicy: record.decision.publicationPolicy ?? "ordinary",
        result: entries,
        state: items.get(number).state,
        archived: closes,
        closeoutCommentId: closeouts[0]?.id,
        freshReadCount: reads.length,
      });
    } catch (error) {
      const failure = { number, name, message: error.message, stack: error.stack };
      scenarioFailures.push(failure);
      observations.push({ scenario: "failed scheduled stale apply", ...failure });
      writeFileSync(join(output, `stale-${number}-failure.json`), JSON.stringify(failure, null, 2));
    }
  }
  assert.deepEqual(scenarioFailures, [], "all independent apply scenarios must pass");
  assert.deepEqual(
    fixture.effects.map((e) => e.number),
    [81, 82, 86],
  );
  assert.deepEqual(
    Object.fromEntries(reviewCounts),
    Object.fromEntries(fixture.numbers.map((n) => [n, 1])),
  );
  assert.equal(trace.filter((entry) => entry.forbidden).length, 0);
  // Restricted items cannot acquire label/repair/merge or branch writes. The
  // ordinary control's validated metadata writes are recorded separately.
  const unexpected = trace.filter((entry) => {
    if (
      !["POST", "PATCH", "PUT", "DELETE"].includes(entry.method) ||
      "status" in entry ||
      entry.path.startsWith("/queue/") ||
      entry.readOnlyGraphql ||
      entry.ordinaryMetadata ||
      entry.fixtureClose
    )
      return false;
    return !(
      /^\/repos\/openclaw\/openclaw\/issues\/(?:\d+\/comments|comments\/\d+)$/.test(entry.path) ||
      entry.path === "/repos/openclaw/clawsweeper/dispatches" ||
      entry.path === "/app/installations/999/access_tokens" ||
      entry.path === `/repos/${repo}/labels` ||
      /^\/repos\/openclaw\/clawsweeper\/actions\/workflows\/(?:2342|repair-comment-router\.yml)\/dispatches$/.test(
        entry.path,
      )
    );
  });
  assert.deepEqual(unexpected, []);
  assert.equal(
    sourceIdentity().candidateSourceSha256,
    expected,
    "source changed during proof; rerun frozen candidate",
  );
  writeFileSync(
    join(output, "proof.json"),
    JSON.stringify(
      {
        identity,
        provider: process.env.MANUAL_PUBLICATION_PROVIDER,
        lease: process.env.MANUAL_PUBLICATION_LEASE,
        image: process.env.MANUAL_PUBLICATION_IMAGE,
        classification,
        runtime: "Wrangler local Durable Object/SQLite/R2 + stock GitHub CLI Unix socket",
        mode: "run-scheduled-stale",
        observations,
        effects: fixture.effects,
        ordinaryMetadataEffects: fixture.ordinaryMetadataEffects,
        reviewCounts: Object.fromEntries(reviewCounts),
        requestReviewCounts: Object.fromEntries(requestReviewCounts),
        forbiddenEffects: 0,
        quietWindowElapsedMs: Date.now() - enqueuedAt,
        limits: [
          "Synthetic GitHub HTTP data and model report output; actual planner, enqueuer, quiet-window queue, publisher, Worker canonical store, and non-dry background apply.",
          "The unlabelled control uses review-only publication to isolate background apply; its ordinary label sync and router dispatch are recorded separately. Boundary-policy publication uses the production review-only setting.",
          "Archive is the actual background apply filesystem archive; no production Worker archive upload or live GitHub mutation.",
          "No production credentials, Actions scheduling/provenance, model quality, or Cloudflare production durability claim.",
        ],
      },
      null,
      2,
    ),
  );
}
