# Windows 安装成品验收

从既有成功打包的 Run 下载安装包并核对 SHA-256，在原生 Windows runner 上安装和启动 Electron。通过实际欢迎窗、文件夹选择器和对话工具执行登录、制度回读和个人资料检索，最后覆盖安装并卸载。结果与截图上传为验收 artifact。

工作流为 `buddy-windows-validation.yml`。输入 `run_id`、`expected_sha256`、`gateway_bundle`、可选 `gateway_bundle_cont` 和显式 `sso_mode`。网关输入必须来自待验收版本完整、未经删减的 `buddy-auth-server/src`，用 ustar+gzip+base64 编码；超过单项限制时，按字符切为前后两段，每段不超过 32000、合计不超过 60000 字符。单段旧输入继续兼容。脚本从 dispatch event 文件取值，先拼成同一归档，再执行原有 canonical base64、gzip、ustar、路径、类型、大小和提取校验；不把源码放进 Windows 环境变量。`input.json` 保留完整压缩包 SHA-256 和文件数。源代码及临时账号留在 runner 私有目录。外部 IdP、HQ 和模型采用受控 HTTP 服务，真实网关与安装包业务代码原样执行。真实企业认证和 HQ 授权另行验收。

工作流日志只输出场景编号和运行状态，便于观察首次下载等长步骤；账号、工具回包及原始子进程输出不进入进度日志。

默认 `sso_mode=desktop_direct_demo`：先在私有伴随目录写入合成 `sso-client.env`，用与用户伴随包字节相同的 `install-sso-client.ps1` 导入真实 `%APPDATA%\山桥AI平台\sso-client.env`；核对文件内容和仅当前用户完全控制的受保护 ACL 后才启动产品。只有此私有配置持有合成 company secret 和 loopback 端点，不注入 Host 或 renderer 环境。网关显式启用 direct demo 和自动建号，不配置公司凭据或 HQ 账号关联；受控 fetch 探针记录并拒绝网关访问公司接口。浏览器取消后不得创建账号，重试须经真实本机 entry/token/userinfo 和 direct start/complete 自动新建独立账号，再验证重启会话有效。后续制度场景使用 QA 在建号后显式配置的合成 policy binding，不宣称 SSO 自带 HQ 权限。内测暂信客户端身份，不代表公司签名已验真。

`sso-browser-cancel-retry` 保留浏览器取消、重试成功及重启会话有效的原判据，同时读取安装进程实际生成的 `%APPDATA%\山桥AI平台\logs\sso.log`（以及最多一个 `sso.log.1`）。验收沿用 EXE 的 APPDATA 和默认日志路径，排除测试前已有 trace，确认取消和重试用不同 trace，检查回调、本机 token/userinfo、网关完成、账号会话、工作区的阶段顺序及字段白名单。浏览器打开的完成记录可晚于回调；其发起必须先于回调。原始日志留在 runner 的用户目录，只上传不含 trace、凭据和人员信息的 `sso-log-summary.json` 和请求计数。直连模式要求 token/userinfo 真正成功且网关 company fetch 为零；旧日志检查点 `.2` 必须显式选择 `sso_mode=server_delegated`，其 token/userinfo 必须标作 delegated，不能作为直连证据。场景数量仍为原来的 22 项。

配置导入前会在本次 runner 重定向的 ApplicationData 内预建纯合成旧配置，授予一个显式额外读取权限，确认它确实不满足仅当前用户访问的判据。随后执行实际伴随脚本，验证新配置与唯一备份都使用全新、受保护且仅当前 SID 完全控制的 ACL，并确认旧合成内容完整保留。此反例不操作真实用户配置，安全摘要写入 `sso-config-import.json`；只有真实 Windows 运行通过才算权限修复已验收。

受控模型服务在验收 artifact 中记录消息角色、长度及前180字，用于区分自动标题和对话请求；场景仅输入本工作流生成的合成资料，记录继续经过网关脱敏。

默认模型验收放在原 `native-workspace-and-ordinary-chat` 场景：全新配置和新 SSO 账号进入后，选择原生目录并新建空会话，读取实际可见 ModelSelect 标签，要求 `data-provider-id=buddy-account`、`data-model-id=DeepSeek-V4.1-Flash-1017`，直接在 composer 发消息。脚本不打开模型菜单、不选择模型，也不写入预选配置。受控目录公布同名 1017；上游必须收到实际 `body.model=DeepSeek-V4.1-Flash-1017`，缺失或错误模型返回拒绝，不能自动改用预期名称回包。只有带场景编号的普通助手内容和普通请求收据能通过，自动标题不消费对话计划。`default-model.json` 记录界面 provider/model 和实际普通请求 model；provider 来自界面，OpenAI 请求体只提供 model，不冒称网关收到了 provider。此场景仍使用受控模型服务，不代表真实国算请求。此前会手动选择 `buddy-validation-model` 的 22 项结果不能证明新装默认模型正确。

个人资料首次使用先强制终止实际观察到的 Electron pnpm 准备子进程，核对失败提示与临时目录清理，再在同一桌面进程重试真实安装、检索和同步。此场景验证安装中断恢复，不等同于网络丢包试验。

先用 `node scripts/buddy-windows-validation/input.mjs --json <dispatch.json>` 校验派发输入。Linux 可运行 `node --test scripts/buddy-windows-validation/input.test.mjs scripts/buddy-windows-validation/sso-log.test.mjs` 和 `node --check`；日志检查器的用例包含旧成功记录、混用 trace、缺失或错序阶段、敏感字段、实际临时文件轮换、超限及缺失文件。设置 `GATEWAY_ROOT=<真实网关源码目录>` 后运行 `node --test scripts/buddy-windows-validation/gateway.test.mjs`，还可验证真实本机传输模块与完整网关 SQLite 的取消、自动建号和复用，网关 company 请求必须为零；这项协议测试不算 Electron／Windows 实物结果。实际 Windows 结果以对应 Actions Run 的 artifact 为准。相同安装包覆盖安装只证明同版本覆盖，跨版本升级仍需两个不同版本的产品。

`buddy-windows-lifecycle.yml` 另行安装真实一期 DSH 和上一版山桥，再用日期版升级，覆盖默认、相对和绝对数据目录及卸载保留。每次启动通过 `ready.mjs` 等待可见的登录或已登录工作区控件，空白 CDP 页面不算启动成功。

新版单 EXE 使用独立 `buddy-windows-zero-config.yml`。输入同次公开打包的 `run_id`、公开 EXE `expected_sha256`、精确 `source_sha`、kit 的 `manifest_sha256`、完整网关两段归档，以及 `installation_mode=installer_internal`。Ubuntu 先下载同 run 的公开 EXE 和 `shanqiao-ai-platform-nsis-replay-kit`，调用原 `apps/desktop/scripts/nsis-replay.mjs`，只加入 `synthetic-sso.mjs` 中公开的 loopback 测试值；用同版本 NSIS 最终重编，检验实际编译包嵌入内容与公开 EXE 无私有载荷，记录 app payload、manifest、source、公开/合成成品摘要。传给 Windows 的 artifact 仅含合成内部 EXE 和安全来源 JSON。真实公司参数不进入 inputs、env、Actions 或 artifact。

Windows 的 internal 模式从无 `sso-client.env`、无产品 EXE 开始，实际点击原生欢迎页“立即安装”，在真实完成页先验证安装器产出的配置与仅当前 SID 的受保护 ACL，再保留默认“立即启动”勾选并点“完成”；由 UIAutomation 确认该次启动出现实际登录控件和截图。此探针不调用导入 helper、不写目标配置。之后旧 22 场景仍由真实 EXE/Playwright 执行，internal 分支只读比对安装器配置与 ACL；公司受控服务固定监听 127.0.0.1:18793，与嵌入值一致。该端口冲突会失败，不能偷偷改端口或重写安装后配置。保存实际 SSO/密码双方式截图，粗验双栏、标题及已删静态说明，另从安装后的 EXE 提取图标观察红色品牌；安装器浅/深截图供人工复核无帽标记。

原生扩展同时实际取消首次向导，确认不创建配置；业务场景后在有效旧配置加合成注释和显式额外读取权限，用同 EXE 覆盖安装确认字节、账号/索引数据保留且 ACL 收紧。持有配置独占句柄时静默安装须退出 2、不覆盖旧字节，释放后可以重试。此失败场景只证明静默失败，不宣称已验 GUI 错误完成页；覆盖仍明确为同版本，真实跨版本/手动打开由现独立 lifecycle 流程或负责人亲验。UIA 完成页控件无法观察时整个场景失败，不降级静默安装冒充立即启动。

安装配置与用户资料使用不同的生命周期判据：`sso-client.env` 属 Electron AppData 登录配置，覆盖升级必须逐字节保留；原卸载契约会删除本产品 AppData，所以卸载后明确要求它已删除。`SHANQIAO_HOME` 内账号、会话、知识库索引和原始资料继续保留原快照检查。首跑 46835786501 的 167 项覆盖保留全部通过、卸载仅该 env 缺失；旧统一快照错误地要求卸载也保留它，此处纠正分类并保留首跑结果，不减少真实用户资料校验。

定位安装器错误可派发同工作流 `validation_scope=diagnose`（默认仍 `full`）。诊断复制并验证原 kit，只在三个 helper 增加阶段标记，另记诊断 manifest；原 app payload/source/manifest 保持可追溯，诊断成品绝不作为完整验收。Windows 仅执行新装、有效旧配置正常覆盖、锁占失败、释放后的覆盖，阶段日志按固定枚举和带符号 32 位原因码白名单生成 JSON，raw 日志/路径/异常原文不上传；不重跑 Electron、IdP、模型或个人资料下载。修复后完整模式继续使用未经插桩的 kit 和原 22 场景。

本地可运行 `node --test scripts/buddy-windows-validation/input.test.mjs scripts/buddy-windows-validation/synthetic-sso.test.mjs scripts/buddy-windows-validation/sso-log.test.mjs`，缺配置、坏来源/成品与严格模型负例均应被拒绝。`prepare-synthetic.mjs --event <GitHub-event-json> --kit <real-kit> --public <one-public-exe-directory> --output <new-private-directory> --sevenZip <full-7z>` 可在 Linux 复现合成重放；事件 `inputs` 使用上述值。实际 Windows 和完整产品仅以对应新 Run 的 artifact 为准，#20 的小合成 app kit 只可作重编编排冒烟。
