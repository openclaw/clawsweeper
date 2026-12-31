# Review authority contract

- Status: current requester command and hosted first-PR review timing contracts
- Owner: ClawSweeper permission and review-policy maintainers
- Source: [`src/review-authority.ts`](../src/review-authority.ts),
  [`src/review-authority-acquisition.ts`](../src/review-authority-acquisition.ts),
  [`src/maintainer-review-policy.ts`](../src/maintainer-review-policy.ts),
  [`src/repair/comment-router/admission.ts`](../src/repair/comment-router/admission.ts),
  [`dashboard/worker.ts`](../dashboard/worker.ts),
  [`dashboard/exact-review-queue.ts`](../dashboard/exact-review-queue.ts),
  and their authority and maintainer-policy fixtures
- Role/acquisition baseline reviewed: `511462151487bd544a2778ef4868451b07f08683`
- Requester runtime verified: `a6a084b091e081e61e52cf82ad77b900606af20a`
- Update when: GitHub role semantics, authority acquisition, freshness, or
  review-policy integration changes

`resolveReviewAuthority` classifies trusted API observations as `maintainer`,
`ordinary`, or `unknown`. It does not fetch GitHub data, cache results, change
admission, or authorize a command. The hosted first-review queue consumes its
result for author timing, and requester paths use it at existing command
boundaries. Broader author-cohort and organization-policy changes remain separate.

`acquireReviewAuthority` supplies the missing observation binding. Its required
repository-permission reader and optional organization-membership reader are
fresh JSON GET callbacks from the existing transport and credential owner. It
does not select a token, implement HTTP, retry, cache, or call an admission gate.
The caller supplies an explicit clock and freshness window. It validates the
subject before requesting the fixed, encoded endpoint paths, samples the clock
after each selected read completes, then classifies against a final clock sample.
Do not pass cached responses and stamp them as newly observed.

An omitted membership reader means no organization observation was selected;
it is not proof of non-membership. A selected reader returning malformed or null
data remains evidence for the classifier to reject. Every selected reader's
exception propagates unchanged: a denied or private membership lookup, malformed
JSON, exhausted rate limit, budget, or deadline yields no authority result. A
successful first read cannot produce a partial grant after the second fails.
The existing transport owns retry and error handling; this binding defines no
ordinary-user fallback. An explicitly selected outside-collaborator reader replaces
the membership reader; the two cannot run together or substitute for a failed read. The envelope records the requested subject and time,
not authentication or credential-scope attestation.

## Evidence

The acquisition owner must bind each response to its requested repository,
actor, and observation time. Resolve the PR author and command requester
separately. A request from a maintainer does not change the author's role.
The result retains both observation times. Callers select an explicit freshness
window and must obtain current evidence before a privileged effect; the
classifier has no cache or revocation subscription.

Bound actor and repository-owner logins are opaque, case-insensitive identities.
Preserve the underscore
in [managed-user logins](https://docs.github.com/en/enterprise-cloud@latest/admin/managing-iam/iam-configuration-reference/username-considerations-for-external-authentication)
and the `[bot]` suffix. The 256-character cap bounds evidence size; it does not
reimplement GitHub's signup rules. Repositories retain the `owner/name` structure
and repository-name grammar. Padding is rejected, never stripped from a login.

Use GitHub's [repository permission endpoint](https://docs.github.com/en/rest/collaborators/collaborators#get-repository-permissions-for-a-user).
Its legacy `permission` maps `maintain` to `write` and `triage` to `read`.
Use the built-in `role_name`, checked against that legacy field, to distinguish
maintain from write. A custom role name alone grants nothing. Complete
`user.permissions` base-role flags can resolve its effective role; unknown
custom roles with only legacy `write` remain unknown. Contradictory role,
legacy permission, or flag observations remain unknown.
GitHub's types permit missing base-role flags and a null user; preserve these
values rather than filling missing flags with `false`.

Only effective repository `maintain` or `admin` qualifies. Ordinary write,
triage, and read access do not. Labels and author association are not inputs.

An [organization membership response](https://docs.github.com/en/rest/orgs/members#get-organization-membership-for-a-user)
must match the actor and repository owner, with `state: active` and `role: admin`,
to establish organization ownership. Pending invitations and ordinary members
do not establish it. Reading membership with an installation token requires
organization Members read permission; unavailable evidence grants nothing.
An active owner observation conflicting with repository access needs a new
read, not selection of whichever observation grants more authority.
The API also permits `billing_manager`; the existing classifier conservatively
returns unknown when that membership response is selected, even if repository
access separately says maintain or admin. Selecting membership is therefore not
monotonic enrichment. This acquisition change does not expand the role schema.
A public-membership lookup or a 404 cannot establish that a private membership
is absent.

## Author availability and requester authority

The accepted policy keeps the two subjects separate. `authorReviewCohort`
projects a canonical unknown author into the ordinary review cohort, under normal
eligibility and limits. It does not treat that author as a maintainer, change the
canonical unknown role or reason, or remove independent item, close, proof, or
security protections. It grants no bypass, sponsorship, or allowance reset.

`requesterHasMaintainerReviewAuthority` returns false for an unknown or ordinary
requester. A verified maintainer requester does not promote the PR author.
Independent self-author and verified-write read-only review rights remain with
their existing command owner; they are not maintainer authority.

The hosted first-review queue uses `authorReviewCohort` to choose a quiet window.
Requester paths consume `reviewCommandAccess`, which uses the canonical
classifier and separates maintainer authority from validated WRITE capability.
The projections do not validate freshness, admit reviews, authorize mutations,
or catch transport errors. Selected acquisition errors still propagate without
a partial result; transport failure is separate from a canonical unknown result.

## Caller migration map

### Private operator observation

`scripts/review-authority-observer.mjs` is an explicit Node 24+ operational
consumer, separate from review admission and the distributable local package.
It imports the canonical acquisition and classifier directly from source and
uses the existing dashboard App HTTP owner for two fresh GETs. The caller must
supply a scoped installation token as `GITHUB_TOKEN`, the target repository,
actor, and an explicit `--max-age-ms`. There is no human-token or Actions-token
fallback, cached response, retry, token mint, label, queue, or review dispatch.

The private operator launcher owns App identity, installation and repository
binding, credential custody, and the private output root. This consumer requires
an empty regular stdout file owned by its user with mode `0600` and one link
before requesting either endpoint. That descriptor check does not establish
directory privacy or deployed readership: the launcher and deployment owner must
qualify those separately. A terminal or pipe is refused. Do not run this command
in public Actions logs or send its output to a gist.

The output contains only the canonical authority plus classifier-relevant fields
in the existing observation envelopes. It is a private diagnostic, not an
attestation or admission protocol. A selected 403/404 fails acquisition, emits
only a fixed phase and HTTP status, and produces no partial authority. The
launcher must remove failed partial output. Successful output is capped at
64 KiB; this is not a cap on the existing HTTP owner's response body. Its normal
request timeout still applies.

For a preselected outside collaborator, add `--outside-collaborator-id <user-id>`.
The ID must be a positive safe integer. This mode replaces the membership GET
with one `GET /orgs/{owner}/outside_collaborators?filter=all&per_page=100` under
the same [Members read grant](https://docs.github.com/en/rest/orgs/outside-collaborators#list-outside-collaborators-for-an-organization). It validates the entire page and requires exactly
one matching numeric ID and case-insensitive, unpadded login, also bound to the
repository-permission response. A valid full page can prove presence. No match,
malformed entries, conflicts, or duplicates yield `unknown`; there is no next-page
request, lookup fallback, or inference from a 404.

Only this mode emits `organizationOutsideCollaborator` instead of
`organizationMembership`. Its existing subject/time envelope contains just
`{id, login}` or `null`; no other users or full list are exported. The canonical
result keeps `organizationMembershipObservedAt: null`, with the outside read's
own completion timestamp on its envelope. The final classifier clock checks
both selected observations. A selected null cannot grant a repository role.
The outside-list response is streamed with a 256 KiB byte limit; oversize or
truncated JSON fails without output. Error responses preserve their HTTP status.
Default membership behavior and output remain unchanged.

Configuration refusals keep `phase: configuration` and add a fixed `reason`
(`private_output`, `arguments`, or `credentials`) and an actionable `hint`.
These explain the private stdout, command arguments, or scoped-token requirement
without echoing supplied values. Selected HTTP failures retain only their phase
and status; configuration hints do not describe transport or permission failures.

Source, executable, App, private-sink and real API qualification remain deployment
gates. Secretless subprocess fixtures do not prove private-membership access,
live revocation, or router/direct-hosted policy parity. No automatic caller or
production activation is added by this operator capability.

### Admission callers

The hosted first-review queue uses the existing target App transport for the
author's fresh permission response. Other author cohort and requester command
paths retain their existing transport.

| Owner | Current observation and cache | Separate integration work |
| --- | --- | --- |
| `dashboard/exact-review-queue.ts` first automatic PR review | Fresh target App permission GET for the live PR author, without a role cache. Verified maintain/admin gets at most one quiet minute. Unavailable evidence uses the ordinary window, and rate-limit signals use the queue's existing admission backoff. | Timing only. Other eligibility, mutation authority, and requester behavior stay in their existing owners. |
| `src/clawsweeper-context-hydration.ts`, `bulkFilerRepositoryPermission` | Author role string, preferring `role_name`, with a command-scoped author map | Preserve full response and acquisition time; bind target repository and resolve author independently |
| `src/repair/comment-router.ts` permission readers | Requester access projection at response completion; fresh checks for every label mutation attempt and review enqueue | Deployed per-route permission-loss behavior remains untested |
| `src/repair/exact-review-admission.ts` author promotion | Contributor lookup before the later older-item hold; legacy permission and existing author-association fallback | Prove author cohort behavior without treating a maintainer request as author evidence |
| `dashboard/maintainer-author.ts` | Older contributor items only; legacy permission cached for one hour by repository/login; lookup failures keep existing behavior | Preserve the current cache owner until cache provenance, freshness and revocation are explicitly integrated |

### Requester command paths

`reviewCommandAccess` consumes one bound repository-permission response for two
separate decisions: canonical maintainer role and existing WRITE command access.
Only effective maintain/admin roles establish maintainer authority. Ordinary
WRITE remains allowed for existing commands; an ambiguous custom/absent role can
retain WRITE access only when the full response validates that capability.
Malformed, stale, mismatched or contradictory evidence grants neither. OWNER
association never substitutes for a permission read.

The router retains its initial per-invocation classification cache, then bypasses
it inside every label operation, including one-shot label creation and later
command attempts. Existing label writes remain single-attempt.
A denied attempt is recorded as a known non-mutation. Both signed App and OIDC
intake use the same hosted handler. Standalone webhook intake uses the same
projection; failed permission transport stays retryable.

The durable review queue re-reads the source comment/version, live item author
and permission at every resumed enqueue. When the request remains authorized,
it rebuilds prompt context from that comment and current capability, discarding
producer or persisted privilege. A denied recheck forwards no saved context.
An already accepted enqueue is not re-authorized during acknowledgement repair:
`effects_pending` neither cancels nor repeats the accepted review.

A live, matching item author retains ordinary self-review even when permission
acquisition fails. A failed read grants no extra context or maintainer powers.
Existing review aliases share this behavior. No role is added to serialized
intake, no schema changes, and no organization-member or outside-list lookup is
added to command handling.

A controlled comparison ran the real local Worker and SQLite store across four
boots: an initial boot and same-store restart for each of
`309e56f23bd389b7ee40bc5654870ad14344876e` and
`a6a084b091e081e61e52cf82ad77b900606af20a`. A signed synthetic non-author
re-review reached persisted `enqueue_pending` with zero admissions while local
repository metadata returned 503. No webhook was resubmitted on restart. With
metadata restored, the baseline reused its association-derived saved grant
without a permission read and admitted one review. The requester implementation
consumed synthetic maintain/READ responses, reread permission on restart,
rejected `requester_not_authorized`, and admitted none. No saved privileged context was
forwarded. See [the proof and trace](https://github.com/openclaw/clawsweeper/pull/2220).

GitHub responses were synthetic and loopback-only. Both fixture-only metadata
cache windows were zero; this does not prove default-cache behavior, live
per-route App access, or natural revocation. Author cohort/cadence, limits,
sponsorship, cache policy, producer expansion and organization policy remain
unchanged.

The Worker author reader also restricts permission lookup to older CONTRIBUTOR
items and a narrower login grammar. Current MEMBER-author paths can skip the
permission GET. Its one-hour cache and the CLI's projected role strings are not
fresh canonical observations and must not be restamped as such.

Main and repair JSON transports already own retries, credential selection,
budgets and errors. Permission and organization-membership routes are outside
the existing ETag and public-read fallback allowlists. This change adds neither
another cache nor a default TTL. Target a fork's actual repository explicitly;
upstream permission evidence is not transferable to it. The adapter performs
only selected reads and does not grant labels or other repository mutations.

## Rollout limits

Malformed, stale, future, and mismatched evidence produces an explicit unknown
reason. A caller must not translate unknown into maintainer authority. The
accepted ordinary author cohort is an availability decision, not a privileged
grant. Existing October 15 first-review cadence and independent protections stay
in force. The first automatic PR review uses a shorter quiet window when the
PR author has verified maintain or admin access in the target repository.

The hosted first-review queue uses the acquisition adapter for author timing.
Requester command paths use `reviewCommandAccess` with their existing transports.
Integration fixtures cover full-role payload parity, target
and actor binding, completion-time freshness, selected errors and repeated
fresh reads after simulated permission loss. The controlled restart comparison
above exercises persisted requester admission; it does not change author cohort,
review cadence, limits, sponsorship or cache policy.

Broader author-cohort integration, observe-only pilots, organization policy and
producer expansion remain separate, held work. Their owners must establish the
required admission and transport evidence before activation. Installation
permission metadata alone does not establish runtime capability. No new GitHub
App permission or observe-only production consumer is added here.

The live contract check covered admin, `permission: write` with
`role_name: maintain`, and an active organization-owner response. Custom-role,
revoked, and unavailable cases use fixtures based on the documented API
contract; they are not live account or revocation tests. The acquisition work's
read-only API contract check additionally observed an admin repository response,
an active organization-owner response, and ordinary read access through the
existing configured login. It did not test App installation permissions or
change membership, access, credentials, or private-repository policy.
