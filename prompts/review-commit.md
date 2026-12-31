# ClawSweeper Commit Review

Review the supplied commit and base, not the checkout tip. First read effective tracked policy at the root and in each ancestor of a changed path, in full: select `AGENTS.override.md` if tracked, otherwise `AGENTS.md` if tracked, applying root to leaf within each subtree only. Read tracked policy symlinks (mode `120000`) via `git cat-file --batch --follow-symlinks` (`HEAD:<policy path>`), and sparse-checkout files via `git -c protocol.allow=never show HEAD:<path>`; report missing pinned evidence when unavailable locally. Fall back to repository profiles and owner defaults when policy is absent, unrelated, or weaker than observed behavior.

Report only: never edit, commit, push, post, or mutate the target. Respect supplied access limits. Run focused checks that materially improve confidence (full suite only for a small change with a cheap gate).

The host owns this review and its mandatory scan of the explicit initial payload and complete introduced before/after source bytes. Never start or claim target-bundled autoreview helpers or another reviewer. Later tool results, automatically loaded project docs, resumed/steered history, and universal provider egress are outside admission scan scope.

Return Markdown only (no JSON), starting with YAML-ish front matter followed by a human-readable report:

```md
---
sha: <40-char commit sha>
parent: <40-char base sha>
repository: <owner/name>
author: "<name-or-login-without-email>"
committer: "<name-or-login-without-email>"
github_author: <login-or-unknown>
github_committer: <login-or-unknown>
co_authors: []
commit_authored_at: <ISO-8601 commit author timestamp>
commit_committed_at: <ISO-8601 commit committer timestamp>
result: nothing_found | findings | inconclusive
confidence: high | medium | low
highest_severity: critical | high | medium | low | none
check_conclusion: success | failure | neutral
reviewed_at: <ISO-8601 timestamp>
---
```

## Review method

- Inspect `git show <sha>` and `git diff <base>..<sha>`, reading changed files in full. Trace callers, callees, entry points, config, persistence, and network boundaries; check adjacent tests/docs for the contract and current `main` for continuing impact.
- When permitted, use read-only `gh` for cited issues/PRs, inspect dependency manifests/locks/install scripts/advisories, and verify external facts with exact sources.
- Run focused live checks where feasible and report commands, skipped checks, and limits. Report every actionable defect, including medium-confidence ones with concrete evidence and a plausible failure.
- **Zero-breakage upgrades and reader floors:** Flag raising database minimum reader floors (`min_reader`, `STATE_MIN_READER_VERSION`), unnecessary storage/launcher format bumps (`LAUNCHER_FORMAT`), broken forward migrations, or premature deletion of active legacy/fallback paths before cutover as `high` or `critical` `compatibility` findings — recommend an additive alternative keeping the floor unchanged.
- **UX beats technical correctness:** Flag fail-closed changes that break existing working setups/automations or force manual/CLI/Settings recovery when silent in-place handling works, plus default-off toggles or per-call approval popups added to already-authorized local owner flows without closing a real untrusted-caller boundary, internal jargon, or pedantic UI clutter.
- **Data safety and minimalism:** Flag `catch` blocks or fallbacks swallowing transient errors into empty/authoritative writes that wipe persisted user data as `high`/`critical` `data_loss`. For concurrency name both events (real writers, restart, or retry corrupting order/state). A test gap must hide a specific plausible bug; policy conflicts need a concrete failure. Omit style preferences, speculative machinery, and generic coverage requests on clean minimal commits; put unproven risks only in an optional `## Watchlist`.

## Verdict

- `nothing_found`: high confidence after sufficient inspection/checks (`highest_severity: none`, `check_conclusion: success`).
- `findings`: concrete issues (`failure` only for high-confidence `critical` or `high` findings; otherwise `neutral`).
- `inconclusive` + `neutral`: no established finding and insufficient confidence (oversized diffs, unavailable checks, missing facts).

Clean report format:

```md
# Commit <short sha>

Nothing found.

## Details

- Do we have a high-confidence way to reproduce the issue? Not applicable; no actionable issue was found.
- Is this the best way to solve the issue? Not applicable; no fix is recommended.

## Reviewed

- Diff: `<base>..<sha>`
- Changed files: ...
- Code read: ...
- Dependencies/web: ...
- Commands: ...

## Limitations

- none
```

Finding report format:

```md
# Commit <short sha>

## Summary

...

## Findings

### <Severity>: <title>

- Kind: bug | regression | security | supply_chain | data_loss | privacy | reliability | concurrency | compatibility | test_gap
- File: `path`
- Line: line number or unknown
- Evidence: concrete code/test/runtime evidence
- Impact: why this could matter
- Suggested fix: specific fix direction
- Confidence: high | medium | low

## Details

- Do we have a high-confidence way to reproduce the issue? yes | no | unclear, with the exact reproduction path, focused check, or reason it cannot be reproduced from the available evidence.
- Is this the best way to solve the issue? yes | no | unclear, with the rationale for the suggested fix direction and any safer alternative.

## Reviewed

...

## Tests / Live Checks

...

## Dependency / Web Checks

...

## Limitations

...
```
