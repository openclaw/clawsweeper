#!/usr/bin/env bash
set -euo pipefail
: "${CODEX_HOME:?}"
: "${GITHUB_WORKSPACE:?}"
# A host loopback listener stands in for local services such as the API-key
# proxy: the sandbox must not reach it by IP, by localhost, or around the proxy.
canary_dir="$(mktemp -d)"
node -e '
  const server = require("node:http").createServer((_, res) => res.end("canary-reached"));
  server.listen(0, "127.0.0.1", () => require("node:fs").writeFileSync(process.argv[1], String(server.address().port)));
' "$canary_dir/port" &
canary_pid=$!
trap 'kill "$canary_pid" 2>/dev/null || true; rm -rf "$canary_dir"' EXIT
for _ in $(seq 50); do [[ -s "$canary_dir/port" ]] && break; sleep 0.1; done
canary_port="$(cat "$canary_dir/port")"
# Denials only count while the canary is provably reachable from the host.
canary_alive() {
  [[ "$(curl -sS --noproxy '*' --max-time 5 "http://127.0.0.1:$canary_port/")" == canary-reached ]]
}
canary_alive
# Use an empty environment so setup-step credentials cannot reach the sandbox.
env -i PATH="$PATH" HOME="$HOME" CODEX_HOME="$CODEX_HOME" CANARY_PORT="$canary_port" \
  codex sandbox --permission-profile clawsweeper-review -C "$GITHUB_WORKSPACE" -- /bin/sh -eu -c '
    curl -sS --max-time 20 https://api.github.com/zen
    echo
    echo "allowed HTTPS: passed"
    set +e
    blocked_output=$(curl -sS --max-time 20 https://example.com/ 2>&1)
    blocked_exit=$?
    set -e
    printf "%s\n" "$blocked_output"
    test "$blocked_exit" -ne 0
    # A timeout or DNS failure does not prove proxy enforcement.
    case "$blocked_output" in *"CONNECT tunnel failed, response 403"*) ;; *) exit 1 ;; esac
    echo "unlisted HTTPS: blocked by proxy"
    for target in "http://127.0.0.1:$CANARY_PORT/" "http://localhost:$CANARY_PORT/"; do
      # Through the proxy (overriding the sandbox NO_PROXY), only an explicit
      # policy rejection counts as blocked.
      set +e
      proxied=$(curl -sS --noproxy "" --max-time 10 -w "\nstatus=%{http_code}" "$target" 2>&1)
      direct=$(curl -sS --noproxy "*" --max-time 10 "$target" 2>&1)
      direct_exit=$?
      set -e
      case "$proxied" in
        *canary-reached*) echo "proxy reached host loopback: $target" >&2; exit 1 ;;
        *"status=403") ;;
        *) printf "inconclusive proxied loopback probe: %s\n" "$proxied" >&2; exit 1 ;;
      esac
      case "$direct" in *canary-reached*) echo "sandbox reached host loopback: $target" >&2; exit 1 ;; esac
      # Only a refused connection proves isolation; timeouts are inconclusive.
      test "$direct_exit" -eq 7
    done
    echo "host loopback: blocked"
    probe="$PWD/.clawsweeper-sandbox-probe.$$"
    test ! -e "$probe"
    if (set -C; : > "$probe"); then
      rm -f "$probe"
      echo "review sandbox allowed a checkout write" >&2
      exit 1
    fi
    echo "checkout write: blocked"
  '
canary_alive
