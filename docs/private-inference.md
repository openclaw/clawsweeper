# Private inference through ClawRouter

Set the repository variable `CLAWSWEEPER_CODEX_AUTH_MODE=clawrouter` to route
Codex lanes through ClawRouter's isolated `/private/v1` endpoint. Provision and
prove that private deployment before enabling the variable. This configures the
Codex runner; deployments using the separate OpenClaw runner must first choose
`CLAWSWEEPER_RUNNER=codex`.

The `CLAWSWEEPER_CLAWROUTER_CONFIG` Actions secret contains exactly three fields:
`baseUrl` (an HTTPS URL ending in `/private/v1`), `token` (the dedicated
`private-workload-` credential), and `modelInfo` (the complete native Codex
ModelInfo object, with `slug: "internal"` and `display_name: "Codex"`). Supply
verified, alias-only metadata for the entitled upstream; discovery's reduced
model row is insufficient. Preserve genuine reasoning, context, Lite, tool,
review, and safety requirements. Never put real upstream model identifiers or
upstream credentials in this secret, workflow inputs, source, or reports.

When full metadata exceeds GitHub's 48 KiB secret limit, gzip the complete JSON
document, base64-encode it, and prefix the result with `gzip:`. Setup accepts both
plain JSON and this packed format, with a 256 KiB decompression limit. Do not
remove native instructions or safety capabilities to make the secret smaller.
Setup registers the decoded workload credential with GitHub's log masker before
invoking the native client.

Setup uses the built-in OpenAI provider and native API-key credential storage
with the opaque workload credential. Missing or invalid private configuration
fails the job; it does not fall back to a direct provider. Upstream API keys and
model secrets are withheld from Codex setup in this mode. Session cache keys
include the authentication mode so legacy sessions cannot reintroduce upstream
identifiers when switching to private inference.

ClawRouter owns upstream authentication, routing, response identity containment,
and any configured availability fallback. It must run under a separate private
administrative boundary, with owner-managed upstream credentials. Its explicit
API transport uses an API key held only by the broker; subscription transport
requires a token refresh lifecycle.
ClawSweeper continues to report only `internal`. Its existing review scanner,
sandbox checks, proof requirements, and deterministic publication gates remain
in force. Validate the deployed route with the pinned native Codex client,
including tools and failure paths, before enabling live jobs.

After storing the Actions secret, run the hosted canary before changing the
repository routing variable:

```bash
gh workflow run ci.yml --ref main -f codex_auth_mode=clawrouter
```

This override affects only the dispatch-only native review smoke job. It proves
scanner refusals, then uses the production review runner and decision schema to
inspect a synthetic committed diff with exactly one direct native `exec_command`
call, consume that tool result in the final review, and reach terminal turn
completion without GitHub mutation. The canary sets
`features.code_mode.direct_only_tool_namespaces=["functions"]` for this invocation
only. It proves configured direct-tool transport, not default model tool selection.
Code-mode `exec` and `wait` may still be offered; custom calls and additional
actions remain rejected by the proof. Production routing, model metadata, and
ordinary review configuration are unchanged.

Raw commands, output, prompts, transcripts, fixture values, and
runtime identities remain ephemeral; the uploaded artifact contains only
booleans and counts, including `defaultToolSelectionCovered: false` and explicit
false coverage flags for external repositories, review publication, and queue
lifecycle. The default `configured`
choice uses the repository's current authentication mode.

The default `proxy` mode and explicit legacy `login` mode retain their existing
API-key configuration. Changing the authentication-mode variable affects new
jobs; it does not stop or reconfigure jobs already running.

Those direct API modes use the complete native model catalogue from the exact
Codex release installed by setup. For supported models with a documented
1,050,000-token API window and 128,000-token maximum output, setup reserves
922,000 input tokens and compacts at 700,000 total active tokens. It preserves
the complete catalogue, including native reviewer models, instructions, tool
capabilities, and required review behavior. The four supported model entries
receive the context allowance; all other entries remain unchanged. Setup tries
the catalogue download up to five times for network errors, HTTP 429, and HTTP
5xx responses, and logs only the status of each failure. If the last attempt also
fails that way, setup reads the same file from the release tag over git. Missing
native metadata fails setup; other model selections retain their native limits. The private ClawRouter mode continues to use the context
and safety metadata supplied in its configuration secret.
