# Independent ordinary reviews

- Status: active opt-in CLI contract; not enabled in hosted deployment
- Owner: ClawSweeper review maintainers
- Source of truth: `src/independent-reviews.ts`, `src/clawsweeper-review-item.ts`,
  `src/review-record.ts`, and the ordinary readiness/comment policies
- Verified scope: parallel implementation integrated with main `1e12ee7b0f9d8f3845973f85bb366a8822029e6c`;
  see the [controlled runtime proof](proof/independent-reviews.md)
- Update when: model selection, typed projection, record schema, readiness,
  output limits, or ordinary execution guards change

`review --review-models MODEL_A,MODEL_B` requests exactly two independent full
ordinary reviews running concurrently in independent workers. Both full results are retained;
there is no first-answer winner. Identifiers may be equal. The default runner is Codex;
`CLAWSWEEPER_RUNNER=openclaw` selects the existing native OpenClaw harness.
Both retain repository AGENTS discovery, scanner,
read-only checkout inspection, credentials, source validation and output budgets.
There is no new provider SDK, skill selector, coordinator setting, third
reviewer, consolidation model or generated consensus. The ordinary single-review
path and its policy hash are unchanged when the flag is absent. Supplying
`--review-models MODEL` selects that model through the same ordinary single-review
path, without workers, an aggregate record, or additional model calls. The selected
pair changes the opt-in policy hash; OpenClaw pairs also bind runner/high-thinking
identity, preventing reuse of a Codex-pair result for a native pair.
Legacy `--multi-review-config`/`CLAWSWEEPER_MULTI_REVIEW_CONFIG` and
coordinator JSON are rejected, not silently accepted or migrated.

Each review starts fresh, receives an independently cloned original context,
and has separate diagnostic/proof output. Neither receives the other's current answer.
The item deadline starts before both workers and is shared, not reset for either
review. Local `--codex-timeout-ms 0` remains unlimited. Both reviews are awaited,
including when one fails before the other completes. Both reviews share
the existing retained model-output pools, reserved before media admission; media
and report allowances and aggregate byte/file caps are not widened. Invalid output
fails that review without a repair-model turn in this mode. A completed pair
has exactly two ordinary review invocations; scanner/deadline failure can stop
earlier. No retry, rollout, apply or close is requested by this option.
Requested identifiers are recorded as requests only: the executed model remains
`unverified`. This is not evidence that two distinct actual models ran.

## Claude and Astra through native OpenClaw

```sh
CLAWSWEEPER_RUNNER=openclaw pnpm run review -- --local-range --base origin/main \
  --review-models openrouter/anthropic/claude-opus-5.5,openrouter/openai/gpt-6-astra
```

Each member selects its own provider-qualified model in its fresh native config
and CLI invocation, including its existing checkout inspection. An ambient
`CLAWSWEEPER_OPENCLAW_MODEL` cannot replace either member. Both full OpenClaw
reviews request `--thinking high`. Codex pairs retain their existing author
profile; single-review commands retain their existing model/effort selection.
OpenRouter refs contain a provider plus a slash-bearing model id, as documented
by the [native provider contract](https://docs.openclaw.ai/providers/openrouter).
The equivalent direct Anthropic/OpenAI refs require those routes' own already
admitted credentials; the command does not select a new account or fallback.

The two ordinary OpenClaw reviews keep their two existing model-backed read-only
checkout-inspection turns. These are capability checks, not a third review or a
consolidator. Their read receipts, credential allowlist, source guards, shared
deadline and aggregate output caps remain enforced. No shared Gateway state,
reviewer admin access, key copying, provider fallback or credential setup is added.

**Before enabling a real pair:** the isolated native processes must already have
an operator-authorized credential binding for the chosen provider. A protected
Gateway process-local sentinel is not proof of such a binding. Missing handoff
is an external prerequisite, not permission to expose a key or switch accounts.
The [native boundary proof](proof/independent-reviews.md#native-claudeastra-binding)
uses real OpenClaw config/client code with controlled loopback responses; it is
not live Claude/Astra reasoning qualification. No long-context variant is enabled
or qualified here. Preserve explicit native provider context settings and qualify
any separately requested context mode before enabling it; never relabel a default
context run as long-context proof.

## Pure typed policies

- Both required reviews must be complete, source-matching and checkout-verified.
  Missing, failed, duplicate, invalid or stale input cannot yield completion.
  The existing stored-record reader rejects malformed/nested independent records.
- Keep every original parsed Decision, including prose, findings, evidence,
  recommendations and maintainer packets, in the existing typed review record.
  Rendering reuses ordinary presentation in attributed Reviewer 1/Reviewer 2
  sections. Existing safety escaping/presentation remains; the reducer never
  rewrites or semantically deduplicates a review. Parsed strings round-trip
  byte-for-byte; this is not preservation of unsanitized raw transport bytes.
- Readiness runs each ordinary policy independently and appends all attributed
  blockers/holds without cross-review deduplication. Either required next step,
  product objection, security concern, proof block, or maintainer packet holds
  readiness. Typed categorical disagreements show each value and add a hold;
  agreement in these fields is not semantic agreement in prose.
- Priority is the most urgent typed priority; confidence is the least confident.
  Impact and merge-risk labels are sorted unions; maturity labels require both
  reviews. If a union exceeds the existing three-label schema budget, omit that
  aggregate label family and hold for reconciliation; retain both full originals.
  Existing schema and output limits are not widened or truncated to force success.
- Proof uses the conservative order `missing, mock_only, insufficient,
  not_applicable, sufficient, override`, ORs contributor-action flags and retains
  any insufficient data-compatibility assessment. Evidence kind is projected
  only when both agree. Existing host proof/override policy still applies.
- Each rating dimension uses `NA, F, D, C, B, A, S` (unknown stays unknown).
  Incorrect correctness survives either reviewer; correctness is positive only
  when both say correct. Security attention/concerns survive either reviewer.
- The aggregate never proposes closing or queues repair/work automation,
  regardless of agreement. Other narrative/complex assessments remain individual,
  not invented facts or a selected winner. This conservative mode can require
  more human reconciliation and approximately twice ordinary review work.

No queue, dashboard or canonical storage migration is included. The hosted
selection below remains opt-in and inactive until separately qualified.
This is an independent alternative to
https://github.com/openclaw/clawsweeper/pull/2079, not a replacement or closure.

## Stored-record upgrade and rollback contract

This is an **upgrade-only reader capability**, not backward-compatible data.
The existing `review_record` envelope remains version 1 for both ordinary and
paired records; a pair adds `decision.independentReviews`, containing both full
original parsed decisions. Version 1 alone therefore does not identify a
pair-capable reader. Ordinary historical records remain readable without a
migration. The strict reader at pinned main
`1e12ee7b0f9d8f3845973f85bb366a8822029e6c` rejects a pair with
`review_record: decision has unexpected keys: independentReviews`.
An older reader must not be used to update, backfill, apply, or republish these
reports: invalid-record cleanup can remove the typed record rather than preserve
the pair. Disabling selection is not a stored-data downgrade.

Before the first durable pair write, record and qualify a reviewed pair-capable
source SHA as the **reader rollback floor**, including every job that reads or
updates those reports, not only the review producer. Preserve a recoverable,
access-controlled pre-activation state snapshot through the existing state
owner, and retain subsequent pair reports and publication receipts unchanged.
This follows the reader-floor approach in [State storage](state-storage.md).
Do not infer compatibility from a version number or a successful ordinary review.

The supported non-destructive rollback is to disable future pair selection,
let already-selected producers finish or settle under their existing ownership
protocol, and retain a qualified pair-capable reader at or above that floor.
This needs neither record rewriting nor migration; both originals remain
available for rendering and audit. Stored pairs bypass review-cache reuse and
must receive fresh reviews rather than have nested source identities rewritten.
For local CLI use, retain the pair-capable build for reading existing pair output
even if subsequent commands omit `--review-models`.

A rollback below that floor is **not supported against pair-bearing state**.
There is no automatic lossless old-reader encoding or restore command in this
change. If an older binary is required, stop before deploying it and obtain
separate operator approval for one of these consequential alternatives:

- Backport and qualify the pair reader on the desired rollback binary, preserving
  the complete typed originals and all ordinary validation.
- Design and rehearse an owner-controlled restoration of pre-pair state, retaining
  the newer reports and receipts in a recoverable archive. Reconcile intervening
  writes, queue ownership, and already-published comments before resuming. A report
  file copy alone is not a canonical-store or publication rollback.

Never strip `independentReviews`, keep only an aggregate, or silently replace a
pair with an older report to satisfy an old parser. No such restoration,
backport, canonical migration, or hosted activation is performed by this change.
Hosted rollout remains **OFF** until the reader floor and recovery artifacts are
qualified alongside the hosted canary.

## Hosted Windows Node opt-in

Hosted exact PR reviews can select the pair only for
`openclaw/openclaw-windows-node`. The authoritative claim must explicitly say
`pull_request`; issue or missing-kind claims retain single-review behavior. In the **openclaw/clawsweeper** repository's
Settings → Secrets and variables → Actions → Variables, set both:

- `CLAWSWEEPER_WINDOWS_NODE_REVIEW_RUNNER`: `openclaw` or `codex` (the inference
  harness, not an Actions machine label).
- `CLAWSWEEPER_WINDOWS_NODE_REVIEW_MODELS`: exactly two comma-separated model
  identifiers admitted by that harness, with no spaces.

Leave both unset to retain existing single-review behavior. Remove both to
roll back future jobs; already-running jobs retain their selection. This does
not roll back stored records or permit a pre-pair reader; follow the
[stored-record rollback contract](#stored-record-upgrade-and-rollback-contract).
A partial or invalid pair fails the Windows Node payload-resolution step before model
setup. Selection uses the authoritative queue claim, not dispatch-supplied
model options or inferred item numbers. Other repositories ignore these variables entirely, including
`openclaw/openclaw`; their model count, runner and timeouts do not change.
The Actions host remains `CLAWSWEEPER_REVIEW_RUNNER` (normally Ubuntu).
No queue admission, concurrency, publication, or apply policy is changed.

Activation is a separate operator action, not performed by this change:

1. Land the reviewed change on ClawSweeper's default branch. Hosted exact jobs
   execute `.github/workflows/sweep.yml` and its checked-out source; the local
   package `release.yml`/signed version tags are not this deployment path.
   No dashboard Worker deployment is needed for these selection variables.
2. Qualify both requested model routes on the isolated native runner with
   authorized credentials before setting the variables. Existing provider
   secrets are passed only to the selected OpenClaw review step. Secret-name
   presence is not proof of model entitlement or successful credential handoff.
   Copilot requires its own supported native credential binding; a target App
   installation token must never substitute for a Copilot subscription token.
   Store the authorized Copilot credential as the repository Actions secret
   `COPILOT_GITHUB_TOKEN`; it is handed only to the selected Windows Node
   OpenClaw review step when its pair requests `github-copilot/`. An optional
   `COPILOT_GITHUB_DOMAIN` repository variable selects the admitted enterprise
   domain. Environment-only secrets are not read by this job.
   Copilot tool execution requires Docker: inference retains the credential on
   the host, while tools run in a session-scoped container without provider
   environment variables, host state, host execution or network access. The
   reviewed checkout is mounted read-only at `/review`; `/workspace` is private
   writable scratch. Missing Docker or failed teardown rejects the review;
   there is no unsandboxed fallback. The scoped setup step validates the selected
   CLI's sandbox configuration and builds its maintained image before review.
   A CLI pin without that sandbox/image contract fails setup, rather than silently
   using the ordinary unsandboxed runner. Prepared proof is read-only at
   `/proof` and staged inside the private checkout. Staging fails closed if
   the checkout and budgeted artifacts are on different filesystems.
   Windows Node native OpenClaw pairs default to the sandbox-capable OpenClaw source
   `549595ba6d2e089cf880d185e10a51cb3e64c987` because the ordinary `2026.9.4`
   package lacks the maintained image builder. The ordinary hosted OpenClaw
   path keeps its existing release pin and does not acquire the pair’s sandbox setup. To override the Windows Node source build,
   set `CLAWSWEEPER_WINDOWS_NODE_OPENCLAW_SOURCE_REF` to a separately qualified
   full 40-character upstream commit SHA. Clear that variable on rollback too;
   disabling the target pair, not merely clearing the override, restores the
   ordinary single-review path.
3. Set both variables to the qualified harness/pair. Request one explicit review
   on a Windows Node canary PR after checking no review is already queued/running.
   Confirm both attributed current-source reviews and publication succeed.
4. Check an ordinary `openclaw/openclaw` review remains single-model and compare
   queue wait time and review duration before expanding traffic.

Capacity is shared: Windows Node pairs can consume two full review invocations
(and native inspection turns) inside the existing single item deadline. They
can hold an exact-review slot longer and therefore indirectly increase queue
wait for main despite leaving main's execution path unchanged. No isolation or
zero-slowdown claim follows from target scoping alone. Do not increase global
concurrency, deadlines, or provider spending to mask this; observe the canary
and disable the target pair if shared capacity regresses.
