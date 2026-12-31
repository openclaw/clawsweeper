# Independent review runtime proof

Status: repaired local macOS sandboxed Copilot pair qualification, with historical
evidence preserved below and separate controlled offline hosted-transport evidence.
Neither qualifies Windows execution or hosted rollout; hosted rollout remains OFF.

## Stored-record compatibility disposition (controlled, no inference)

The offline review's rollback concern was: “Rollback to a reader from pinned
main also needs consideration because that reader rejects the new stored
decision field.” This is addressed by the
[upgrade-only reader-floor contract](../independent-reviews.md#stored-record-upgrade-and-rollback-contract),
not a claim of backward compatibility or approval to restore canonical state.

A Node 24.22.1 controlled trace used the production record reader/writer and the
reader source from pinned main `1e12ee7b0f9d8f3845973f85bb366a8822029e6c`.
The pinned reader used the current imported field parser; its own strict
fixed-point validation was unchanged. Results:

- Ordinary version-1 records read successfully before and after pair support.
- The pinned reader rejected the pair:
  `review_record: decision has unexpected keys: independentReviews`.
- Its update helper logged `record removed` and removed the typed record.
  Thus even an unrelated old-reader update is unsafe for pair-bearing state.
- The current update helper preserved both full original decisions unchanged.
- An isolated filesystem copy restored an ordinary pre-pair report byte-for-byte,
  while a separate pair archive remained unchanged. This demonstrates only file
  preservation, **not** canonical Worker restoration, publication rollback, queue
  reconciliation, or permission to discard newer state.

The focused `test/independent-reviews.test.ts` regression fixes the existing
version-1 envelope contract, ordinary upgrade readability, full pair preservation
during an aggregate-only update, and rejection of unsupported envelope versions.
No parser, stored originals, envelope version, or live state was changed for this
disposition. Hosted rollout remains **OFF**. Before activation, operators must
qualify an exact pair-capable rollback SHA and recovery artifacts; a pre-pair
binary requires a separately reviewed reader backport or state-restoration plan.

## December 30 native prepared-proof bind

The pinned OpenClaw CLI (`2026.12.15-beta.3`, `549595b`) ran through
ClawSweeper's compiled native process runner against an isolated checkout,
Docker sandbox, and loopback model fixture with a synthetic credential. The
tool read `/proof/manifest.txt` from the private checkout's read-only proof
bind; the loopback server observed the expected bytes in the tool response
on the second request, and the native runner returned exit zero. This proves
the pinned CLI accepts the bind and can read it. It does not test paid inference,
all routes, lease loss, a Windows runner, or deployed publication.

## December 29 repaired sandboxed production pair (historical candidate)

The repaired production compiled `dist/clawsweeper.js review --local-range` ran
with `--review-models github-copilot/gpt-5.6-sol,github-copilot/claude-sonnet-5.5`
and ambient `CLAWSWEEPER_OPENCLAW_MODEL` **unset**. The real scanner, both native
checkout inspections and both full-review workers completed. Both unchanged raw
JSON objects passed production validation, verified checkout access, and found
the deliberate P1 `average([])` NaN regression. Both retained reviewer probes
passed all eight containment/Git-metadata checks. No mock inference, parser
relaxation, provider substitution or ambient-model workaround was used.

Exit status was **0**, elapsed **158.773 seconds**, from
`2026-12-30T04:27:19.705456+00:00` to `2026-12-30T04:29:58.482033+00:00`
(December 29 Pacific). The two full-review native processes overlapped for at
least **36.981438 seconds**. Phase attribution uses production call order and
observer process sampling, not provider-signed identity.

The [new sanitized repaired receipt](independent-reviews-sandbox-repaired-dec29.json)
contains the command/environment contract, fixture diff and reproduction, both
findings and raw-output hashes, reviewer probes, timing and **341 source + 344
compiled-file pins**. Every pinned file matched the working runtime at receipt
verification. Source HEAD was `8b9b439d5e5fd1871a2c6fc9e788637f53d61b71`, but
this is an uncommitted candidate: file pins, not HEAD/index alone, identify it.
Canonical sorted compact JSON pin-map SHA-256 values are:

- Source: `ae6cd9e5d8a8775ef41720ea8984f46900dc0e7d62738b2f603b0feaa3aa637b`.
- Compiled: `44dba24b6ddfa84fa1f8ce2a9302e269515a4d3a6161a02f7333011c71ab5382`.

**Inspection coverage is limited to one directly inspected container**, not all
four inspection/review containers. That container had network `none`, read-only
root and checkout, no privilege, all capabilities dropped, and
`no-new-privileges`; its mounts were confined to the fresh runtime/private scratch
roots, with no host state/auth/socket mount. Both reviewer probes passed, but
that does not establish direct Docker inspection coverage for the other three.
Temporary runtime state was absent, all **97 observed process IDs** were absent,
and the **one directly inspected container** was absent at verification. Two
full-review database clean-close receipts were retained; common GitHub credential
pattern scanning found no matches. No all-four cleanup claim is made.

Explicit host-selector denial was not demonstrated: reviewer 2 reported that an
`exec` request using `host=auto` returned empty output rather than denial. This
does not establish host execution or its absence. The eight passing probe checks
are narrower containment evidence, not proof of that separate denial condition.

This is a local macOS/Node `24.22.1` real-provider execution receipt, not Windows,
hosted credential acceptance/tool dispatch, deployed authority-chain, publication,
full-repository gate completion or rollout approval. Requested model identifiers
remain requests; actual `executionModel` remains `unverified`. Later proof-doc
edits do not change the exercised runtime pins. The previous sandbox receipt
below is preserved unchanged as historical evidence, not current-source proof.

## Controlled hosted transport and publication preservation (offline)

The [sanitized controlled-transport receipt](independent-reviews-hosted-transport-dec29.json)
records the final build, repair-build, transport, publication and exact-bundle
commands, all exit **0**, using Node `26.12.1`, Docker `29.7.2` and the preexisting
sandbox image. The original source-pins receipt covers **810 source/test files**
with no before/after changes, at HEAD
`8b9b439d5e5fd1871a2c6fc9e788637f53d61b71`; its SHA-256 is
`fc12fd1e41f2676af05a7d6dd0483013c4027e3b84c34b2b00a7360ee5eca1bf`.
Those historical controlled-run pins are separate from the live repaired pair's
source/build pin maps above.

The production Windows-Node hosted route context, checkout materialization,
prepared-proof input and `runOpenclawProcess`/worker emitted configuration into
an **offline CLI stub**, followed by real Docker execution of emitted restrictions
and binds with separate writable scratch. Four explicit routes (`openai/offline`,
`github-copilot/offline`, `anthropic/offline`, `custom/offline`) passed **17 checks
per route**. This is not exhaustive provider coverage or Windows execution.
The production report writer/reader/renderer and exact-review bundle
creation/validation preserved **164,654-byte full originals byte-for-byte**;
the attributed marked comment was **50,064 UTF-8 bytes**, below **61,440**.
The pinned-main reader accepted ordinary records and rejected pair-bearing ones;
rollback compatibility is not implied.

The controlled receipt records production checkout removal, fixture-source removal
before containers, and removal/absence checks for all four **named controlled
probe containers**. These are not the live pair's containers. Its synthetic
prepared-proof fixture and decisions do not establish downloaded-media handling,
real model inference/credential acceptance, real OpenClaw tool dispatch, cache
lifecycle, hosted queue lease acquisition, Actions artifact transfer, Worker/R2
writes, GitHub API publication or the deployed end-to-end authority chain.
No live configuration/state was changed. **Hosted rollout remains OFF.**

## December 29 sandboxed production pair (historical, before final repairs)

The production compiled `dist/clawsweeper.js review --local-range` ran with
`--review-models github-copilot/gpt-5.6-sol,github-copilot/claude-sonnet-5.5`
and ambient `CLAWSWEEPER_OPENCLAW_MODEL` **unset**. The fresh committed arithmetic
fixture passed the real input scanner and both runtime-owned read inspections.
Both independent full reviews returned raw JSON accepted unchanged by production
validation, verified checkout access, and found the deliberate P1 empty-input
regression. No provider substitution, parser relaxation, mock inference, or
proof-only ambient model binding was used.

Exit status was **0** in **170.995 seconds**; the full-review native processes
overlapped for at least **32.481 seconds**. Both retained containment probes passed
all eight checks: credential environment, host state/root, Docker socket,
checkout writes, network and PID1 credential isolation, plus actual Git metadata
access. This exercises the explicit-selection portability fix rather than an
ambient-model fallback. All four observed native inspection/review containers
had no network, read-only roots, dropped capabilities and no-new-privileges;
only the reviewed checkout (read-only), private scratch and public skill paths
were mounted. Inference credentials remained outside the model-tool containers.

The [portable redacted observer receipt](independent-reviews-sandbox-dec29.json)
retains the exact reproducible command with private paths replaced by placeholders,
explicit environment contract, fixture diff/runtime reproduction, both original
findings and raw-output hashes, probe results, native process timing, observed
container policy and all **341 source + 344 compiled-file pins**. The candidate
is uncommitted: those file pins, not HEAD or index alone, identify the runtime.
All pins remained unchanged through verification; later proof-document edits do
not change the exercised code. The canonical source-pin-map SHA-256 is
`d702a3f5bed7b0f0c853b17305fb694fe5dea259cb8c784ff383e5beddc00973`;
the compiled-pin-map SHA-256 is
`357bb4f7c33b0de1c124ffd307b8bceb43a24d5a46dc494f35ab6a287dd2b065`.

The tested native runtime is OpenClaw `2026.12.15-beta.3`, source
`549595ba6d2e089cf880d185e10a51cb3e64c987`, on macOS with Node `24.22.1`.
Its maintained sandbox builder and Dockerfile were verified at that source;
setup validation, image build and hardened no-network Git/Python smoke passed.
The older npm `2026.9.4` archive lacks that maintained builder contract and is not
qualified by this receipt. Other model/provider/default runtime selections were
not changed by this proof.

Temporary runtime state, all observed descendants and all four containers were
removed through production cleanup; both full-review databases clean-closed.
Credential-pattern scanning found no matches. No credentials were uploaded and
no hosted configuration or activation was performed. Requested model identifiers
remain requests: actual `executionModel` is `unverified`. This observer receipt
is not provider-signed identity attestation, full-repository gate completion,
Windows execution, hosted credential handoff, publication, or rollout approval.

## December 29 integrated live Copilot pair (before boundary repairs)

The production compiled `dist/clawsweeper.js review --local-range` ran on macOS
with Node 24 against a fresh committed arithmetic fixture, using the real input
scanner, native checkout inspections and two independent full-review workers.
The integrated candidate was staged tree
`b1b8802a115139428a9cd0431e9a0e3d2e71ee7a` on main
`1e12ee7b0f9d8f3845973f85bb366a8822029e6c`; all 685 source/build hash pins
remained unchanged through that proof. Later adapter, checkout, usage and
output-budget repairs changed the candidate; this receipt covers only the earlier
runtime and cannot substitute for a successful current-source rerun.

Requested reviewers were `github-copilot/gpt-5.6-sol` and
`github-copilot/claude-sonnet-5.5`. Both completed, verified checkout access,
returned raw JSON accepted by production validation, and independently found
the deliberately introduced P1 `average([])` NaN regression. Exit status was 0
in 182.654 seconds; full reviews overlapped for at least 32.274 seconds.
No mocks, loopback inference, output normalization or validation bypass was used.
Requested identifiers remain requests: actual `executionModel` is `unverified`.

The [portable redacted observer receipt](independent-reviews-dec29.json) records
fixture diff/reproduction, both original findings, source pins, elapsed time,
observed overlap and cleanup. It contains no credentials or private machine paths.
It is an observer receipt, not provider-signed attestation. Full raw private logs
remain local; the receipt makes the claimed outcome inspectable without them.
Temporary fixture/state cleanup and clean database closure were verified.
Existing authorized local authentication was not uploaded.

This qualifies the local integrated execution path, not Windows, hosted
credential handoff, live publication or provider-signed model identity. The
hosted Windows Node opt-in remains off pending a dedicated credential binding
and canary qualification. OpenClaw's ordinary single-review selection is unchanged.

## Native Claude–Astra binding

The November 14 correction exercises the compiled ordinary review CLI through
the installed OpenClaw 2026.11.3 (e741fd0) config reader, native agent loop,
OpenRouter-compatible client and actual read-receipt plugin. The loopback model
server supplies controlled responses; no real model provider is called.

```sh
CLAWSWEEPER_NATIVE_OPENCLAW_BIN="$(command -v openclaw)" \
CLAWSWEEPER_NATIVE_PROOF_ARTIFACT_DIR="$PWD/.artifacts/claude-astra-native-boundary" \
CLAWSWEEPER_REAL_SCANNER=1 node --test test/independent-openclaw-review.test.ts
```

Observed distinct native requests for `anthropic/claude-opus-5.5` and
`openai/gpt-6-astra` under the explicit OpenRouter route. Both full reviews
requested high thinking. Four fresh native CLI processes ran: each model's
ordinary read-only inspection and full review. Actual read-tool receipts passed;
neither full-review prompt received the other's answer. Both parsed Decisions,
original recommendations, separate comment sections and proof holds survived.
The regular controlled-process regression also checks failed-second/no-extra-
review behavior and unchanged ambient-model selection for a single review.

The public OpenRouter catalog on November 14 advertised both identifiers,
reasoning and tool support. That metadata is not an execution receipt or
long-context qualification. This proof uses a declared 128k fixture context,
not the models' advertised larger windows. Artifacts are `calls.json`,
`report.md` and `comment.md` in the requested ignored proof directory.

**Real pair qualification remains incomplete** until the selected native
credential handoff is admitted and both real provider results are retained.
Controlled responses do not establish actual Claude/Astra reasoning or model
identity. No credential/admin expansion, account fallback or paid inference retry
is part of this proof. Existing Codex-path evidence follows as historical proof.

## Claim and surface

The compiled ordinary review CLI can perform two independent full reviews,
retain their parsed Decisions, render one attributed comment, and feed the
existing conservative label/readiness policy without a consolidation model.
Omitting the opt-in still performs one ordinary review. Malformed second-review
output fails the pair and cannot trigger a third repair/coordinator review.

Environment: Linux x64, Node 26.12.1 (declared requirement >=24), pinned pnpm
12.15.0 with a checkout-local frozen-lockfile installation. The production
scanner resolves checksum-pinned TruffleHog 3.99.4 through its existing managed
bootstrap; the older PATH scanner is not accepted as a substitute. Provider:
native host process; image/lease: not applicable. No container was provisioned.

## Reproduction

After `pnpm install --frozen-lockfile` and `pnpm run build`:

```sh
CLAWSWEEPER_REAL_SCANNER=1 \
CLAWSWEEPER_PROOF_ARTIFACT_DIR="$PWD/.artifacts/independent-reviews-proof" \
node --test --test-name-pattern 'compiled CLI independent' test/local-range-review.test.ts
```

The existing local-range fixture creates two real Git commits and runs the
compiled `dist/clawsweeper.js review --local-range` entrypoint. Only the Codex
response process is controlled: it runs the ordinary checkout-inspection commands
and returns two deliberately different schema-valid ordinary Decisions. It records
every review-process invocation. No fake scanner is installed in this proof mode.
Regular unit runs use the existing scanner fixture instead.

## Observed result and trace

The controlled run passed. Its assertions verify:

- Pair: exactly two ordinary process invocations, requested identifiers
  `fixture-one` and `fixture-two`, separate proof/output directories,
  read-only sandbox arguments, disabled web search and no GitHub token.
- Neither prompt contains the first answer; both start with the original context.
- Both complete parsed Decisions survive the report record. The first summary's
  double spaces and the second recommendation remain unchanged.
- One rendered comment contains `Reviewer 1` and `Reviewer 2` sections,
  both distinct findings, and explicit proof-status disagreement.
- The existing label plan is exactly `["P2", "status: 📣 needs proof"]`;
  `proof: sufficient` is not proposed. No label write occurs.
- Adverse control: schema-invalid second response exits unsuccessfully, keeps
  the first finding, records reviewer 2 as failed, lowers confidence and leaves
  `review_status: failed`. Total invocations remain two, not three.
- Budget control at the existing output owner: all 40 MiB of media plus both
  complete shared model-output allowances fit without widening the 96 MiB cap;
  debug pools and additional live files are accounted for too. This addresses
  the first committed-branch Codex review's P2 output-admission finding.
- Report regressions preserve one history ledger across paired re-reviews and
  route required typed reconciliation as contributor work. These address the
  second committed-branch Codex review's two P2 integration findings.
- Default control: one invocation, no independent-review envelope, original
  summary retained. Each temporary target Git checkout remains clean.

Generated artifacts are `report.md`, `comment.md` and `trace.json` under
the requested ignored artifact directory. The trace includes the actual temporary
Git base/head, invocation arguments, executed-model status and label plan. The
public excerpt above omits machine-local paths; the committed test is the
inspectable scenario and assertion source.

## Limits

These are controlled responses, not real provider reasoning. Requested model
names are not attestations: both executed-model identities remain `unverified`.
The scenario proves native Git/scanner/executor/parser/record/comment/label-plan
wiring; it does not prove model diversity, review quality, live GitHub publication,
hosted queue integration or mutation safety beyond the unchanged existing gates.
No live reviews, rollout, apply, close, labels or provider/billing experiments were
performed. Focused tests and the full repository check are separate supporting
gates, not substitutes for this runtime proof.
