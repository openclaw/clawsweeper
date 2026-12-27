# Stalled PR Close Policies

Two PR-only close reasons handle external pull requests that stop making
progress: `stalled_unproven_pr` and `abandoned_pr`. Both are review-proposed
and apply-guarded like every other close reason: review records the proposal,
and apply re-checks live GitHub state immediately before any mutation.

Both reasons are for non-maintainer pull requests only. Maintainer-authored
PRs, protected labels, and the standard exemption labels
(`clawsweeper:human-review`, `clawsweeper:manual-only`, `clawsweeper:autofix`,
`clawsweeper:automerge`) block them. On `openclaw/openclaw`, the descriptive
`merge-risk: 🚨 security-boundary` label alone does not block either reason.
If the same PR would be closed without that label, apply closes it automatically;
there is no additional maintainer approval. A current-head security finding,
independent protected label, or ordinary stale-policy hold still keeps it open.
This exception grants no merge or repair permission.

## Maintainer handoffs

The existing PR status queue is exclusive: `status: 👀 ready for maintainer look`,
`status: ⏳ waiting on maintainer` or `status: needs maintainer proof decision`.
Filter open PRs by these labels for review, decision or proof work. They do
not authorize merge. A contributor blocker takes precedence over a maintainer
proof decision. Status sync replaces the previous status on return to the
author and removes all three on a stale head. An unchanged status does not
get a new label event. Consumers should match the trusted [review-state
marker](pr-review-comments.md) to the PR number and current head, and reject
superseding author work. A review request alone is not a published handoff.

Both reasons below and `low_signal_unmergeable_pr` recheck these holds and
`no-stale` at apply, including immediately before closing. Comment-only sync
and close-reason filters do not bypass the inactivity check: a close verdict
must not overwrite the review that proves a current wait. A removal by a bot
or human restarts the reason's inactivity window: 14 days for stalled proof,
30 for abandonment, and the larger of 30 and `--stale-min-age-days` (default 60) for low signal. A PR status alone is not enough: the latest ClawSweeper
review must have the matching item, lease, live head and state. A generic
blocked review cannot inherit an older handoff. The typed verdict must assign
that same wait or proof decision to the maintainer. Newer author work supersedes
it. Removing a PR status restarts the clock only if a matching review already
assigned that handoff on the current head. When a same-head review replaces
the comment, its typed verdict carries the outgoing assignment so the first
matching removal still starts the window, even when the label was removed
before the replacement. The still-current assigning verdict uses that same
first removal. Re-adding the label without a fresh matching review cannot
revive the assignment or shorten the remaining window, including after a
same-head replacement. Later removals do not restart the window.
Removing `no-stale` does not depend on a review. A required check alone never assigns ownership; it still blocks
readiness alongside an explicit maintainer decision or approval.
Stalled and abandoned checks read only label events and the separate
force-push history, not the full PR timeline. Failed reads and undated releases
keep the PR open without certifying a successful publication. Missing dated
head or author evidence and unknown mergeability also cannot establish a
verified low-signal hold.
Barnacle owns warnings, fresh notice grace and maintainer reminders; ClawSweeper
does not issue a second reminder or edit human exemptions for handoffs.

For current-head `pull_request` Actions runs associated with this PR, the latest
run of each workflow can block closure with `action_required`. Without an
explicit association, consider every PR on that source branch that could have
owned the run, including PRs closed after it started. The unique match must
have the same repository and head. Check newest runs first within a workflow:
an ambiguous skip neither counts as dated activity nor displaces an
associated approval wait. An older ambiguous run cannot block a verified
successor. A verified pending approval establishes a hold even when label
history is unavailable, before reading other workflows' jobs. A skip with
confirmed PR ownership clears an earlier approval without erasing earlier
execution. Its own activity date still counts after an empty cancellation.
For low-signal PRs, an in-window, attributed skip still proves head activity
when another workflow's approval is ambiguous. It proves neither approval
nor execution. A dated force-push to the current head inside the same window
also establishes low-signal activity despite unrelated CI ambiguity, a partial
Actions inventory or a run-list read that fails after ordinary retries. None
of these proves approval or execution. Quota and runtime-budget errors still
defer apply. A live assignee, requested reviewer or team, maintainer review or
maintainer inline comment can independently verify a low-signal hold. Without
an independent hold, an incomplete read keeps the PR open without certifying
publication. Reuse the supplied timeline; when none is supplied, keep
the bounded force-push-only reader. Expired, undated, future or wrong-head
events cannot settle the ambiguity.
Ordinary same-repository CI does not need approval-release evidence; an empty
canceled run does not block inactivity. For potentially gated fork runs use the
earliest job start backed by an executed step across all attempts of each
associated run. The latest of those first executions counts, even if an
older run waited longer for authorization. A retry of one run cannot reset
its first execution. A complete terminal cancellation with no jobs, or only
canceled or skipped jobs whose steps demonstrably never started,
does not erase an earlier execution or extend the inactivity clock on its own.
Its creation date does not count as source activity. Without another dated
source event, the existing missing-evidence guard still keeps the PR open.
Low-signal rechecks use the same verified execution dates: a canceled run
that executed steps counts from its first execution, not from cancellation.
A completed step interrupted by cancellation counts when its start is dated
within the job. Skipped or undated steps are not execution evidence. GitHub
quota and runtime limits defer apply through the existing retry handler.
An ambiguous approval or missing job history cannot certify a hold. A
verified first execution on another associated run inside the window still
can. Without independent evidence, missing history keeps the PR open
without a receipt. A failing job, timeout, arbitrary check
name or free-text request is not proof of authorization. No new hold applies
to independent reasons such as verified implementation or duplicate closure.

## `stalled_unproven_pr`

An external PR was asked for real-behavior proof, the ask expired, and the
branch is low-rated and idle.

Review may propose it only when all of these hold:

- `realBehaviorProof.status` is `missing`, `mock_only`, or `insufficient`;
- `prRating.overallTier` is `D` or `F`;
- the proof requirement is visible on the PR (ClawSweeper review comment,
  proof nudge, or a needs-proof label).

Apply additionally verifies live state:

- the PR is older than 14 days and its current head has no source-triggered
  workflow run associated with that pull request created in the last 14 days.
  This immutable run creation time counts a push of an old commit as fresh
  activity without letting later CI reruns reset the clock. A force-push event
  targeting the current head also resets the clock; missing source-activity
  data keeps the PR open;
- a dated proof request is visible on the PR — a needs-proof label timeline
  event or a proof-nudge comment — and the latest dated request is at least 14 days old,
  so the contributor had a real window to respond. The durable review comment
  is edited in place and cannot date the ask, so it does not count;
- the PR is not a draft (drafts route to `abandoned_pr` instead);
- no `proof: sufficient` or `proof: override` label is present;
- no assignee, requested reviewer/team, or maintainer comment/review/inline
  comment, and no ordinary human comment, review, inline-comment edit, or PR
  body edit within the same 14-day inactivity window. Bot chatter does not
  reset that window; unreadable identity or dates keep the PR open.

The close comment names the missing proof kind and invites reopening with a
live run, logs, or a reproducible validation transcript. Historical proof-nudge
comments still count as dated proof requests; the proof-nudge lane itself was
retired in July 2026.

## `abandoned_pr`

An external PR has clearly been abandoned in a non-landable state.

Review may propose it for stalled external PRs, but not for high-quality
proven work: an `S`/`A`/`B` overall rating with sufficient or overridden proof
blocks the reason because that work belongs in repair/adopt paths.

Apply additionally verifies live state:

- the PR is older than 30 days and its current head has no source-triggered
  workflow run associated with that pull request created in the last 30 days,
  using the same push-safe, rerun-stable inactivity clock as
  `stalled_unproven_pr`;
- the live PR is still stalled: a draft, labeled
  `status: ⏳ waiting on author`, failing checks, or not cleanly mergeable due
  to conflicts on its current head
  (combined status failure/error, or a check run concluding
  `failure`/`timed_out`) on its current head;
- no human engagement, same checks as above using the 30-day window.

The close comment acknowledges the useful part of the work, states the
observed inactivity window and stalled state, and invites a rebased reopen or
a fresh PR with green checks.

## Failure posture

Live-state probes run through safe wrappers: if any GitHub read fails, the
apply run records a skip reason and keeps the PR open. Snapshot drift rules
still apply — any new commit, comment, or label change since the review blocks
the close until a fresh review confirms the proposal.
