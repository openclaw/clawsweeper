# Local review package

- Status: active published-package and development qualification guide
- Published baseline: [v0.3.3](https://github.com/openclaw/clawsweeper/releases/tag/v0.3.3)
- Published source: `511462151487bd544a2778ef4868451b07f08683`
- Owner: ClawSweeper local-runtime maintainers
- Source of truth: `scripts/stage-local-package.mjs`, `src/clawsweeper-local.ts`,
  and `.github/workflows/local-package-qualification.yml`
- Last verified source baseline: `b9d03d33fedd9100c8079bc7df77d5f1a1e406d5` (source contracts only); CI artifacts identify the tested candidate and diff
- Update when: the local entrypoint, imports, workers, assets, package format, or qualification matrix changes

The local package contains the full committed-range reviewer. It
does not contain hosted admission, publication, or service state. The scoped
package uses private npm metadata under `@openclaw/clawsweeper` and exposes
the `clawsweeper` command. It does not require npm registry publication.
The OpenClaw checkout inspector loads its receipt plugin from the packaged
`dist/clawsweeper-read-receipt/` directory, which contains its entrypoint
and manifest.

In the development candidate, the review checkout keeps committed Git LFS pointers. When an unchanged pointer matches a regular file in the caller’s checkout, the reviewer can read those bytes from the private review workspace. The limits are 16 MiB per file and 64 MiB across the review. Missing or mismatched assets stay unavailable. Checkout preparation never downloads LFS media.

The [v0.3.3 release](https://github.com/openclaw/clawsweeper/releases/tag/v0.3.3)
provides `clawsweeper-local-envelope.tar.gz`. It contains `clawsweeper-local.tgz`,
`package.json`, `package-lock.json`, and `manifest.json`. The release also
provides `SHA256SUMS` for the published assets. Its npm metadata remains
private. GitHub release publication does not publish it to the npm registry.

The following commands build a new development candidate. They do not install
the published release. From a development checkout with dependencies installed,
build and stage into a new directory outside the checkout:

```sh
pnpm run package:local /tmp/clawsweeper-local-stage
npm pack /tmp/clawsweeper-local-stage --ignore-scripts --json
```

The staging command prints the files, sizes, and SHA-256 hashes. It follows the
compiled ESM imports and the three explicit worker entrypoints, then adds the
review prompts, decision schema, configuration, and scanner setup script.
Missing or unresolved imports fail staging. The generated manifest is private
and has no install hooks or development dependencies. It declares the production
dependencies reached by those imports; npm installs their dependency closure.
The source service package remains private and unchanged in scope.

Install the resulting tarball into a disposable directory to qualify it:

```sh
npm install --prefix /tmp/clawsweeper-local-install --ignore-scripts --omit=dev --no-audit --no-fund ./openclaw-clawsweeper-0.3.3.tgz
/tmp/clawsweeper-local-install/node_modules/.bin/clawsweeper --help
/tmp/clawsweeper-local-install/node_modules/.bin/clawsweeper --version
```

Node 24 or newer and Git are required. A real review also needs the configured
Codex or optional OpenClaw executable and its operator-owned authentication.
The scanner uses the existing pinned TruffleHog bootstrap; no scanner binary,
auth file, or tool cache is packaged. Install does not log in, download a
scanner, install target dependencies, or call a review model.
On Windows, the scanner installer preserves inherited access rules and gives
new cache entries to the current user before publishing them. An existing cache
with an unsafe owner or permissions stops the review. Set
`CLAWSWEEPER_REVIEW_TOOLS_DIR` to a fresh absolute path under your private
profile directory to create a new cache.

Local Codex reviews use a private Codex home for the lifetime of the review.
On macOS and Linux x64 a read-only decision review can use a single ephemeral Codex app-server thread.
If the decision fails validation, the reviewer corrects it once on that thread. The private
thread closes with the review and does not create a saved conversation. An explicitly
configured wrapper keeps its existing exec behavior unless it selects a stock Codex
entrypoint directly. An explicit `CODEX_API_KEY` keeps the exec credential selection. Omit the transport option when using it. Older stock servers that cannot report the effective workspace roots also use exec before any model request. If the wrapper cannot resume an ephemeral thread, the command
reports the failed repair. A clean decision needs one turn.

To use a trusted wrapper that implements Codex inference over stdio, pass
`--codex-decision-transport app-server` to the local review command. Its configured
launcher and prefix must apply the same provider, credentials, permissions and tool
policy to `app-server` as they do to `exec`. The wrapper must forward initialization,
configuration reads, ephemeral thread creation and review turns. A failed transport
request ends the review. Omit the option to use the wrapper's usual exec behavior.
The reviewer reads the committed root and scoped guides from its checkout. Codex excludes
the operator profile’s global `AGENTS.md` and `AGENTS.override.md` on every turn. The shell
keeps its normal home directory. Codex resolves the trusted project’s model,
then checks the operator’s inference route and managed requirements in the private home.
A file-backed login shares the original login file and its refresh lock. On Windows, Codex
needs an enabled sandbox backend to run read-only shell tools with approvals disabled.
The package test uses the native restricted-token backend. Codex accepts
`windows.sandbox = "unelevated"` and its older `features.experimental_windows_sandbox` setting.
The private profile preserves `features.prefer_mxc`. When enabled, Codex can select MXC if the
host and policy support it. Elevated sandbox provisioning belongs to a single Codex home.
Reusing that identity in the isolated review home requires upstream Codex support.
A saved login also requires file symlink permission. Ephemeral profiles can use environment-backed
credentials. Keyring and auto stores, profiles with active execution rules, and providers
with inline secrets require a separately configured supported review profile.
The private home preserves Codex’s `respect_system_proxy` and `system_proxy_fallback`
feature settings for provider traffic, the sandbox network proxy, and named permission profiles.
Proxy credential maps and feature-level Unix socket rules require a separate review profile.
An existing file-login symlink may point to a regular single-link file outside the reviewed checkout.

Run from a clean target repository or pass its path explicitly:

```sh
clawsweeper review --base origin/main --target-repo owner/repo --target-dir /path/to/target
```

That command runs a real model review. `--help` and `--version` do not.
If the installed `--help` lists `--local-history` and you want to retain
compact findings, add `--local-history --result-format json` to that first
command in each private POSIX worktree. Check `reports[].local_history` on
the next needed review; see [local history and opt-outs](../README.md#local-run).

Provider-free diagnostics remain deferred; `--diagnostics` currently fails
with an explanatory message. The source checkout's `codex:local:check` command
is a model smoke test, not a free diagnostic.

The harness seeds a fresh npm cache, preserves the install manifest and lock,
and performs a clean offline installation before checking declared imports.
The tarball has the same relative filename in both install directories, so the
lock-driven installation also verifies relocation.

To retain the verified inputs, set `CLAWSWEEPER_TEST_PACKAGE_OUTPUT` to an
absolute, nonexistent directory outside the source checkout and run:

```sh
CLAWSWEEPER_TEST_PACKAGE_OUTPUT=/tmp/clawsweeper-package-envelope node --test test/local-package-install.test.ts
```

Build the Node entrypoints first. After every package and parity assertion
passes, the harness exports `clawsweeper-local.tgz`, `package.json`,
`package-lock.json`, and `manifest.json`. The manifest records input hashes,
staged files, source commit and diff hash, tool versions, platform, and the
observed dependency resolution with public npm URLs and integrity values.
An existing output directory is rejected and never overwritten.

To qualify the same envelope on another supported platform, build the Node
entrypoints there and pass its directory as the input instead:

```sh
CLAWSWEEPER_TEST_PACKAGE_INPUT=/tmp/clawsweeper-package-envelope node --test test/local-package-install.test.ts
```

The consumer verifies the producer's source commit, tree, diff hash and input
hashes before installing. It seeds an isolated cache with `npm ci` using the
original manifest and lock, removes that installation, then installs offline in
a fresh directory. Installed bytes must match the producer's staged inventory;
the original four files and resolved graph must remain unchanged. Input and
output modes cannot be combined.

CI uploads one canonical Linux-produced envelope, then downloads that exact
artifact ID for Linux, Windows and macOS consumers. These CI artifacts qualify
development candidates. The published v0.3.3 release wraps its qualified
four-file envelope. Both paths freeze the observed npm resolution. Dependency
tarballs still need a populated cache or registry access. Neither provides an
empty-cache offline bundle or a Homebrew-ready distribution.

CI runs the installed-package harness on Linux, Windows, and macOS with Node 24. Each consumer builds local entrypoints for source-unit assertions and
negative import probes, but installs the unchanged producer tarball outside
the checkout and invokes its bin from a target path containing spaces and Unicode.
On Windows, the committed-range fixtures use the real npm `.cmd` launcher;
help, errors, retained reports, history, and preflight summaries use that same
installed entry. The harness prints the actual Node version, OS, architecture,
and tarball hash. Runner labels do not qualify other architectures or every
Node 24 patch release.

The GitHub-hosted Windows CI consumer additionally creates one disposable standard
account and runs only the installed plain saved-file-login case under its real
logon token. Default Users-only membership, existing logon access, and read-only
public inputs are prerequisites; the fixture changes no groups, permissions, or
sandbox provisioning. The read-only assessment covers selected tools plus the
existing installed package/dependency file inventories and their containing
directories. Parent-chain checks also reject ownership or access rights that
could replace those inputs, with separate coverage counts in the receipt.
The fixture uses the workflow-selected Codex version and reports which mutable
fixture role failed an ownership prerequisite. The child owns its profile and
checked temporary directory; the synthetic login uses that same directory.
Its same-token file-link probe determines
whether the expected result is a
completed review with two model requests or the documented symlink-permission
refusal with zero requests. Both paths require zero refreshes and unchanged login
and configuration bytes. The receipt records the actual image and cleanup: the
held child exited, the final census found no verified matches for the fixture SID,
and its unloaded profile and account were removed. Opaque process owners are
counted separately; the unqualified process total stays unknown. A teardown
failure retains any already-verified product result and still fails qualification.
This adds no elevated sandbox identity or positive-review support without links;
the normal administrator package coverage remains required.

The committed-range suite expects 25 tests; Windows intentionally skips two
POSIX Git fault wrappers and one case whose filenames Windows cannot represent.
Scanner fixtures validate file types and excluded secret variables, and read
materialized input files on Windows; permission-bit assertions apply only on
POSIX. The Windows test fixture is a native executable built with Windows
PowerShell 5 for CI. The committed-range tests use deterministic Codex and scanner
processes. A separate file-login test invokes pinned Codex and its read-only shell
against a loopback model service. Each installed command verifies a cold scanner
download and repeats the review using the offline scanner cache. On Linux and
macOS the warm review also restores the owner execute permission on a cached scanner.
Keep the original target, reports, and operator authentication separate from the
disposable install.

## Release rehearsal and publication

The manual `.github/workflows/release.yml` caller rehearses by default.
Leave `publish` false to verify release assets without publishing them. It
does not publish an npm package or change the Homebrew tap. The generated
package remains private and exposes the same `clawsweeper` command.

Publication is a separate maintainer action after the final source, release
notes, and assets are approved. Create and verify an SSH-signed annotated
`v<version>` tag at that source using a key in `.github/release-allowed-signers`,
then push that tag. Select that exact tag when dispatching the workflow and
set `publish` true. Publication from a branch or a different version tag
fails before package qualification. The pinned shared workflow verifies the
existing tag signature and protected-main source before publishing assets.
Before creating a draft, uploading each asset, or making the release public,
it also verifies the tag signer against the current protected default branch's
`.github/release-allowed-signers`. Removing a signer blocks the next checked
write, including a publisher-only retry. The policy read and release write
are not atomic: removal cannot revoke an already-issued write. This protects
runs selecting this workflow pin, including older tags routed through it;
runs or retries pinned to older workflow code do not gain the check.
An already-public release with exactly matching bytes remains a no-write
comparison, even after signer removal.
Publisher retries discover an existing draft by its exact tag and preserve its
release ID and existing asset bytes. Listing failures stop further writes.

Both CI and the caller reuse `.github/workflows/local-package-qualification.yml`.
Its Linux producer emits one canonical four-file envelope. Linux, Windows, and
macOS must all consume the producer's exact artifact ID successfully before the
workflow exposes that ID. A failed or skipped consumer prevents the release job.

The caller pins `openclaw/release-workflows` at
`647e723d6e55a329614665b2d0ace005aace7ad1`. That shared workflow downloads the
same-run ID into `RELEASE_ASSET_INPUT_DIR`. The dependency-free
`scripts/release-local-package-envelope.mjs` validates the original four files,
their hashes and locked resolution, and their source commit, tree, and clean
diff against the shared workflow's frozen checkout. A newer-main envelope
cannot stand in for an older tagged source. The wrapper never installs,
resolves, rebuilds, or repacks the inner npm package.

On Ubuntu, GNU tar and gzip wrap the original files as
`clawsweeper-local-envelope.tar.gz` at `RELEASE_ASSET_PATH`. Fixed file order,
ownership, modes, timestamps, and `gzip -n` make that outer archive independent
of downloaded file metadata. The original envelope bytes and checkout must
remain unchanged. The shared inventory and two verifier jobs check transport
integrity; the three consumers provide the package behavior proof.

The caller grants `actions: read`, `checks: read`, `contents: write`, and
`statuses: read` only to the pinned shared call. Its tag and publication jobs
declare write capability even in dry-run mode. The boolean `publish` input
defaults to false and controls `dry_run`; signed-tag and strict-CI options
remain fixed, and Homebrew handoff is disabled. Qualification
has only `contents: read`; no secrets are inherited or supplied, and the shared
build strips token environment variables before running the wrapper.

Every selected source must contain maintainer-approved dated release notes
matching its package version; an Unreleased heading does not satisfy the
shared contract. A successful rehearsal qualifies only that source and its
actual assets; later source changes need fresh qualification. Rehearsal does
not establish publication, signer policy, Homebrew dependency delivery, or
installed provider access, and does not exercise the real signed-tag or
publisher paths. Those outcomes require their own validation and authorization.
