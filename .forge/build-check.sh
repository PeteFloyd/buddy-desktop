#!/usr/bin/env bash
# .forge/build-check.sh — deepseek-harness 生成/构建后门禁
#
# 快门禁（.forge/ci.sh）跑在干净检出上，那里没有 lib/ 构建产物，因此
# remote-import 的运行时断言会被 skipIf 跳过。这一个门先把 Typert 生成出来、
# 再把相关包编译出来，然后单独跑该断言，确保「导出的子路径真的指向可用 JS」
# 在快照上被实际检验，而不是只校验导出映射。
#
# 与 ci.sh 分开记录：ci.sh 是提交门禁，本脚本是生成/构建后的契约门禁。
set -euo pipefail

export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH"
START_TS=$(date +%s)
echo "[build-gate][deepseek-harness] node=$(node -v)"

unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
if [[ ! -x node_modules/.bin/vitest ]]; then
  pnpm install --frozen-lockfile --offline --ignore-scripts --store-dir "${PNPM_STORE_DIR:-$HOME/.local/share/pnpm/store}"
fi

echo "[build-gate] generate Typert artifacts"
node --import tsx/esm scripts/generate-typert.ts

echo "[build-gate] compile the packages the assertion imports"
node_modules/.bin/tsc -b \
  packages/typert/protocol/tsconfig.json \
  packages/knowledge/knowledge-policy/tsconfig.json \
  packages/knowledge/knowledge-local/tsconfig.json \
  packages/account/plugin-sync/tsconfig.json \
  packages/skill/skill-plaza/tsconfig.json

echo "[build-gate] runtime subpath assertion"
node_modules/.bin/vitest run packages/api/remotes/tests/remote-import.client.spec.ts

ELAPSED=$(( $(date +%s) - START_TS ))
echo "[build-gate][deepseek-harness] PASS in ${ELAPSED}s"
