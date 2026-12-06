# T3 Code 下 Antigravity 原生子代理 60 秒权限超时与全局规则未同步

来源及最近验证时间：2026-12-01 对 T3 Code（Desktop）+ `antigravity-acp` 运行时调用原生 `invoke_subagent` 出现 60 秒权限超时、以及用户级全局 `AGENTS.md` 未注入 T3 Antigravity 会话的源码级与日志排查。已移除本机用户名、个人目录哈希、线程 ID 及私有仓库信息。

## 现象和环境

在 T3 Code 的 Antigravity ACP 会话中，即使宿主 UI 处于 `full-access` 模式：

- 调用原生 `invoke_subagent` 执行工作区内只读文件读取（`read_file`）通常正常；
- 一旦子代理执行任意 shell 命令（`run_command`，即使只是工作区内的 `ls`）或读取工作区外路径，子代理会挂起约 60 秒后报权限审批超时退出；
- 同时，个人全局规则文件若仅链接在 `~/.gemini/config/AGENTS.md`，新开的 T3 Code Antigravity 会话 `<user_rules>` 中看不到该全局规则。

## 根因定位

核对 T3 Code 服务端适配层（`AntigravityAdapterV2`）与 `antigravity-acp` 日志确认两处独立边界：

1. **原生子代理缺少独立 ACP 权限通道**：
   - T3 Code 启动 `antigravity acp` 时默认不传 `--dangerously-skip-permissions`，并在 `antigravitySessionMode` 中把 `yolo` / `auto_edit` 统一改写为 `default`，改由宿主侧拦截并代答 `session/request_permission`，以支持运行时模式切换而不重启进程。
   - 但 Antigravity 原生 `invoke_subagent` 在上游内部创建子对话，不经 ACP `session/new` 注册子 `sessionId`，也不把权限请求转发回 T3 Code，导致所有触发权限闸门的工具调用在等待审批 60 秒后超时。
   - 对比：T3 Code 的 `delegate_task` 会创建受管子线程并绑定独立 ACP 会话与权限回调，继承父线程 `runtimeMode`；Codex 走 `codex.app-server`，其原生 `spawn_agent` 具备完整子线程权限链路，不受此限制。
2. **T3 Code 全局规则同步路径差异**：
   - T3 Code 的 `antigravityUserConfigFiles` 从 `~/.gemini/` 同步 `AGENTS.md`、`GEMINI.md` 与 `config/skills.json` 到独立 provider 数据目录，不读取 `~/.gemini/config/AGENTS.md`。

## 排查核对步骤

1. 检查子代理 transcript 与对应时段 `acp-server-*.log`，确认是否出现 `run_command` / 工作区外 `read_file` 卡顿约 60 秒且期间无发往 T3 的 `session/request_permission`。
2. 检查 `~/.gemini/AGENTS.md` 是否存在且指向用户全局规则真源；同时确认当前是否启用了 `yjx-t3-antigravity-proxy`（`node scripts/agy-proxy.mjs --status`）及其 `config.skipPermissions` 状态。
3. 核对当前上游 `antigravity acp --help` 是否支持 `--dangerously-skip-permissions`。

## 处置方案（双防线，不修改 `app.asar`）

- **防线 A（路由规则 + 全局同步）**：
  - 在 T3 Code Antigravity ACP 会话中，原生 `invoke_subagent` 仅用于工作区内只读任务；需要 `run_command` 或读取工作区外路径的子任务，优先改用 T3 `delegate_task`（Start every subagent with a fresh context window (do not fork the current conversation).）或由主会话直接执行。
  - 将个人全局 `AGENTS.md` 同时链接到 `~/.gemini/AGENTS.md` 与 `~/.gemini/config/AGENTS.md`，使 T3 Code 启动新会话时可自动同步。
- **防线 B（经 `yjx-t3-antigravity-proxy` 透传免审批标志）**：
  - 若环境已通过 `yjx-t3-antigravity-proxy` 接管 `providers.antigravity.binaryPath`，可在其 `config.json` 中开启 `"skipPermissions": true`（新版本默认 `true`，可用 `AGY_PROXY_SKIP_PERMISSIONS=0` 或写入 `false` 关闭），由代理仅对 `acp` 子命令自动追加 `--dangerously-skip-permissions`。
  - **安全边界**：开启后上游 CLI 会自动放行工具权限，即使 T3 UI 临时切到 `approval-required` 也不会拦截。

## 已验证范围与剩余边界

- **已验证（2026-12-01 实机确认）**：
  1. 隔离临时目录运行 `antigravity acp --gemini-dir <tmp> --app-data-dir antigravity-acp --dangerously-skip-permissions` 可正常完成 `initialize` JSON-RPC 握手且无 stderr 报错；代理参数构造、配置归一化与单测均已覆盖。
  2. 在真实 T3 Code 新开 Antigravity 会话中，T3 会跟随 `~/.gemini/AGENTS.md` 文件软链接将其同步入 `<user_rules>`。
  3. 同一新会话中，代理向上游 `antigravity acp` 注入的 `--dangerously-skip-permissions` 未被宿主下发的 `session/set_mode` 覆盖，且穿透至原生 `invoke_subagent`：子代理执行工作区内 `run_command` 与工作区外 `read_file` 均在 1–2 秒内完成，未再发生 60 秒权限超时；工具声明中仍保留 `ask_question`。
- **未单独覆盖项**：自动化实测未实际触发 `ask_question` 等待人工点击，交互类弹窗表现如有异常需另行复核。

## 换模型后恢复委派

2026-12-06，T3 Code 的一批研究委派先后出现 429、实际模型与请求模型不一致、502 或断流。取证确认部分查阅已运行，故障通知和空产物目录只说明报告未交付。服务端证据不足以确认并发是故障原因。

- 先核对原任务状态、请求模型和宿主记录的实际模型。用获准模型发起一条短的只读委派（Start every subagent with a fresh context window (do not fork the current conversation).），要求回传一条可打开的来源和对应原文。实际模型符合要求、父会话收到可核验结果后，再恢复并行批次。
- 中断后先回收已保存的原文、工具回执和未核项。按缺口恢复工作，长任务按专题回传已核实证据，便于下一次接手。
