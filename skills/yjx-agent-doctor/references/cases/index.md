# 案例索引

预检按当前 Agent、服务路径和配置线索筛选；故障诊断按实际症状筛选。只读取匹配的案例，不把索引当作通用修复清单。线索命中后，仍需用当前环境证据判断是否适用。

| Agent | 故障症状或预检线索 | 读取位置 |
| --- | --- | --- |
| Agent 使用 Skills CLI（本案为 macOS / T3 Code） | 并行 `npx skills find` 在同一 `_npx` 缓存路径报 `ENOENT` / `ENOTEMPTY`；需要隔离准备 CLI 后再查询 | [Skills CLI 并行启动失败的恢复案例](skills-cli-npx.md) |
| T3 Code / Codex | 恢复旧会话或跨实例切换后仍走旧 provider、请求端点与所选服务不符；需选择迁移或隔离交接，并核验全局资源继承及凭据同步责任 | [旧会话沿用历史 provider](../agents/codex.md#旧会话沿用历史-provider) |
| Codex | 模型目录有 multi_agent_version 或协作提示，但当前会话没有 spawn_agent/wait 等原生动作；需要区分模型、feature 和工具注入 | [Multi-agent编排动作未注入](codex-third-party.md#multi-agent编排动作未注入) |
| Codex | 切换模型后 Notion/MCP工具未出现在当前会话，或模型尝试调用未暴露的工具；需要区分工具集合与连接器授权 | [模型切换后的工具暴露](codex-third-party.md#模型切换后的工具暴露) |
| Codex | 自定义模型目录配置代码工具模式；出现原始代码与JSON参数格式不一致，或尚不清楚第三方接入是否支持该工具格式 | [代码工具载荷失配](codex-third-party.md#工具格式故障) |
| Codex | 第三方模型反复调用未声明的工具名、DSML 等调用标记漏进正文，或只有点名工具才能执行；需核对工具定义是否到达上游 | [工具定义未到达上游模型](codex-third-party.md#工具定义未到达上游模型) |
| Codex | 混合模型子代理通信使用v2；需要核实消息投递兼容性，或接收者明确报告初始/后续任务不可读 | [子代理通信失配](codex-third-party.md#子代理通信故障) |
| Codex | 对已关闭子代理调用 `resume_agent` 并继续发送消息（或恢复会话）后报错 `function tool name "..." is duplicated`；需规避先关再开并定点修复重复工具声明 | [恢复子代理与重复工具声明](codex-third-party.md#恢复子代理与重复工具声明) |
| T3 Code / Antigravity ACP | 配置了远程 MCP（如 `serverUrl`）但会话看不到工具，或改为 `url` 后启动报错 `Unauthorized` | [配置字段 `serverUrl` 被 ACP 静默忽略](t3-antigravity-mcp.md#配置字段-serverurl-被-acp-静默忽略) / [ACP 无头模式远程 HTTP MCP 鉴权失败](t3-antigravity-mcp.md#acp-无头模式远程-http-mcp-鉴权失败unauthorized) |
| T3 Code / Antigravity ACP | 在 macOS GUI 宿主配置 `stdio` MCP 或 `mcp-remote` OAuth 桥接、出现 `Antigravity text generation is unavailable`，或活动会话缺 MCP 需跨 Provider 委派代办 | [mcp-remote 常驻桥接与 GUI PATH 隔离](t3-antigravity-mcp.md#mcp-remote-常驻桥接与-gui-path-隔离) / [全局 mcp_config.json 禁用 Text Generation](t3-antigravity-mcp.md#全局-mcp_configjson-禁用-antigravity-text-generation) / [活动会话缺少 MCP 时的跨 Provider 委派边界](t3-antigravity-mcp.md#活动会话缺少-mcp-时的跨-provider-委派边界2026-11-29-实测) |
| T3 Code / Antigravity ACP | `full-access` 下调用原生 `invoke_subagent` 执行 shell 或读取工作区外文件 60 秒权限超时，或全局 `AGENTS.md` 未同步进 T3 Antigravity 会话 | [Antigravity 原生子代理 60 秒权限超时与全局规则未同步](t3-antigravity-subagent.md) |
| T3 Code / Antigravity ACP | Antigravity `1.5.16+` 下个人账号聊天可用但 Usage 报 `Sign in with Google to see Antigravity limits.`，或多实例静默串号共用系统钥匙串 | [个人账号额度不可见与多实例静默串号](t3-antigravity-auth-and-models.md#个人账号额度不可见与多实例静默串号) |
| T3 Code / Antigravity ACP | Antigravity `1.5.17+` 下 Orchestrator（Neon/Carbon/Argon）无可选推理强度，或不同实例对同一模型显示的推理强度选项不一致 | [Orchestrator 模型无推理强度选项与跨实例显示不一致](t3-antigravity-auth-and-models.md#orchestrator-模型无推理强度选项与跨实例显示不一致) |
| T3 Code / Codex (Windows) | `cua_repl` 报 `native pipe is unavailable` / `browser access host is unavailable`、`node_repl` 报 `os error 3`，或 `node_repl_desktop` 报 `requires create_client({ api: 'desktop' })` | [Windows T3 Code 下 cua_repl 与 node_repl 跨宿主边界](t3-windows-chrome-mcp.md#cua-repl-与-node-repl-跨宿主边界) |
| T3 Code / Chrome (Windows) | 内置预览浏览器登录 Google 被拒、改用 `chrome-devtools-mcp`（Chrome 144+）遇 `/json/version` 404、`--autoConnect` 授权弹窗取舍，或确认新开线程生效边界 | [chrome-devtools-mcp 接管本机 Chrome](t3-windows-chrome-mcp.md#chrome-devtools-mcp-接管本机-chrome) |
| T3 Code / Grok Build (Nightly) | 持有不想 `unify` 合并的独立 SuperGrok 订阅，但内置 `Grok Build` 只读 Cursor 额度或报需付费套餐；或挂载 Local ACP `grok agent stdio` 后发消息报 `Internal error` / `401` | [保留独立 SuperGrok 的 Local ACP 接入与过期凭据排查](t3-supergrok-local-acp.md) |
| T3 Code / T3 Connect (`cloudflared`) | 代理 TUN / Fake-IP 下远程频繁“正在重新连接”、对端报“`<host>` 的隧道离线”，或 `relay-client.ndjson` 见 `198.18.x.x` + QUIC 超时 / `no free edge addresses` | [T3 Connect 代理下切 HTTP/2 持久化与分流排查](t3-connect-tunnel-proxy.md) |

目前仅收录上述已核实案例。没有其他Agent、宿主或模型组合的已验证案例，不表示它们必然正常或异常；继续通用调查，并保留验证范围。
