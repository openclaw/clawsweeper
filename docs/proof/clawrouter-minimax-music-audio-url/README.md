# ClawRouter MiniMax music rejection fixture qualification

Historical proof, owned by ClawSweeper maintainers. Owning policy:
`src/agent-input-scan-approved-values.ts`; classifier:
`src/agent-input-scan-classifier.ts`. Recheck when this value, its detector or
decoder, the scanner pin, classifier, or Git staging changes.

The review of https://github.com/openclaw/clawrouter/pull/1627 stopped before
model execution in
https://github.com/openclaw/clawsweeper/actions/runs/46712916719 (attempt 1,
artifact `exact-review-failure-diagnostics-46712916719-1`). Its negative
preparation test intentionally supplies one synthetic credentialed `audio_url`
to a reserved example host and asserts that preparation rejects it before
egress. The reviewed head replaces that literal with a dynamically constructed
URL, so the credential remains only in the removed patch line and the base blob.
The test remains unchanged.

On macOS arm64 with Node 26.12.1, freshly built ClawSweeper
`70db245e5f8123f0fb1fab830a7e99f8787d798b` and checksum-pinned TruffleHog
3.99.4 [refused the complete committed source](before.json) with the same
finding count, detector, decoder and unverified state as the hosted manifest.
The [native identity reproduction](native-identities.json) found the same
unverified URI pair in the base fixture blob at line 94 and the full patch at
line 286.

The pinned scanner binds that one exact value pair to `PLAIN` and,
intermittently, to `ESCAPED_UNICODE` for the same bytes, digest pair and
native metadata; see
[native-identities-escaped-unicode.json](native-identities-escaped-unicode.json).
With the pair approved for `PLAIN` only, repeated scans of the current PR head
refused 5 of 11 runs on that second binding; approving both observed bindings
[admitted the unchanged complete range](after.json) in 6 of 6 runs at the hosted
failed head and 10 of 10 at the current PR head. See
[repeat-admission.json](repeat-admission.json).

The approval retains both native value digests, detector identity, the two
observed decoders, verification failure and native credential-part checks.
Focused regression tests refuse changed values, verified findings, unobserved
decoders, inconsistent metadata, incomplete scans and a mixed unapproved
finding. Native controls over the same committed range still refuse a changed
password ([control-changed-password.json](control-changed-password.json)) and a
changed host ([control-changed-host.json](control-changed-host.json)). No
hostname rule or scanner verification setting changes.

To repeat the full-source admission check, build this policy revision and use a
disposable ClawRouter checkout at the exact reviewed head with both commits
available. Run from the ClawSweeper checkout:

```sh
pnpm run build
node --input-type=module - /path/to/clawrouter-at-reviewed-head <<'NODE'
import { scanAgentInput } from './dist/agent-input-scan.js';
scanAgentInput({
  cwd: process.argv[2],
  prompt: 'Read-only review of the committed MiniMax music codec and runtime change.',
  source: {
    kind: 'committed',
    baseSha: 'cae337c1c47f89ed1161625ddf4dd9cc9792aced',
    headSha: 'd311104d4ceb179d26351ecc0564fc99fb7565d5',
  },
  timeoutMs: 180000,
});
console.log('Complete committed source admitted.');
NODE
```

The receipts contain no raw credential, scanner output, prompt or completion.
This proves native input admission, with verification enabled and no model call.
Hosted review must still rescan its own prompt, schema and source after the
policy lands. No ClawRouter runtime, deployment, queue control or dashboard
surface changes.
