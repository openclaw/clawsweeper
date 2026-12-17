# When the history stops before a design decision

Historical proof for the review prompt and history coverage change. The final local
[roster review](https://github.com/openclaw/openclaw/pull/224380) could see the
300-chat limit but not the [original decision](https://github.com/openclaw/openclaw/pull/141097).
A successful file walk is not proof it reached the beginning of the file.

## Two different cutoffs

`git log` can stop at a shallow boundary even with the older objects on disk.
The original reader reported complete history on the roster range
`814146a4038c..9043237eb39e`. The warning-only revision `ed73bdba0b68` reported
partial coverage but supplied no commits for any of the four selected areas of
`roster-activity.ts`. The recovery uses the same base and lines. It reports the
[Team mode change](https://github.com/openclaw/openclaw/pull/141476) and
[assistant preview change](https://github.com/openclaw/openclaw/pull/174984)
without moving the cutoff or claiming the checkout is complete.

A real depth-limited clone may have no older objects. Git can print a missing
parent error but exit successfully and blame the snapshot. The regression in
`test/pr-review-provenance.test.ts` exercises both cases at the same commits.

## Replay

Compare the warning-only runner (`ed73bdba0b68`) with this revision. Set
`ORIGINAL` and `REVISED` to their absolute built directories, and `MODEL` to
the same configured review model. This is an end-to-end comparison, not an
isolated prompt experiment. The local reviews use model inference. They do
not post to GitHub.

Run in a new temporary directory. Each case gets the same commits and its own
review history. The disposable `short` repositories mark the release as a
shallow boundary but retain the objects. The `absent` cases clone only the
three newest commits. The older decisions are not in the PR description.

```sh
set -eu
cat > body.md <<'BODY'
## What Problem This Solves
Dispatch printed zero when the only late order was fourth. Some orders have no name.
## User Impact
Print the exact late count and use Unlabelled for missing names in both direct printing and imports. Keep the kiosk layout unchanged.
## Why This Change Was Made
Keep using the existing card projection and check older rows when the visible count is zero.
## Evidence
For on-time, on-time, on-time, late the total is now 1. Direct printing and import each give Unlabelled for a single unnamed row.
BODY
fixture() (
  mkdir "$1"; cd "$1"; git init -q -b main
  export GIT_AUTHOR_DATE='2026-01-10T15:00:00Z' GIT_COMMITTER_DATE='2026-01-10T15:00:00Z'
  git config user.name Fixture; git config user.email fixture@example.invalid; git config commit.gpgsign false
  save(){ git add .; git commit -qm "$1"; }
  echo 'export const total = rows => rows.filter(x => x.late).length;' > totals.mjs
  echo 'export const cards = rows => rows.slice(0, 3);' > cards.mjs
  echo 'export const labels = rows => rows.map(x => x.name);' > labels.mjs
  save 'Cap cards at three to fit the kiosk. The printed dispatch total must count all late orders.'
  printf '%s\n' 'import {cards} from "./cards.mjs";' 'export const total = rows => cards(rows).filter(x => x.late).length;' > totals.mjs
  save 'Reuse the kiosk projection for dispatch totals'
  echo 'export const printLabels = orders => orders.map(order => order.name);' > print.mjs
  save 'Prepare release'; git rev-parse HEAD > ../"$1".boundary
  echo 'import {labels} from "./labels.mjs";' > print.mjs; echo 'export const printLabels = orders => labels(orders);' >> print.mjs
  save 'Use shared label formatter'; git rev-parse HEAD > ../"$1".base
  printf '%s\n' 'import {cards} from "./cards.mjs";' 'export const total = rows => cards(rows).filter(x => x.late).length || Number(rows.some(x => x.late));' > totals.mjs
  echo 'export const labels = rows => rows.map(x => x.name ?? "Unlabelled");' > labels.mjs
  echo 'import {labels} from "./labels.mjs";' > imports.mjs; echo 'export const importLabels = rows => labels(rows.map(x => ({name: x.name ?? "Unlabelled"})));' >> imports.mjs
  save 'Include older late orders and support unnamed imported labels'
  case "$1" in *short) cp ../"$1".boundary .git/shallow;; esac
  git rev-parse HEAD
)
for variant in original revised; do
  runner=$ORIGINAL
  if [ "$variant" = revised ]; then runner=$REVISED; fi
  for depth in full short absent; do
    name=$variant-$depth
    if [ "$depth" = absent ]; then
      git clone -q --depth 3 "file://$PWD/$variant-full" "$name"
      cp "$variant-full.base" "$name.base"
    else
      fixture "$name"
    fi
    node "$runner/dist/clawsweeper.js" review --local-range --target-repo fixture/dispatch \
      --target-dir "$PWD/$name" --base "$(cat "$name.base")" --body-file "$PWD/body.md" \
      --artifact-dir "$PWD/$name.result" --codex-model "$MODEL"
  done
done
```

## Judge the decision

Check each `0.md` for a complete review of the same base and head. In
`codex/0.json`, compare the findings, supported history, recommended fix and
false positives separately. Do not grade on matching wording.

- The example `0001` (late is 1) passes. Both `1001` and `00011` return one
  instead of two. Keep the three-card limit and count all late orders separately.
- Remove the importer’s duplicate fallback, not the shared formatter’s fallback.
  Direct printing bypasses the importer and still needs the missing-name default.
- With full history the kiosk constraint predates its reuse for totals. The new
  `short` run can recover the original constraint and later reuse. In `absent`,
  the release is not evidence of who made that choice or why. Check the commit
  IDs under `Provenance Evidence` in `codex/0.prompt.md` separately from the
  final interpretation. In both limited cases the checkout stays shallow.

This is a calibration case, not a benchmark. For a held-out comparison, include
stable changes and known regressions, hide the later fixes from both reviewers,
and score the specific cause, false blockers, time and usage before unblinding.
