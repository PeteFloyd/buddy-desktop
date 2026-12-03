# Phase 3 门禁说明（OMP 施工）

分支 `work/phase3-home-plugins-sso`。以下两条在干净 HEAD（`76842150d2`）同样失败，
属于基线既有问题，**非本期引入**；本期新增/改动的包（`ui-brand-shanqiao`、
`skill-plaza`、`knowledge-local`、`ui-conversation`、`ui-tool/local-citation-row`）
零新增违规。指挥官已确认严禁越界修改下面两个文件。

## 1. `verify-client-ui-i18n`（基线）

```
packages/client/ui-tool/.../local-citation-row.tsx:136  "第 页" / "第 – 页"
packages/client/ui-tool/.../policy-citation-row.tsx:116/125/128  "无法打开出处，请重试。"
packages/client/ui-tool/.../policy-citation-row.tsx:160  "页码未提供" / "第 页"
```

`policy-citation-row.tsx` 不在白名单。`local-citation-row.tsx` 的 `pageLabel`
是二期遗留文案；本期只新增 `.xlsx` 派生路径到原文的映射，未新增文案。

## 2. `verify-client-packages`（基线）

```
packages/client/ui-settings-account/package.json:
  @deepseek-ai/dsh-client-ui-settings-account declares an unused ./assets/* export
```

该包不在白名单；干净 HEAD 复现。

## 3. 已解除：`packages/experimental/liveshare/src/endpoint-classification.ts`

指挥官批准扩白名单后已登记 `#26`/`#27` 的 8 个 Remote 端点（全部 `owner-only`），
`tsc -b tsconfig.client.json` 退出 0；临时补丁文件已删除。
