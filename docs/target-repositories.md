# Target Repositories

- Status: active configuration and onboarding reference
- Owner: ClawSweeper maintainers
- Source of truth: `config/target-repositories.json`, repository profiles,
  target inventory, dashboard/apply configuration, and profile tests
- Last verified: `openclaw/clawsweeper@647503ec44b8e777dd172adf974a945367da0d19`
- Update when: profile policy, supported owners, inventory, dashboard targets,
  apply membership, or onboarding requirements change

Read when enabling ClawSweeper for another OpenClaw repository, changing
`config/target-repositories.json`, or debugging `Unsupported target repo`
failures.

ClawSweeper has two target-repository paths:

- configured runtime profiles in `config/target-repositories.json`
- conservative generic fallbacks for exact event/manual reviews of configured
  owner inventories such as `openclaw/*` and `steipete/*`

These paths govern hosted admission. Offline committed-range review
(`local-review` and `review --local-range`) also accepts unlisted/private targets
without changing this configuration or hosted inventory. It selects the local
identity from `--target-repo`, the existing environment selectors, or the
checkout's GitHub origin. Known targets keep their full profile guidance;
unlisted targets use the checkout's own instructions. Every local profile has
empty close rules. See [local branch review](commit-sweeper.md).

`openclaw/openclaw` remains a built-in profile because it has broader
auto-close policy. Every other configured profile declares its own issue and PR
close rules in `apply_close_rules`; do not infer those rules from whether the
repository appears in the dashboard or receives scheduled work. The current
configured profiles allow `implemented_on_main` for issues and PRs, and some
profiles additionally allow age-gated `mostly_implemented_on_main` for PRs.

Review guidance belongs to the selected profile's `promptNote` in
`src/repository-profiles.ts` or `config/target-repositories.json`; a built-in
profile can add `kindPromptNotes` for guidance that applies only to issues or
only to PRs. The production prompt assembler selects them with
`repositoryProfileFor(item.repo)`, using the
normalized exact owner/repository, not the organization, display name, PR body,
linked repository, or author association, and renders them as the prompt's
`Repository Policy` section. The same profile's `apply_close_rules` for the item
kind select which entries of `prompts/review-close-reasons.md` the prompt shows.
The built-in `openclaw/openclaw` profile alone supplies its release-owned
`CHANGELOG.md` review restriction, Telegram proof routing, maturity-label guidance,
and a pointer to [OpenClaw's provider documentation policy](https://github.com/openclaw/openclaw/blob/main/VISION.md#third-party-hosting-and-model-provider-docs).
Provider placement is advice for maintainers, not a close reason.
`openclaw/clawsweeper`, ClawHub, and generic targets follow their own release-note
policies; being a non-core target does not grant contributors or workers
permission to edit release-owned files.

All profiles share the hidden-payload security guard in
`src/repair/security-signals.ts`. It checks the raw item body and discussion
before prompt compaction, inspecting rendered HTML comments for remote shell
substitution, download-to-shell pipelines, or encoded environment dumps. Visible
fenced and inline code examples are excluded. A signal becomes a typed security
review requiring human moderation, P1 (or an existing P0), and `impact:security`;
it blocks every automatic close reason. Apply also checks current source before
closing, including paired closes and older proposals without a recorded signal.

OpenClaw’s generated locale PRs are publisher-owned. Automatic apply and repair
close paths leave PRs open when live GitHub metadata identifies
`openclaw-mantis[bot]` as author, both head and base repositories as
`openclaw/openclaw`, base branch `main`, and head branch
`automation/native-app-locale-refresh` or `automation/control-ui-locale-refresh`.
GraphQL reports the same App author as `app/openclaw-mantis`. Titles and labels
do not grant this exemption, nor do matching branches in forks. The publisher
owns freshness reconciliation and auto-merge; this close guard grants no merge
authority and preserves normal review and CI requirements. Existing kept-open,
blocked, and skipped outcomes explain the decision, with no Bay schema or
control changes.

Toolchain and setup ownership is also per repository. The explicit
`openclaw/crabbox` profile selects npm and installs its nested worker package
with `npm ci --prefix worker` from the target root. It retains the generic
OpenClaw fallback's close rules, empty validation commands, and absent changed
gate; selecting target-native setup does not broaden apply policy or inherit
the core OpenClaw policy.

`openclaw/openclaw-enterprise` uses an explicit review-only profile. Its prompt
preserves the repository's platform-design, IAM, audit, persistence, deployment,
and integration-proof boundaries, while its baseline repair validation follows
the target repository's workspace, lint, formatting, OpenAPI, and typecheck
gates. Issue and pull-request close rules remain empty; enabling the target
dispatcher does not grant automatic close authority. The profile keeps review
and read-only comment commands available but rejects issue implementation,
autofix, automerge, CI/review repair, rebase, and trusted repair/merge automation
before the router can create a repair job. The repair worker independently
rechecks the same profile before planning or execution effects, so a job queued
before the policy changed and a replayed execute job cannot mutate the target.

Repair validation defaults to 480,000 ms per command. Set `validation_timeout_ms`
in an exact repository entry (or `core_target_overrides`) to override it:
`openclaw/openclaw` uses 3,000,000 ms (50 minutes) for its cold changed gate.
When a change selects every core test graph, that gate typechecks 27 graphs one
at a time from a cold cache and then runs three Knip dead-export scans. On the
16-vCPU execution runner (2026-10-03 to 10-09), finished runs took 19 to 24
minutes before the Knip scans, and slower runners were on pace for up to 36
minutes. The Knip scans add about 7 to 8 minutes.
Other repositories retain eight minutes. The repair workflow's optional
`target_validation_timeout_ms` input takes precedence over the ClawSweeper
repository variable `CLAWSWEEPER_FIX_TARGET_VALIDATION_TIMEOUT_MS`, then this
configuration, then the eight-minute default. Local executor calls use the
same environment variable. Blank or invalid values fall back to configuration.
Each top-level validation command receives a fresh budget. OpenClaw's
`pnpm check:changed` is one command whose internal typecheck, lint, and other
stages share that budget. The overall executor budget is the larger of 70 minutes
and 10 minutes of setup + the configured edit-worker budget + twice the validation
budget + 10 minutes for review/reporting, capped at 110 minutes. With the default
30-minute worker budget, OpenClaw receives the 110-minute ceiling. An explicit
`CLAWSWEEPER_FIX_STEP_TIMEOUT_MS` overrides that derivation within the existing
15-minute floor and new 110-minute ceiling. Actions resolves the same budget and
adds two minutes for executor shutdown. The job allows 130 minutes, so a step at
that ceiling still leaves time for setup (at most 2.2 minutes measured) and for
publication and post-flight, whose check wait is capped at 10 minutes.
Checkout identity proof
reserves a small part of its budget. The lower-level
`CLAWSWEEPER_TARGET_VALIDATION_TIMEOUT_MS` can further shorten that budget.
The repair executor requests OpenClaw's `--timed` summary and records core
typecheck, core-test typecheck, and core lint durations in Actions logs, including
successful validation. Other command output is not echoed by this timing logger.
Outside strict validation, a failed changed gate gets one retry
(`CLAWSWEEPER_VALIDATION_RETRIES`) inside the same command budget, and only when
the remaining budget can fit the failed attempt again. Otherwise the executor
reports that failure, which the issue or repair worker can still fix.

Edit, validation-fix, and review-fix workers run focused checks and return the
patch for one full executor acceptance pass. Worker claims and shell transcripts
are not acceptance receipts. The contained executor gate and checkout identity
checks remain required; a failed gate, subsequent edit, or final base synchronization
can require another pass. The doubled validation allowance covers such a repeat,
not a mandatory worker/executor duplicate.

On a confirmed timeout, the containment supervisor terminates and reaps the
command tree before the validator removes newly created OpenClaw ownership
directories (`.artifacts/dist-artifacts.lock` and `.artifacts/vitest-workers`).
Pre-existing ownership, unrelated artifacts, unsafe path replacements, and
unverified process completion retain the existing recovery and identity guards.
If post-timeout identity verification is inconclusive, the timeout remains the
primary diagnostic, both errors are retained, and the checkout requires recovery
before reuse. A proven checkout mutation still takes precedence.

Dashboard targets are configured separately with `TARGET_REPOS` in
`dashboard/wrangler.toml`. Scheduled target selection comes from
`target_inventory`, and apply-enabled targets use the dashboard's
`APPLY_TARGET_REPOS` and `APPLY_OPTIONAL_TARGET_REPOS`. A runtime profile alone
does not enable any of those surfaces.

`PUBLIC_BAY_REPOS` is a separate public-output allowlist for the minimal
repository/item reference cards shown by Overview. Add a
repository only after confirming that it is public and intended to be visible
on the unauthenticated dashboard. The Worker treats an absent or malformed
allowlist as empty. Membership does not authorize titles, URLs, queries,
failure data, opaque keys, credentials, tokens, or any private-repository data.

## Generic Fallbacks

The fallback lets a newly installed repository dispatch to ClawSweeper
without a TypeScript change. It is intentionally narrow:

- owner must be listed in `generic_fallbacks`
- repo name must match `allow_repo_name_pattern`
- denied repositories are rejected
- scheduled fanout is public-only unless a private state publication path exists
- auto-close policy comes from that owner fallback
- `live_test` configuration and its post-review executor are retired
- generic `openclaw/*` issues can auto-close only for
  `implemented_on_main`; PRs can auto-close for `implemented_on_main` or
  age-gated `mostly_implemented_on_main`
- `steipete/*` starts review/comment-only for issues and PRs
- scheduled dashboard/backfill rows are added only through target fanout

This is enough for event-driven review after the target repo has the dispatcher
workflow and GitHub App installation.

## Add One Repository

1. Install the ClawSweeper GitHub App on the target repository.
2. Add or merge the target dispatcher from
   [`docs/target-dispatcher.md`](target-dispatcher.md).
3. Verify the App receives Issues, Pull requests, and Issue comments webhooks.
   The target workflow uses OIDC and needs no ClawSweeper secret.
4. Open, edit, or comment on a target issue/PR and confirm a dispatcher run
   appears in the target repo.
5. Confirm direct Worker intake succeeds and the queued review appears in
   `https://github.com/openclaw/clawsweeper/actions`; no relay run is expected.
6. Confirm the target item gets one durable ClawSweeper review comment.

Add a `config/target-repositories.json` entry when a repository needs explicit
review guidance, toolchain configuration, or close rules. Dashboard and
scheduled-queue membership are separate changes; update their owning
configuration only when that rollout is intended. Keep close rules narrow
unless the repository has a documented reason for broader policy.

## Add Many Repositories

Batch rollout should use target fanout:

- install the app and dispatcher on a small group first
- leave auto-close disabled unless the owner/repo profile explicitly enables it
- verify event review/comment sync on one issue or PR per repo
- use `pnpm run target-fanout -- plan --mode hot-intake --limit 10 --dry-run`
  to inspect the current owner inventory and selected dispatch commands
- let the scheduled fanout cursor dispatch small batches across
  `target_inventory.owners`; the cursor is stored in the authenticated
  ExactReviewQueue Durable Object rather than `clawsweeper-state`
- fanout passes each repository's default branch as `target_branch`, so repos
  that use `master` or another branch do not fall back to `main`
- add config entries only for repos that need repo-specific guidance or broader
  close policy

If a target dispatch reaches ClawSweeper but receiver token creation fails, the
App is usually not installed on that target repo. If the target workflow warns before intake, check its OIDC permission,
canonical workflow filename, and default-branch ref. The independent App webhook
route remains enabled; see [failure semantics](target-dispatcher.md#failure-semantics-and-legacy-receivers).
