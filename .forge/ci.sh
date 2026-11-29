#!/usr/bin/env bash
# .forge/ci.sh — deepseek-harness Phase 1 L1 快门禁（运行于 git-forge 干净临时 worktree）
set -euo pipefail

export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH"
START_TS=$(date +%s)
echo "[fast-gate][deepseek-harness] node=$(node -v) pnpm=$(pnpm --version)"

# Fast offline/hardlink dependency hydration from shared pnpm store
if [[ ! -d node_modules ]]; then
  PNPM_STORE_DIR="${PNPM_STORE_DIR:-$HOME/.local/share/pnpm/store}"
  if [[ -d "$PNPM_STORE_DIR" ]]; then
    pnpm install --frozen-lockfile --offline --ignore-scripts --store-dir "$PNPM_STORE_DIR"
  else
    pnpm install --frozen-lockfile --prefer-offline --ignore-scripts --store-dir "$PNPM_STORE_DIR"
  fi
fi

# Collect only Phase 1 relevant fast unit/client tests that exist in this snapshot
TARGETS=()
for p in \
  packages/account/buddy-account/tests \
  packages/llm/llm-buddy-account/tests \
  apps/desktop/tests/welcome-renderer.client.spec.tsx \
  apps/desktop/tests/welcome-startup.spec.ts \
  apps/desktop/tests/main-startup.spec.ts; do
  if [[ -e "$p" ]]; then
    TARGETS+=("$p")
  fi
done

if (( ${#TARGETS[@]} == 0 )); then
  echo "[fast-gate] ERROR: no Phase 1 test targets found" >&2
  exit 1
fi

echo "[fast-gate] targets: ${TARGETS[*]}"
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
pnpm exec vitest run "${TARGETS[@]}"

ELAPSED=$(( $(date +%s) - START_TS ))
echo "[fast-gate][deepseek-harness] PASS in ${ELAPSED}s"
