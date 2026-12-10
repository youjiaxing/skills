# yjx-wayfinder Maintenance Metadata

Read this file before reviewing, modifying, or redesigning `yjx-wayfinder`. It records the skill's design intent, evolution rationale, and anti-drift rules. It is maintenance reference, not ordinary runtime execution guidance.

## 1. Identity & Core Purpose

`yjx-wayfinder` breaks a requirements or planning effort too large for one session into coherent decision tickets. Independent sessions explore them in parallel, with a shared tracker map preserving context and a final synthesis reconnecting their conclusions.

Its primary outcome is **complete, consistent alignment across sessions without oversized tickets, fragmented micro-tickets, or speculative issue pollution**. The tracker supports the discussion; building a scheduling or coordination system is not the goal.

It is explicitly **domain-agnostic**: designed equally for software architecture, book writing, course syllabus design, organizational structuring, or physical planning (such as garden design).

---

## 2. Origin & Evolution Rationale

The runtime rules express the following design choices. Keep the mechanics in `SKILL.md`; this file explains their purpose and review boundaries.

### 1. Coherent Ticket Size
* **Problem**: Oversized tickets defeat cross-session exploration, while undersized tickets repeatedly reload the same context and fragment coupled choices.
* **Design**: A ticket has an independently useful outcome, tightly related decisions, and room for investigation, discussion, verification, and recording within one session. A pivotal fact may be a complete research ticket. Fixed token counts, turn counts, or one-choice-per-ticket rules are not sizing criteria.
* **Adjustment**: Splits and merges preserve history, references, and actual prerequisite obligations. Narrowing a question is not evidence that its omitted work is complete.

### 2. Anti-Premature Ticketing (Deferred Expansion)
* **Problem**: In exploratory planning, most dependencies are *directional/forking* (the answer to Ticket A determines whether Ticket B even exists). Pre-creating blocked issues in the tracker produces phantom/garbage issues when upstream decisions pivot.
* **Design**: Readiness restricts **creation**, not every later state of an issue. New blocked, conditional, or coarse questions remain in the fog; existing tickets may become blocked while retaining identity and history. An upstream answer triggers evaluation of branch applicability and premise validity, not mechanical creation on closure.
* **Disposition**: Graduation, retention, and pruning are normal outcomes. A pruned conditional branch is not necessarily outside the destination. Scope exclusions can be text without creating issues for them.

### 3. Loose-Coupling Delegation to `yjx-grill`
* **Problem**: Unbounded delegation can pull the whole effort into a single ticket; coupling to another skill's internal sections makes the integration fragile.
* **Design**: 
  - **Macro Charting**: `yjx-wayfinder` passes explicit prompt constraints into `yjx-grill` (*"Breadth-first exploration; focus on Destination and boundary scope; do not drill down into low-level implementation/parameter details"*).
  - **Micro Resolution**: Pass the ticket question, sufficient-answer criterion, valid premises, and neighboring boundaries. Resolve necessary prerequisites or report their block; hand later questions back to the map. `yjx-wayfinder` accepts either a Direct Result or an approved Formal Contract without hardcoding internal section names.
  - **Receipt & Confirmation**: Alignment Result Handoff preserves sources and requires confirmation of the complete HITL conclusion and material downstream premises. It does not treat a short result as pure fact, a partial answer as approval of attached assumptions, or an unapproved candidate as an approved contract. AFK work resolves verified facts, not human choices; result format cannot bypass a ticket's confirmation obligations.
  - **Authority Separation**: Ticket confirmation does not force a Direct Result into a contract or grant implementation authority. A reviewed and approved Formal Contract can settle a planning-only ticket; any separately established implementation authorization keeps its actual scope. Contract approval and ticket closure neither grant that authority nor start execution. Confirmed inferences retain their origin.
  - **Compatibility Boundary**: These changes concern results from alignments already permitted by the user and host. Invocation metadata and cross-host triggering remain unchanged and are not validated by this handoff contract.

### 4. Decision Revalidation & Superseding
* **Problem**: When exploring uncharted territory, later discoveries frequently invalidate or amend earlier premises. Without a revision protocol, subsequent sessions read contradictory or stale decisions from the map.
* **Design**: With no valid replacement, reopen the original question and preserve its old answer as history. With a valid replacement, retain the old ticket and point to the replacement. Check affected open tickets, completed conclusions, and fog; do not invalidate unrelated work. Changed premises do not themselves put a question out of scope.
* **Index & Dependencies**: The map visibly distinguishes current conclusions from under-review or superseded history. Dependent work must use effective premises, not infer validity from an old ticket's terminal state. Reuse the configured tracker lifecycle and blocking relationships rather than adding status enums.

### 5. Destination Closeout & Synthesis
* **Problem**: When all tickets close and fog clears, ending abruptly leaves a fragmented trail of individual tickets without a unified deliverable.
* **Design**: A formal closeout step checks all children and research ownership, then verifies destination coverage, valid-decision compatibility, and gaps between tickets. It synthesizes ticket details into the promised artifact and preserves the original destination. Empty queues and terminal states alone are insufficient evidence.
* **Authority**: The artifact is a derived synthesis, not an independent source of new decisions. Presentation work may proceed; important missing decisions or contradictions return to exploration.

### 6. Lightweight Parallelism
* **User Choice**: Multiple independent sessions may progress on one map. Heavy coordination, default single-writer scheduling, locks, and leases were rejected.
* **Design**: Advisory claims, fresh reads immediately before mutation, scoped merges, deduplication, and readback reduce accidental interference. Persist results before removing their source notes, and resume partial operations from existing evidence.
* **Accepted Limit**: This is best-effort coordination, not atomic updates, guaranteed exclusivity, or zero lost writes. Readback does not close every race window. Shared assignees do not establish session ownership.

### 7. Bounded Helpers
* **Research**: The initiating session owns collection, verification, and recording. Temporary workers are collected in-session; durable continuation requires actual host support. Without recoverability, keep an ordinary unclaimed research ticket rather than starting an orphaned worker.
* **Prototype & Tasks**: Use domain-appropriate exploratory artifacts and authorized prerequisite work. Helper instructions cannot expand the effort into production implementation. Keep evidence, artifacts, and human conclusions linked from the ticket.

---

## 3. Session Transition Heuristics

Use discussion coherence and context burden rather than a claimed exact token budget:

* **Default Baseline**: **One ticket, one fresh session**. Starting a clean session is the standard recommendation to ensure maximum reasoning fidelity.
* **Exception**: A tightly related follow-up with little context burden may continue in place. This is not a reason to make artificially small tickets or a fixed turn-count gate.
* **Recovery**: The next session should need the bounded question, relevant premises, conclusions, and pending work, not a reconstruction of the chat history. Use tracker-appropriate links or invocations for handoff.

---

## 4. Anti-Drift Checks

Before modifying or reviewing this skill, verify that the proposed changes satisfy all of the following:

- [ ] **Preserves Domain Agnosticism**: Does not assume codebases, compilers, PRs, or databases. The skill must work seamlessly for garden planning, book writing, and technical architecture alike.
- [ ] **Coherent Granularity**: Tickets are independently useful and feasible for a focused session, not fixed-size fragments. Resizing preserves real dependencies.
- [ ] **Strict Anti-Premature Ticketing**: Only ready questions become new issues; existing issues may become blocked without deletion or false completion.
- [ ] **Semantic Graduation**: Checks branch applicability and valid prerequisites; records pruning reasons without misclassifying them as scope exclusions.
- [ ] **Single Source of Truth**: The map is the index, tickets own detailed conclusions, and the destination artifact synthesizes effective conclusions without inventing decisions.
- [ ] **Loose-Coupling with `yjx-grill`**: Does not hardcode assumptions about `yjx-grill`'s internal sections or field names.
- [ ] **Scoped Result Confirmation**: Preserves claim sources and binds HITL closeout to the complete conclusion and material downstream premises; partial approval cannot unblock dependents or authorize execution.
- [ ] **Maintains Plan, Don't Do**: Preserves strict boundaries on ticket types (`task` and `prototype` are for fact-finding and disposable spikes, never for unaligned production implementation).
- [ ] **Preserves Decision Recovery**: Reopens challenged conclusions or links valid replacements, checks affected downstream work, and distinguishes history from current truth.
- [ ] **Lightweight Concurrency**: Preserves parallel independent sessions and explicit best-effort limits without a new coordinator or tracker protocol.
- [ ] **Owned Research**: Every launched task has a real collection path; persistent pointers are not mistaken for persistent execution.
- [ ] **Preserves Closeout Synthesis**: Checks all work, actual dispositions, coverage, and consistency before producing the cohesive destination artifact.

## 上游来源与更新记录

来源：[Matt Pocock / skills 的 `wayfinder`](https://github.com/mattpocock/skills/tree/4ae2317ddb22b046e26455e4f9c9b3aaaf62212d/skills/engineering/wayfinder)，上游路径为 `skills/engineering/wayfinder/`。本 skill 为其概念与工作流的个人演进/替换版；此记录不声明存在 Git fork 或可直接文本合并的关系。

- **最初参考版本：未知，未钉版本。** 仓库演进映射及引入历史能支持来源关系，不能确定当时参考的上游提交；不使用当前版本倒填历史。
- **本次对照快照（2026-11-01）：** 上游提交 `4ae2317ddb22b046e26455e4f9c9b3aaaf62212d`，本路径目录 Git tree `25da74eadc3e388b2f2a2cc716f3d44b2fb9dfe0`。通过 GitHub Git Tree API 核实；这只是今后的可复现对照点，不是最初派生基线。
- **截至 2026-11-01，行为评估尚未建立。** 当时仅核对来源与路径/目录指纹，没有将上游全文与本地逐项比较，也没有据此吸收新行为。后续实际评估见下。
- **本地演化依据：** 本文件原有设计理由、维护检查与本仓库 Git 历史；来源补齐不改写这些既有取舍。

后续维护时，固定待比较的上游提交，核查相关变化与本地取舍，再记录日期、版本、核查范围、采用内容和理由、暂缓/不采用原因及验证限制。分别维护已核查和已吸收的范围；未知历史保持未知，不直接覆盖本地工作流。

| 日期 | 核查范围与版本 | 实际吸收 |
| --- | --- | --- |
| 2026-11-01 | 来源、路径及上述对照快照的目录指纹；未做行为增量评估 | 仅补来源维护记录，未吸收上游行为变更 |

同日的本地委托入口调整：适用的原型票优先使用已安装的 `yjx-prototype`，保留上游 `prototype` 可用时的兜底。票据类型、HITL 确认与规划/实施授权边界保持原语义；此项属于本地已对齐改进，不记为上游吸收。

### 2026-11-09 首次能力评估

固定上游仍为 `4ae2317ddb22b046e26455e4f9c9b3aaaf62212d`，与来源快照相同，无快照之后的提交增量。首次全文对照 [上游正文](https://github.com/mattpocock/skills/blob/4ae2317ddb22b046e26455e4f9c9b3aaaf62212d/skills/engineering/wayfinder/SKILL.md)及入口配置与本地正文、维护记录和入口配置。

轻量 map、按名链接、fog/frontier、research/prototype/grilling/task 及局部读取/回写已覆盖。保留仅实例化无阻塞 frontier、同账号会话 claim 区分、研究分支的真实回收能力、失效决策保留身份与历史，以及最终综合交付；不恢复固定 100K 上下文、默认 push 研究分支、不经核实删票或额外实施授权。没有发现需要新增的上游能力，未吸收运行规则变更。

此处建立当前能力评估版本，不补造最初参考提交；仅静态文档对照，未修改 tracker 或验证模型执行效果。

## 2026-12-09 上游增量核查

对照 [mattpocock/skills 的本次增量](https://github.com/mattpocock/skills/compare/4ae2317ddb22b046e26455e4f9c9b3aaaf62212d...9169c92c5e536f285f006f878095963b4afc675e)，范围为 `skills/engineering/wayfinder/` 及 `setup-matt-pocock-skills/issue-tracker-github.md` 的增量，并核对本地原型分流与 tracker 入口。

- [e007eb3](https://github.com/mattpocock/skills/commit/e007eb33b5fe650cfbadfac8568a49e453a6204a) 将软件原型细节留给 `prototype`。本地已委托对应原型技能，仍需保留非软件草图/大纲、用户确认和实施授权边界。
- [9d775f4](https://github.com/mattpocock/skills/commit/9d775f407fb793553675fbe2c12749c89263825d) 明确 GitHub map 优先直接查子票。本地已有按 map 关系与真实 blocker 选票，并委托项目 tracker 核对数据。该命令可由采用对应 GitHub 协议的项目使用，不写进跨 tracker 的入口或放宽本地 GitHub 原生关系约束。无待吸收项。
