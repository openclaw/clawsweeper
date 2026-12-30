#!/usr/bin/env bash
set -euo pipefail
root="${CLAWSWEEPER_OPENCLAW_PACKAGE_ROOT:?Missing trusted OpenClaw package root}"
cli="${CLAWSWEEPER_OPENCLAW_BIN:-openclaw}"
if [ ! -f "$root/scripts/sandbox-image-build.sh" ] || [ ! -f "$root/scripts/docker/sandbox/Dockerfile" ]; then
  echo 'Selected OpenClaw pin does not ship the required maintained Docker sandbox image builder.' >&2
  exit 1
fi
state="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/clawsweeper-sandbox-setup.XXXXXX")"
trap 'rm -rf "$state"' EXIT
printf '%s\n' '{"agents":{"defaults":{"sandbox":{"mode":"all","backend":"docker","scope":"session","workspaceAccess":"none","docker":{"image":"openclaw-sandbox:trixie-slim","network":"none","readOnlyRoot":true,"capDrop":["ALL"],"env":{}}}}},"tools":{"allow":["read","exec","process","write","edit","apply_patch"],"exec":{"host":"sandbox","mode":"full"},"elevated":{"enabled":false}}}' > "$state/openclaw.json"
OPENCLAW_STATE_DIR="$state" OPENCLAW_CONFIG_PATH="$state/openclaw.json" "$cli" config validate
# Run only the selected trusted installation's maintained image build.
OPENCLAW_SANDBOX_IMAGE=openclaw-sandbox:trixie-slim bash "$root/scripts/sandbox-image-build.sh"
docker image inspect openclaw-sandbox:trixie-slim --format '{{.Id}}'
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges openclaw-sandbox:trixie-slim sh -c 'command -v git && command -v python3 && test ! -S /var/run/docker.sock'
