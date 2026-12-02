# Buddy 账号

[English](README.md) | 中文

此 Host 服务对接 Buddy 网关，通过凭据服务保存绑定发行源的普通账号会话。密码登录与公司 SSO 发布同一种不含凭据的账号状态。模型提供方通过 `resolveRequestCredential` 获取可撤销的请求头；令牌不进入账号界面状态。

## 配置

`authOrigin` 指定网关源，留空则读取 `BUDDY_AUTH_ORIGIN`。HTTPS 可用于任何地址，HTTP 仅接受本机回环与内网 IP。`requestTimeoutMs` 限制网关请求耗时，默认 10000 毫秒。

## 桌面直连 SSO

`startDesktopSso` 将 main 本机授权链接中的 state 登记到 `/api/auth/sso/desktop-direct/start`，输入仅含 `authorizeUrl` 和 `expiresAt`。`completeDesktopSso` 将不透明尝试凭据、原 state 及 `BuddyDesktopSsoIdentity`（`uid`、`loginname`、`displayName`）发往对应直连接口。Host 不接收公司令牌、授权码或客户端密钥。网关也须独立显式允许此内测模式，暂信客户端提交的身份，不代表已完成公司签名验真。

普通尝试与直连尝试不可互用完成接口。两者复用取消、过期、生命周期代次和串行会话存储；已取消或被替换的响应不能覆盖更新的密码或 SSO 会话，其已签发会话会通过原取消接口撤销。重启恢复会话保留网关源与用户 ID。

Electron 私有文件配置和诊断日志见[桌面端参考](../../../apps/desktop/README.zh.md#application-overview)。

## 模型体验

无。认证不会新增模型消息、会话事件或工具输出。

#### KV 缓存影响

不改变模型提示前缀。

## 已知限制与后续工作

直连身份提交仅用于显式启用的内测。正式分发须接入公司可验真的身份凭据。HQ 员工关联独立于本账号生命周期。
