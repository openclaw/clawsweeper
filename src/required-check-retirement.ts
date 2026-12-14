import { asRecord } from "./value-coerce.js";

type Row = Record<string, unknown>;

// Policy evidence, independent of any PR, run, date or reviewed head. The target's
// last change to the checker must still be the decision removing the obligation.
// https://github.com/openclaw/openclaw/commit/1d823ecb640480569c085fbe4706d194f4bd2001
const retiredRatchets = [
  {
    task: "test-lines",
    command: "check:test-lines-ratchet",
    checker: "scripts/check-test-lines-ratchet.mts",
    decision: "1d823ecb640480569c085fbe4706d194f4bd2001",
  },
];

export function retiredGateResults(
  repository: string,
  pr: number,
  head: string,
  base: string,
  nodes: Row[],
  read: (path: string) => unknown,
  maxPages: number,
): string[] {
  if (repository !== "openclaw/openclaw" || ![head, base].every((s) => /^[a-f0-9]{40}$/.test(s)))
    return [];
  const gateName = "openclaw/ci-gate";
  const gates = nodes.filter((n) => n.name === gateName && n.isRequired === true);
  const gate = gates[0];
  if (gates.length !== 1 || !gate || gate.conclusion !== "FAILURE") return [];
  const suite = asRecord(gate.checkSuite),
    wf = asRecord(suite.workflowRun);
  const id = wf.databaseId;
  if (!Number.isSafeInteger(id) || asRecord(suite.commit).oid !== head) return [];
  const get = (path: string) => asRecord(read("repos/" + repository + "/" + path));
  const run = get("actions/runs/" + String(id));
  if (
    run.id !== id ||
    run.event !== "pull_request" ||
    run.run_attempt !== wf.runAttempt ||
    run.workflow_id !== asRecord(wf.workflow).databaseId ||
    run.check_suite_id !== suite.databaseId ||
    run.head_sha !== head ||
    run.path !== ".github/workflows/ci.yml" ||
    run.conclusion !== "failure"
  )
    return [];
  function jobs(r: Row) {
    if (
      asRecord(r.repository).full_name !== repository ||
      r.status !== "completed" ||
      !Number.isSafeInteger(r.run_attempt)
    )
      return [];
    // https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt (checked 2026-12-14)
    const path = `actions/runs/${Number(r.id)}/attempts/${Number(r.run_attempt)}/jobs?per_page=100`;
    const rows: Row[] = [];
    let total: number | undefined;
    for (let page = 1; page <= maxPages; page++) {
      const response = get(`${path}&page=${page}`);
      if (
        typeof response.total_count !== "number" ||
        !Array.isArray(response.jobs) ||
        !response.jobs.length
      )
        return [];
      total ??= response.total_count;
      if (response.total_count !== total) return [];
      rows.push(...response.jobs.map(asRecord));
      if (rows.length >= total) break;
    }
    if (rows.length !== total) return [];
    return new Set(rows.map((j) => j.id)).size === rows.length &&
      rows.every(
        (j) =>
          Number.isSafeInteger(j.id) &&
          j.run_id === r.id &&
          j.run_attempt === r.run_attempt &&
          j.head_sha === r.head_sha &&
          j.status === "completed",
      )
      ? rows
      : [];
  }
  const failures = jobs(run).filter(
    (j) => !["success", "neutral", "skipped"].includes(String(j.conclusion)),
  );
  const aggregate = failures.find((j) => j.name === gateName && j.id === gate.databaseId);
  const leaf = failures.find((j) => j.name === "checks-fast-baseline-ratchets");
  if (
    failures.length !== 2 ||
    !leaf ||
    !failures.every((j) => j.conclusion === "failure") ||
    !aggregate
  )
    return [];
  const actions = asRecord(read("apps/github-actions"));
  if (
    !actions.id ||
    actions.html_url !== "https://github.com/apps/github-actions" ||
    actions.id !== asRecord(suite.app).databaseId
  )
    return [];
  function diagnostics(job: Row, step: string) {
    // Job-level failures also cover unsuccessful cleanup and post-job actions.
    if (!Array.isArray(job.steps)) return [];
    const failedSteps = job.steps
      .map(asRecord)
      .filter(
        (s) =>
          s.status !== "completed" ||
          !["skipped", "success", "neutral"].includes(String(s.conclusion)),
      );
    if (
      failedSteps.length !== 1 ||
      failedSteps[0]?.name !== step ||
      failedSteps[0].status !== "completed" ||
      failedSteps[0].conclusion !== "failure"
    )
      return [];
    const path = "check-runs/" + Number(job.id);
    const check = get(path),
      output = asRecord(check.output);
    if (
      check.id !== job.id ||
      check.name !== job.name ||
      check.head_sha !== head ||
      asRecord(check.app).id !== actions.id ||
      asRecord(check.check_suite).id !== suite.databaseId ||
      check.conclusion !== "failure" ||
      output.summary ||
      output.text
    )
      return [];
    const annotations = read(`repos/${repository}/${path}/annotations?per_page=100`);
    if (!Array.isArray(annotations) || annotations.length !== output.annotations_count) return [];
    const errors = annotations
      .map(asRecord)
      .filter((a) => a.annotation_level === "failure")
      .map((a) => a.message);
    const exit = errors.indexOf("Process completed with exit code 1.");
    if (exit !== -1) errors.splice(exit, 1);
    return errors;
  }
  const causes = diagnostics(aggregate, "Verify selected CI lanes");
  if (
    causes.length !== 1 ||
    causes[0] !== "checks-baseline-ratchets finished with failure (selected=true)"
  )
    return [];
  const errors = diagnostics(leaf, "Run baseline ratchets");
  const record = retiredRatchets.find((r) => errors.includes(r.task + " failed (exit 1)"));
  if (!record || errors.length !== 2 || !errors.includes("baseline-ratchets failed (exit 1)"))
    return [];

  const history = read(`repos/${repository}/commits?sha=${base}&path=${record.checker}&per_page=1`);
  if (!Array.isArray(history) || asRecord(history[0]).sha !== record.decision) return [];
  const runner = "scripts/ci-baseline-ratchets.mts";
  const contents = (path: string, ref: string) => get(`contents/${path}?ref=${ref}`);
  const runnerSha = contents(runner, record.decision).sha;
  if (!runnerSha || contents(runner, base).sha !== runnerSha) return [];
  const script = (rev: string) => {
    const payload = contents("package.json", rev);
    if (typeof payload.content !== "string" || payload.encoding !== "base64") return;
    try {
      return asRecord(
        asRecord(JSON.parse(Buffer.from(payload.content, "base64").toString())).scripts,
      );
    } catch {
      return;
    }
  };
  const before = script(head),
    current = script(base);
  if (
    !before ||
    !current ||
    !String(before[record.command]).endsWith(" " + record.checker) ||
    Object.hasOwn(current, record.command) ||
    before["check:baseline-ratchets"] !== current["check:baseline-ratchets"] ||
    !String(current["check:baseline-ratchets"]).endsWith(" " + runner)
  )
    return [];
  // GitHub caps comparison files at 300. A full page cannot prove complete scope.
  // https://docs.github.com/en/rest/commits/commits#compare-two-commits (checked 2026-12-13).
  const comparison = get(`compare/${base}...${head}?per_page=100`);
  if (
    asRecord(comparison.base_commit).sha !== base ||
    !Array.isArray(comparison.commits) ||
    comparison.total_commits !== comparison.commits.length ||
    asRecord(comparison.commits.at(-1)).sha !== head ||
    !Array.isArray(comparison.files) ||
    !comparison.files.length ||
    comparison.files.length >= 300 ||
    comparison.files
      .map(asRecord)
      .some(
        (f) =>
          typeof f.filename !== "string" ||
          [f.filename, f.previous_filename].some(
            (name) =>
              typeof name === "string" &&
              /^(?:package\.json$|(?:scripts|config|\.github)\/)/.test(name),
          ),
      )
  )
    return [];

  const retired = ["check-run:" + Number(gate.databaseId)];
  // A separate status can share the failure only when its trusted publisher
  // explicitly reported CI alone and neither companion required approval.
  const statuses = nodes.filter((n) => n.context === gateName);
  const status = statuses[0],
    prefix = `PR #${pr}: `;
  const issued = (n: Row) =>
    asRecord(n.creator).__typename === "Bot" && asRecord(n.creator).url === actions.html_url;
  if (
    statuses.length !== 1 ||
    !status ||
    !issued(status) ||
    status.state !== "FAILURE" ||
    status.description !== prefix + "CI must complete successfully; review updates automatically"
  )
    return retired;
  const link = Number(String(status.targetUrl).split("/").at(-1));
  if (
    !Number.isSafeInteger(link) ||
    status.targetUrl !== `https://github.com/${repository}/actions/runs/${link}`
  )
    return retired;
  const publisher = get("actions/runs/" + link);
  if (
    publisher.id !== link ||
    publisher.event !== "workflow_run" ||
    publisher.run_attempt !== 1 ||
    publisher.path !== ".github/workflows/security-review.yml" ||
    publisher.head_branch !== "main" ||
    publisher.conclusion !== "success"
  )
    return retired;
  const bindings = jobs(publisher).filter(
    (j) => j.name === `review (${pr}, ${head}, ${Number(id)}, ${Number(run.run_attempt)})`,
  );
  const job = bindings[0];
  if (
    bindings.length !== 1 ||
    !job ||
    job.conclusion !== "success" ||
    !Array.isArray(job.steps) ||
    !job.steps
      .map(asRecord)
      .some((s) => s.name === "Enforce security review" && s.conclusion === "success")
  )
    return retired;
  const time = Date.parse(String(status.createdAt)),
    start = Date.parse(String(job.started_at));
  if (
    !(
      Date.parse(String(run.updated_at)) <= time &&
      start <= time &&
      time <= Date.parse(String(job.completed_at))
    )
  )
    return retired;
  for (const [context, message] of [
    ["openclaw/dependency-review", "No dependency changes require review."],
    ["openclaw/security-sensitive-review", "No sensitive product changes"],
  ]) {
    const rows = nodes.filter((n) => n.context === context),
      s = rows[0];
    if (
      rows.length !== 1 ||
      !s ||
      !issued(s) ||
      s.targetUrl !== status.targetUrl ||
      s.state !== "SUCCESS" ||
      s.description !== prefix + String(message) ||
      !(start <= Date.parse(String(s.createdAt)) && Date.parse(String(s.createdAt)) <= time)
    )
      return retired;
  }
  return [...retired, "status:" + String(status.id)];
}
