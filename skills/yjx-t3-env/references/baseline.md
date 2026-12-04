# T3 Code 本机环境脱敏基线（v1）

统一数据目录 `<t3Home>` 解析：环境变量 `T3CODE_HOME` 非空时取其值，否则取 `~/.t3`。

## A. 持久化环境变量（GUI 宿主可读）

| 变量名 | 推荐值 | 适用前提与代价 | 已验证平台与日期 | 重验信号 |
| --- | --- | --- | --- | --- |
| `TUNNEL_TRANSPORT_PROTOCOL` | `http2` | 在代理 TUN / Fake-IP 下强制 `cloudflared` 使用 HTTP/2，避免 QUIC 频繁断连；若网络直连且需 QUIC 可不设 | macOS arm64、Windows（2026-12-04，T3 Code `0.1.14-nightly` + `cloudflared 2026.10.4`） | T3 Code UI 原生提供 T3 Connect 协议选项或降低 QUIC 自动降级阈值时 |
| `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP` | `64000` | 控制 T3 Code 上下文交接时的 token 上限；改小更省上下文但摘要更早截断，改大保留更多原文但增加首轮负载 | macOS arm64（2026-12-04） | T3 Code 调整该环境变量名或默认交接上限时 |

### 跨平台勘测、持久化与停用契约

- **macOS（LaunchAgent 注入 GUI `Aqua` 会话，不修改 `.app` 签名）**：
  - 固定 plist 路径：
    - `~/Library/LaunchAgents/com.yjx.t3-tunnel-transport-http2.plist`（label：`com.yjx.t3-tunnel-transport-http2`）
    - `~/Library/LaunchAgents/com.yjx.t3-context-handoff-token-cap.plist`（label：`com.yjx.t3-context-handoff-token-cap`）
  - plist 字段：`Label`、`LimitLoadToSessionType: "Aqua"`、`RunAtLoad: true`、`ProgramArguments: ["/bin/launchctl", "setenv", "<KEY>", "<VAL>"]`。
  - **勘测**：同时检查 `launchctl getenv <KEY>` 与扫描 `~/Library/LaunchAgents/*.plist` 中引用 `<KEY>` 的条目，防止其他旧 label 并存产生双写竞争。
  - **写入/更新**：`plutil -lint <plist>` 校验后，若同 label 已加载先执行 `launchctl bootout "gui/$(id -u)/<label>"` 再 `launchctl bootstrap "gui/$(id -u)" <plist>`；最后用 `launchctl getenv <KEY>` 回读验证。
  - **停用**：`launchctl bootout "gui/$(id -u)/<label>"`、删除对应 plist，并补执行 `launchctl unsetenv <KEY>` 清除当前 GUI 会话残留。
- **Windows（当前用户环境变量）**：
  - **勘测与回读**：必须使用 `[Environment]::GetEnvironmentVariable("<KEY>", "User")`，不能用当前旧终端进程里的 `$env:<KEY>` 替代；同时检查 `Machine` 与 `Process` 作用域是否存在同名覆盖。
  - **写入/停用**：写入执行 `[Environment]::SetEnvironmentVariable("<KEY>", "<VAL>", "User")`，停用将值设为 `$null`。
- **重启后复核信号**：完全退出并手动重开 T3 Code 后，`TUNNEL_TRANSPORT_PROTOCOL=http2` 可核对 `<t3Home>/userdata/logs/relay-client.ndjson` 最新 `Registered tunnel connection` 行包含 `protocol=http2`。

## B. Antigravity 上下文封顶代理（委派 `yjx-t3-antigravity-proxy`）

- 通过宿主技能发现调用已安装的 `yjx-t3-antigravity-proxy` 执行 `--status`（非默认 `<t3Home>` 时透传 `--t3-home <目录>`），核对 `installed`、`settingsPointingToProxy`、`nodeCheck.ok` 与版本一致状态。
- 未安装或运行时需同步更新时，按用户确认执行 `--setup --dry-run` 预览后再 `--setup` 落盘；默认窗口封顶、变体档位与压缩触发比例以该 Skill 自身的 `DEFAULT_CONFIG` 为唯一真源。
- 生效边界：新开或重连 Antigravity ACP 会话后生效；已验证平台为 macOS arm64 与 Windows（2026-12-04）。

## C. Provider 接入模板（可选）

### SuperGrok Local ACP（保留独立 SuperGrok 订阅）

- **适用前提与代价**：在 T3 Code Nightly（`#46363`+）中内置 `Grok Build` 仅认 Cursor 体系，若需保留未 `unify` 的独立 SuperGrok 订阅，可挂载本机 `grok` CLI 作为通用 Local ACP（upstream 对 Local ACP 为 best-effort 支持）。
- **目标配置**（`<t3Home>/userdata/settings.json` 中 `providerInstances.supergrok`）：
  ```json
  {
    "driver": "acpRegistry",
    "displayName": "SuperGrok",
    "enabled": true,
    "config": {
      "source": "local",
      "commandPath": "<本机解析的 grok 常驻绝对路径>",
      "commandArgs": ["agent", "stdio"]
    }
  }
  ```
- **勘测三要素**：
  1. 本机常驻绝对可执行路径存在（macOS 常见 `~/.local/bin/grok` 展开后的真实绝对路径）；与基线比对时，核对已配 `commandPath` 是否为本机真实存在且可执行的绝对路径，而不是字面对比占位符。
  2. 执行 `grok agent stdio --help` 成功返回。
  3. 检查 `~/.grok/auth.json` 是否存在；若缺失（或此前报 `401` / `RefreshTokenRejected`），将本项归入“需人工操作”，提示用户自行执行 `grok login`。
- **验证边界与重验信号**：macOS arm64 已实机验证（2026-12-04，T3 Code `0.1.14-nightly` + `grok 1.0.71`/`1.0.103`）；Windows `grok.exe` 来自上游说明，尚未在实机端到端验证。若后续内置 `Grok Build` 支持独立 SuperGrok 或 `grok` 变更 `agent stdio` 入口，需重新评估本项。

## D. T3 Code 通用行为偏好（`<t3Home>/userdata/settings.json` 白名单键）

合并写入时仅触碰以下白名单键，保留所有其他键与嵌套子键（如 `storageCleanup` 中的非基线键）：

| 键路径 | 推荐值 | 作用摘要 |
| --- | --- | --- |
| `idleCompaction` | `"off"` | 关闭空闲自动压缩，避免后台静默改写长会话上下文 |
| `defaultAutoPull` | `true` | 新建/切换任务工作区时默认自动拉取远端更新 |
| `removeAgentCreditsOnMerge` | `true` | 合并分支时移除自动附加的 Agent 署名信息 |
| `linkedEnvironmentsEnabled` | `true` | 启用多机 Linked Environments 跨机连接能力 |
| `sidebarAutoSettleOnMerge` | `false` | 合并后不在侧边栏自动归档/收尾线程，保留手动核对窗口 |
| `storageCleanup.worktreeOnDelete` | `true` | 删除线程时一并清理关联临时 worktree |
| `storageCleanup.logsAfterDays` | `8` | 保留最近 8 天运行日志后自动清理 |

## E. 已知避坑预检（委派 `yjx-agent-doctor`）

- 通过宿主技能发现读取已安装 `yjx-agent-doctor` 的 `references/cases/index.md`，仅按当前 OS 与当前 `<t3Home>/userdata/settings.json` 中实际启用的 provider 匹配 T3 Code 案例（如 Antigravity MCP / 子代理 60s 超时 / `1.5.16+` 多实例隔离存储、Windows Chrome MCP、SuperGrok Local ACP、T3 Connect HTTP/2），只展开命中项，不逐篇读取无关案例。
- 命中结果按“已确认问题”“待验证风险”“当前不适用”汇报，不直接套用历史修复。

## 明确排除项（绝不写入公开基线）

- `favorites`、`defaultModelSelection`、`textGenerationModelSelection`、`providerModelPreferences`
- 自定义第三方或多实例 `providerInstances`（如个人多账号实例名、私有端点与别名）
- 登录态、OAuth 令牌、API Key、本机绝对用户名路径、代理节点名称与隧道域名后缀
