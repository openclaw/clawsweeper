---
name: local-clawsweeper-review
description: Run local ClawSweeper exact-item or committed-range reviews without GitHub mutation.
---

# Local ClawSweeper Review

Use this skill when someone wants read-only local ClawSweeper output before
submitting, updating, or re-reviewing an issue or PR.

## Safety Boundary

- Run only `pnpm run review -- --local-only` for an existing GitHub item, or
  `pnpm run review -- --local-range` for a pre-submission committed range.
- Do not run `apply-artifacts`, `apply-decisions`, GitHub comment posting, or
  merge/autofix commands unless the user explicitly asks for that mutation.
- Do not print `OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`, GitHub
  tokens, or Codex auth material.
- Treat generated review artifacts as local proof. Do not claim ClawSweeper
  posted or synced anything unless a separate explicit mutation command did it.

## Locate ClawSweeper

Prefer the current repository when its `package.json` name is
`@openclaw/clawsweeper`. Otherwise use a known clean local checkout:

- Windows: `C:\oc-work\clawsweeper-source`
- POSIX fallback: `~/Projects/clawsweeper`

Inspect `git status --short` before making changes. If another ClawSweeper clone
is dirty or ambiguous, do not use it for the local review runner.

## First-Time Setup

From the ClawSweeper checkout:

```sh
corepack enable
pnpm install
pnpm run build:all
pnpm run codex:local:check -- --diagnostics
```

The diagnostics mode checks the selected Codex binary and login status without
a model request. It does not prove model access or review readiness. Omit
`--diagnostics` for the existing model smoke test, which consumes model usage.

If the Codex check says the CLI is not logged in, have the operator authenticate
their own Codex CLI. Device auth is the simplest shareable setup:

```sh
codex login --device-auth -c 'service_tier="fast"'
```

For API-key setup, pass the key through the shell only for the login command and
then clear it from the environment. Do not put the key in docs, scripts, shell
history, or committed files.

PowerShell:

```powershell
$env:OPENAI_API_KEY = Read-Host "OpenAI API key"
$env:OPENAI_API_KEY | codex login --with-api-key -c 'service_tier="fast"'
Remove-Item Env:OPENAI_API_KEY
```

POSIX shell:

```sh
printf '%s' "$OPENAI_API_KEY" | codex login --with-api-key -c 'service_tier="fast"'
unset OPENAI_API_KEY
```

If the wrong Codex binary is used, set `CODEX_BIN` in the local shell for that
run. Otherwise, `--local-only` uses the first spawnable `codex` command on
`PATH`, including on Windows. If no Windows PATH command is spawnable, it falls
back to the installed Codex Desktop binary.

## Target Checkout Modes

By default, an exact local PR review manages its own temporary target checkout.

By default, `--local-range` selects the committed range from the clean checkout
where the command was invoked. Pass `--target-dir` to select another checkout.
The reviewer runs in a temporary checkout at the selected head. It can read
committed root and scoped policies. Ignored workspace overrides stay behind.
Codex uses a private instruction home and shares the configured file login and its refresh lock.

In a built source checkout, `node dist/clawsweeper-local.js review` is the
local-only entrypoint for the same full committed-range engine. Its `--help`
and `--version` paths do not load the review engine or invoke Codex. It does not
provide diagnostics yet; `codex:local:check` remains the existing model smoke
test. This entrypoint does not publish hosted action-ledger or cache metadata.

Pass `--target-dir` when the operator wants to review an existing checkout or
an issue.

Use a clean target checkout of the repository being reviewed. Prefer a dedicated
review checkout if the normal worktree is dirty:

- Windows: `C:\oc-work\clawsweeper-local-target-openclaw`
- POSIX fallback: `../openclaw`

Before reviewing against `main`, update the target checkout only when it is
clean:

```sh
git -C <target-dir> status --short
git -C <target-dir> fetch origin main
git -C <target-dir> switch main
git -C <target-dir> pull --ff-only origin main
```

Do not switch branches, pull, or overwrite files in a dirty target checkout.

## Choose History Before The First Review

For both `--local-range` and `--local-only`, check the user's request or a
trusted personal instruction covering this repository. If they want compact
history, include `--local-history` on the **first** review in each private,
writable POSIX worktree. It saves review metadata and potentially sensitive
finding titles, not full reports. Without permission, don't enable it. A
previously enabled worktree reuses history automatically. If support is
uncertain, check `node dist/clawsweeper-local.js --help` for the flag before
reviewing; don't run a model review to probe support.

Use the target worktree for ranges and supplied checkouts, or the invocation
worktree for a managed PR checkout. Never copy history between worktrees.
Honor `--no-local-history` or explicit `--output-retention none` over any
preference; both skip history reads and updates for this run. On Windows or
outside a Git worktree, skip compact history. Don't substitute debug retention.

## Run A Local Review

Use the exact issue or PR number. If the number is not provided and the current
branch has an open PR, use `gh pr view --json number,url,headRefOid` to identify
it.

From the ClawSweeper checkout:

```sh
pnpm run review -- --local-only --item-number <pr-number>
```

To use a supplied checkout or review an issue:

```sh
pnpm run review -- --local-only \
  --item-number <issue-or-pr-number> \
  --target-dir <target-dir>
```

For a committed branch **with history requested** in a new supported worktree
(omit `--local-history` otherwise):

```sh
pnpm run review -- --local-range \
  --target-repo <owner/repo> \
  --base origin/main --local-history --result-format json
```

The range is `merge-base(<base>, HEAD)..HEAD`. It must be clean and contain at
least one commit beyond the base. This path withholds GitHub credentials,
isolates cached `gh` auth, disables web search, and skips host-side URL/media
preprocessing. It still calls the configured Codex model service; do not call it
air-gapped or fully network-offline.

The exact local command prints a human-readable progress summary by default. Add
`--verbose` only when debugging checkout, selection, or Codex process details.

For quick smoke tests, lower `--batch-size`, `--shard-count`, `--max-pages`, and
`--codex-timeout-ms`, but label the result as a smoke run rather than a full
local review.

## Read The Result

Read stdout (`reports[].report` in JSON) or the retained report if requested.
Check `reports[].local_history` or `local-history=` on stderr on that same run:

- `no_match` is normal on first use: no compatible review was found. Check for
  save warnings; the lookup status doesn't confirm a write.
- `not_enabled` means compact history wasn't enabled. If requested, add the
  flag on the next needed review, not a repeat just to seed history.
- Expect `loaded` on a compatible follow-up in the same worktree. Recheck the
  findings against the current code; loading doesn't prove resolution.
- `disabled` means opted out. If history was expected but `unavailable`,
  `invalid` or `unrelated`, report the limit rather than forcing reuse.

For PRs, read `reports[].review_action` in JSON or `review_action=` on stderr.
Only `hand_off` on a successful, current review means stop iterating and hand
off for maintainer review, not merge. Do not request another review just for P3
findings or rating guidance. Respect proof, author and maintainer holds. A
failed, incomplete or stale run cannot establish readiness.

For `fix_blockers`, group the confirmed blockers into one repair plan. For code
fixes, name a regression check for the promised result and a nearby case that
should stay unchanged. A review request alone does not authorize edits.

Summarize:

- `review_status`
- `main_sha`
- `pull_head_sha` for PRs
- decision/confidence/action fields when present
- findings or blockers
- exact Codex/auth/runtime failure if the run failed

If the failure is Codex auth, stop after providing the local setup command. If
the failure is runner/runtime behavior, include a concise stderr or log summary
and the artifact path if retained.

When the host places temporary files inside the target or ClawSweeper checkout,
input scanning uses the existing private review-tools cache for its short-lived
staging directory. It preserves the caller's temporary environment and rejects
cache locations inside either checkout. Staged inputs are removed after scanning.

## Closeout

Before reporting success:

- Confirm the command used `review --local-only` or `review --local-range`.
- Confirm no GitHub comments, labels, merges, or apply commands were run.
- Confirm the target checkout is still clean.
- Separate advisory findings from blockers. Give the next fix/test step only for actionable work.
- If no blockers exist, say the local ClawSweeper review found no blockers
  and include the reviewed `main_sha` and PR head SHA when available.
