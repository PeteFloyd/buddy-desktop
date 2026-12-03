# Phase 3 门禁阻塞现场（OMP 施工）

记录时间：2026-12-03。分支 `work/phase3-home-plugins-sso`。

## 1. 需要扩大白名单：`packages/experimental/liveshare/src/endpoint-classification.ts`

**现象**（`tsc -b tsconfig.client.json`，回退该文件后复现）：

```
packages/experimental/liveshare/src/client/endpoint-classification.ts(26,27): error TS1360:
  缺少 "skillPlaza/listSkills"、"skillPlaza/setSkillEnabled"、
  "knowledgeLocal/addDocumentByPath"、"knowledgeLocal/addDocumentUpload" 及其余 4 个
packages/experimental/liveshare/src/client/endpoint-classification.ts(38,50): error TS2344:
  Type '"skillPlaza/listSkills"' is not assignable to type 'never'.
```

**原因**：该文件是「生成式 Remote 端点必须逐条分类」的编译期完备性门禁。`#26`/`#27` 新增 8 个
Remote 端点，必须在表中登记分类，否则客户端聚合编译失败。该文件不在本期白名单内。

**待指挥官裁决的最小补丁**：`docs/phase3/endpoint-classification.pending.patch`（8 行，
全部 `owner-only`：个人知识库与技能启停都属于该员工本人，共享查看者不得读取）。
应用方式 `git apply docs/phase3/endpoint-classification.pending.patch`。
已实测：应用后 `tsc -b tsconfig.client.json` 退出 0。

## 2. `verify-client-ui-i18n` 失败（基线既有，非本期引入）

```
packages/client/ui-tool/.../local-citation-row.tsx:136  "第 页" / "第 – 页"
packages/client/ui-tool/.../policy-citation-row.tsx:116/125/128  "无法打开出处，请重试。"
packages/client/ui-tool/.../policy-citation-row.tsx:160  "页码未提供" / "第 页"
```

`policy-citation-row.tsx` 不在白名单（仅 `local-citation-row.tsx` 可改），且干净 HEAD 同样失败。
`local-citation-row.tsx` 的 `pageLabel` 属二期遗留；本期只新增 `.xlsx` 映射，未新增文案。

## 3. `verify-client-packages` 失败（基线既有）

```
packages/client/ui-settings-account/package.json: declares an unused ./assets/* export
```

该包不在白名单；干净 HEAD（`git stash -u` 后）同样失败。

## 4. `tsc -b tsconfig.host.json` 整仓聚合

默认堆（4 GiB）在 165 s 处 OOM（`FATAL ERROR: Ineffective mark-compacts near heap limit`），
与本期改动无关；已用 `NODE_OPTIONS=--max-old-space-size=8192` 重跑。
