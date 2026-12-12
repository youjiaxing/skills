---
name: yjx-local-kanban
description: 只读解析 Matt Local Markdown tracker 的 implementation / Wayfinder 依赖图，输出人类看板、JSON 或 Mermaid；不选票、不改状态。
disable-model-invocation: true
---

# Local Kanban（本地看板）

`yjx-local-kanban` 是 Matt Local Markdown tracker 的只读事实提供者，自动识别普通 implementation issue、Wayfinder child ticket 与混合图（`.scratch/<feature>/issues/*.md`）。本 skill 不修改 issue、不选下一张票，也不替对应流程决定生命周期。

## 前提与真源

- 必须先运行 `yjx-local-tracker-setup` 生成 `docs/agents/local-tracker.json`（`protocol` 应为 `matt-local-markdown+resolved-v1`，兼容加载 legacy `+closed-v1`；`completionField` 仅用于读 legacy `Closed`）。
- 业务与生命周期合同来自 `docs/agents/issue-tracker.md`；`docs/agents/triage-labels.md` 存在时一并读取，上游合法省略时直接复用机器配置中的映射，看板不另造默认映射。

## 可移植脚本入口

确定性脚本为本 skill 目录下的 `scripts/issue-board.mjs`（仅依赖 Node.js 20+ 标准库）。从当前 Agent 提供的本 `SKILL.md` 路径定位其所在目录 `<kanban-skill-dir>`，不假设固定全局安装路径；全部参数见 `--help`：

```bash
# 人类依赖树看板（多 feature 显式传目录；--ready-only 仅列可执行项）
node <kanban-skill-dir>/scripts/issue-board.mjs [.scratch/<feature-slug>] [--ready-only]

# Agent 非交互接口（禁止依赖 TTY 交互选择；子目录可加 --project-root <path>）
node <kanban-skill-dir>/scripts/issue-board.mjs --list-features --json --non-interactive
node <kanban-skill-dir>/scripts/issue-board.mjs --json --non-interactive .scratch/<feature-slug>

# Mermaid 完整图投影（非执行候选接口）
node <kanban-skill-dir>/scripts/issue-board.mjs --format mermaid --output <path> .scratch/<feature-slug>
```

## 人类看板与 JSON 契约

- **依赖树投影**：每张票仅出现一次；多父依赖行尾以 ` <- 01, 02` 保留完整 blocker 真源，树线取编号靠后者作视觉父节点。行内始终打印类型标签（`[research]`/`[grilling]`/`[task]`/`[prototype]`/`[impl]`/`[unknown]`），完成与否看行首符号（`✓`）。
- **`NOW` 与 `--ready-only`**：`NOW` 恒在末尾，`可新增并行实施` 统计无开放依赖且未 `claimed` 的 `○` 票，`进行中` 统计 `Status: claimed`。
- **可执行项**：依次输出 `/rename <feature-slug>/<issue-number>-<issue-title>`（`feature-slug` 取目录 basename，不另造 short slug）与可执行命令（Wayfinder 用 `/wayfinder <repo-relative-path>`，implementation 用 `/implement <repo-relative-path>`，统一用 `/`）。
- **JSON 是唯一机器接口**：返回完整扁平 `issues[]` 与 `warnings[]`，不返回 `next` 或裁剪推荐数组；消费者读取结构字段，不解析 warning 文案或人类看板。
  - `workflow` 为 `implementation` / `wayfinder` / `mixed`；Wayfinder 图在顶层与票级返回 `requiredSkill: "/wayfinder"`（执行 Wayfinder 票前须先调 `/wayfinder`）及 `type`/`status`/`resolved`/`claimed`，不伪造 `Closed` 或 triage role。
  - `id` 为 feature 内稳定文件名；`status` 为项目实际值，`statusRole` 为 Matt canonical role；`hasClosedField` 表字段是否存在，`closedImplicit: true` 仅标记缺 `Closed` 且命中 Matt 原生粗体模板识别条件的票，不决定完成态。

## 状态、完成语义与 Fail-Closed 规则

支持扩展头部格式、Matt `to-tickets` 原生粗体格式与 Wayfinder 本地格式（有 `Label: wayfinder:map` 的 `map.md` 或合法 `Type` 即识别，同目录混入无 `Type` 实施票升为 `mixed`；`map.md` 不作节点）。Comments 中的字段示例不覆盖头部真源。

### 统一完成态（`matt-local-markdown+resolved-v1`）

| 信号 | 含义 |
| --- | --- |
| `Status: resolved` | 主完成真源（Wayfinder 与 implementation 统一，覆盖 triage role） |
| `Status: wontfix` | 终态，解除下游阻塞 |
| `Status: claimed` | 进行中（不进 frontier，不解除下游阻塞） |
| `Status` 空 / `open` / `ready-for-agent` | Wayfinder 开放未领 → `FRONTIER` |
| `Closed: true` | legacy 过渡兼容：仍算完成，可能附 `closed-field-deprecated` warning |
| 无 `Closed` 字段 | 正常状态，未终态即开放，不因此 fail-closed |

- 禁止用 `Status: done` 表示完成；`Status: resolved|wontfix` 与 `Closed: false` 并存报 `conflicting-resolved-open`。
- **分组优先级**：1) 合法完成（`CLOSED`/`RESOLVED`）→ 2) 元信息或依赖不可靠（`OTHER / WARNINGS`）→ 3) 有开放依赖（`BLOCKED`；未完成 research 仅阻塞声明依赖它的票）→ 4) `Status: claimed`（`CLAIMED`）→ 5) 无开放依赖按 canonical role 分入等待 / `HUMAN READY` / `AGENT READY`（Wayfinder 入 `FRONTIER`，`mixed` 合并二者）。
- **Fail-Closed**：以下情况禁止进入 `AGENT READY` / `FRONTIER`（仅冻结受影响分支，独立合法票不受牵连）：implementation 缺 `Status`、无法映射或多个互相冲突；Wayfinder 非法 `Type` 或非空非法 `Status`；blocker 引用（文件名/链接/路径/唯一编号/编号+标题，重号须标题唯一消歧）无法解析或不存在；自依赖或依赖环。程序消费以 JSON 的 `metadataValid` 和结构化依赖字段为准。

## 边界

只读：不修改 issue、Status、Closed、Comments 或依赖边；不创建、关闭或重写票据；不选择或推荐下一张票；不替代 `/wayfinder`、`to-spec`、`to-tickets`、`implement` 或项目实施 skill。
