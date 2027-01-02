# Intake triage

- Status: active by default with native OpenAI authentication
- Owner: ClawSweeper maintainers
- Source of truth: `src/intake-triage-contract.ts`, `src/intake-triage-api.ts`, `src/intake-triage-decisions.ts`, `src/intake-triage-workflow.ts`, `.github/workflows/sweep.yml`; independent PR classification: `src/pr-classification.ts`, `src/pr-classification-workflow.ts`, `.github/workflows/pr-classification.yml`, `dashboard/worker.ts`
- Last verified: 2026-11-23; intake configuration and ordering covered by intake/sweep tests; independent classification covered by focused API, workflow and webhook tests plus its controlled runtime proof
- Update when: credentials, model defaults, questions, input limits, backends, provisional labels, or workflow ordering change

Intake classifies the author's submission before source review. It answers three
bounded questions: request category, whether trigger steps are supplied, and
whether version and environment are supplied. On a pull request, a tested product
commit counts as the version; the relevant platform or runtime is still required.
Intake does not establish that a bug exists or that a patch is correct.

The ordinary Responses adapter works without the Decisions API. Both adapters
use the same packet and rubric. A caller must record request intent before a
billable request and record returned usage separately from full-review usage.
Missing credentials, timeouts, refusals and malformed output produce no labels.
An input scanner refusal propagates and must not trigger another backend.

The packet includes only repository, item number, kind, title and body. It is
limited to 12 KB; oversized submissions abstain rather than silently truncate.
No source checkout, comments, tools or full-review prompt is sent. Each request
has a 20-second deadline, a 32 KB response limit, and no application retry.
Both adapters default to `gpt-6-luna`. Responses uses strict structured output
and disables response storage.

Labels in the finite `clawsweeper:intake:*` family are preliminary. They never
set priority, impact, reproduction proof, good-first-issue eligibility, maturity,
merge risk, or readiness. Only issues can receive `clawsweeper:intake:needs-repro`.
Pull request reproduction evidence can be in the patch, discussion, or linked
results beyond what intake reads. Normal completed-review publication removes
preliminary labels. Intake must not satisfy review requests or populate review caches.

Adding a cheap call before a full review adds spend. Cost savings require moving
an existing metadata task to intake, not counting both calls as a saving.

The default Decisions adapter calls `POST /v1/decisions` with the selected model and
three choice questions. It validates names, choices, complete distributions,
finite probabilities, and refusals. Native choice distributions are retained
separately; Responses does not invent matching confidence values. No probability
threshold is presented as calibrated without labeled production examples.

See the [official Decisions contract](https://developers.openai.com/api/docs/guides/decisions).
Decisions failures abstain. They do not automatically spend on Responses or
resubmit scanner-refused content. The ordinary Responses adapter remains an
independent path for deployments without Decisions access.

## Hosted enablement and lifecycle

Intake uses the existing repository secret `OPENAI_API_KEY` and is enabled by
default in native OpenAI modes. The separate OpenClaw runner can use the same
key. Private ClawRouter Codex routes keep upstream keys withheld; their workload
credential is never forwarded to the public OpenAI API. An absent native key
disables intake without model, GitHub, queue or ledger work.

The default backend is `decisions` and the default model is `gpt-6-luna`. Set
the repository variable `CLAWSWEEPER_DECISION_MODEL` to override the model, or
to `off` to disable intake. Unset and blank values use the default. This model
is independent of the full-review model; the selected value is sent to the
provider and recorded in the paid inference intent.

Set `CLAWSWEEPER_INTAKE_BACKEND=responses` to use ordinary Responses without
Decisions access. The model must be supported by the selected API. Unsupported
models abstain without an automatic cross-backend retry.

For admitted exact reviews, intake runs after the review-in-progress reservation
and trusted scanner setup, before target-source checkout and review hydration.
Held or superseded reservations skip runner and target-source preparation.
Its preliminary labels remain visible during target-source preparation and the
full review. This is a bounded serial intake phase, not a second background
writer. Oversized metadata-only reviews skip it, and so does an item that
already carries a published ClawSweeper review comment or a final issue classification
(priority, impact, maturity, or issue rating) that the ClawSweeper App applied
before posting its comment: its intake labels would only
be removed again by that review's publisher, and each removal looked like new
source activity. A failed optional phase does not block full review. The automatic acknowledgement changes to reviewing only
after source preparation succeeds.

The publisher checks the queue lease/generation and unchanged item snapshot
before each label-definition or item write. Only the six known intake labels
can change; all other labels stay owned by their existing publishers. Request
intent, usage and mutation receipts use a distinct intake operation in the
existing action ledger. Interrupted writes are finalized as unknown outcomes,
even when the later full review succeeds. They never complete a review request
or its cache.

Enabled intake that may write invalidates the earlier PR-admission handoff even after an
uncertain write or process failure, so source review hydrates current labels
and timestamps. Only a current complete review removes preliminary labels,
through the existing guarded label batch. Failed, stale and incomplete reviews
leave them explicitly preliminary. There is no automatic cross-backend retry.

## Independent PR priority classification

Priority/impact classification is a separate lane, not the intake phase above.
The authenticated GitHub App webhook dispatches
`.github/workflows/pr-classification.yml` for public hosted PRs on opened,
reopened, edited and ready-for-review events, before maintainer opt-in and full
review admission. Drafts and review-skipped maintainer PRs are eligible. Existing
priority labels, closed/locked PRs, and label/push events do not dispatch it.
The target OIDC review dispatcher does not start this lane. There is no backlog
sweep or automatic retry of failed dispatches; the workflow can be dispatched
manually for an eligible PR. Review admission itself is unchanged.

Dispatch runs as a Worker `waitUntil` task: neither classification token acquisition
nor the dispatch response is awaited by review admission or webhook acknowledgement.
Dispatch failures are advisory and caught independently. The standalone workflow
has its own `pr-classification-*` concurrency group, not a review queue lease or
sweep concurrency slot, so a classification run does not gate or cancel a review.
Both lanes still share GitHub API limits and hosted Actions account capacity.

The workflow checks current PR metadata again and fills a missing P0–P3 priority
and supported `impact:*` labels from the existing taxonomy. Existing priorities
are never replaced; if any impact classification exists, it is preserved without
adding competing impacts. Other labels are untouched. This lane owns PR priority
and impact classification: full PR review neither requests these fields nor
publishes or removes these labels, including when replaying an older review report.
Issue review retains its existing classification rubric. Finding severity,
merge-risk, proof and readiness remain full-review responsibilities.
This lane inspects the diff and limited source context for classification, but never
posts a review verdict/comment, marks proof/readiness, completes a review
request, or populates a review cache.

It uses `gpt-6-luna` by default, independent of the review and intake models.
Set repository variable `CLAWSWEEPER_CLASSIFICATION_MODEL` to override it or
`off` to disable it. The existing `OPENAI_API_KEY` secret is required.
The initial packet contains title/body, pinned head/base SHAs, and changed-file
patches. There is no file-count cap: the diff is capped by bytes instead (160 KB,
less any space a long title/body needs within the 180 KB packet). A larger diff is
truncated rather than failing the job: listing stops at the budget, the boundary
patch keeps its longest fitting prefix (`patch_truncated`), and the diff records
`changed_files`, `included_files`, `truncated` and a note telling the model not to
assume omitted changes are harmless. Source tools read only the listed files.
Missing binary patches are explicit. Only a title/body that leaves under 1 KB for
the diff is a hard source limit.
The model must inspect source through at least one read-only tool before returning
a classification. It identifies any change to sign-in or credential use, provider
routing, model selection, or SecretRef resolution separately from other impacts.
The classifier derives `impact:auth-provider` from that answer. Selecting an agent
or workspace qualifies only if the patch also changes provider or model selection
or another qualifying operation. Recovery text after a credential refusal, input
limits, and request formatting for an already selected model do not qualify on
their own.
`read_file` reads 120 lines and `search_file` finds literal text
in a changed file, at the pinned head or base revision. A call the source policy
refuses (an unlisted path, a missing revision, a bad range, or an unsupported
file) returns its fixed error to the model, which can correct the call or
classify without it; fetch and integrity failures still abort. No PR code executes;
there is no shell, arbitrary network tool, or unpinned file access.

At most three sequential tool calls and four Responses requests share a 120-second
scan/request budget; each request allows 1,536 output tokens. File and tool-result
byte limits bound context. Trusted secret scanning covers every outbound payload,
including tool results. Requests use strict finite JSON, no stored responses,
no per-request retry, and no model fallback. The workflow permits one fresh
classification attempt after a two-second delay for pre-publication snapshot/source
drift or provider rate-limit/server/transport/timeout failures (at most two attempts,
each with the bounds above). It rereads PR metadata and source and skips inference
if priority has since appeared. Hard source limits, scanner refusal, malformed output,
unknown errors, and any attempted mutation are not retried. Early failures emit
sanitized diagnostic receipts before inference; source-limit failures remain
unclassified. Missing context, unclear, refused,
malformed or unavailable results publish no labels. This is diff-aware preliminary
prioritization, not a full code review or correctness/accuracy guarantee. Actions
startup and scanner setup add overhead beyond inference. Aggregate usage includes
all model turns; the earlier metadata-only benchmark does not price this lane.

Runs serialize per PR and reread metadata before paid inference and each label
write. Base/head/title/body/state drift, or a priority/impact label change, aborts that
attempt’s publication. Other labels and `updated_at` bumps from bots labeling or
commenting on a new PR are ignored. This uses the existing
freshness guards, not a cross-writer transaction; concurrent human edits or full
reviews can still invalidate a run. Distinct action-ledger inference intent,
usage and mutation receipts exclude title/body/diff/tool/prompt/output text. An uncertain
mutation is not blindly retried. Deployment requires the workflow on main, the
Worker dispatch change, and the existing App's Actions-write permission on
`openclaw/clawsweeper` and label-write permissions on the target.

### Classification monitor contract

Select the JSON object with `terminal` from the classification step, once per
completed CLI invocation. Ignore JSON warnings without `terminal`. `classification` and `labels` retain their existing meanings;
`terminal` is `published`, `labels_verified` (labels present after an ambiguous
write, without attributing publication), `expected_skip` (disabled, not open,
already classified, label capacity reached, unchanged, unclear, model refusal or
scanner findings), `invalid`, `unavailable`, `timeout`, `drift`,
`setup_failure`, `classification_failure` or `publication_failure`. Use `classification`
for the specific skip. With the model enabled, a missing API key reports `setup_failure`
with `diagnostic: "missing-key"`. Explicit `off` remains `expected_skip` even without
a key. Both retain `classification: "disabled"` and exit 0. Scanner errors other than findings report `classification_failure`
with `classification: "refused"`, `diagnostic: "input-scan"` and a bounded `reason`
(exit 0, no further dispatch). Thrown workflow errors report `classification: "failed"`
and no confirmed labels; publication failure does not prove no mutation occurred.
Unavailable and timeout outcomes exit 1 but retain `classification: "unavailable"`
and `classification: "timeout"` respectively. Malformed model tool arguments report
`terminal: "invalid"` and `reason: "tool-arguments"` but retain the legacy
`classification: "unavailable"` and exit 1 without invoking the tool.
Optional `diagnostic` and `reason` are bounded codes, not provider text.
For `reason: "answer-schema"`, the warning and terminal JSON also report the first
failed rule as `schemaReason` (for example, `impact-enum`, `duplicate-impact` or
`blocker-priority`), never the rejected value. Both `classification` and `terminal`
remain `invalid`; there is no retry or label attempt.
Drift
warnings identify the attempt, phase (source acquisition, inference or publication)
and changed field names only. A recovered warning is not a terminal outcome.

For a completed Actions attempt without a CLI line, use job and step conclusions:
failed admission → `admission_failure`; failed setup before the classification
step → `setup_failure`; skipped classifier after successful admission → `not_started`
(non-public, unresolved eligibility or disabled; do not infer which). Keep cancellation
and timeout distinct. Otherwise report missing evidence, never a publication or
expected skip. Track later receipt upload failures separately from label publication.

To reproduce the controlled runtime proof after building and installing the
trusted scanner, run `node scripts/prove-pr-classification.mjs`. It executes the
compiled workflow main in child processes against a loopback Responses service
and an executable GitHub fixture, with the real scanner, metadata reader,
label publisher and durable receipt path. The JSON trace defaults to
`.artifacts/pr-classification-proof.json` and covers missing-priority maintainer
classification, a no-spend repeat, refusal, source drift, locked and closed PRs.
It does not spend on a real model or change GitHub; model accuracy, actual costs,
hosted Actions startup and production deployment are outside this proof.
