# Issue review advisory labels

ClawSweeper reviews remain proposal-only. Structured review fields describe a
possible human implementation; they do not dispatch a repair worker or create a PR.

Reports store the lane fields in frontmatter:

- `item_category`
- `reproduction_status` and `reproduction_confidence`
- `requires_new_feature`, `requires_new_config_option`, and
  `requires_product_decision`
- `implementation_complexity`
- `auto_implementation_candidate`: `none` or `strict_bug`
- `work_candidate`: `none`, `manual_review`, or `queue_fix_pr`
- `work_status`: `none`, `manual_review`, or `candidate`
- `work_priority` and `work_confidence`
- `work_cluster_refs`, `work_validation`, and `work_likely_files`

For open issues with complete, current kept-open reviews, apply/comment-sync
also projects a small owned set of advisory GitHub labels from the same
structured fields. Comments explain the evidence; labels expose routing state
for GitHub issue lists, searches, and project views. These labels do not
dispatch repair, merge, or close work. Existing unrelated labels remain untouched.
Failed or stale reports are skipped so outdated review conclusions do not mutate
live issue labels.
Close proposals are not label-mutated during apply, so advisory label writes do
not advance an issue's `updated_at` before close eligibility gates have finished.
When ClawSweeper does sync labels, the report frontmatter records
`labels_synced_at`. The scheduler treats `updated_at` values up to that timestamp
as ClawSweeper-owned churn, similar to durable review comment syncs, so a
label-only apply pass does not immediately queue another review of the same item.

| Label                                 | Source condition                                                                                                                                                                                                        |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clawsweeper:current-main-repro`      | `type: issue`, `reproduction_status: reproduced`, and `reproduction_confidence: high`                                                                                                                                   |
| `clawsweeper:source-repro`            | `type: issue`, `reproduction_status: source_reproducible`, and `reproduction_confidence: high`                                                                                                                          |
| `clawsweeper:not-repro-on-main`       | `type: issue`, `reproduction_status: not_reproduced`, and `reproduction_confidence: high`                                                                                                                               |
| `clawsweeper:needs-live-repro`        | `type: issue`, `reproduction_status: source_reproducible`, and reproduction confidence below high                                                                                                                       |
| `clawsweeper:needs-info`              | `type: issue`, `reproduction_status: unclear`, and reproduction confidence below high                                                                                                                                   |
| `clawsweeper:linked-pr-open`          | the live issue has an open GitHub closing-PR reference                                                                                                                                                                  |
| `clawsweeper:no-new-fix-pr`           | an open linked PR, manual-review lane, product decision, or security review means a new automated fix PR should not be queued                                                                                           |
| `clawsweeper:queueable-fix`           | `work_candidate: queue_fix_pr`, `work_status: candidate`, and `work_confidence: high`                                                                                                                                   |
| `good first issue`                    | an unlocked, current-main reproduced, high-confidence `bug` with `small` complexity, a strict-bug repair prompt plus validation steps, and no linked-PR, feature, config, product, security, or protected-label blocker |
| `clawsweeper:fix-shape-clear`         | high-confidence `queue_fix_pr` or `manual_review` work includes a repair prompt, likely files, or validation                                                                                                            |
| `clawsweeper:needs-maintainer-review` | manual-review candidate/status or a confirmed maintainer-only product decision |
| `status: ⏳ waiting on maintainer` | current, explicit maintainer-only next step as described below |
| `clawsweeper:needs-product-decision`  | `requires_product_decision: true`                                                                                                                                                                                       |
| `clawsweeper:needs-security-review`   | `item_category: security` or a `securityReview` status of `needs_attention`                                                                                                                                             |

## Maintainer handoffs and inactivity

Only a complete, current kept-open issue review can publish a handoff. The
review's typed `nextStep.kind` must be `maintainer` and the decision must select
`manual_review` or require a product decision. Use `required` if the reporter
still owes anything, even alongside a policy question. Queueable work,
`clawsweeper:needs-info` and `clawsweeper:needs-live-repro` exclude the handoff.
Legacy or missing intent, claims in prose, assignment and reviewer requests
do not create one. The next current review replaces the owned status, including
removing it when work returns to the reporter. Failed or outdated issue reviews
cannot publish a new decision or release an old one.

The existing [maintainer triage view](triage-dashboard.md) includes confirmed
product decisions as well as advisory manual reviews. For the confirmed subset
filter open issues by both `label:"clawsweeper:needs-maintainer-review"` and
`label:"status: ⏳ waiting on maintainer"`. Neither routing label on its own
is a Barnacle hold. Check for newer reporter requests or superseding activity;
unchanged assignments are not republished. ClawSweeper does not send reminders or
write `no-stale` for handoffs. Barnacle owns notices and their full grace period.

For rollout, enable the ClawSweeper publisher first where possible. Keep
manual `no-stale` protection until both changes are active and Barnacle
recognizes the matching issue labels or current-head PR review. Publication
alone does not stop Barnacle warnings. Barnacle can recognize CI approval
waits independently once its own change is active.

ClawSweeper also rechecks live holds and removal history before an inactivity
close. A wait without a review or product route, or with outstanding reporter
work, does not establish a maintainer handoff. The clock restarts when the
combined hold ends, including a request for reporter evidence while the old
route and wait remain. Cleaning up the reporter request does not revive the
old wait. When a fresh review explicitly returns the issue to maintainers,
ClawSweeper removes the superseded wait and adds it back after clearing
reporter work. Both consumers see a new pairing, even if someone already
cleared the request. A repeat sync leaves that new wait alone.
Removing a standalone wait without a route is not a
release. A handback or removal of `no-stale` restarts the 60-day `stale_insufficient_info`
or 90-day `stale_version_bug` window, including bot removals. Missing history
or an unreadable release date keeps the issue open. Independent close reasons
retain their existing rules. See [PR handoffs](stalled-pr-close-policies.md).

## Queueable issue protection

When the advisory sync marks an issue `clawsweeper:queueable-fix`, it also adds
the target repository's durable `no-stale` exemption and removes an existing
`stale` label. Lower-confidence, manual-review, or otherwise non-queueable
advisory states do not receive `no-stale` from this sync. If a later sync
clears an existing `clawsweeper:queueable-fix` advisory label, it also clears
the `no-stale` exemption only when the complete timeline identifies ClawSweeper
as its latest writer. Apply uses the full hydrated activity history, even when
the review prompt shows only 80 events. A human add or re-add, missing or
incomplete history, or
an exemption without prior queueable advisory state leaves `no-stale` intact.

Except for that queueable-issue stale transition, the advisory-label sync owns
only the maintainer handoff, `clawsweeper:*` and issue-rating labels in this group. Reruns add labels
that match the latest report, remove stale labels from the owned group, and
preserve unrelated labels plus `good first issue`, `clawsweeper:human-review`,
and `proof: sufficient`.

`good first issue` uses GitHub's standard label name, color, and description.
ClawSweeper keeps the bar narrower than merely "small": the bug must reproduce
on current main with high confidence, fit one focused PR, include both a repair
prompt and validation steps, and require no new feature, config, product,
security, or protected-label decision. The label is add-only because GitHub does
not expose current-label ownership. A human removal in the GitHub label timeline
is treated as an opt-out; a later human re-add clears that opt-out.

Historical work and implementation fields remain readable in stored review
records. Automatic issue implementation and operator promotion are retired.
