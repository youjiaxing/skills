# Maintenance: yjx-to-tickets

This document records the architectural rationale, community issue lineage, and anti-drift rules for `yjx-to-tickets`. Consult this document when reviewing, modifying, or refactoring this skill.

## Design Rationale & History

`yjx-to-tickets` builds upon the foundational concept of tracer-bullet task decomposition (originating in `mattpocock/skills`) while resolving critical failure modes identified across community discussions and real-world agent workflows.

### Community Issues & Real-World Pain Points Addressed:

1. **The Over-Fragmentation Trap (过度微切片陷阱)**:
   - *Problem*: Naive slicing guidelines often cause agents to produce dozens of tiny tickets (e.g., separate tickets for model types, handler stubs, and UI buttons). This fractures causal chains, inflates session initialization overhead, and makes human code review exhausting because isolated PRs lack visible business value.
   - *Solution*: **Causal Cohesion (因果自洽)** is evaluated on the baseline of completed blockers, not in isolation from all other tickets. Downstream-dependent shells need new boundaries; ordinary upstream dependencies do not justify automatically merging a chain. Reviewers can consult the ticket, Spec/ADRs, and completed upstream evidence.
2. **The Magic Number Fallacy (魔数硬限的刻舟求剑)**:
   - *Problem*: Attempting to enforce fixed scalar limits (e.g. "$\le 300$ lines of code", "$\le 5$ files", "3–6 tickets") breaks down across different languages (Go/Java vs Python/TS) and problem domains.
   - *Solution*: Size by semantic focus, required context, unresolved decisions, and verification work. Single-session completion is a target, not a promise that context compression can never occur.
3. **Orphaned Invariants & Spec Dilution (需求孤儿化与约束丢失)**:
   - *Problem*: When decomposing a PRD or Spec, global invariants, security guardrails, and forbidden patterns frequently get dropped, leading downstream agents to produce code that passes ticket-level tests but breaks system-level contracts.
   - *Solution*: Keep a lightweight internal requirement/invariant-to-ticket-to-evidence mapping. Carry only relevant constraints in each ticket and link to the Spec as global SSOT. Assign cross-ticket verification to an explicit owner, reusing an existing ticket where suitable; neither a large displayed matrix nor a separate aggregate ticket is mandatory.
4. **Execution Subject Ambiguity (AFK vs. HITL)**:
   - *Problem*: Traditional tools assume all tickets are uniform code tasks, causing agents to get stuck when encountering third-party credentials, manual cloud setups, or subjective visual reviews.
   - *Solution*: Classify by the intended executor's actual capabilities, permissions, and need for human judgment. Cloud setup, migration, and human ownership are not automatic HITL categories. Apply the project's mapped execution-role statuses consistently in local and remote output; a role never grants new permissions.
5. **Decoupled Architecture & Domain Adaptability**:
   - *Problem*: Slicing skills often assume they must strictly consume a formal `spec.md` or only run within software engineering contexts.
   - *Solution*: Universal adaptability across Software, Operations, and Physical Design projects, ingesting from raw conversations, planning notes, or formal specs without hardcoded tool assumptions.
6. **Tracker Protocol Grounding**:
   - Read the applicable contract, machine configuration, and triage vocabulary together. Preserve compatibility with `yjx-local-kanban` / `yjx-gh-kanban`; do not introduce new lifecycle states or reinterpret canonical role names as unmapped project values.

## Aligned Refinements

These refinements preserve the original tracer-bullet purpose while making its boundaries executable:

- **Grounding without over-design**: inspect supplied sources, relevant decisions, and existing implementation only far enough to establish scope, dependencies, and evidence. Leave ordinary implementation choices to executors. Choices affecting task structure or major boundaries require discussion; genuine experiments may become explicitly confirmed exploration tickets, but their results do not approve a downstream design.
- **Controlled wide refactors**: retain the original expand/migrate/contract dependency structure. An isolated integration exception allows locally verifiable batches only with an owner, failure handling, and final whole-system verification. All templates must distinguish a batch milestone from releasable delivery.
- **Evidence, not commands alone**: every acceptance result needs a checking method. Distinguish existing entrypoints from verification to be added; support software tests, physical measurements, state evidence, and human sign-offs without inventing commands.
- **Behavioral scope, not location whitelists**: tickets do not create file or module whitelists. Optional impact locations preserve the Spec's non-exhaustive navigation evidence; the agreed behavior, contracts, invariants, non-goals, and existing explicit restrictions govern scope. Unlisted locations are not automatically out of scope, and listed ones do not grant arbitrary modification rights.
- **Bounded publication**: create approved tickets or restore clearly identified missing parts of that publication. Preserve identities and stop affected work on ambiguity, content conflict, or implementation progress. Historical-ticket changes need separate confirmation; parent issues remain untouched. Read back results and report incomplete work without claiming success.
- **Consumer-compatible relationships**: replace the unconditional body-reference fallback with the project's actual relationship protocol. All readiness and execution consumers must recognize the representation. In the GitHub/`yjx-gh-kanban` workflow, native relationships remain authoritative; a body link does not establish a blocker. Check write/read capability before affected publication and verify established relationships afterward, while allowing creation to obtain real identities first. This changes the publisher rules, not kanban parsing or atomicity guarantees.
- **Keep the skill small**: the runtime remains a five-step workflow. Do not grow it into task scheduling, staged activation, transactional publication, or ongoing plan synchronization. Runtime rules live in `SKILL.md`; this file records rationale and review cases, not a second execution protocol.

## Anti-Drift Validation Checklist

When modifying this skill, ensure none of the following regressions occur:

- [ ] **No Magic Number Regression**: Does the skill remain free of arbitrary line count or file count hard-limits?
- [ ] **Causal Cohesion Intact**: Are normal tickets verifiable on completed blockers without downstream-dependent stubs or automatic chain merging?
- [ ] **Controlled Integration**: Are wide-refactor milestones, dependencies, local evidence, and the final integration gate consistent across rules and templates?
- [ ] **SSOT & Open Inspection**: Does the skill maintain links to the parent Spec (if present) without forbidding full Spec inspection?
- [ ] **Behavioral Boundaries**: Do both templates preserve behavior-based scope without creating file/module whitelists or treating impact locations as permissions?
- [ ] **Traceability Enforced**: Do requirements and invariants have acceptance evidence, including an owner for cross-ticket checks?
- [ ] **Acceptance Is Observable**: Do the review example and both ticket templates require a result plus a verification method, not a command alone?
- [ ] **Unknowns Stay Honest**: Are local choices left open while task-shaping decisions and experiment-dependent designs remain unapproved until confirmed?
- [ ] **AFK/HITL Segregation**: Do actual capabilities, permissions, and human judgment determine the role, including in examples?
- [ ] **Native Tracker Alignment**: Does the output strictly adhere to the repo's configured tracker and triage label mappings?
- [ ] **Recognized Relationships**: Are required dependencies written and verified through a source recognized by every readiness/execution consumer, with capability gaps stopping affected publication rather than triggering an incompatible fallback?
- [ ] **Publication Scope**: Are retries distinguishable from historical-ticket edits, with existing identities protected and incomplete results reported?
- [ ] **Decoupled Framing**: Are hardcoded upstream/downstream slash command mandates avoided?

## Static Review Examples

Use these examples for static semantic review of the instructions and available artifacts under the repository [Skill verification policy](../../AGENTS.md#skill-verification), not as inputs to model-driven or simulated-conversation tests. Passing a parser or frontmatter check does not prove slicing quality or reliable agent behavior.

| Input situation | Expected observable behavior |
| --- | --- |
| Export uses an already completed report-generation ticket | Keep a valid upstream dependency; do not merge solely because export needs reports. |
| A DTO has no consumer until a later ticket | Redraw boundaries so a normal ticket delivers verifiable behavior. |
| A system invariant spans several slices | Assign final evidence to an explicit ticket; do not lose it among repeated scope statements. |
| A draft offers only `npm test` as acceptance | State the expected behavior and its checking method; verify the command exists or identify new verification work. |
| Cloud setup is authorized and automatable, but a later visual sign-off needs a person | Keep setup AFK and the actual human gate HITL, using mapped project statuses. |
| Shared-contract migration cannot keep every batch independently green | Use the approved isolated integration exception, preserving local evidence and a final gate before releasable delivery. |
| A local helper choice is open, but a migration strategy still needs a decision | Leave the helper to the executor; pause only implementation drafts affected by the strategy. |
| An experiment establishes feasibility | Obtain confirmation of the resulting task-shaping design before finalizing downstream implementation tickets. |
| Publication stops after some tickets exist | Reuse verified identities and fill only attributable gaps; pause on conflicts or progress rather than overwrite or duplicate. |
| A GitHub publisher can write issue bodies but cannot establish the native blockers consumed by the configured kanban | Pause affected publication; do not substitute prose for native relationships. |
| Bodies contain every blocker but the authoritative relation readback is empty or fails | Report missing or unverified relationships and incomplete publication, not success. |
| A project uses body-based relationships and every readiness/execution consumer supports that protocol | Allow that representation; do not impose GitHub-native requirements on other trackers. |
| A necessary change touches an unlisted helper while another proposal changes unrelated behavior in a listed module | Do not treat the helper's location as a scope violation; reject the unrelated behavior expansion. Preserve existing explicit project restrictions. |

## 上游来源与更新记录

来源：[Matt Pocock / skills 的 `to-tickets`](https://github.com/mattpocock/skills/tree/4ae2317ddb22b046e26455e4f9c9b3aaaf62212d/skills/engineering/to-tickets)，上游路径为 `skills/engineering/to-tickets/`。本 skill 为其概念与工作流的个人演进/替换版；此记录不声明存在 Git fork 或可直接文本合并的关系。

- **最初参考版本：未知，未钉版本。** 仓库演进映射及引入历史能支持来源关系，不能确定当时参考的上游提交；不使用当前版本倒填历史。
- **本次对照快照（2026-11-01）：** 上游提交 `4ae2317ddb22b046e26455e4f9c9b3aaaf62212d`，本路径目录 Git tree `2dee20ad722a31c04ededf9f2d83842473573045`。通过 GitHub Git Tree API 核实；这只是今后的可复现对照点，不是最初派生基线。
- **截至 2026-11-01，行为评估尚未建立。** 当时仅核对来源与路径/目录指纹，没有将上游全文与本地逐项比较，也没有据此吸收新行为。后续实际评估见下。
- **本地演化依据：** 本文件原有设计理由、维护检查与本仓库 Git 历史；来源补齐不改写这些既有取舍。

后续维护时，固定待比较的上游提交，核查相关变化与本地取舍，再记录日期、版本、核查范围、采用内容和理由、暂缓/不采用原因及验证限制。分别维护已核查和已吸收的范围；未知历史保持未知，不直接覆盖本地工作流。

| 日期 | 核查范围与版本 | 实际吸收 |
| --- | --- | --- |
| 2026-11-01 | 来源、路径及上述对照快照的目录指纹；未做行为增量评估 | 仅补来源维护记录，未吸收上游行为变更 |

### 2026-11-09 首次能力评估

固定上游仍为 `4ae2317ddb22b046e26455e4f9c9b3aaaf62212d`，与来源快照相同，无快照之后的提交增量。首次全文对照 [上游正文](https://github.com/mattpocock/skills/blob/4ae2317ddb22b046e26455e4f9c9b3aaaf62212d/skills/engineering/to-tickets/SKILL.md)及入口配置与本地正文、维护记录和入口配置。

完整来源读取、单会话垂直切片、真实阻塞 DAG、wide-refactor 的 expand/migrate/contract 或集成分支、拆分批准、父级关系及有价值的原型片段均已覆盖。保留跨票不变量、执行者能力判断、项目关系协议与幂等发布恢复；不把上游“work the frontier”移植为发布后自动实施。没有发现需要新增的上游能力，未吸收运行规则变更。

此处建立当前能力评估版本，不补造最初参考提交；仅静态文档对照，未创建或修改工单、未验证模型执行效果。

## 2026-12-09 上游增量核查

对照 [mattpocock/skills 的本次增量](https://github.com/mattpocock/skills/compare/4ae2317ddb22b046e26455e4f9c9b3aaaf62212d...9169c92c5e536f285f006f878095963b4afc675e)，范围为 `skills/engineering/to-tickets/` 全目录差异及本地发布与两种模板。

- **已吸收 T3：远程工单显示已核实的父项标题。** 上游 [9223538](https://github.com/mattpocock/skills/commit/9223538ac5d57e33b35e5a5198168c59b12f7fa4) 在父项引用前加标题，[255351f](https://github.com/mattpocock/skills/commit/255351f0a1d3a3a1b6fcf87200c1110f5e8c5777) 明确无父项时省略节。省略条件本地已有；同日经用户批准，已在 [Remote Issue 正文模板](SKILL.md#remote-issue-正文模板) 将 `## Parent` 占位更新为“已核实父项标题 + 稳定链接”，并注明仅作展示、原生关系与稳定链接仍为真源。仅静态核对。
