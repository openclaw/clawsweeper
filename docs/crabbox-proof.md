# Crabbox proof and snapshot ownership

- Status: active
- Owner: ClawSweeper maintainers
- Source of truth: `AGENTS.md`, `scripts/sync-crabbox-skill.mjs`, and
  `config/crabbox-skill-pin.json`
- Last verified baseline: the commit recorded in `config/crabbox-skill-pin.json`
- Update when: the upstream bundle, local proof gates, or update workflow changes

The complete Crabbox skill at `.agents/skills/crabbox` is generated from the
recorded `openclaw/crabbox` commit. The capture includes `skills/crabbox` and
the repository root `LICENSE`. Do not edit the snapshot locally. ClawSweeper
owns the pin, verification, update workflow, and consumer policy below.
Crabbox owns the portable skill. A moving upstream branch does not invalidate
the pin.

## Consumer proof policy

Follow `AGENTS.md` and `CONTRIBUTING.md`: define and execute controlled real
behavior proof before opening a code-bearing PR, keep its evidence current,
run `pnpm run check`, and obtain a final committed-branch review. Unit tests and
CI support the behavior claim without replacing it. Keep proof state isolated
from live state, record the exact source, provider, lease, command and result,
and stop task-owned leases after use. These are consumer requirements in
addition to the portable skill; importing a new snapshot cannot lower them.

Never execute untrusted repository wrappers or configuration locally or in a
credential-hydrated Testbox. Use secretless fork CI unless existing proof
scope authorizes sanitized direct AWS and its
[pinned isolation procedure](https://github.com/openclaw/agent-skills/blob/605ab9e8013ab696bdc911698751fbd5c5fd07e7/skills/crabbox/references/untrusted-aws.md)
qualifies the full head SHA before execution.

For trusted source, run the installed `crabbox` from the worktree being tested.
Preserve its resolved provider and omit `--class` for routine warmups. The
ClawSweeper profile selects AWS `small`, which passed the full check during
[the sizing change](https://github.com/openclaw/clawsweeper/pull/2443).
The repository's `.crabbox.yaml` selects the ClawSweeper hydration workflow
for the full check. There is no dependency on a sibling checkout or
OpenClaw-specific environment variables.

If a task-owned request queues, stop that request. For Testbox, confirm
[terminal settlement](https://github.com/openclaw/crabbox/blob/6b3bbea1b6b999e440c5f945280e2a58841602f9/docs/providers/blacksmith-testbox.md#read-only-remote-settlement)
of the exact Testbox and its associated GitHub run before starting replacement
proof. If settlement is unresolved, retain the recovery claim and report the
block. After cleanup is confirmed, use approved PR CI or qualified local proof
for trusted source. Report unmet requirements and keep the selected provider
and profile.

## Verify, update, and roll back

```sh
node scripts/sync-crabbox-skill.mjs --check
node scripts/sync-crabbox-skill.mjs --revision FULL_UPSTREAM_COMMIT_SHA
```

Verification fetches the exact recorded commit and compares the entire inventory,
bytes and executable modes. A trusted local upstream checkout can be selected
with `--source /path/to/crabbox`. The updater reads committed files.
Synchronization validates all source blobs before replacing the snapshot.
Review the generated diff and pin together, then run verification and normal
checks. Roll back by restoring the pin and generated snapshot from a previously
reviewed commit. Restore the matching updater and guide as well when rolling
back across the source migration.

The scheduled/manual update workflow opens a PR when the upstream bundle changes;
it cannot merge. Its existing GitHub App installation token is restricted to this
repository with contents and pull-request write permissions, so the resulting PR
can run normal CI. The updater does not execute upstream files. Maintainers review
portable policy changes against this consumer policy before landing them.

Repository-specific exceptions belong here and in `AGENTS.md`, never inside the
generated snapshot. If exact synchronization becomes impossible, retain the last
verified pin and document the concrete compatibility blocker before updating.
