# T3 Code Nightly 下独立 SuperGrok 订阅接入（Grok Build 替换为 Cursor SDK 后的 Local ACP 方案）

来源及最近验证时间：2026-12-04 对 T3 Code（Desktop `0.1.14-nightly`，含 PR `#46363`）+ 本机 `grok` CLI（入口 `1.0.71` / 运行时 `1.0.103`，macOS arm64）的源码核查、上游 Issue/PR 核对与端到端调用实测。已移除账号邮箱、本机用户名及私有路径。

## 现象与环境

在 T3 Code Nightly（`0.1.14-nightly` 及之后）中启用内置 **Grok Build** provider，试图使用原有的独立 **SuperGrok** 订阅（`auth.x.ai` / `grok.com`）：

- Provider 状态显示未登录（`Sign in with Grok Build or add CURSOR_API_KEY in provider settings.`）或登录后仅读取到未付费的 Cursor 免费账号额度，甚至报错 `Grok Build needs a paid plan to run in T3 Code.`。
- 网页端引导路径指向 `cursor.com/unify` / `accounts.x.ai/unify`，但用户希望保留原有独立 SuperGrok 套餐，不愿执行不可逆的统一订阅迁移。

## 根因定位

1. **内置 `Grok Build` 实际为原 `cursor` 驱动改名（`pingdotgg/t3code#46363`）**：
   - PR `#46363`（2026-12-01 合入）移除了专用的 Grok ACP 适配器，将 `provider-cursor` 的展示名改为 `Grok Build`（`settings.json` 中实例仍为 `driver: "cursor"`）。
   - 该内置入口通过 `@cursor/sdk` 走 `https://cursor.com/loginDeepControl` 与 `https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage`，仅认 Cursor/Grok Build 浏览器登录或 `CURSOR_API_KEY`，不读取本机 `grok` CLI 的 `~/.grok/auth.json`（`https://auth.x.ai`）。
2. **上游维护立场（`pingdotgg/t3code#47085`）**：
   - 维护者明确回复：内置 `Grok Build` 不计划回退或兼容未 `unify` 的独立 SuperGrok；跨账号 `Link` 属于永久绑定且不将 Cursor Free 转为 Cursor 付费套餐。
   - 官方给出的不合并套餐替代路径是通过 T3 Code 的 **Local ACP command**（`driver: "acpRegistry"`、`source: "local"`）直接挂载本机 `grok agent stdio`。
3. **常见二次故障：配置接入成功但发消息报 `Internal error` / `401 Unauthorized`**：
   - `grok agent stdio` 在 `initialize` 与 `session/new` 阶段可不拦截过期 OIDC 令牌，直到真正推理请求 `https://cli-chat-proxy.grok.com/v1/chat/completions` 才返回 `401`。
   - 若 `~/.grok/auth.json` 中长期未刷新的 OIDC refresh token 在 `https://auth.x.ai` 返回 `invalid_grant`（`RefreshTokenRejected`），`grok` CLI 会自动删除失效的 `auth.json` 并要求重新登录。

## 排查核对步骤

1. 核对 `<t3Home>/userdata/settings.json` 的 `providerInstances`：确认内置 `Grok Build` 是否为 `driver: "cursor"`，且避免误在 `cursor.com/unify` 或 `accounts.x.ai/unify` 执行不可逆套餐迁移。
2. 在终端验证本机 `grok` 可执行文件及子命令支持：
   - 执行 `grok agent stdio --help` 确认存在 `stdio` 子命令（`grok --help` 顶层仅列 `agent`，需查二级帮助）。
   - 检查 `~/.grok/auth.json` 是否存在；若 T3 Code 内调用该 Local ACP 实例报 `Internal error`，检查 `~/.grok/logs/unified.jsonl` 中是否出现 `RefreshTokenRejected` / `auth_kind=none` / `401 Unauthorized`。

## 处置方案、回滚与生效条件

1. **在 T3 Code 添加 Local ACP 实例（二选一，均不改动内置 `cursor` 实例）**：
   - **UI 入口**：打开 **Settings → Providers → Add provider → Show more → Local ACP command**，Executable 填 `grok` 的常驻绝对路径（macOS 如 `~/.local/bin/grok` 展开后的绝对路径；Windows 为 `grok.exe` 绝对路径），Arguments 分两行填入 `agent` 与 `stdio`，自定义名称保存。
   - **配置文件入口**：在 `<t3Home>/userdata/settings.json` 的 `providerInstances` 下新增独立实例（示例键名 `supergrok`，避免与 `cursor` 冲突）：
     ```json
     "supergrok": {
       "driver": "acpRegistry",
       "displayName": "SuperGrok",
       "enabled": true,
       "config": {
         "source": "local",
         "commandPath": "<grok 可执行文件绝对路径>",
         "commandArgs": ["agent", "stdio"]
       }
     }
     ```
2. **刷新或建立本机 SuperGrok 登录态**：
   - 若 `~/.grok/auth.json` 缺失或日志出现 `RefreshTokenRejected` / `401`，在终端执行 `grok login`，用原 `auth.x.ai` / `grok.com` SuperGrok 账号完成登录（不要走 `cursor.com/unify`）。
3. **生效与回滚**：
   - `settings.json` 修改会被运行中的 T3 Code 服务端热加载（`layerSettingsWatcher`），可通过模型选择器或只读测试消息确认可用；`grok login` 完成后新发起的推理会直接读取新 `auth.json`。
   - **回滚**：在 T3 Code Provider 设置中禁用/删除该实例，或从 `settings.json` 的 `providerInstances` 中移除新增键即可；不会影响原 `cursor` 实例或 `~/.grok/` 数据。

## 边界与重验信号

- **已验证（2026-12-04，macOS arm64 + T3 Code `0.1.14-nightly` + `grok` `1.0.71`/`1.0.103`）**：通过 `settings.json` 写入 `supergrok` Local ACP 实例后热加载生效，模型目录识别正常；在复现 `RefreshTokenRejected` 引发的 `401` 并执行 `grok login` 后，端到端只读测试回合成功返回预期输出。
- **未验证与支持边界**：
  - 官方在 `#47085` 明确 Local ACP 路径为通用 ACP 协议 **best-effort**，T3 Code 不会为该路径做 Grok 专属修复。
  - Windows 下 `grok.exe` 的 `agent stdio` 配置来自 `#47085` 维护者说明，尚未在本次实机验证。
- **重验信号**：若 xAI/Cursor 后续允许未 `unify` 的独立 SuperGrok 账号直接登录内置 `Grok Build`（`@cursor/sdk`），或 `grok` CLI 调整 `agent stdio` 入口协议，需重新验证内置入口是否已可直接替代 Local ACP 绕行。
