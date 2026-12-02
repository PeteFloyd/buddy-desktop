# Windows 安装成品验收

从既有成功打包的 Run 下载安装包并核对 SHA-256，在原生 Windows runner 上安装和启动 Electron。通过实际欢迎窗、文件夹选择器和对话工具执行登录、制度回读和个人资料检索，最后覆盖安装并卸载。结果与截图上传为验收 artifact。

工作流为 `buddy-windows-validation.yml`。输入 `run_id`、`expected_sha256` 和 `gateway_bundle`。网关源码输入为当前 `buddy-auth-server/src` 除 CLI 外的运行文件，用 ustar+gzip+base64 编码，长度上限 32000 字符。源代码及临时账号留在 runner 私有目录。外部 IdP、HQ 和模型采用受控 HTTP 服务，真实网关与安装包业务代码原样执行。真实企业认证和 HQ 授权另行验收。

工作流日志只输出场景编号和运行状态，便于观察首次下载等长步骤；账号、工具回包及原始子进程输出不进入进度日志。

`sso-browser-cancel-retry` 保留浏览器取消、重试成功及重启会话有效的原判据，同时读取安装进程实际生成的 `%APPDATA%\山桥AI平台\logs\sso.log`（以及最多一个 `sso.log.1`）。验收沿用 EXE 的 APPDATA 和默认日志路径，排除测试前已有 trace，确认取消和重试用不同 trace，检查回调、网关完成、账号会话、工作区的阶段顺序及字段白名单。浏览器打开的完成记录可晚于回调；其发起必须先于回调。原始日志留在 runner 的用户目录，只上传不含 trace、凭据和人员信息的 `sso-log-summary.json`。当前 `token_exchange` / `userinfo` 必须明确标作 `server_delegated`，此结果不代表本机直连账号链路已完成。场景数量仍为原来的 22 项。

受控模型服务在验收 artifact 中记录消息角色、长度及前180字，用于区分自动标题和对话请求；场景仅输入本工作流生成的合成资料，记录继续经过网关脱敏。

个人资料首次使用先强制终止实际观察到的 Electron pnpm 准备子进程，核对失败提示与临时目录清理，再在同一桌面进程重试真实安装、检索和同步。此场景验证安装中断恢复，不等同于网络丢包试验。

先用 `node scripts/buddy-windows-validation/input.mjs --json <dispatch.json>` 校验派发输入。Linux 可运行 `node --test scripts/buddy-windows-validation/input.test.mjs scripts/buddy-windows-validation/sso-log.test.mjs` 和 `node --check`；日志检查器的用例包含旧成功记录、混用 trace、缺失或错序阶段、敏感字段、实际临时文件轮换、超限及缺失文件。实际 Windows 结果以对应 Actions Run 的 artifact 为准。相同安装包覆盖安装只证明同版本覆盖，跨版本升级仍需两个不同版本的产品。

`buddy-windows-lifecycle.yml` 另行安装真实一期 DSH 和上一版山桥，再用日期版升级，覆盖默认、相对和绝对数据目录及卸载保留。每次启动通过 `ready.mjs` 等待可见的登录或已登录工作区控件，空白 CDP 页面不算启动成功。
