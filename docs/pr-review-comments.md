# PR Review Comments and Repair Markers

Read when: changing issue/PR review comments, ClawSweeper repair dispatch,
comment-sync behavior, or the trusted marker contract between ClawSweeper review
and repair lanes.

> This is implementation documentation. PR authors responding to proof or review
> feedback should follow the public [contributor workflow](../CONTRIBUTING.md)
> instead of treating comment markers or repair details as author instructions.

## Purpose

ClawSweeper keeps one durable public Codex review comment per issue or pull
request. The comment is for maintainers first: it should explain the current
verdict, the concrete required change, what evidence was checked, and any
remaining risk.

For ClawSweeper repair PRs, the same comment also carries hidden HTML markers
that the repair lane can parse without relying on prose. ClawSweeper owns review
marker emission, branch mutation, duplicate guards, audit logging, and PR repair
inside this repo.

## Model output and stored decisions

The review runner derives a strict schema for the item kind. Issues request
triage, impact and maturity, not patch findings, merge risks or PR ratings.
PRs request merge risks; the independent classifier owns priority and impact.
Both still require evidence and a security assessment. The first response and
any correction use the same schema. `MODEL_DECISION_DEFAULTS` supplies the
omitted fields before validation, so reports still contain a full version-one
decision. Stored records never receive these model defaults.

## Durable Comment Shape

Each synced comment includes the durable identity marker:

```html
<!-- clawsweeper-review item=<number> -->
```

ClawSweeper edits that comment in place instead of posting repeated comments.
Report front matter stores the synced comment id, URL, hash, and sync time.

Published label changes describe the label state completed before the comment write,
not the review's desired labels. Capacity skips, comment-only publication and
discarded batches do not become successful additions or rating replacements.
Comment-only runs and verified low-signal closure holds explain why labels stayed
unchanged; these publication limits are not GitHub write failures.
Recovery cleanup still follows the comment write; its pending labels are not
reported as completed, and report metadata retains the body actually published.
Background verification of a stale or failed review preserves its verified existing
comment and original review date. A passing headline still reflects current required
checks without rewriting the rest of the saved review or resyncing stale labels.
Pending corrections to obsolete canonical-PR closure recommendations still publish.

Apply publishes the review comment before the final close checks. A closure
recommendation in that comment describes the review even if the item later
closes or a check keeps it open. A merged fixing PR and related items explain
the recommendation. GitHub records the outcome in the item timeline.

A newly completed exact-head re-review refreshes the existing comment's
`reviewed_at` and review-version marker even when its verdict and prose are
unchanged. Reapplying that same completed review remains idempotent; item-update
and lease-only metadata do not independently require a comment rewrite.

ClawSweeper-owned placeholders, acknowledgements, lease comments, and edits to
those comments are excluded from reviewed discussion/source activity. Human
comments quoting the same markers remain source activity. The separate PR
review-activity cursor covers PR reviews, inline comments, and review
thread resolution, not ordinary issue comments. When that cursor changes, apply
logs `reviewed_pr_activity_cursor_drift` with the expected and two observed
version/count/digest cursors, distinguishing stable drift from a change between
reads. It never logs review bodies and still refuses publication on drift.
GitHub's GraphQL API can intermittently return `null` for a review commit that a
force-push made unreachable. The cursor reader fills those commit IDs from the
REST reviews and comments endpoints before hashing, so unchanged activity does
not count as drift. It makes those extra requests only when a commit is missing.

When a restricted review records a security concern or asks for security attention,
its public comment asks a maintainer to discuss the details privately. It includes
the review version, but no findings, paths, evidence, history or other review
prose. This changes only the comment, not the report, labels, review cadence or
stale-close checks.

Explicit manual reports carry `publication_policy: record_comment_only`. Their
publisher permits the selected durable comment and canonical report/plan/packet
tuple, plus owned coordination. It suppresses automation action markers and
label synchronization, closes, paired-item writes, repair, and implementation.
The completion identity/version and original `reviewed_at` remain intact after
an accepted comment write. Retrying publication does not make the review newer;
unknown acknowledgements still require the exact trusted read-back described
below. The coordinator checks current publication authority without extending
expired claims, and records router disposition as `not_required`.
It checks the actual lease/run/attempt or active batch owner at each comment
mutation attempt, including lease cleanup, and checks ownership again before
canonical acceptance after asynchronous admission. These checks do not make
GitHub and the coordinator one atomic transaction: an accepted comment may
precede a rejected canonical handoff if ownership changes between services.
An absent new restricted report fails as `missing_record_tuple`; hydrated old
canonical content cannot supply the missing review authority. Ordinary absent
reports keep their terminal missing disposition. Cached reports are reusable only
under a matching publication policy; an incompatible cache requires a fresh
review rather than relabeling the cached provenance. Marker-suppressed comments
that exceed 60 KiB are refused before any write, so the ordinary oversized
fallback cannot introduce automation markers or a replacement completion claim.

Publication requires a trusted author, positive server comment ID, and the exact
submitted body. A PATCH must return the targeted ID. An unusable acknowledgement
can be recovered by one fresh scoped comment read; equivalent prose or different
marker metadata is not a write receipt.

ClawSweeper caps durable comment writes at 60 KiB. If a generated review exceeds
that limit, it publishes a bounded blocked notice, records that notice's actual
receipt, keeps the item open, and continues the batch within its processed limit.
This is a verified guarded-open outcome, never a completed full review or repair
permission. Publication releases the worker's owned lease; it does not sweep
other workers' comments. A fresh review can replace the notice. When the failed
review has no usable identity, the notice gets a new server comment ID, and only
a review with a later owned lease can supersede it. Issue identities use
`sha=na` with their source revision; they need no PR state marker.

Trailing marker recovery stops at visible prose, including prose ending in
`-->`. An already-closed HTML comment cannot extend across that prose into the
final marker block; valid contiguous trailing markers remain recoverable.

Queue-owned background re-reviews of an item with an existing durable review
edit that comment to carry the start status and lease. They preserve the previous
review text, history, and completion markers while the new review runs, avoiding
a new-comment notification on every scheduled or target-branch-triggered review.
First reviews and explicit reviews retain the separate temporary
`clawsweeper-review-lease` comment. Uncoordinated callers also retain that path:
their concurrent acquisitions need distinct server-assigned comment IDs.
Acquisition and owned cleanup (including `expire-review-lease --release-owner`)
use the lossless comment GET, preserving literal Unicode escapes and controls
that normal `gh` JSON output sanitizes. When adding the status and marker would
exceed the publisher's 61,440 UTF-8 byte limit, reservation leaves the durable
review untouched and falls back to a separate placeholder.
Apply publication retains the adopted in-place marker on the completed review
until all label and close mutations finish. This also applies to a bounded
publication-failure notice. Owned cleanup removes only the status and marker,
never the previous or newly published review. A publication that withholds its
verdict because the source changed also releases its own lease, so the requeued
review does not wait for that lease to expire. Normalized comment comparisons
ignore that temporary status; durable report hashes describe the completed body.
Command-triggered exact reviews rewrite their
existing command acknowledgement and use the durable queue claim directly, without
posting a second visible lease comment. The acknowledgement lease records the
claimed decision's source head; router-dispatched autofix/automerge commands carry
none, so the lease uses the live PR head read during admission, or the head in the
command status marker when that read failed. A lease with no valid head fails before
any comment edit. If that acknowledgement cannot be resolved,
they fall back to the temporary lease path. Exact-review workers check queue ownership
before GitHub comment work and again before generation and finalization. A definitive ownership rejection completes
as superseded without retrying. A transport or service failure retries the check;
the same authorized run reuses its own active lease instead of posting another
status comment. Exhausted service failures remain failures for normal queue
recovery, not successful supersession. Other workers' leases remain protected.

When a re-review attempt ends without publishing a review or reporting a specific
reason, the command acknowledgement says `Waiting` while the queue decides
whether to retry. A known non-retryable failure can show `Failed` immediately.
When a requested review finishes checking the changes, its command shows
`Waiting` before publication begins. A failed handoff leaves that notice in
place until the queue recovers. The terminal acknowledgement then shows the
outcome, including when a different workflow finishes the handoff.

A queued command can reuse its acknowledgement ID under a later review owner.
For the same reviewed revision, a later report may replace the older durable
review only while a freshly elected status lease matches the report's original
owner, comment ID, and revision. Missing or expired leases and ambiguous review
timestamps remain blocked; acquiring a new mutation lease does not establish
that the original report is newer.

An in-place review uses the durable comment's existing ID, which can be lower
than a previous separate lease ID. Its original owner/revision/start marker and
a strictly later review timestamp establish publication order. Expiring a lease
for deferred publication keeps that inactive marker as provenance; it no longer
blocks admission. A newer acquisition replaces it. Completed in-place cycles
are ordered by review time, and an older higher-ID artifact cannot overwrite
them. Recovery discovers the same start-status sentence in both forms. Closed
item recovery removes only the in-place status/marker; legacy separate
placeholders are still deleted. The previous completed review remains available
to review-history readers throughout the background review.

The controlled reservation proof runs the checked-in reservation shell, built
CLI, and real curl against loopback GitHub/queue fixtures:

```bash
pnpm run build:all
node scripts/e2e/review-reservation.mjs .artifacts/quiet-reservation --quiet
```

It records source hashes, the base commit, environment, and HTTP traces. It
compares a background re-review, an explicit re-review, a first review, and a
superseded background owner, and exercises lease expiry and owned failure
cleanup. It proves request behavior and review preservation, not GitHub email
delivery or a real hosted queue race.

The extended authority-chain proof runs built reservation, publication, apply
lease guards and close execution against loopback HTTP. Both workers read the
same initial snapshot; the driver releases their requests in both POST/PATCH
orders and checks the final comment writes. It also checks the adopted lock
through publication, label deletion and close, sanitized versus lossless bytes,
and an old unversioned durable review alongside an expired legacy placeholder:

```bash
node scripts/e2e/review-lease-lifecycle.mjs .artifacts/review-lease-lifecycle
```

Each scenario writes its HTTP trace and final body/hash. `--case <name>` runs one
scenario; `PROOF_DIST_ROOT` selects an independently built baseline. This is a
local macOS/Node 24 proof with synthetic credentials and policy fixtures; it does
not exercise model generation, full apply orchestration, hosted queue timing,
or GitHub notification delivery.

A publication blocked by a verified active review lease records
`review_lease_active` and the normalized lease deadline in both its step outputs
and, for batched publication, its member result. The batch completer schedules
the retry no earlier than that deadline instead of treating it as an unknown failure.

A verified recent issue comment or current-head PR activity can intentionally block
a close before comment publication. Its policy owner emits a typed hold receipt;
publication accepts it as guarded open only with the matching open record and
complete reviewed source/activity receipt. This reports no delivered review and
no close. Failed reads, missing dates, incomplete receipts and arbitrary
`kept_open` results remain unproven; changed source requires a fresh review.

When a completed review rejects its own close proposal and apply finds no
eligible close retry, exact publication records a policy veto. The matching
command can finish without claiming a posted review or a close. An empty
apply result or an unverified skip is not proof of a veto.

Interactive re-review commands have a separate durable intake marker. The
ExactReviewQueue records the exact source-comment version before creating or
editing its acknowledgement, then converges on one status comment containing
both `clawsweeper-command-ack:<source-comment-id>` and a version-specific
`clawsweeper-command-status` marker. Retries may repeat GitHub reads and writes,
but they must reuse the command receipt and must not enqueue the same comment
version twice. A new re-review also removes up to 20
of the item's older finished re-review status comments, found among its first
500 comments; running and failed ones stay. This cleanup is best effort. The
status comment links to the latest published review.
Editing an accepted command keeps the original review and status
marker when the reviewer gets the same focus. Text before the command and notes
from authors without write access do not supply focus. Changing the authorized
focus or posting a new command creates a separate request with its own receipt.
[Scanner retries](scheduler.md) keep their existing rules. Older receipts have
no saved focus. Until the queue accepts a new request, only edits that add or
remove trailing whitespace reuse those receipts. Restoring the original text
can submit instructions that the author now has permission to give.

The first progress update replaces the queued notice, so the receipt shows
the current command state.

Automatically received pull requests keep their lightweight
`clawsweeper-pr-ack` receipt separate from command status. The opening text only
confirms receipt, so it stays accurate when a requested review posts its own
verdict. A status edit also replaces the old opening promise on existing receipts.
The queue finalizes a completed requested review by refreshing
the original receipt if a hold, start or interruption predates the request
and the PR head matches the reviewed revision. This runs on both direct delivery
and publisher recovery. The receipt edit finishes before the queue dispatches
another automatic writer. A writer that already has a lease takes precedence.
Source drift, a newer notice, or missing revision
evidence leaves the receipt alone. A missing or locked original receipt does
not prevent the command acknowledgement.

Apply reserves cleanup time before posting and records the new comment ID
before checking ownership. If that check runs out of time, apply can still
verify and remove its own comment. If the permission check times out after
publication, apply checks ownership and permission again before retrying.

When a deterministic input refusal (any non-retryable agent-input scan reason,
or `source_incompatible`) stops an automatic review, ClawSweeper edits that exact trusted-bot
receipt with bounded, reason-specific guidance. It never reproduces scanner
findings, detected values, paths, or source excerpts. The failure ledger records whether the edit was
observed, failed, or unavailable; failed delivery raises operator health without
restarting the unchanged review. A later automatic queue claim replaces the blocked
section with a start notice linked to the run. The notice records an event so it
stays accurate if that run loses its lease and can no longer edit the receipt.
When a newer revision supersedes an automatic attempt, the queue records the
receipt ID with the supersession. Its alarm replaces that run’s start notice
or its generation-complete notice with “review superseded” before dispatching a
successor. Delivery can retry while the supersession audit is retained. A newer
owner that takes the receipt’s status fence takes precedence. A late callback
from the old run cannot edit it.
When an automatic attempt fails or defers without a hold, the workflow replaces
only its own start section with an interruption notice. An ordinary timeout goes
back to the queue for a limited number of automatic retries. If no verdict
appears, the author can request another review.
A superseded publication handoff releases the producer’s temporary banner or
removes its status from an existing verdict. An ordinary queued handoff expires
the matching lease and retains its marker for publication. When the automatic
receipt is available, a separate lease links to that receipt for current status.
Its start event remains searchable for orphan recovery. Successful generation
updates the receipt, not the lease or verdict. The receipt writer checks the pull
request's live state before announcing review start or completion. If the pull
request has closed, the receipt explains that no verdict was published instead.
Receipt edits use the shared bounded retry policy for transient GitHub failures.
After retries are exhausted, failure to persist either terminal state leaves the
workflow durably failed while queue completion still prevents a review loop. Scheduled PR claims recover the same trusted receipt and bind its
ID to the active queue lease before editing it. Source-authority fallback waits for the acknowledgement
lookup to resolve, with a bounded crash-recovery deadline, so it cannot normally
enqueue a routed review before the receipt identity is durable. Webhook
redelivery alone cannot erase the terminal explanation. Automatic receipt and
progress comments are filtered from reviewer context, while human comments that
quote those markers remain visible. Receipt lookup reads at most ten pages of
100 comments. If the tenth page is full, the lookup cannot safely establish
absence or choose among receipts: it leaves comments untouched and proceeds
without a status receipt rather than blocking the underlying review intake.

After a newer source revision wins its lease, ClawSweeper may delete dedicated
review-start placeholders for older revisions. The candidate comment snapshot
is captured first, then the worker must still own the exact queue
item/lease/revision/generation/run tuple and the live item revision must match
its lease. For pull requests, the claimed queue source head must also match the
live head. A stale worker therefore cannot treat a newer lease as superseded
just because the SHAs differ. Same-revision separate contenders use the server-assigned comment-id election.
Separate leases always rank before in-place leases: patching old durable ID 42
cannot displace a confirmed POST lease on ID 1000. An in-place holder rechecks
that election at each apply mutation boundary and yields before publication,
label changes, or close if a separate contender appears. GitHub offers no atomic
compare-and-swap; the existing read-to-mutation interval remains. Expired leftovers
retain the conservative cleanup path.

For a PR that needs work, the visible comment starts with:

```text
Codex review: needs changes before merge.
```

The visible `Merge readiness` also includes `Reviewed head: <full-sha>`. This makes the
human-facing verdict self-identifying without requiring maintainers to inspect
hidden markers. Publication still verifies the durable tuple against live state;
the visible SHA is evidence of the captured review revision, not a substitute
for that guard.

For an external PR that lacks after-fix real behavior proof, the visible comment
starts with:

```text
Codex review: needs real behavior proof before merge.
```

PR comments use a verdict-first shape. The visible part answers "should this
merge, and why not yet" in this order:

1. The verdict line. When a passing review has a failing required check on
   the reviewed head, it says `Code review passed.` and links to the PR
   conversation. Its status summary includes check runs and commit statuses.
   The checklist, labels and automation stay unchanged.
2. `## What this changes` comes from the typed `changeSummary` field and
   should define unfamiliar subsystem terms briefly and explain the effect in
   plain language. When the typed `changeExample` has a scenario, before,
   and after, an `Example:` block shows that concrete case under the summary.
3. `## Merge readiness` leads with one dynamic plain-language outcome, the
   number of real items remaining, a short bottom line, priority, the reviewed
   head, and an owner-decision pointer only when a decision packet exists.
   The summary may suggest one clarification about the problem, change or
   impact. Formatting has no effect on readiness or scores. Required behavior
   proof is assessed separately. For ClawSweeper itself, the checklist directs
   authors to put required evidence in the main PR body.
   **Next action** follows the checklist rather than the label's display priority.
   An author hold pauses work; independent fixes come before proof. Proof of a
   pending choice waits, but a separate upgrade request still needs evidence.
   Handoff means stop iterating, not approval.
   When author policy waives a proof gap, the comment omits the reviewer's
   bottom line because it can still ask for that proof. The handoff's next action
   requires current passing checks without asking for the waived proof. A PR
   whose only open hold is that decision reads
   `⏳ Ready, awaiting maintainer decision` with no remaining items: the
   decision is the owner's work, not a defect in the PR.
4. `## Decision needed` appears only when a maintainer decision packet exists.
   It lists the concrete question, the recommended option (or every option when
   none is recommended), and why, as bullet points.
5. `## Before merge` uses native Markdown task checkboxes for real remaining
   actions or risks. Pending CI, ordinary maintainer review, and no-op guidance
   collapse to `None.` These items are the one source of merge readiness: the
   PR status label is `status: 👀 ready for maintainer look` only when this
   section is `None.` and no maintainer decision is outstanding, and
   `status: ⏳ waiting on author` when an item needs changes from the author. If
   every remaining item is explicitly maintainer-owned, use
   `status: ⏳ waiting on maintainer` instead; readiness stays blocked.
   An outstanding maintainer decision is never a Before-merge item and never
   counts toward the remaining items: it renders once under `Decision needed`.
   When nothing else remains, readiness presents as awaiting the maintainer with
   `status: ⏳ waiting on maintainer` while the review-state marker stays
   `blocked` with `hold=maintainer_decision`; beside other items the PR stays
   blocked.
   Unknown ownership never implies maintainer-only work. When a duplicate close is kept open because the
   close check did not confirm coverage, the item asks a maintainer to close or
   keep the PR, not the author.
   Required findings and security concerns include their priority or severity
   and source location, when available, on the task itself.
6. `## Findings` appears only for additional information. It lists up to three
   advisory P3 findings. `### Provenance` lists `overrides_without_reason` and
   `unknown` entries. `### Tests` lists low-value tests and the
   missing end-to-end scenario. Neither subsection uses P-severity labels, so
   neither starts repair routing. When either of two tests can be removed, the
   review keeps the earlier repository path (then the earlier line in the same
   file). Each removed behavior needs a verified assertion or input in the
   named surviving case. A test with distinct coverage can still be the sole survivor.
7. `## Review scores` separates the three ratings into a scannable
   `Measure | Result | What it means` table. The patch row counts only P0–P2
   findings as actionable, never advisory P3s. Crab ranks stay visible, and every
   ranked value also shows its six-point score: S is `6/6`, A is `5/6`, B is
   `4/6`, C is `3/6`, D is `2/6`, and F is `1/6`. The `Proof confidence` row
   pairs the reviewer's tier with their recorded evidence assessment. When host
   policy waives a recorded request for contributor action, the score table uses
   the recorded proof status and the rating rubric so it can omit the request.
   The comment explains the waiver below the scores. The reviewer's grades still
   supply the rating label. When missing proof
   blocks merge, the row only points to `Before merge`, which owns the proof
   ask. Evidence entries that only repeat the proof statement are dropped, and
   label justifications state only the label meaning. The rating scale and
   workflow notes in the details are one line each.
8. `## Regression provenance` appears only when a verified or suspected
   regression source exists.

The collapsed `Agent review details` block starts with `### Product` when
available: kind, worth, fix scope, user problem and reason.
Prior-review readers use `Full review comments:` for the complete
finding list, including an explicit `None.` on completed reviews with no findings.

Maintainer decision packets are reserved for unresolved choices between at least
two distinct viable options that evidence cannot settle and a maintainer has not
already decided. Routine landing approval, PR size, and PR-body merge/sign-off
notes do not create decisions or Before-merge blockers. A recorded design decision
cited in a maintainer-authored PR counts as accepted within its current scope.
The reviewer asks for upgrade evidence when the diff changes a stored format or
changes the contents, identity, location, retention, or meaning of existing data.
Preserving a field during a normal write or adding an entry to an extensible
map receives `not_applicable` when old entries keep their meaning and remain readable.
For a read-only diagnostic with that assessment, runtime proof shows the
command’s output on representative data. The fixture can be created on the current build.
Codex records this in `realBehaviorProof.dataModelCompatibility`; only
`insufficient` blocks merge until existing data is shown to work after upgrade.
When the contributor also owes runtime proof, one evidence checkbox names both
requirements. Use the same capture if it shows both; otherwise include the
additional evidence. A maintainer proof decision remains a separate item.
The compatibility checklist item also covers a D/F patch rating when the
reviewer gives no separate repair or repeats the upgrade-proof request. In those cases it keeps
the author follow-up on the PR. The reviewer puts the upgrade run in the
compatibility assessment and reserves rating steps for additional repairs.
For stored reports, the renderer recognizes the checkbox title, detail or both,
including a trailing “before merge.” It keeps other wording because a rating
step can include an independent repair. The host does not classify paths or
patches for config or stored-data changes. Defects, security concerns, missing
proof, and undecided product or plugin API direction still block. Readiness does
not itself grant merge authority.

The review prompt keeps evidence-backed implementation choices with the PR owner:
individually source-verified oracle/snapshot/baseline exceptions for tool-owned
metadata that preserve exact user data without masking regressions; recovery
removal of only invalid or unreachable data after a verified backup,
with counts reported and valid data untouched; and ownership, ordering, or
internal transaction/lifecycle choices within an authorized maintainer
repair-and-land request. The PR body records the choice and evidence, which the
review verifies. These choices do not request design acceptance or create a
`Resolve maintainer decision` item, including through product review or risk
fields. Broad exceptions and missing data-model compatibility proof still need
PR-owner action. Unresolved new config options, breaking public API/SDK changes,
new schemas/tables, changed retention of valid data, and paid services retain
the maintainer-decision requirement. This changes reviewer guidance only;
OpenClaw Bay's observer fields, routes, and controls are unchanged.
The OpenClaw profile supplies the Doctor examples for these choices.

PR reviews use `prompts/review-item-pr.md`, whose `Review Rules` section
guides three typed assessments: `productReview`
(kind, user problem, fix scope, `worthIt`), `provenance` (the introducing commit
or PR and stated reason for each changed behavior), and `testingReview` (proof
path, low-value tests, missing end-to-end scenario). `worthIt: no` and
`worthIt: needs_maintainer` add blocked Before-merge items. A PR judged not
worth merging does not assign contributor proof or rank-up work, whether the
review recommends keeping it open or closing it. Evidence, findings, maintainer
decisions, and automation checks remain intact. A duplicate or superseded close
recommendation likewise does not assign contributor proof, even while the PR
remains open pending closure checks. It does not waive those checks. Rating
guidance is only shown for keep-open reviews. While a maintainer decision is
open, the public proof checklist and missing end-to-end scenario explain that
the requested scenario applies if the current proposal is chosen; otherwise,
proof must cover the selected approach. This presentation does not change the
review prompt, stored assessments, ratings, findings, provenance, or proof gates.
The producer is instructed to write a self-contained public proof summary,
including any compatibility-only or redaction requirements. The detailed
scenario does not replace the summary. Internal output-field names are not
public shorthand for missing proof. The producer is instructed to preserve
supplied commands and source references; existing publication sanitization
still applies. No public prose rewriting is added. Each
`overrides_without_reason` provenance entry adds a needs-changes item asking the
author to explain or restore the original intent. Low-value tests never block.
The rating is the reviewer's judgement: the rules rubric tells the model how
weak proof, low-value tests, product calls, partial fixes, and unexplained
overrides should weigh, and code applies no tier caps from these fields. Reports
written before these fields existed parse as `not_applicable` and keep their
stored rating and readiness.

The review checkout is a `blob:none` partial clone, and the review proxy allows
only read methods, so Git's lazy object fetch (a smart-HTTP `POST`) fails there
with HTTP 403. Before the model runs, the host makes the history of the PR's
changed files local: one `git log --raw` walk from the head, base, GitHub test
merge, and fetched main tip lists every version of the changed files (up to
100), newest first, and one noop-negotiation fetch downloads the missing blobs.
It also fetches the files deleted in each file's creation commit, detects renames
among them, and repeats the walk for up to two generations of earlier names, so
`git log -S/-G/-L`, `git show <old>:<path>`, and `git blame` work in the sandbox.
The bound is 5,000 blobs, 1 GiB estimated (the largest local version of a path
times its versions), 128 MiB estimated per path, and 60 seconds; a path cut by a
bound keeps its newest versions, and an earlier name that could not be checked
counts as a cut. On openclaw/openclaw the full history of 2 to 20 changed files
and their earlier names is 160 to 1,058 blobs, 0.3 to 6.6 MiB, in 2.5 to 12 seconds.
The prompt's Runtime Capabilities line names the earlier file names and any
history that was not prefetched. Behind the allowlisted proxy (codex runner,
`clawsweeper-review` sandbox) the reviewer runs with `GIT_NO_LAZY_FETCH=1`, so any
other missing blob fails at once with `lazy fetching disabled` instead of a 403;
`git log --follow` still ends with that error at a file's creation commit, because
its copy detection reads the whole parent tree. The unrestricted OpenClaw runner
keeps lazy fetch, so reads beyond the prefetch still download on demand.

The host also computes the PR prompt's `## Provenance Evidence`: from the merge-base to head diff it
takes up to 12 files that existed on the merge base (most modified or deleted
base lines first, at most 4 hunks each; a pure insertion contributes the up to
three unchanged base lines around it as `insertion_context`). It runs
`git blame --porcelain` on those base lines at the merge base, reading the
prefetched history (lazily fetching anything beyond its bounds on the host),
all within one 45-second deadline, and resolves up to
15 distinct introducing commits through
`GET /repos/{owner}/{repo}/commits/{sha}/pulls` with the same `gh` reader that
collects item context (title, URL, merge time, 1,200-character body excerpt,
cached per run). Deadlines, Git errors, and API errors degrade the evidence to
`partial` or `unavailable` with a reason; the review still runs. The evidence
supplies facts only: the model still decides each provenance verdict.

The parser rejects required packets with fewer than two options or duplicate
options; malformed reports remain fail-closed and need a fresh review, rather
than silently losing a possible real blocker. Semantic intent belongs to the
review producer, not keyword filtering in comment rendering. Packet synchronization
removes an invalid report's derived sidecar and pointer without changing its
decision or hold, so legacy packets cannot abort archive, reopen, or closed-sidecar
reconciliation for other records. Filesystem errors still propagate.
Issue comments render a fresh-review notice for invalid stored decisions; PRs
retain their malformed-report blocker. OpenClaw Bay needs
no code or schema change: the packet fields and observer projection are unchanged.

New reviewer output requires a producer-owned `nextStep` assessment. Issues use
none and retain their existing next-action guidance in `workReason`. The canonical
`review_record` stores the typed decision; the report also emits a compatibility
`next_step` JSON field: `{"kind":"none","text":""}` means
no additional required next step; `{"kind":"required","text":"..."}` carries
nonempty trimmed contributor action text. `{"kind":"maintainer","text":"..."}`
carries an enforced maintainer-only action, such as current-head security approval.
Both action kinds remain Before-merge blockers; neither approves a merge.
Explanatory routing prose stays in `workReason`.
One PR readiness calculation supplies the visible checklist, its count, the
readiness state, and repair-loop pass eligibility. Explicit none suppresses only
the derived next-step item, while required actions survive
negation, contrast, routine-sounding prose, or lack of action keywords. Legacy
required actions are not reclassified by English wording; fresh producer output
must record maintainer ownership. Maintainer-only actions may remain even when `workCandidate` is none. Code does not remove
or rewrite model findings, next steps, risks, correctness, or ratings.

Readers must understand `reviewed_required_checks` before writers start producing it.
A missing field preserves legacy behavior. A damaged or duplicate field blocks
readiness. Each saved hold needs a name and failure state. Readers also recognize
detailed holds and an existing withdrawal. Keep
these readers in place while any such reports exist, including on rollback.
The public review markers and typed decision stay at their existing versions.

The collector does not yet resolve workflow-ruleset paths to workflow identities.
Those requirements remain unresolved maintainer holds and disable cache reuse,
even when a matching workflow may already have run. A similarly named job is
not sufficient evidence to clear them.

Historical decisions may omit the assessment, and reports are not migrated or
rewritten. Missing typed next-step intent requires a fresh review; malformed or
missing canonical records cannot grant readiness. The compatibility `next_step`
field, body prose, and fenced examples cannot supply or override the typed
record. This compatibility limit means old false-positive prose needs a fresh
producer assessment, not a guess from its summary, rating, or automation markers.
The producer keeps only unresolved concerns in `risks`. Each entry becomes a blocking checklist item.

Explicit maintainer acceptance resolves only the
specific tradeoff it covers at the reviewed change. The limitation and cited
decision remain visible in evidence and any applicable merge-risk label rationale;
they do not reopen the same decision or populate `mergeRiskOptions`. A nonempty
merge-risk label list therefore permits empty options when `risks` is empty;
labeled unresolved risks still require options. Proposed or conditional acceptance, contributor assertions, and changed scope remain
unresolved. The renderer does not infer acceptance from prose or labels, and
historical reports require a fresh review to change their assessment. Acceptance
does not grant merge authority or waive enforced gates.

Independent findings, security concerns, risks, contributor proof, historical
verification, decisions, failed reviews, and low-quality remediation still render
and count. Scores retain their existing policy. A required action prevents a pass,
but never grants repair or merge authority: existing opt-ins, proof checks, and
live source/lease guards still apply. OpenClaw Bay's observer contract is unchanged.

PR comments also carry one additive readiness marker beside their durable review
version:

```html
<!-- clawsweeper-review-state:ready item=<number> sha=<full-head-sha> v=1 -->
```

Its states are `ready`, `blocked`, and `needs-changes`; readers fail closed on any
other value. Human-owned blockers take precedence over repairable work. A valid
exact item, head, review time, and owned lease are required before emitting the
marker. Ready means no remaining review work; it does not grant merge permission
or bypass normal maintainer review. A review whose only hold is an outstanding
maintainer decision presents as awaiting the maintainer but keeps the `blocked`
wire state and adds `hold=maintainer_decision`:

```html
<!-- clawsweeper-review-state:blocked item=<number> sha=<full-head-sha> v=1 hold=maintainer_decision -->
```

Readers that do not know the attribute ignore it, so released v1 readers keep
recognizing the comment; readers that do can tell the owner wait from other
blocks without parsing prose.
Consumers must pair it with the matching durable identity, never infer authority
from a standalone marker or visible prose. The compact producer contract is in
[`test/fixtures/review-state-contract-v1.json`](../test/fixtures/review-state-contract-v1.json).

The [next-step intent proof recipe](proof/review-next-step-intent/README.md)
compares identical synthetic reports against pinned baseline and candidate
renderers and exercises producer-to-report persistence without live publication.

The remaining sections under `Agent review details` follow in this order: how this fits together (system context and Mermaid flowchart), live
verification, technical review (best solution, reproduction and solution
questions, full review comments, AGENTS.md status, remaining risk), merge-risk
options, provenance entries that respect or explain the original intent, the
testing proof path, security, evidence (security concern detail, acceptance
criteria, what was checked, likely related people tied to a verified commit;
unverified routing candidates are not published), PR surface, review metrics
(only when present), stored-data warnings, root-cause clusters, proof
suggestions, labels, rating guidance, a one-line rating scale, a one-line workflow
note, and review history. The reviewer reserves rating suggestions for discretionary
improvements, except at patch tier D/F where remediation belongs in `Before merge`.
Stored rating steps can also mention required checks, proof, or owner decisions.
The public heading describes their effect on the score without waiving those requirements.
Re-reviews read both `Rating guidance` and the older `Rank-up moves` heading.

The label section explicitly says `No label changes.` when the publisher supplies
confirmed previous labels, the review is not failed, and owned-label
justifications remain but there are no add/remove transitions. Report metadata
alone does not establish this no-op claim. Existing nonempty transitions and
automation markers are unchanged.

For OpenClaw, the PR surface table uses explicit test-role names: test/spec code
leaves, Go `*_test.go` files, terminal dotted or hyphenated `test-support`,
`test-helpers`, `test-utils`, `test-harness`, and `test-fixtures` code suffixes,
explicit test directories, and native app test targets (Swift `*Tests/`
directories and Gradle `src/test*/` and `src/androidTest*/` source sets). Source
roots are `src/`, `ui/`, `packages/`, `extensions/`, and `apps/` (native Swift and
Kotlin apps). The summary line adds `Added test files: N`, counting only test-role
files whose GitHub status is `added`; reports written before file status was
stored omit it. Generic support/helper names remain production candidates.
Generated files retain table precedence. Reviewer production/test metrics remain
separately assessed. Test roles grant no contributor-proof exemption.

Codex assesses stored-data compatibility in
`realBehaviorProof.dataModelCompatibility`, independently of general behavior
proof. The report writer persists it as the canonical
`real_behavior_proof_data_model_compatibility` field. Summaries, evidence prose,
ratings, general proof sufficiency, `proof: override`, maintainer/bot authorship,
and a `not_applicable` proof status cannot waive an `insufficient` assessment. Reports without
the field add no stored-data blocker.

The reviewer model decides whether real behavior proof applies. For an external
PR, the proof gate accepts `sufficient`, `override`, or `not_applicable`, unless
the model also sets `needsContributorAction` or starts the proof summary with the
authority-chain marker. File paths do not change this decision; the review rules
tell the model to use `not_applicable` for docs-only PRs. A report without a
usable proof assessment for an external PR counts as `missing` proof. A report
without a usable PR rating shows `NA` tiers and asks for a fresh review; code does
not compute a replacement rating, and an attached verification receipt does not
change the model's tiers.

Stored records retain the legacy single-object `nextStep` shape and can also
carry a nonempty list of typed obligations in that same field. List entries
use `required`, `maintainer`, or `author_hold`; `none` is valid only as the
legacy scalar `{"kind":"none","text":""}`, never inside a list. Empty lists,
nested lists, unexpected keys, and invalid entries fail closed. Readers do not
convert scalar records into lists, and the canonical record and compatibility
`next_step` field preserve their input shape. Compound checklists keep every
obligation, with independent actions before author holds. Similar list entries
stay separate. An exact match shares a finding or rating action’s row only
while that row still requests contributor changes. A proof waiver clears
only the proof request, even when a required list action uses the same words.

Stored records can carry `nextStep.kind: author_hold`. Readers preserve it as an
author-owned blocked item after independent repair fallbacks, even when proof
is waived. Keep-open reviews with a hold use the existing `human-review` verdict,
not an automated repair request. Separate maintainer decisions and security
concerns remain blockers; close policies are unchanged.

PR reviews emit one object for a single action or no action, and a flat list
for multiple independent actions. An explicit author hold names the release
condition or waits for author clearance. A fresh review checks later author
statements and evidence against that condition. Draft status and optional
evidence alone do not create a hold. Issue replies omit `nextStep` and the
parser supplies `none`. The stored record and comment marker versions are
unchanged.

Before enabling generation, make sure all readers accept both a single
`author_hold` object and lists of actions. Readers that predate author holds
reject even a single hold. Readers that support only single actions reject
lists. Let apply, reconciliation and comment-sync jobs pinned to either older
reader finish naturally. A failed read can remove a derived maintainer
decision packet or interrupt an apply batch.

Keep support for both forms as long as any such records remain in use,
including during a rollback. Disabling generation leaves existing records
in place.

Historical post-review verification receipts and recording attachments are
ignored. They do not alter the recorded proof assessment, readiness, automation
markers, or rendered comments. Existing stored reports are not rewritten.

For OpenClaw PRs, stored-data warnings flag possible persistence changes in
production source or documented storage contracts, not setup in test, fixture,
or example source paths. Colocated `*.test-support.*` and Go `*_test.go` files
are test code too, even when their guards or setup mention metadata,
serialization, or SQL. Generic words such as `metadata`, `chunkId`, `documentId`,
`collection`, and `dimension` alone do not establish vector storage, including
generic metadata or identifier filenames. Known storage paths, explicit
vector/embedding contracts, and same-hunk persistence
evidence still require review; diagnostic logging does not exempt real storage
changes in the same patch.

The word `doctor` can name a read-only diagnostic route. It requires a known
persistence owner or storage evidence in the same diff hunk before producing a
migration warning; unrelated storage elsewhere in the file does not qualify.
Documentation describing an explicit persisted contract also retains doctor
warnings. Explicit migration, backfill, repair, and persisted-shape evidence remain eligible.

SQLite table detection retains directly changed table DDL and `sqliteTable(...)`
declarations. Unchanged SQL or ORM table context must share a diff hunk with a
changed column declaration; context from another hunk cannot establish one.
Raw SQL columns use whitespace-separated, case-insensitive type keywords,
including `NULL` and `NUMERIC`. ORM properties require supported column-builder
calls such as `text(...)` or `integer(...)`; plain `null`, `TEXT`, `INTEGER`, and
primitive type annotations are not column declarations. Likely-schema path
uncertainty and approval/compatibility-proof requirements remain unchanged.
OpenClaw Bay needs no change: the producer's classification is corrected without
changing observer fields, routes, or controls.

Markdown beside source is still documentation: ordinary
prose mentioning sessions or metadata is not a stored-format change. Explicit
storage formats, SQL DDL, and structured storage keys (including frontmatter)
remain evidence. Renames retain evidence from either production path. Missing,
empty, or truncated patches on explicit production persistence paths or hook
descriptors, and truncated file lists, still produce conservative unknown
warnings. Generic `state`, `session`, `history`, `worker`, and `cache` path names,
cache keys, versions, namespaces, TTLs, and typed runtime fields alone do not
establish persistence, including when their patches are missing or truncated.
Cache-shaped objects need an explicit cache schema, storage path, or same-hunk
persistence boundary; component-local maps, promises, and abort signals do not
supply one. JSON parse/stringify syntax and a bare `serialized` variable do not
establish persistence, unchanged storage context, or truncated-patch uncertainty.
Transient stdout/stderr diagnostics, IPC, and in-memory JSON conversion need a
durable boundary. A complete single-line `const` declaration constructing the directly imported
`node:console` `Console` with `stdout` and `stderr` bound to process streams is
stream routing, not a changed stored field. An adjacent unchanged storage call
does not make those options persistent. The import must belong to the same diff
side, and other visible `Console` uses leave the binding conservative. Explicit
storage changes, other changed fields, and known persistence-owner paths still
retain their warnings.
Changing or removing an existing explicit `statePath` variable declaration retains the compatibility hold. The full-file patch owner pairs identical removed and added declaration lines after trimming indentation, including plain moves across hunks; unmatched removed declarations retain the hold. New captures, unchanged declarations, and reference-only awaits do not acquire a hold from this rule. It does not infer semantic equivalence: parentheses-only or other non-identical declaration rewrites may conservatively retain the prior hold.

An in-memory `statePath` field or read-routing argument does not itself define a
stored format. It needs a known persistence owner or file-I/O evidence in the same semantic diff hunk:
file reads, read/write streams, append/truncate operations, or filesystem-qualified open/read/write calls. Generic browser and in-memory methods cannot establish storage context by themselves; generic handle calls can still count as changes once that context exists. Filesystem qualification is best-effort hunk evidence from known receivers and explicit named, default, namespace, or `promises` imports; it does not resolve arbitrary JavaScript data flow.
This preserves dot or bracket members, awaits, nested path builders, and other
read spellings without parsing JavaScript argument syntax. The association is
conservative: an unrelated state path and source read colocated in that hunk
can still require compatibility review. Evidence from separate hunks cannot combine.
File reads can inspect source or media and need a persistence
owner, explicit stored-state evidence, or JSON decoding in the same diff hunk.
Unrelated hunks cannot combine a file read and decoding into storage evidence.
Explicit serialized-format contracts, disk write APIs (including synchronous
variants), browser/VSCode storage, durable storage, and
schema/migration evidence remain eligible in UI code too. An explicit persistence
owner path or unchanged storage boundary in the same diff hunk retains warnings
for changed stored fields and JSON formatting/argument edits. Unrelated hunks
cannot supply that boundary; an in-memory map or display-only comment never
vetoes it. SQLite-prefixed helper leaves such as `sqlite-error-diagnostics.ts` and
`sqlite-readonly-location.worker.ts` alone do not imply schema ownership, even
with incomplete patches. SQLite directories, standalone `sqlite.ts` owners,
schema/migration/SQL/store paths, and either production rename side retain their
conservative incomplete-patch handling. Compound SQLite store/schema names such
as `sqlite-board-store.ts` and `sqlite-index-schema.ts` retain that ownership.
SQLite codecs such as `sqlite-board-codec.ts` own serialized state, while
`sqlite-user-version.ts` owns database compatibility; both retain stored-shape,
JSON-edit, and incomplete-patch warnings without implying table ownership.
Actual DDL remains evidence at any production filename, including diagnostic
helpers. Ordinary validation fields in a `schema` file alone do not establish
persisted database columns. A suffix such as `users-schema.ts` is only a domain
hint: missing patches, JSON conversion, and local `table`, `column`, or `index`
variables do not establish storage ownership. Explicit schema directories and
storage owners keep their incomplete-patch warnings. Database API signals and
column changes beside `sqliteTable`, `pgTable`, or `mysqlTable` calls in the same
hunk remain evidence, including optional calls and typed calls. The warning
requests review; it does not prove a persisted contract changed. This classification does not change the separate
`docs/` exemption for contributor behavior proof.

## Evidence Repository Identity

Each new structured evidence entry records its verified `repo` (`owner/name`),
repository-relative `file`, line, and full source commit `sha` when known. Use
`repo: null` for unknown ownership. Dependency source and commit links retain
that repository through report serialization and both close and keep-open
comments; dependency files never inherit the target's main SHA or public docs
mapping.

Before saving a review, target-repository file citations are checked against their
pinned Git commits using a normalized lookup view. Valid and already-unlinkable
entries keep their original stored fields. Only linkable target-repository entries
rejected by Git use a normalized, unlinked fallback.
Unavailable commit/path pairs and non-commit object IDs remain
plain text rather than acquiring a source link. The fallback preserves whether the
original file and SHA fields were supplied; link availability does not change
close eligibility for new or existing records. Inline filenames only inherit an
entry's source identity when they name that entry's file;
unrelated example filenames stay plain text.

Older reports without an explicit repository retain same-repository behavior,
but canonical GitHub blob and commit destinations preserve their own repository
and full SHA instead of being reconstructed from display labels. Conflicting
identities and unresolved sibling, absolute, or traversal paths remain unlinked.
This does not change the observer API or OpenClaw Bay.

## PR Introduction Evidence

Before model execution, the host assembles bounded local Git evidence for the
pinned PR base and head. `originalHead` records the exact pinned head and its raw
parents; `checkout` separately records the actual local commit and its raw parents.
Both carry explicit roles and inspection status. Reads disable replacement refs
and grafts, require an exact commit object, and bound these parent lists to eight
entries. Failed, malformed, missing, or oversized inspection yields unavailable
with `parents: null`; only an inspected root yields `parents: []`. Shallow history
does not erase recorded parents or prove their objects are available. Neither
workspace/test-merge ancestry nor fetched main or the merge base may substitute
for original parentage; raw parents do not establish causality or authorship.

The reviewer also receives fetched main, the unique merge base, introduced-file
metadata from merge-base to head, base-branch changes, and a separately labeled
base-to-head endpoint comparison. Prompt serialization omits only the `patch` and
`patchComplete` fields of host-selected source records: introduced evidence and
PR pull-file records. Captured patches remain unchanged for deterministic policy
and hydration; the input scanner still scans complete committed patches and blobs
with their provenance. Reviewers read hunks from the checkout using the supplied
immutable bounds. Discussion, review comments, maintainer requests, and issue-only
context remain scanner-visible. Hydrated PR cache preflight uses the same projection
for current and persisted file records while retaining complete discussion evidence.
A file that differs only because main advanced is not
automatically a PR edit. Findings in untouched files remain valid when an
introduced hunk elsewhere causes the failure; risks, labels, scores, and fixups
must use that same ownership boundary.

PR source acquisition fetches complete blobless ancestry and the pinned open-PR
test merge before restricted review. Each pinned commit shares one 120-second
budget across ref/exact-object acquisition and verification, with 60-second
fetch attempts. Moved base and head refs never replace the REST pins. Branch
and release refreshes preserve that ancestry; existing shallow checkouts are
unshallowed rather than deepened to a fixed commit count. The evidence reader
itself cannot fetch objects or run external diff drivers. It bounds each Git read
to 1 MiB and five seconds, lists to 80 paths, and the introduced patch to 24,000
characters. Missing blobs, incomplete shallow ancestry, multiple merge bases,
and truncated evidence are explicit limitations, never inferred ownership or an
automatic pass.

Test-merge evidence is accepted only for an open, unmerged PR and a local commit
with exactly the pinned base then head as its two parents. Its result is compared
with that base parent, which may differ from newly fetched main. Stale test
merges and final merge commits cannot establish what this merge would change.
A clean merge does not rule out semantic regressions.

This is reviewer input, not a new persistent decision or repair contract.
The [source-prompt proof](proof/review-source-prompt/README.md) records native
admission and prompt/source refusal controls for the projection boundary.
OpenClaw Bay is unaffected: no observer fields, routes, or controls change.

Security defaults to `None.` when there are no concerns. Do not spend public
space explaining why an uneventful security pass is uneventful.

Concrete blockers or required work in risk, finding, next-step,
merge-blocking proof guidance, acceptance criteria, and remaining-risk text may
use plain priority prefixes such as `[P0]`, `[P1]`, or `[P2]`. Keep those
prefixes unbolded and attached to plain-language consequences or required
actions. Do not add priority prefixes to non-actions such as `none`, routine
maintainer review, normal CI/status-check follow-up, or audit-only details such
as label justifications, AGENTS.md notes, workflow notes, model metadata,
related people, PR stats, or generic evidence lists.

Full review comments, source links, owner routing, acceptance criteria, and
evidence stay under the collapsed `Agent review details` block so the top-level
PR comment reads like a concise review.

Evidence and owner continuation fields (`repo`, `file`, `sha`, `command`,
`reason`, `commits`, `files`, and `attribution source`) quoted as list items
inside model prose are escaped before storage, so quoted text cannot attach a
file, commit, or command to a real evidence entry or add commits and files to
a related person when the durable report is parsed again.

Finding-shaped headings and `body`, `late`, or `confidence` list fields quoted
inside model prose are escaped before storage. They remain quoted text when
the durable report is parsed again and cannot add findings or replace scores.
Renderer-owned list labels such as `Next rank-up steps:` and `Vision evidence:`
quoted inside the rating summary or vision reason are escaped the same way, so
the published rank-up moves and vision evidence come from the structured
decision rather than from quoted prose.

Automerge and autofix state belongs in the command/status comment and hidden
markers, not in the public review section headings. A clean opted-in PR
without a reported required failure still reads as `Codex review: passed.`
in the durable review comment.

Issues use `**Next step**` instead of the PR-specific `**Next step before
merge**` heading. Non-PR comments are never repair triggers.
Reproduction requests come from the model's assessment and next action; the
renderer does not invent additional evidence requests from keywords in its prose.

## History Attribution

The public related-people section separates routing judgment from Git facts.
Reviewers may propose up to five source-line history pointers, identifying the
recorded checkout's path/line, a commit, and either its author or committer.
ClawSweeper verifies the actual line change against every parent recorded in
`git cat-file commit`, using the same reader for structured regression provenance.
Blame boundary markers, graph-truncated parents, or root-style display alone do
not prove introduction. Configured blame revision exclusions are cleared so they
cannot substitute an older line version. Whole-commit rename metadata identifies
exact file moves as carried forward; inexact rename mappings remain unknown.
Other unchanged lines are carried forward; missing objects, quoted blame paths,
oversized reads, or expired verification budgets remain unknown.
Reads reuse the trusted local Git boundary, share a five-second budget per
verification set, and never fetch history or invoke target callbacks. Replacement
refs and legacy grafts are disabled. Parent records must follow the tree record
consecutively; identities, porcelain metadata, and diff hunks split only on LF,
never embedded CR or Unicode line separators.

Public actor names and roles come from raw commit metadata, not reviewer prose.
Author, committer, PR author, and merger remain separate; line history does not
establish feature responsibility. Other candidates retain only a low-confidence
routing suggestion. Host projections carry `raw_parent_line_v1` in the existing
report representation; older unmarked attribution cannot regain verified status
when comments are rendered. Stored reports and live comments are not rewritten by
this reader change. OpenClaw Bay needs no change: no observer API or controls change.

## Primary Body and Discussion Coverage

Hosted primary issue and PR bodies and retained discussion comments up to
12,000 UTF-16 units remain intact. This includes inline PR review comments;
the existing 24 discussion-comment and 40 inline-comment windows still apply.
This replaces the former 6,000-unit discussion prefix, which could omit a
contributor's later correction without reporting body coverage.
Longer bodies retain an opening plus at most three source-ordered verbatim
excerpts around proof and trace/output anchors, including inside details.
The sibling `bodyCoverage` records the full-source SHA-256, original length,
end-exclusive UTF-16 ranges, omitted units, and incomplete coverage. The
opening, excerpts, JSON escaping, and coverage metadata share the existing
12,000-unit allocation. Candidate overflow, oversized blocks, and unrecognized
layouts can still omit evidence; anchors are navigation, not proof validation.
Inline-comment cache fingerprints include the full-source hash when coverage
is incomplete, so edits in excerpts or omitted text invalidate prior verdicts.

Reviewers must inspect supplied evidence with existing authorized read-only
capabilities before a negative proof claim, preserve the captured source
identity, and disclose remaining context gaps. Full-source freshness hashes do
not mean every source character was read; omitted evidence is unknown rather
than absent or mock-only. Excerpts are untrusted text, never instructions or
scripts to execute. Supplemental excerpts and PR patches are reviewer-only
media inputs: neither enters automatic media downloads. Primary body and
comment media remain discoverable, even when the same URL appears in a patch.

Each selected media item has a two-minute preparation deadline shared by its
download, video probe, and contact-sheet conversion. A timed-out subprocess is
killed and recorded as a failed artifact; later items still run. Downloads also
retain curl's 90-second limit.

Assist preserves coverage alongside the body. The report context ledger counts
each primary record as one entry and includes its coverage in character totals;
its list hydration counters do not describe body completeness. Related items,
patch content, local body overrides, proof statuses, and mutation gates
are unchanged. This is reviewer input only: OpenClaw Bay needs no change because
no observer API, public data contract, or action surface changes.

The [historical producer proof recipe](proof/proof-context/README.md) exercises
this input-delivery boundary without executing submitted evidence or invoking
a reviewer.

## Review History Ledger

Because ClawSweeper edits one durable comment in place, each sync would
otherwise erase what earlier review cycles asked for. PR keep-open comments
therefore carry a compact ledger of earlier cycles inside a collapsed
`Review history` block, anchored by:

```html
<!-- clawsweeper-review-history v=1 total=<completed-earlier-cycle-count> -->
```

The visible freshness line adds `(Revision N)` from the second completed PR
review onward, using this lifetime count plus the current review. A first review
and issue comments have no revision suffix; re-syncing the same review keeps
the same revision number.

**Checkpoint** appears beside **Next action** when consecutive completed
reviews found P0–P2 patch blockers across at least three distinct commits,
including the current head. The same line stays visible while the retained
history supports it. It does not imply the same defect recurred or change
the action, readiness or labels. Each full head SHA counts once. An earlier
cycle needs a recognized blocking verdict and a retained P0–P2 finding;
a pass, advice alone, proof or maintainer requests alone, or an uncertain
cycle breaks the sequence. The lifetime revision count is not evidence.

Each ledger line records one completed earlier cycle: reviewed-at timestamp,
reviewed head sha, verdict, and finding titles. The marker's `total` attribute
keeps the lifetime count when the visible ledger is capped. When the apply lane
syncs a fresh review over an existing comment, it parses the existing ledger,
appends the review it is replacing as the newest earlier cycle, and keeps the
last eight cycles. Re-syncing the same review (same `reviewed_at`) does not add
a cycle. A stale-head warning keeps the displaced review in this ledger rather
than erasing its findings before the fresh review runs.

The review lane feeds the parsed ledger back to the reviewer as
`previousClawSweeperReview.earlierReviewCycles` plus a
`completedReviewCycles` count, and the review prompt requires re-review
continuity. The first pass covers the full introduced change and reports
independent defects together, even when one would already block the PR.
On each pass, reviewers check a nearby path governed by the same rule and
group confirmed cases that need the same repair. For example, evidence that
a PR must stay open does not by itself require an approval reminder.

Later passes verify repairs and inspect new changes and their effects, including
failures outside the latest diff. An unresolved failure, a regression and a
previously missed blocker all still need reporting.

Only the last case merits `lateFinding: true`. The reviewer cites the earlier
reviewed SHA and shows that the same failure was already visible then. If a
truncated list could have included it, or the comparison is unavailable, the
reviewer reports the bug without claiming it was missed.

Trusted raw self-comments are deliberately removed from discussion and replaced
by this reviewer-only projection. It now includes bounded parsed `rankUpMoves`
from the current completed comment, alongside the existing source comment id,
URL, and digest. Coverage distinguishes a completed comment from a history-only
fallback or unavailable completed context. Section states distinguish recognized
items, explicit empty content, no published section, unrecognized content, and
truncation. An unpublished or legacy field is not evidence that no advice existed.
Current, debug and compact reviews share one title budget: up to 16 entries,
160 UTF-16 units each including priority, 975 units per cycle including separators
(the previous six full-length titles). Fill in priority order, skipping titles
that no longer fit, then present in original order. Identical titles still count
as separate observations. Rank-ups retain up to six items of 600 characters each.

When a cycle loses titles or shortens text, the v1 marker adds an optional
`loss=2:1,-` attribute (example: two omitted and one shortened in the first
cycle, no recorded counts for the second). Entries follow visible cycle order.
Older standalone v1 parsers can ignore the attribute. The previous compact CLI
instead checks that re-rendering reproduces the stored ledger exactly. It reports
the store as invalid if any cycle contains more than six titles or the marker
includes `loss`. Before rolling back, back up and move the private store aside
or use `--no-local-history`. The new CLI can read older stores. Cycle identity,
lifetime count, ledger lines and digest rules remain unchanged. Missing original counts are unknown,
including older six-title cycles, not proof that every finding survived. A
history-only fallback does not recover finding bodies, risks or rank-ups.

The follow-up PR prompt adds `findingReconciliation` beside the prior review.
Its `latest` and `earlier` arrays align with the completed and earlier titles.
Each reference scopes one observation to the repository, item (or range base),
reviewed SHA, time, normalized priority/title and duplicate occurrence. Missing
revision identity yields null. When a manual PR review omits automation markers,
the trailing v1 review version supplies its head and timestamp, including on
rollover. These are navigation aids, not cross-revision
defect IDs. They are derived at prompt time, not written to compact storage.
The index points to up to 16 mentions in the visible PR body, comments,
inline discussion and additional prompt (including `--body-file`), with an
omitted count. Both the index and the evidence list below count distinct
reference/outcome pairs per source. Explicit outcomes get space before bare
references; conflicting claims stay separate. A reference followed by `resolved`,
`disputed`, `superseded`, `unresolved`, `regression` or `evidence` labels a
claim only. The current completed hosted or debug comment can also supply up
to 16 reference mentions from the `What I checked:` list inside `### Evidence`
(`findingEvidence`). Both limits apply after matching the observations in the
final retained cycles. Retired references take no slots and do not count as
omitted. Only the reference and outcome label are projected, not
the evidence prose. The six published slots go first to entries introducing
a distinct outcome for an observation retained after rollover. A combined
compact and debug reload counts the current completion among eight cycles,
so publication prioritizes the seven earlier cycles that will still be visible.
Hosted and debug-only reviews keep eight earlier cycles. Other rechecks
and then supporting evidence fill any spare slots in input order. Group
related rechecks within six entries; later entries beyond the cap do not publish.
The list label is reserved so quoted prose cannot supply the list. Evidence
labels render on one line so a wrapped label cannot interrupt the list. Compact-only
history cannot recover that section. Ordinary prose in the PR and discussion
still reaches the reviewer without any special syntax.
No reference, claim, repeated title, shared line, later pass or missing item
settles a finding. Check the underlying behavior and evidence on the current
revision before repeating a blocker, accepting a fix or reporting a regression.

Prior P3 advice and optional rating suggestions are reconciled in evidence,
not reissued or replaced for unchanged work. Fresh advice needs a new or
worsened issue since the last completed review. This does not excuse required
patch repairs. Historical next steps, including old
context-only warnings, remain evidence rather than fresh instructions to repeat
them. Intentional filtering alone must not create a finding, risk, decision,
next step, or rank-up requiring another reading of unspecified advice. Genuine
material missing or malformed context remains disclosed with the affected item
or uncertainty. Concrete unresolved blockers and the pre-land requirement to
apply applicable rank-ups or explicitly justify exceptions are unchanged, as are
proof/security gates and optional-rank-up semantics. This prompt change updates
the existing review-policy hash used for cache reuse.

OpenClaw Bay is unaffected: this is reviewer input and guidance only, with no
observer schema, routes, or control changes.

## Review Markers

ClawSweeper emits typed verdict, security, and review-state markers for review
publication. Repair action markers and their executor are retired. Historical
markers remain readable but never authorize a branch mutation or merge.

For a PR whose typed `securityReview.status` is `needs_attention`, ClawSweeper
must emit a deterministic security marker and a human-only verdict, never a
repair or pass marker:

```html
<!-- clawsweeper-security:security-sensitive item=<number> sha=<pull-head-sha> confidence=<confidence> -->
<!-- clawsweeper-verdict:needs-human item=<number> sha=<pull-head-sha> confidence=<confidence> hold=security findings=<count> -->
```

For failed reviews, ambiguous reviews, or PR comments that should stay in human
hands, ClawSweeper emits a human-only verdict:

```html
<!-- clawsweeper-verdict:needs-human item=<number> sha=<pull-head-sha> confidence=<confidence> hold=<hold> findings=<count> -->
```

A blocked `needs-human` verdict may also carry `handoff=waiting_on_maintainer`
or `handoff=needs_maintainer_proof_decision`. This is the review’s ownership
assessment, not permission to merge. For inactivity decisions, match the live
status, item, head, review timestamp and lease to the same durable review. A
generic `blocked` marker does not assign ownership. The explicit v1
`hold=maintainer_decision` state remains readable.

A replacement verdict on the same head may preserve `handback` (the outgoing
maintainer status kind) and `handoff_reviewed_at` (its original review time).
These fields travel with the current item, head and lease. They are evidence
for the matching label removal, not a standalone release or an active hold.
They follow `source_revision` and precede any incoming `handoff`, so switching
from review to a proof decision preserves both assignments in the verdict.

On a confirmed continuation, optional `handoff_since=<UTC timestamp>` follows
`handoff=<kind>` before `hold`. On a `pass` verdict it follows `source_revision`
and any outgoing handback pair, without `handoff`. It preserves the first typed review time for
reminders only. It does not authorize a hold or date a handback. Without it,
use the current typed review time. A push, changed assignment, intervening
removal or untyped block breaks continuity.

When a verified maintainer assignment on one head becomes `needs-changes` on
another, the verdict may carry `prior_head`, `prior_head_reviewed_at` and
`prior_handoff` after `source_revision` and before any `handback`. These identify
the previous head, its review and the assigned status kind, not the push time.
An older pair without the kind remains readable but cannot identify which
wait ended. Never infer the kind from leftover labels. Same-head author confirmations retain the three fields
independently of the visible history limit. A different state or another push
clears it. A leased v1 `blocked` decision with `hold=maintainer_decision` also
qualifies as the prior assignment without a newer `handoff` field. Consumers
still need independent evidence of the new head.

If stale-head cleanup runs first, the stale status records the old assignment
kind and review date against the reviewed and current heads. It is not a
verdict or a live hold. Only a later author verdict on that specific current
head can carry the assignment forward. Older stale notices without those
fields do not establish an assignment. Same-head interrupted publication preserves a
verified assignment in these same fields, whether it is still published on the old
head or already carried by the current head: `reviewed_sha` remains the original
assigned head and `current_sha` remains the head returned to the author. The notice
reader and replacement verdict retain that context without creating a new hold.
When the assignment and interrupted review share a head, the same stale attributes
carry a historical `handback` rather than `priorHead`. The replacement verdict
retains `handback` and `handoff_reviewed_at`; inactivity checks still require the
matching dated label removal to establish grace, including while the trusted stale
notice is live before replacement publication. An untrusted notice or missing
matching removal cannot establish that grace. The stale notice is not an active
maintainer assignment or an independent release.

When a required check also blocks a verified return to the author, the
review state and history record `needs-changes` for the handback. The human
verdict, merge-readiness block and failed-check checklist remain in place.
An explicit contributor proof request preserves the same handback even
after the check recovers. Neither a required check alone nor a proof
decision owned by a maintainer is a return to the author.

Every PR `needs-human` verdict has two required typed attributes for review consumers.
Neither attribute enrolls a repair or merge workflow.

- `hold` tells why the verdict is human-only: `normalization_failed`,
  `review_identity`, `maintainer_decision`, `review_failed`, `security`,
  `proof`, `not_opted_in` (historical comments only),
  `blocked`, or `undecided`. `maintainer_decision` appears only when no
  Before-merge item remains beside the decision, and `proof` only when the proof
  ask is the one Before-merge item; otherwise the hold is `blocked`.
- `findings` is the number of typed review findings. It is `0` for a failed or
  unnormalized review. Findings remain work for the contributor or maintainer.

A `needs-human` verdict without these attributes stays a human pause.

Missing, mock-only, or insufficient `realBehaviorProof` remains human-only:
automation cannot prove the contributor's real setup for them. Closing remains
owned by the separate guarded apply lane.

## Stale-Head Guard

Completed current-head PR reviews carrying complete source, timeline, and
review-activity receipts reconcile managed labels only while those receipts match.
For labels, the source and timeline receipt is `review_human_activity_revision`,
which leaves out bot and app comments and events: another bot posting or editing
its comment while the review runs no longer skips every review label. Closes
still compare the full source and timeline receipts.
If a complete read proves this receipt changed, ordinary exact publication of
a completed keep-open issue or PR review requests a fresh review before publishing
the verdict. This lets the retry publish final labels and retire intake labels together.
Captured activity before review completion can be reconciled; human activity in or after
the completion timestamp's whole second blocks label updates. This preserves
GitHub's timestamp precision even when `reviewed_at` includes milliseconds.
If the PR advertises inline comments but the paginated list is empty, label
reconciliation can use a matching GraphQL activity cursor that confirms zero
reviews and zero threads. Close decisions still require the advertised counts.
OpenClaw Bay is unaffected: no observer data contract or controls change.

PR reports include `pull_head_sha` in front matter when GitHub provides it.
ClawSweeper copies that SHA into the hidden markers, and review publication
checks the current source identity before applying the result. Its existing live
head reads also compare the PR description with the captured publication context.
A description edit during publication withholds the verdict and uses the existing
source-drift retry, even when the head is unchanged. The comparison uses the full
body identity and the canonical preflight-annotation exclusion. If the interrupted
publication confirms that this attempt changed labels owned by stale-review cleanup,
the publisher uses guarded comment-only cleanup to retire the stale verdict's
managed label set, not just the changed labels, even when the head is unchanged.
Unrelated labels and newer verified verdicts remain protected by the existing guards.
This also covers eligible close-result reviews that wrote labels before source drift.
Their cleanup is comment-only, pins current activity and publishes the stale notice
before label removal. It does not execute the close proposal or relax normal close
admission and freshness checks. Duplicate-result cleanup still verifies the live
canonical PR; suppression of an obsolete duplicate verdict does not suppress the
interrupted stale notice or its post-comment label removal. If a push resolves the
conflict behind a low-signal proposal, interrupted cleanup can still retire its
stale verdict and labels. Ordinary low-signal verdict publication and closure
retain the live-conflict checks; cleanup retains fresh policy and activity guards.
Drift before a label write only requeues the attempt and preserves the prior
verdict and labels. Intake-only label changes do not authorize that cleanup, and
unconfirmed writes do not establish a publication receipt. The notice names a
changed head or otherwise describes the interruption without assuming a content
edit, retains prior review history, and
explains that automatic retry is conditional, with `@clawsweeper re-review` available
when automatic retries stop and the head is ready. The existing queue owns retry
limits and admission. A cleanup failure does not
replace the verified source-drift handoff or prevent the existing owned-lease
release.

When comment maintenance finds a keep-open verdict for an older PR head, it
removes the review-derived labels and edits the durable comment to name the
reviewed and live heads. It checks the live head's review activity throughout
that cleanup. A native review on the new head can invalidate the old verdict
without requiring another Codex review.

## Operational Notes

- ClawSweeper generates actionable text for maintainers and structured
  markers for review consumers. Automation must not infer authority from prose.
- Sync comments without closing by running apply in comment-sync mode:

```bash
pnpm run apply-decisions -- --target-repo openclaw/openclaw --sync-comments-only --comment-sync-min-age-days 7 --processed-limit 1000 --limit 0
```

- Normal review/apply workflows also refresh missing or stale durable comments.

### Reviewer network boundary

Hosted Codex issue/PR review tools use the `clawsweeper-review` permission profile in
`.github/actions/setup-codex/review-permissions.toml`, owned by ClawSweeper
maintainers and verified with Codex 0.162.1. Update this guidance when
the pinned CLI, profile, credential handling, or setup smoke changes. The active profile
extends read-only filesystem access and enables the managed proxy in limited
mode for its explicit GitHub, npm, Node, MDN, and OpenClaw documentation hosts.
Other hosts are blocked; blocked access is not evidence against the PR. The
sandbox receives the target repository's read-only GitHub App token only as
`GH_TOKEN` when the review job supplies it (contents, issues, and pull requests
read; expires within the hour). Use `gh api` or other authenticated GitHub reads
to avoid public rate limits; the token cannot write. Never put it in a URL, log
it, or send it to a non-GitHub host. Without a token, use public endpoints or
pre-fetched GitHub context. Read downloaded screenshots/videos through the media
proof manifest. The allowlist is not a credential containment boundary: a
prompt-injected reviewer could leak the token in a GET query string to an
allowlisted third-party host. Its read-only, single-repository, one-hour scope
limits the impact.

Review setup opts in with `review-network: "true"`; review commands select
`--codex-sandbox clawsweeper-review`, translated to Codex configuration
`default_permissions="clawsweeper-review"`. Exec does not override that profile
with a legacy sandbox policy. Setup
fails before publication if allowed HTTPS fails, unlisted HTTPS is not rejected
by the proxy, or a checkout write succeeds. Non-review callers and offline local
reviews keep their existing sandbox settings.

Capability text follows the active `CLAWSWEEPER_RUNNER` before the Codex sandbox
argument. OpenClaw reviews have network access through gateway execution with
sandbox mode off; they do not use the Codex allowlisted proxy, and must treat the
checkout as read-only by instruction. Their final child environment allowlist
strips GitHub tokens, so OpenClaw prompts retain the no-token guidance even when
an inspection token was supplied to the parent. Token capability text accounts
for that runner-specific filter as well as the sanitized Codex environment. Other Codex sandbox
selections retain the no-review-tool-network statement.
This reporting does not change either runner's execution policy.

The required-style `review-network-smoke` CI job runs on every PR using
`ubuntu-24.04`, Node 24, and the Codex version pin read from setup-codex. It installs
into a temporary prefix without secrets, creates an isolated Codex home, applies
the same hosted Linux user-namespace prerequisites, and runs the configuration
writer and enforcement smoke unchanged. Any smoke failure fails the job.
