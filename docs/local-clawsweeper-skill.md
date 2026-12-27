# Local ClawSweeper Skill

The CLI workflow in the README is the source of truth for local ClawSweeper
reviews. The repo-local Codex skill is an optional wrapper that helps run the
same commands, inspect the result, and avoid accidental GitHub
mutation.

The shipped skill lives at:

```text
.agents/skills/local-clawsweeper-review
```

From a ClawSweeper checkout, ask Codex:

```text
Use $local-clawsweeper-review to run a local ClawSweeper review for PR <number>.
```

For a full proof-aware review before a PR exists, ask it to review the current
clean branch with `--local-range`. That path reviews committed work against a
base ref. Host-side provenance can query GitHub and history preparation can
fetch missing blobs. The model uses its configured inference service.
Local range and commit reviewers read the selected commit in a temporary
detached checkout. Local issue reviews use the pinned target branch commit,
and local PR reviews use the selected PR head. The target’s committed
root and scoped `AGENTS.md` files are available there. Ignored files and
working-copy overrides stay in the caller’s checkout. Local Codex authentication
still uses the configured profile, whose global instructions Codex may load.

## Request history from review one

For a private POSIX worktree, you can ask:

```text
Use $local-clawsweeper-review on this clean branch against origin/main.
Enable compact local history on this first review and check whether it loads
when my next change needs review. Don't retain reports or debug logs.
```

For future worktrees, an optional **personal instruction** could say:

> For my local ClawSweeper reviews of example/project, use `--local-history`
> from the first review in each private POSIX worktree unless I opt out.

Only the user chooses whether to save that instruction. It authorizes the
agent to pass a flag, not to share finding titles or copy ledgers. Installing
the skill doesn't set a CLI preference. Removing the instruction stops future
opt-ins, not reuse in already enabled worktrees. See the [local review
guide](../README.md#local-run) for per-run opt-outs and clearing history.

## Install the skill

To make the skill available outside this checkout, copy it into your Codex user
skills directory.

POSIX shell:

```sh
mkdir -p ~/.codex/skills
cp -R .agents/skills/local-clawsweeper-review ~/.codex/skills/
```

PowerShell:

```powershell
$dest = Join-Path $env:USERPROFILE ".codex\skills\local-clawsweeper-review"
New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
Copy-Item -Recurse -Force .agents\skills\local-clawsweeper-review $dest
```

The skill intentionally stays small and points back to the README workflow
instead of duplicating every setup and command detail.
