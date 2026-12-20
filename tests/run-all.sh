#!/usr/bin/env bash
# Run each test file in its own tsx process to avoid node:test runner hang.
set -euo pipefail
PASS=0

TEST_TIMEOUT="${TEST_TIMEOUT:-120}"
if [[ ! "$TEST_TIMEOUT" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
  echo "Invalid TEST_TIMEOUT: $TEST_TIMEOUT (expected a non-negative number of seconds)" >&2
  exit 2
fi

TIMEOUT_BIN=()
if [[ ! "$TEST_TIMEOUT" =~ ^0+([.]0+)?$ ]]; then
  if command -v timeout >/dev/null 2>&1; then
    TIMEOUT_BIN=(timeout)
  elif command -v gtimeout >/dev/null 2>&1; then
    TIMEOUT_BIN=(gtimeout)
  fi
fi

# Use a fresh home for every file, including child processes and legacy ~/.pi paths.
# Resolve version-manager shims before changing HOME. Preserve explicit PATH overrides.
if [[ $(command -v npx) == */shims/npx ]]; then
  node_bin=$(node -p 'process.execPath')
  export PATH="${node_bin%/*}:$PATH"
fi
sandbox=$(mktemp -d "${TMPDIR:-/tmp}/pi-hermes-tests.XXXXXXXX")
trap 'rm -rf -- "$sandbox"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run_test_file() {
  local file="$1"
  export HOME="$sandbox/$PASS"
  export USERPROFILE="$HOME"
  export PI_CODING_AGENT_DIR="$HOME/.pi/agent"
  export PI_CODING_AGENT_SESSION_DIR="$PI_CODING_AGENT_DIR/sessions"
  mkdir -p "$HOME" || return 1
  if ((${#TIMEOUT_BIN[@]} > 0)); then
    "${TIMEOUT_BIN[@]}" --kill-after=5s "$TEST_TIMEOUT" npx tsx --test "$file"
  else
    npx tsx --test "$file"
  fi
}

if (( $# == 0 )); then
  while IFS= read -r file; do
    set -- "$@" "$file"
  done < <(find tests -name '*.test.ts' | sort)
fi

for f in "$@"; do
  echo "--- $f ---"
  if run_test_file "$f"; then
    PASS=$((PASS + 1))
  else
    rc=$?
    if [[ "$rc" -eq 124 && ${#TIMEOUT_BIN[@]} -gt 0 ]]; then
      echo "TIMEOUT (>${TEST_TIMEOUT}s): $f"
    else
      echo "FAILED (exit $rc): $f"
    fi
    exit 1
  fi
done

echo "All $PASS test files passed"
