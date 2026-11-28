@[全局指挥官工作流](/home/petefloyd/work/workflow/AGENTS.md)

# deepseek-harness (buddy-desktop 二次开发分叉规则)

## 1. 分支与上游同步红线
- 上游分支：`master`（严禁直接提交到 `master`）。
- 自有主干：`buddy/main`；Phase 1 集成分支：`int/phase1-auth`（保持非检出状态以支持 `git forge pr merge` 原子归并）。
- 定制逻辑优先以独立 Cordis 插件包（`packages/account/buddy-account`、`packages/llm/llm-buddy-account`）实现，最小化侵入上游 `core` 与原有 `deepseek-account` 源码。

## 2. 常驻 `ub-core` 五大纪律
1. **数据结构先行**：账号状态严格使用单一判别联合类型 `BuddyAccountState`，禁止并列多个需人工同步的布尔标记。
2. **入口校验 + 纯函数内核**：网关响应校验、401 代数防误删判断、模型列表转换、错误码映射全部写成纯函数，支撑 `<5s` L0 单测。
3. **先减后加**：保持改动聚焦，不留死代码或未使用的外跳登录旁路。
4. **两败推翻前提**：同一门禁连续 2 次基于同一假设失败立刻停手推翻假设。
5. **只测外部行为**：针对公开 RPC、状态流和界面交互写可真失败的测试，严禁写假测试凑数。

## 3. 三层测试命令
- **L0 编码内循环（`< 5s`）**：`pnpm exec vitest run <单个spec文件> -t "<用例名>"`
- **L1 本地 PR 快门禁（`≤ 25s`）**：`./.forge/ci.sh`（由 `git forge ci run <PR>` 自动在干净 worktree 执行）
- **L2 阶段独立 E2E**：全部 Phase 1 PR 合入 `int/phase1-auth` 后由 Codex + `browser-e2e` 集中执行 1 次。
- **禁令**：严禁运行 `crapper`、`mutator`、`sleep` 轮询或并发启动多个 `vitest` 进程。
