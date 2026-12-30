# Independent review runtime proof

Status: current local macOS sandboxed Copilot pair qualification, with historical
evidence preserved below. This is not Windows execution or hosted rollout
qualification.

## December 29 sandboxed production pair (current runtime)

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
