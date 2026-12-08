#!/usr/bin/env bash
# .forge/ci.sh — deepseek-harness Phase 2 L1 快门禁（运行于 git-forge 干净临时 worktree）
set -euo pipefail

export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:/home/petefloyd/work/workflow/bin:$PATH"
START_TS=$(date +%s)
echo "[fast-gate][deepseek-harness] node=$(node -v) pnpm=$(pnpm --version)"

if command -v wf-boundary >/dev/null 2>&1; then
  wf-boundary verify
fi

unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
if [[ ! -x node_modules/.bin/vitest ]]; then
  pnpm install --frozen-lockfile --offline --ignore-scripts --store-dir "${PNPM_STORE_DIR:-$HOME/.local/share/pnpm/store}"
fi

node_modules/.bin/tsc --ignoreConfig --noEmit --strict --skipLibCheck --types node --target es2024 --module nodenext --allowImportingTsExtensions apps/desktop/src/login-shell-environment.ts
node_modules/.bin/tsc -b vendor/cordis vendor/schemastery
node_modules/.bin/tsc -p .forge/tsconfig.login.json

TARGETS=()
for p in \
  packages/account/buddy-account/tests \
  packages/account/plugin-sync/tests \
  packages/knowledge/knowledge-policy/tests \
  packages/client/ui-tool/tests/policy-citation-row.client.spec.tsx \
  packages/client/ui-tool/tests/assembly-surfaces.client.spec.tsx \
  packages/client/ui-brand-shanqiao/tests/brand.client.spec.tsx \
  packages/client/remote-connection/tests/section.client.spec.tsx \
  packages/client/ui-conversation/tests/skeleton.client.spec.tsx \
  packages/client/ui-tool/tests/local-citation-row.client.spec.tsx \
  packages/api/remotes/tests/remote-import.client.spec.ts \
  packages/llm/llm-buddy-account/tests \
  apps/desktop/tests/welcome-renderer.client.spec.tsx \
  apps/desktop/tests/welcome-startup.spec.ts \
  apps/desktop/tests/sso-coordinator.spec.ts \
  apps/desktop/tests/sso-callback-page.spec.ts \
  apps/desktop/tests/window-raise.spec.ts \
  apps/desktop/tests/company-sso-client.spec.ts \
  apps/desktop/tests/desktop-direct-sso.spec.ts \
  apps/desktop/tests/welcome-window.spec.ts \
  apps/desktop/tests/welcome-host.spec.ts \
  apps/desktop/tests/installer-locales.spec.ts \
  apps/desktop/tests/tray-icon.spec.ts \
  apps/desktop/tests/product-identity.spec.ts \
  apps/desktop/tests/locale.spec.ts \
  apps/desktop/tests/command-management.spec.ts \
  apps/desktop/tests/data-root.spec.ts \
  apps/desktop/tests/installer-packaging.spec.ts \
  apps/desktop/tests/internal-update-signature.spec.ts \
  apps/desktop/tests/internal-update-coordinator.spec.ts \
  apps/desktop/tests/internal-update-packaging.spec.ts \
  apps/desktop/tests/internal-update-signer.spec.ts \
  apps/desktop/tests/internal-update-gate-real.spec.ts \
  apps/desktop/tests/internal-ca.spec.ts \
  apps/desktop/tests/update-coordinator.spec.ts \
  apps/desktop/tests/profile-mcp.spec.ts \
  apps/desktop/tests/default-model.spec.ts \
  apps/desktop/tests/main-startup.spec.ts; do
  if [[ -e "$p" ]]; then
    TARGETS+=("$p")
  fi
done

if (( ${#TARGETS[@]} == 0 )); then
  echo "[fast-gate] ERROR: no fast test targets found" >&2
  exit 1
fi

echo "[fast-gate] targets: ${TARGETS[*]}"
node_modules/.bin/vitest run --maxWorkers=4 "${TARGETS[@]}"

ELAPSED=$(( $(date +%s) - START_TS ))
echo "[fast-gate][deepseek-harness] PASS in ${ELAPSED}s"
