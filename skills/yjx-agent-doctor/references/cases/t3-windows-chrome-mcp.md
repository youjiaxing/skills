# Windows T3 Code 下操控本机 Chrome 与 Node REPL 跨宿主故障

来源及最近验证时间：2026-12-02 对 Windows 版 T3 Code（Nightly `0.1.14-nightly.20261130.5465`，Codex harness）共享 `%USERPROFILE%\.codex\config.toml` 后无法查看与操作本机 Google Chrome（`158.0.8127.88`）的排查与修复记录。已移除本机用户名、个人目录哈希、管道 UUID 与私人页面信息。

## 现象和环境

用户在 T3 Code 内置预览浏览器登录 Google 账号时提示不支持当前浏览器（疑似触发自动化浏览器风控），希望改由 Agent 直接查看并操作本机日常 Google Chrome。但调用已有工具链时全部失败：

- `cua_repl`（`unified-computer-use` 插件）：调用 `cua.getState()` 返回 `Computer Use native pipe is unavailable: failed to connect native pipe: 系统找不到指定的文件。 (os error 2)` 与 `Browsers: Error: The browser access host is unavailable`。
- `node_repl`：调用报 `failed to launch codex app-server: 系统找不到指定的路径。 (os error 3)`。
- `node_repl_desktop`：调用 `sky.list_windows()` 报 `The configured desktop API requires create_client({ api: 'desktop' })`。
- `chrome-devtools` MCP：原配置已存在但当前会话未加载。

## cua-repl 与 node-repl 跨宿主边界

逐项核对运行配置、扩展诊断脚本与 `@oai/sky`（`0.7.18` / `0.7.26`）源码确认，上述报错并非同一根因：

1. **`cua_repl` 依赖 Codex 桌面端注入链，T3 Code 下无法打通 Chrome 扩展**：官方扩展检查与注册表清单（`com.openai.codexextension`）均校验正常，但 `unified-computer-use` 插件 `.mcp.json` 通过 `env_vars` 依赖 Codex 桌面端在启动会话时注入 `BROWSER_USE_ACCESS_PIPE_PATH`、`BROWSER_USE_ACCESS_EXECUTOR_ID` 等环境变量，并硬编码了桌面端实例管道 `SKY_CUA_NATIVE_PIPE_DIRECTORY`（`\\.\pipe\codex-computer-use-<uuid>`）。T3 Code 会话未由 Codex 桌面端注入这些环境变量与原生管道，因此无法靠修改 `config.toml` 在 T3 Code 中使用 `cua_repl` 控制外部 Chrome。
2. **`node_repl` 的 `CODEX_CLI_PATH` 在桌面端升级后失效**：`config.toml` 中 `[mcp_servers.node_repl.env]` 与 `[mcp_servers.node_repl_desktop.env]` 的 `CODEX_CLI_PATH` 指向旧版本哈希目录 `%LOCALAPPDATA%\OpenAI\Codex\bin\<old-hash>\codex.exe`（已在升级后被清理，触发 `os error 3`）。在 Windows 上该字段受进程拉起方式限制：
   - 不能指向 `nvm` 全局无扩展名 `codex`（实为 `#!/bin/sh` 脚本），也不能指向 `.cmd`/`.bat` 包装脚本（`node_repl.exe` 报错 `batch file arguments are invalid`）；
   - 不能指向 `WindowsApps` 包目录下的 `codex.exe`（非 MSIX 上下文报错 `拒绝访问。 (os error 5)`）；
   - 须指向独立可执行的 `codex.exe`（例如 `%LOCALAPPDATA%\OpenAI\Codex\bin\<current-hash>\codex.exe` 或 `nvm` 包 `vendor\...\codex.exe`）。
3. **`node_repl_desktop` 报错属于按设计接口分离**：`[mcp_servers.node_repl_desktop.env]` 挂载 `OAI_SKY_CONFIG_PATH` 指向 `%USERPROFILE%\.codex\computer-use\desktop.json`（`{"target":"windows","api":"desktop"}`）。核对 `@oai/sky` 源码（`service.js`、`client.js`、`load_options.js`）确认，启用 `desktop` 模式后必须通过 `const { create_client } = await import("@oai/sky/client"); await create_client({ api: "desktop" })` 初始化全屏桌面会话，与 `node_repl` 默认 `await import("@oai/sky")` 的 `window2` 窗口控制接口不同；无需删除 `desktop.json`。

## chrome-devtools-mcp 接管本机 Chrome

改用 `chrome-devtools-mcp`（实测 `1.14.0`）对接本机 Chrome（Chrome 144+，`158.0.8127.88`）时，需区分启动方式、授权弹窗与风控边界：

- **常驻入口优于 `npx @latest`**：原 `config.toml` 中 `[mcp_servers.chrome-devtools]` 因 `enabled = false` 未加载，且使用 `cmd /c npx -y chrome-devtools-mcp@latest --autoConnect`。改用 `npm install -g chrome-devtools-mcp` 安装为全局常驻依赖，并在 `config.toml` 中将 `command` 指向绝对 `node.exe`、`args` 指向常驻包入口 `out/Default/gen/src/bin/chrome-devtools-mcp.js`，同时配置 `startup_timeout_sec = 60` 与 `enabled = true`，可消除宿主 `PATH`、临时 `_npx` 缓存和启动查询 `@latest` 的脆弱性。
- **Chrome 144+ `--autoConnect` 与弹窗机制**：在 Chrome 通过 `chrome://inspect/#remote-debugging` 开启本地远程调试后，`DevToolsActivePort` 仅暴露 WebSocket 端点，HTTP `/json/version` 与 `/json/list` 返回 `404`。`--autoConnect` 依赖默认 `stable` 渠道用户数据目录；每次新建 MCP 连接建立时，Chrome 都会弹出“要允许远程调试吗？”确认框（无“始终允许”选项，`ToolHandler.js` 获取浏览器阶段另设 60s 超时，首次确认较慢超时后重试工具调用即可；同一 MCP 连接存活期间不再重复弹窗）。
- **Google 登录风控与模式取舍**：依据 `chrome-devtools-mcp` 官方文档（`docs/advanced-usage.md`），由工具以 WebDriver 方式自动拉起的 Chrome（不传 `--autoConnect` / `--browserUrl`）同样可能被部分账号登录拦截；T3 Code 内置预览浏览器也存在被 Google 登录拒绝的现象（其底层启动参数未拆源码核对，判断结合实测现象与同源自动化浏览器文档）。需要过 Google 登录时，应由用户手动正常启动真实 Chrome 再连入：
  - **保留日常环境**：使用 `--autoConnect`，直接复用日常插件与登录态，接受新建线程/重连时在 Chrome 点一次允许。
  - **零弹窗独立环境**：以非默认 `--user-data-dir` + `--remote-debugging-port=9222` 手动启动专用 Chrome，并将 MCP 参数改为 `--browser-url=http://127.0.0.1:9222`；需在该专用窗口重登一次目标站点并按需同步扩展（该模式下 Google 登录实际通过率本轮未实地验证）。

## 修复与验证记录

- **已执行修改与回滚**：修改前先备份 `%USERPROFILE%\.codex\config.toml`；在 `[mcp_servers.chrome-devtools]` 启用常驻 `node.exe` + 全局包入口并保留 `--autoConnect`；将 `[mcp_servers.node_repl.env]` 与 `[mcp_servers.node_repl_desktop.env]` 的 `CODEX_CLI_PATH` 更新为当前存在的 `%LOCALAPPDATA%\OpenAI\Codex\bin\<current-hash>\codex.exe`，保留 `desktop.json` 与插件缓存 `.mcp.json` 不变。
- **验证结果与生效边界（2026-12-02 实测）**：
  - 修改 `config.toml` 后当前已运行线程不会热加载；但**新开 T3 Code 线程无需重启 T3 Code 主进程**即可加载 `chrome-devtools` 工具，实测 `list_pages` 在确认允许后 3.12 秒返回 40 个打开页面，`node_repl` 执行基础表达式 `1 + 1` 返回 `2`。
  - 协议级 `stdio` 复测 `node_repl_desktop`：基础表达式与 `create_client({ api: "desktop" })` 均通过（返回 `target=windows_desktop`），原有 `os error 3` 与接口报错消除。
  - **未解决缺口**：`node_repl` 恢复了基础 JS 内核与 `import("@oai/sky")`，但在调用 `sky.list_windows()` 时仍报错 `codex app-server exited before returning response 1`（即使切换至同批次 `cua_node` 运行时或 `nvm` `vendor\...\codex.exe` 仍复现，原因尚未定位），`chrome-devtools` 主线已验证可用；`node_repl_desktop` 已验证基础表达式与客户端初始化，后续桌面截图或输入操作未在本案实测。
