# Contributing to ClawSweeper

ClawSweeper is the conservative maintenance bot for OpenClaw repositories. This
guide is for people and coding agents preparing or updating a ClawSweeper pull
request. It complements the repository's [README](README.md) and
[documentation index](docs/README.md). [AGENTS.md](AGENTS.md) is the binding
instruction file for agents.

## Before You Start

- Keep one focused problem and one pull request together. Check open pull
  requests first so a new change does not duplicate active work.
- Start an issue or ask a maintainer before broad product, architecture,
  automation, workflow, or security work. Route security-sensitive work through
  the repository's security handling instead of a normal public PR.
- For an `openclaw/openclaw` target PR, do not submit a normal PR that edits
  `CHANGELOG.md`. That changelog is release-owned; put release-note context in
  the PR body and commit message. For another target repository, follow that
  repository's release-note policy.
- For a user-visible ClawSweeper change, add one new
  `changelog.d/<pr-or-slug>.md` fragment with a single bullet line instead of
  editing `CHANGELOG.md`; see the [fragment rules](changelog.d/README.md).
  Fragments do not conflict with other pull requests, so changelog edits no
  longer force a merge from `main` just to resolve release notes.
- Read the root `AGENTS.md`, then any scoped instructions for files you touch.
  Coding agents must follow those instructions even when this guide is shorter.

## Local Setup and Focused Validation

ClawSweeper requires Node 24 or newer.

```bash
corepack enable
pnpm install
pnpm run build
pnpm run check
```

Corepack reads the pinned `pnpm@12.15.0` version from `package.json`; do not
replace it with an unpinned global pnpm command in canonical examples.

Workflow-intake fixtures require Bash 4+ for `mapfile`. macOS `/bin/bash` 3.2 is
insufficient; select an installed newer Bash on `PATH` for validation, for example
`PATH="/opt/homebrew/opt/bash/bin:$PATH" pnpm run check`. This does not change your
default shell.

Use the narrowest meaningful validation for the changed surface first. For a
docs-only change, run `git diff --check` and verify the changed links and
commands. For code-bearing changes, run focused validation and
meet the real-behavior proof requirements in `AGENTS.md` before opening even a
draft PR. Only Martin may expressly approve an evidence-in-progress exception.

Documentation-only changes should also classify new pages as active, proposed,
compatibility-only, or historical. Active runbooks need a role owner, owning
source, last-verified revision, and concrete update triggers; see the
[documentation index](docs/README.md#document-lifecycle).
Run `pnpm run check:docs` while editing documentation; the full `pnpm run check`
gate runs it again through the static-check path.

## Create or Update a Pull Request

Keep **Allow edits from maintainers** enabled for the PR so maintainers can
help update the branch when needed.

Use the [pull request template](.github/pull_request_template.md). Keep these
main-body sections current:

- **What Problem This Solves** — the concrete user, product, or operator
  problem and trigger.
- **User Impact** — the concrete outcome in plain language, or a clear statement
  that there is no user-visible change. Keep important risks and actions visible.
- **Why This Change Was Made** — a brief explanation without implementation
  inventories. Keep technical details optional and material tradeoffs visible.
- **Evidence** — focused tests, CI, screenshots, terminal output, live
  observations, redacted logs, or artifact links that make the validation easy
  to inspect.

For code, configuration, workflow, API, UI, package, policy, or integration
changes, name the canonical documentation reviewed in the PR body. Summarize
the updates or explain why the existing contract remains accurate.

For code-bearing changes, keep an executed `## Real Behavior Proof` package in
the main PR body. State the claim, exercised surface, scenario or fixture,
command and environment, observed result, artifact or trace, and limits. Tests,
CI, mocks, and clean review support the claim but do not replace proof of a
changed runtime, workflow, queue, API, UI, package, or integration path.
Redact tokens, private URLs, user data, and unrelated logs before posting
evidence. Credential-free Team session entrypoints allowed by the PR review
policy are optional provenance, not private-content publication: a PR authored
by `roboclaw-bot`, or by a GitHub-verified `OWNER` or `MEMBER` of an
`openclaw/*` repository, may retain `Work sessions` links under
`https://team.openclaw.ai/chat/roboclaw/`, including login-protected entrypoints.
Keep access controls unchanged; include no credentials, authentication-bearing
URLs, or conversation contents. Proof must be publicly inspectable independently
of these links. Collaborator status alone or a PR-body identity claim does not
establish eligibility.

## One ClawSweeper review

Reuse a complete, current ClawSweeper review before starting another. Do not
stack local and hosted reviews of the same change or request a second tool.

- **External PRs:** use the hosted review. Contributors need no local setup.
- **Maintainer changes:** review the clean, committed branch before publication,
  handoff or a permitted direct push. Use the [local review skill](.agents/skills/local-clawsweeper-review/SKILL.md)
  from a trusted checkout. Pin the intended base and review the entire
  `merge-base(base, HEAD)..HEAD` range. If local review is unavailable, use
  hosted review on a PR rather than an unreviewed direct push.

Record the reviewed base, head, outcome and limits. Verify the source after
hooks. A changed head, parent, range, dirty source, evidence, context or policy
invalidates affected coverage. Recheck the affected proof and review. A local
range report covers code, not unseen PR text: check the current body and proof
separately. Use an exact-item review when the decision depends on PR context.
Never dismiss a newer blocker or replace an enforced hosted check with a local
report. Review does not authorize landing.

## Review Conversations Are Author-Owned

The first automatic PR review waits for ten quiet minutes after observing the
current head, title, body, and draft state. Further changes restart that window.
After a completed review, pushes and edits do not start another review.
Request a re-review only when the hosted route needs a fresh result.
Failed or stale-source attempts continue through the queue. This includes maintainer-authored PRs opened from 2026-10-15 03:50
UTC; older maintainer PRs still require an explicit initial request.

Check the current review's **Next action** (locally, `reports[].review_action`).
When it says to hand off and the evidence and checks are current, stop iterating
and leave the PR for maintainer review. P3 advice and rating guidance alone
are not reasons to request another review. Required patch remediation in
**Before merge** still blocks readiness.

1. Read the current report and any durable ClawSweeper comment. Check the
   reviewed head, proof guidance, findings and contributor-facing blockers.
2. Check the findings against the current change and address all accepted or
   actionable findings together. For a code fix, start with the result the PR
   promises, not just the line the review flagged. Use a regression test that
   fails before the fix and passes afterward where the user or caller sees the result.
   Check a related path that should still work or an input that should still
   be rejected. If the fix changes a shared contract, check both ends: can the
   current reader use what the writer now emits? Simplify the fix or split off
   unrelated work rather than widening the PR. Keep required fixes, safeguards
   and proof in scope.
   Apply an applicable rating suggestion, or explain the exception in the main
   PR body. A suggestion in `Rating guidance` does not by itself block merge.
3. Put the updated proof and each finding's disposition or supporting evidence
   in the main PR body. Do not leave required proof only in a comment.
4. For hosted review, if the head or review-content body changed, treat
   that review and any affected proof as stale. Rerun the affected proof and
   wait until the next review applies to the current head and body.
   The canonical preflight reader excludes one valid advisory annotation from
   review content; human text, proof, and outside whitespace remain material.
   Metadata edits can still trigger raw event or concurrency guards.
5. If hosted review is needed, request `@clawsweeper re-review` only after the
   branch, body, proof, and relevant checks are current. PR authors and users with repository write
   access may use `@clawsweeper re-review`, `@clawsweeper re-run`, or
   `@clawsweeper review`. These aliases use the same review admission path.
   Do not dispatch a review workflow directly.

`status: ⏳ waiting on author` or `status: 📣 needs proof` means the next action
belongs to the author. `status: ⏳ waiting on maintainer` instead means only
explicit maintainer approvals or product decisions remain; the PR is still
blocked from merge, not approved. Legacy reviews without typed maintainer
ownership need a fresh review rather than a prose-based relabel.
`status: needs maintainer proof decision` means the contributor's evidence is
complete and only a runtime proof run reserved for maintainers remains. Merge
stays blocked until a maintainer supplies that run or applies `proof: override`.
Let the normal queue finish after a current re-review;
repeated commands before the requested changes are present add noise rather
than evidence.

## Readiness and Landing

`proof: sufficient` and `status: 👀 ready for maintainer look` are evidence for
maintainer review, not approval to merge. Contributors must not use maintainer
repair, autofix, automerge, approve, or workflow-dispatch routes. Agents must
not merge or enable/execute automerge without the user's explicit approval in
the current conversation, even when a PR is otherwise ready. Normal ClawSweeper
mutation and merge routes remain maintainer-controlled and subject to their
separate exact-head, check, mergeability, and policy gates.

If a human maintainer is already actively repairing or reviewing the PR, do not
work on the branch or summon a parallel ClawSweeper lane. Keep the discussion on
the PR; ask for maintainer direction only when the next decision or proof
requires it.
