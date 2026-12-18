# 协调分流与运行规则（Flow Rules）

本文档定义 `yjx-issue-flow` 的目标分类、Wayfinder/HIL 边界、Handler 选型、双轨工作区集成细则与故障恢复规则。阶段主干流程见 [`../SKILL.md`](../SKILL.md)。

## 1. 目标范围与依赖拓扑

- **项目拥有 Tracker 解释权**：查询或修改 issue 前，先读取项目的 tracker 文档、已配置看板技能（如 `yjx-local-kanban` 或 `yjx-gh-kanban`）及脚本。若某个用户输入的目标无法解析，报告该无效目标并继续处理其余独立的有效目标，禁止猜测 tracker 或静默丢弃。
- **范围展开语义**：
  - 默认展开每个目标的**完整后代树（full descendant tree）**；
  - 支持用户显式指定 `exact-target`（仅指定目标本身）或 `direct-children`（仅直接子项）；
  - 多个目标树存在重叠时合并为同一工作项，不重复派发 worker。
- **父子边与阻塞边分离**：父子边（parent-child）决定目标范围，显式阻塞边（`Blocked by` / `blockedBy`）决定执行顺序。含独立实施需求的父 issue 作为最终收敛节点，必须等待其范围内全部子 issue 集成并关票后才能启动。

## 2. 资格分类与强制覆盖（Classification）

项目定义的票据类型与 `requiredSkill` 优先级高于普通标签。普通领域标签仅描述内容，不代表自动执行许可；禁止为了使票据可执行而私自添加 implementation 标签。

默认准入与拦截规则：

- **`ready-for-agent`**：项目定义该角色时，作为默认的自动准入信号。
- **用户点名覆盖**：用户直接点名某个处于普通待分流状态的单个目标时，发出提示后可按用户指令执行，但**强制覆盖仅对被点名的那张 issue 生效，绝不自动传染给其子孙后代**。
- **需警告的拦截态**：`ready-for-human`、`needs-info`、`needs-triage` 以及终态（`resolved`、`wontfix`、`invalid`、`duplicate`）默认不进入自动执行队列；若用户强制要求执行，必须先发出明确警告。
- **标签冲突**：同一张 issue 同时携带相互矛盾的状态或分流标签时，视为该 issue 的局部阻塞（blocked），不得猜测哪一个优先。

## 3. Wayfinder 边界

带有 `wayfinder:map`、`wayfinder:research`、`wayfinder:grilling`、`wayfinder:prototype`、`wayfinder:task` 等由 Wayfinder 管理的规划票据，**默认排除在 `yjx-issue-flow` 之外**。发现此类目标时，在报告中明确列出并说明它们归属 `yjx-wayfinder`（或 `wayfinder`）。

若用户显式强制将某张 Wayfinder 票纳入运行：

- 必须按对应的 Wayfinder 工作流委托，不得将其篡改为普通代码实施票。
- `grilling` 与 `prototype` 即便被强制纳入，依然保持 HIL（Human-in-the-Loop）属性：worker 可以推进到人类决策或确认门禁，但绝不能替人类编造回答或擅自关闭票据。

## 4. Handler Skill 选择顺序

为每张可执行 implementation issue 选择 handler 时，严格按以下优先级匹配：

1. 项目或该 issue 元数据显式声明的 `requiredSkill`；
2. 用户在本次调用中显式指定的实施 skill；
3. 当前环境已安装的项目实施 skill（优先 `yjx-implement`，其次 `implement`）；
4. 通用实施 worker（当上述可选 skill 均未安装时直接回退，不得因缺少可选 skill 而阻塞运行或擅自安装）。

## 5. 双轨工作区与无锁集成细则

- **模式矩阵与硬约束**：
  - `local` 工作区：**只能配合 `serial`**（单 worker 串行）。当项目不支持 Git Worktree、项目规则禁止 Worktree 或用户指定 `workspace: local` 时，全程在主工作区原地串行推进，禁止创建任何 worktree。
  - `worktree` 工作区：支持 `parallel` 或 `auto` 并发。每个并行 worker 分配独立的 Git worktree 与独立 issue 分支。
- **前置共享探索与防泄漏**：
  - 启用 `./tmp/research/<run-slug>.md` 共享探索前，先用 `git check-ignore -q tmp/` 或检查 `.gitignore` / `.git/info/exclude` 核实 `./tmp/` 已被忽略；若未忽略，先在 `.git/info/exclude`（不污染受控文件）或按项目规范补齐忽略规则，再写入探索笔记。
- **`worktree` 并行模式的两阶段集成**：
  - Git 不允许两个 worktree 同时 `checkout` 同一个本地集成基线分支。因此并行 worker **不得尝试在自己的 worktree 中 checkout 主集成基线分支**。
  - **第一阶段（Worker 分支内同步与自验）**：worker 在自身 worktree 分支上完成开发后，先将主工作区当前的集成基线分支 merge/rebase 到自己的 issue 分支中，消解代码冲突，运行验证与必需的评审，随后提交并返回 `Result: ready-to-integrate`、验证所基于的 `Baseline SHA` 与分支 `Delivery SHA`。
  - **第二阶段（协调器主工作区合入与重验门禁）**：协调器在主工作区按完成顺序串行处理 `ready-to-integrate` 的分支：
    - **每次合入前固定版本**：按派发记录核对 worker 仓库、worktree 路径与专属分支。在该 worktree 用 `git symbolic-ref -q HEAD` 确认当前引用为预期的 `refs/heads/<branch>`，用 `git rev-parse --verify --end-of-options 'HEAD^{commit}'` 取得完整提交 ID，须与最新有效就绪报告中的 `Delivery SHA` 完全相同。
    - 无法核实、分离 HEAD、`pending` 或版本不符时，暂停该票合入并撤销旧就绪结论，交原 worker 核实差异、补齐验证与必要复审后重新报告。以下两条路径均只将核实过的 **`Delivery SHA`** 作为合入来源，不再解析可变分支名作为合入参数。

    1. 若 worker 报告的 `Baseline SHA` 等于当前集成基线 `HEAD`，协调器将固定提交合入（fast-forward 或 merge）集成基线。
    2. 若期间已有其它并行 worker 合入导致集成基线 `HEAD` 前进：
       - 协调器尝试在主工作区干净合入；若出现任何 Git 合并冲突，立即执行 `git merge --abort`（协调器绝不手动改代码解冲突），恢复原 worker 会话并传入新基线 SHA，要求其在自身 worktree 中同步新基线、解冲突、重跑验证与必要评审后再次交回。
       - 若无冲突合入，协调器必须在关闭票据前重跑该票据报告的定向验证命令（若两张票修改了同一模块或共享契约，也可唤醒原 worker 基于新基线重验），防止无文本冲突的语义回归。
    3. 集成验证通过后，每次关票前（含第 6 节的关票重试）复核上述工作区身份和版本，并确认 `Delivery SHA` 是当前集成基线的祖先。核查失败时保留已合入记录和现场，暂停关票与清理，交原 worker 核实差异，不自动重复合入。
    4. 关票成功后，移除 worktree 前再次核实身份、版本、祖先关系及 `git status --porcelain` 为空。任一条件不满足时保留现场，报告清理未完成，不重复关票。

## 6. 协调续接、故障恢复与状态分离

- **持续协调**：只要仍有已授权且当前可自动推进的协调待办，就继续执行，包括等待 worker 结果、按下述恢复规则重连原会话、核验交付、集成、关票和调度后续票。已获自动推进与远程交付授权时，选用仓库工具链的非交互式命令完成 PR 创建、检查与合入，不调用依赖人工点击界面表单提交的工具中断自动流。Worker 的一轮会话结束只是状态变化，应读取其完成报告再判断下一步；不能直接视为 issue 已完成。
- **等待方式**：优先使用宿主支持的事件或有界长等待，只响应有意义的状态变化；等待超时且待办仍在时继续等待，禁止短周期轮询。在 `wait_threads` 循环内静默过滤 `timedOut: true` 且状态与最新消息未变化的中间轮询（可复用 [`../scripts/issue-flow-threads.mjs`](../scripts/issue-flow-threads.mjs) 的 `filter-wait-poll`），仅在 `wake !== null`、报错或状态脱离 `active` 时输出到上下文。宿主已支持持续等待时，不得仅因 worker 已派发就结束当前协调轮次，再用定时唤醒顶替续接。
- **交还条件**：范围内可执行工作已完成、只剩真实人工门禁或有限重试后仍无法解决的阻塞且无独立工作可推进、用户要求暂停，或宿主能力确实无法支持继续执行时，才结束当前协调轮次。未完成时保留原 worker、实际状态和下一步所需的恢复指针，说明继续所需的最小条件。宿主无法持续等待时，可在已有授权及宿主规则允许范围内使用实际可用的定时续接等机制，核实已建立后再说明如何续接；若无可用机制，则明确恢复需要的用户动作，不假定结束后会自动唤醒。
- **跨重启与中断恢复**：独立会话/任务（Session/Task）在 Agent 重启后依然存在。恢复中断的运行或遇到默认 `list_threads` 漏检 `source=unknown` / 自定义 provider 会话时，先读取 tracker 状态、Git 分支/worktree 状态以及已有的 worker 会话记录，并可通过 `node <skill-dir>/scripts/issue-flow-threads.mjs resolve-thread --cwd <worktree-path>` 只读调用 `codex app-server` `thread/list` 解析正式 `threadId`；优先重连并继续未完成的原 worker 会话，不要盲目重开重复会话。
- **受限宿主的评审兜底**：worker 无法嵌套派发时，按 [交接契约](worker-contract.md) 返回 `needs-coordinator-review`。协调器按所选 handler 的评审要求代派。使用 `yjx-implement` 时，通过宿主技能发现机制定位 `yjx-code-review`，按实施模式在一级上下文并行派发双轴独立审阅者（Start every subagent with a fresh context window (do not fork the current conversation).）。核对 worker 的实际工作区、同步后的基线和待交付内容。缺依赖、无法独立审查或只能访问主工作区而看不到 worker 完整改动时，保持待代审状态并报告缺口。
- **代码交付与 Tracker 写入分离**：若代码已合入集成基线且验证通过，但更新/关闭 tracker 时遇到网络或工具临时错误，将该票标记为 `closeout-retry-needed` 并仅重试 tracker 写入；绝不重复执行代码开发，也不回滚已合入的正确提交。


