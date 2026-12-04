# T3 Connect（cloudflared）在代理 TUN / Fake-IP 下间断断连与对端“隧道离线”

来源及最近验证时间：2026-12-04 对 T3 Code（Desktop `0.1.14-nightly`，托管 `cloudflared` `2026.10.4`）在 macOS arm64 与 Windows 两端同时运行代理 TUN（Fake-IP）环境下的源码核查、日志取证与跨机互连实测。已移除隧道 ID、域名后缀、代理节点名及本机私有路径。

## 现象与环境

- 远程访问另一台主机上的 T3 Code（T3 Connect）时频繁弹出黄色横幅 **“正在重新连接”**，几十秒后恢复，随后反复重现。
- 跨机连接时界面提示 **`<host>` 的隧道离线**（`t3_environment_links` 返回该环境 `status: "unreachable"`）。
- 查看主机侧 `<t3Home>/userdata/logs/relay-client.ndjson` 常见两类特征：
  - **QUIC（UDP）阶段**：注册地址为 `ip=198.18.x.x`、`protocol=quic`，反复出现 `timeout: no recent network activity`、`failed to dial to edge with quic`、`there are no free edge addresses left to resolve to`。
  - **已切 HTTP/2（TCP）后仍偶发重连**：注册日志变为 `protocol=http2`，但仍可能因经由不稳定代理节点 + Fake-IP 出现 `TLS handshake with edge error: EOF`、`Error shutting down control stream: client disconnected`、`connection with edge closed` 与 `there are no free edge addresses left to resolve to`。

## 根因定位

1. **默认 QUIC（UDP）在代理 TUN / Fake-IP 下脆弱，且自动降级阈值极高**：
   - 核查 T3 Code 服务端 relay 启动逻辑（`relayTracing` 模块）：托管 `cloudflared` 默认以 `auto`（优先 `quic`）启动并注入 `TUNNEL_POST_QUANTUM=true`；仅在 **5 分钟内累计出现 30 次 QUIC stall**（`QUIC_STALLS_BEFORE_HTTP2 = 30`、`QUIC_STALL_WINDOW_MS = 300000`）或启动连续失败 3 次后才会自动降级 `--protocol http2`（持久化有效期 24 小时）。
   - 间歇性断连每次只产生少量报错随后重连，达不到 30 次/5 分钟阈值，因此长期停留在易受 UDP NAT 超时/QoS 影响的 `quic` 上。
2. **Fake-IP 地址池与代理节点本身的二次瓶颈**：
   - 在代理软件（如 Clash / Mihomo）开启 TUN Fake-IP 时，`region1.v2.argotunnel.com:7844` 与 `region2.v2.argotunnel.com:7844` 若命中兜底代理规则，仅会被映射为少量 `198.18.x.x` 虚拟地址；一旦链路抖动或节点重置 7844 端口长连接，`cloudflared` 轮换边缘地址时很快报 `there are no free edge addresses left to resolve to`。
   - （未单独对照验证的推测：T3 Code 默认开启的 `TUNNEL_POST_QUANTUM=true` 在部分代理/中间链路下可能放大 `TLS handshake with edge error: EOF` 概率，仅作排查备选。）
3. **跨机报错归属边界**：
   - 前端提示 **`<host>` 的隧道离线** 对应 `tunnel_down` / `released` 状态，表示客户端已正常连上 Cloudflare 边缘，但目标主机 `<host>` 侧没有活跃的 `cloudflared` 连接，应优先检查目标主机而非本机。

## 排查核对步骤

1. **先区分故障端**：在发起端检查本机 relay 状态与 `t3_environment_links`；若对端为 `unreachable` 且前端报 `隧道离线`，直接去目标主机查日志。
2. **检查目标主机 `<t3Home>/userdata/logs/relay-client.ndjson`**：
   - 核对最新 `Registered tunnel connection` 的 `protocol=`（`quic` 还是 `http2`）与 `ip=`（是否落入 `198.18.0.0/15` Fake-IP 网段）。
   - 核对最近警告是否为 QUIC 超时（`no recent network activity`）还是 HTTP/2 侧断流（`TLS handshake with edge error: EOF` / `connection with edge closed`）。
3. **检查代理路由（若主机运行 Clash/Mihomo 等 TUN 代理）**：确认 `*.argotunnel.com:7844` 当前命中的分流规则与出口节点，核对是否存在节点测速超时或自动切换。

## 处置方案、回滚与生效条件

### 方案 A（首选，零全局代理侵入）：持久化设置 `TUNNEL_TRANSPORT_PROTOCOL=http2`

T3 Code 服务端启动 `cloudflared` 时会透传环境变量，且检测到用户显式设置 `TUNNEL_TRANSPORT_PROTOCOL` 后不再走 24 小时自动回退状态；`cloudflared` 原生读取该变量并强制使用基于 TCP 的 HTTP/2。

- **macOS（持久化到 GUI `Aqua` 会话，不改动 `.app` 签名）**：
  1. 新增 `~/Library/LaunchAgents/com.<scope>.t3-tunnel-transport-http2.plist`（`RunAtLoad: true`、`LimitLoadToSessionType: Aqua`），`ProgramArguments` 为 `["/bin/launchctl", "setenv", "TUNNEL_TRANSPORT_PROTOCOL", "http2"]`。
  2. 执行 `plutil -lint` 校验后，通过 `launchctl bootstrap "gui/$(id -u)" <plist>` 加载，并用 `launchctl getenv TUNNEL_TRANSPORT_PROTOCOL` 确认输出 `http2`。
  3. **完全退出并重新打开 T3 Code**（切勿在通过该宿主远程执行会话时直接强杀宿主进程，以免中断当前连接）。
  - **回滚**：`launchctl bootout "gui/$(id -u)/<label>"`、删除该 plist、`launchctl unsetenv TUNNEL_TRANSPORT_PROTOCOL`，随后重启 T3 Code。
- **Windows（持久化到当前用户环境变量）**：
  1. 在 PowerShell 执行：
     `[Environment]::SetEnvironmentVariable("TUNNEL_TRANSPORT_PROTOCOL", "http2", "User")`
  2. **完全退出 T3 Code**（确认系统托盘与任务管理器无残留 `T3 Code` / `cloudflared.exe`）后从桌面/开始菜单重新启动（命令行启动需新开终端）。
  - **回滚**：执行 `[Environment]::SetEnvironmentVariable("TUNNEL_TRANSPORT_PROTOCOL", $null, "User")` 并完全重启 T3 Code。
- **生效验收**：重启后检查 `relay-client.ndjson` 最新 `Registered tunnel connection` 行末尾出现 `protocol=http2`。

### 方案 B（进阶，用于 `http2` 仍频繁被节点重置或撞 Fake-IP 地址池耗尽时）

- 在代理软件中将 `*.argotunnel.com` 加入 `fake-ip-filter`（使其拿到 Cloudflare 真实多组边缘 IP），并按本地网络质量将 `DOMAIN-SUFFIX,argotunnel.com` 设为 `DIRECT` 或单独绑定到高稳定节点。
- 若改直连或换节点后仍反复报 `TLS handshake with edge error: EOF`，再对照测试显式设置 `TUNNEL_POST_QUANTUM=false`。

## 边界与重验信号

- **已验证（2026-12-04，macOS arm64 + Windows，T3 Code `0.1.14-nightly` + `cloudflared 2026.10.4`）**：
  - macOS LaunchAgent 与 Windows User 环境变量两种方式均已实机生效，`relay-client.ndjson` 实测由 `protocol=quic` 转为 `protocol=http2`，跨机状态由 `unreachable` 恢复为 `reachable`。
  - 实测切到 `http2` 后，仍处于 Fake-IP + 代理节点链路下时偶尔仍会出现单条连接断开，但单条可在约 6 秒内独立补回，两条未再像 QUIC 时期那样同时超时失联 30 秒。
- **未验证范围**：Linux 桌面会话的环境变量持久化方式、`fake-ip-filter` + `DIRECT` 改造后的长时稳定性，以及 `TUNNEL_POST_QUANTUM=false` 的单独对照效果尚未在本次实测。
- **重验信号**：若 T3 Code 后续在设置 UI 中直接提供 T3 Connect 传输协议选项，或调低 `QUIC_STALLS_BEFORE_HTTP2` 阈值，应优先核对官方内置设置是否已替代手动环境变量。
