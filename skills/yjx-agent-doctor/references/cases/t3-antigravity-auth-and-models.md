# T3 Code 下 Antigravity CLI 1.5.16+ 隔离凭证失效、额度不可见与 Orchestrator 推理强度边界

来源及最近验证时间：2026-12-04 对 T3 Code（Desktop `0.1.14-nightly`）+ 托管 `antigravity-acp` `1.5.23`（`oauth-personal` 多实例）的源码级、ACP 协议实测与上游 Issue/Release 核查。已移除账号邮箱、本机目录哈希、线程 ID 及私有路径。

## 个人账号额度不可见与多实例静默串号

### 现象与环境

在 macOS 上将 Antigravity 托管运行时升级到 `1.5.16+`（实测 `1.5.23`）后，使用个人 Google 账号（`oauth-personal`）接入 T3 Code：

- 对话本身仍可进行，但 Usage → Limits 面板持续提示 `Sign in with Google to see Antigravity limits.`。
- 若同一台机器配置了多个 Antigravity provider 实例（对应不同 Google 账号），实际对话会静默串号，全部消耗同一个账号的额度；在任一实例点退出登录还可能影响另一实例的登录态。

### 根因定位

1. **上游存储切换条件与环境变量改名（`1.5.16+`）**：
   - `antigravity-cli` `1.5.16` 调整了 macOS 下 SSH 场景的鉴权回退逻辑：只要登录钥匙串未锁定，不再因检测到 `SSH_CONNECTION` 自动切换文件存储，而是优先复用全局系统钥匙串条目（`gemini` / `antigravity`）。
   - 同时，二进制不再读取 `AGY_ACP_FORCE_FILE_STORAGE`，强制文件存储的新环境变量名为 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`。
   - 上游系统钥匙串条目本身未按 `--gemini-dir` 隔离，多实例共用同一条目（上游追踪：`google-antigravity/antigravity-cli#1833`、`#1959`）。
2. **T3 Code 环境变量与额度探针行为**：
   - 核查 T3 Code 服务端 `antigravityEnvironment` 与 `antigravityUsageEnvironment`：两端仅注入 `AGY_ACP_FORCE_FILE_STORAGE: "1"` 与 `SSH_CONNECTION`，尚未注入 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`（下游追踪：`pingdotgg/t3code#41973`、PR `#41982`）。
   - `makeAntigravityUsageProbe`（随 `#47750` 改用 `agy usage --json` + 私有 `usage-home`）仅检查 `<profile>/antigravity-acp/antigravity-oauth-token` 是否存在；因文件从未写出，探针直接返回未登录提示。

### 排查核对步骤

1. 检查各 Antigravity provider 实例目录下是否存在 `<profile>/antigravity-acp/antigravity-oauth-token`。
2. 检查对应实例最新 `acp-server-*.log`：
   - 正常隔离应包含 `Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set`；
   - 若缺失该行且不同实例的 `applyAuthResult` / `OAuth: authenticated successfully as ...` 打印为同一账号，即可确认已退回共享系统钥匙串并串号。

### 处置方案与生效条件

- **路径 A（已启用 `yjx-t3-antigravity-proxy` 代理）**：通过已安装的 `yjx-t3-antigravity-proxy` 技能入口升级并同步代理运行副本（在该技能目录执行 `node scripts/agy-proxy.mjs --setup`），由代理在检测到上游启用 `AGY_ACP_FORCE_FILE_STORAGE` 且未显式设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` 时自动补传 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`（覆盖 ACP 会话、`acp --login` 与 `usage --json`），并对 `acp --login` / `--help` / `--version` 走纯透传。如需回滚，在该技能目录执行 `node scripts/agy-proxy.mjs --restore` 还原原始 `binaryPath`。
- **路径 B（未启用代理）**：在 T3 Code 对应 `oauth-personal` provider 实例的自定义环境变量中显式添加 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`（前提：当前 T3 Code 的 `removedEnvironmentKeys` 尚未剥离该变量，且未被只修一半的更新覆盖 `antigravityUsageEnvironment`）。如需回滚，从该实例自定义环境变量中移除该键后重登即可。
- **必须重登落盘**：上述任一路径生效后，须在 T3 Code 中对受影响的每个 `oauth-personal` 实例分别执行 **退出登录 → 用各自 Google 账号重新登录**，直到各自 profile 下生成独立的 `antigravity-oauth-token` 且刷新出各自额度窗口。
- **排查排除**：`AGY_ACCOUNT` 仅作用于沙箱 CLI/插件账号，不被 `agy acp` OAuth 读取，无法用于 T3 Code 多实例账号隔离或切换。

### 边界与重验信号

- **已验证（2026-12-04，macOS arm64 + `antigravity 1.5.23`）**：代理桥接 + 双实例重登后，两个实例日志均确认走文件存储、认证为各自独立账号，且缓存中均恢复 4 项额度窗口。
- **不适用 / 未验证范围**：`oauth-business`（Gemini Enterprise）若依赖系统钥匙串登录，不应强制切到文件存储（可在实例环境变量显式设 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=0` 放行）；Windows 与 Linux 的系统钥匙串回退行为未在本次实机验证。
- **重验信号**：当 `pingdotgg/t3code#41973` / `#41982` 合并并同时覆盖 `antigravityEnvironment` 与 `antigravityUsageEnvironment`，或 `google-antigravity/antigravity-cli#1833` 实现按 `--gemini-dir` 隔离系统钥匙串后，重新核对原生行为是否已不再需要环境变量桥接。

---

## Orchestrator 模型无推理强度选项与跨实例显示不一致

### 现象与环境

在 T3 Code 的 Antigravity 模型选择器中，`Orchestrator (Neon)`（`gemini-pro-orchestrator-neon`）、`Orchestrator (Carbon)`（`gemini-pro-orchestrator`）、`Orchestrator (Argon)`（`gemini-pro-orchestrator-argon`）不显示可选推理强度（`Thinking Level` / `thought_level`）；而升级前已登录的旧实例可能仍对基础 ID 显示 4 个未勾选的选项（且其变体后缀显示为空）。

### 根因定位

1. **旧版误暴露修复 + T3 Code 缓存粘性**：
   - `agy 1.5.13–1.5.15` 曾对 Orchestrator 预设残留无有效 `currentValue` 的 `thought_level`，用户手动选 `xhigh` 会触发后端 `400 Thinking level is unsupported`（上游 `google-antigravity/antigravity-cli#1609`、下游 `pingdotgg/t3code#41688`）。
   - `1.5.17+` 修复后，原生 `agy acp` 对这 3 个预设不再返回 `thought_level`；实测对 `antigravity 1.5.23` 强行发送 `session/set_config_option(thought_level="high")` 会返回 JSON-RPC `-32602`（`Thinking level "high" is not offered for model "Orchestrator (Neon)"`）。
   - T3 Code 服务端 `mergeProviderModels` 在新探测结果 `optionDescriptors` 为空（`[]`）而旧缓存非空时会沿用旧缓存，造成旧实例残留假选项、新实例为空的不一致；退出并重新登录该实例后会清空残留。
2. **ACP 协议层能力缺口与默认执行强度**：
   - Antigravity 桌面端与交互式 `agy` CLI（`1.5.14–1.5.17+`）的 `/model` 已支持为 Orchestrator 独立配置 `Planner` 与 `Executor` 的模型及推理强度（`Effort`），但 `agy acp` 尚未暴露这套配置项，也忽略配置文件中的 `orchestrator` 块（上游追踪：`google-antigravity/antigravity-cli#1751`、`#1779`、`#1790`；T3 Code `#46419`）。
   - 按 `antigravity-cli` `1.5.15` Release 默认规则，ACP 下 Orchestrator 预设默认按 **`High`** 档位运行，无法通过 ACP 调高到 `Extra`（`xhigh`）或降到 `Low` / `Medium`；在本次对 `Orchestrator (Neon)`（内部模型枚举 `MODEL_PLACEHOLDER_M537`）的本机真实会话 `executor_metadata` 核查及上游 `#1790` 记录中，Executor 落到 `Gemini 4 Hydrogen (High)`。

### 处置建议、边界与重验信号

- **处置建议**：不要在 T3 Code 或代理层人为补造 Orchestrator 的 `thought_level` 选项（上游会直接 `-32602` 拒绝）；旧实例若残留未勾选的假选项，退出重登即可对齐。需要显式指定 `Extra`（`xhigh`）或 `Low` / `Medium` 时，改选对应单模型（如 `Gemini 4 Neon`）或使用原生交互式 `agy` CLI 的 `/model`。
- **边界**：`Orchestrator (Neon)`（`MODEL_PLACEHOLDER_M537`）等复合预设由 Google 服务端封装路由，本地会话库可核实默认 `High` 与本次观察到的 Executor 落点，但服务端内部对单步 Planner 思考深度的动态微调在本地日志不可见，保持未验证边界。
- **重验信号**：当 `google-antigravity/antigravity-cli#1751` 或 `#1790` 关闭，或新版 Release 宣布 `agy acp` 暴露 Orchestrator Planner/Executor `configOptions` 时，再重新探测协议选项。
