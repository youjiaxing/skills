# Maintenance: yjx-implement

Read this document when reviewing or changing the skill, not during ordinary execution. `SKILL.md` owns runtime instructions; this file records their rationale and supplies review scenarios, not a second set of execution rules.

## 1. Lineage & Abstraction Level

`yjx-implement` adapts Matt Pocock's thin `/implement` command into a scope-aware implementation workflow. It retains mandatory two-axis review through `yjx-code-review` and restores default red-green slices for admitted behavior tests, while avoiding a universal full-suite requirement or a requirement to manufacture low-value tests. Project rules or explicit user direction may impose a narrower delivery boundary, including required human review.

Ousterhout's deep modules and information hiding, cohesion and coupling, YAGNI, compatibility, and cost models provide the engineering vocabulary. Each leading term carries a short operational meaning in the runtime document. These principles support judgment across languages and architectures; they do not prescribe a universal code shape.

Earlier versions encoded incident-specific remedies as hard rules: two production adapters before adding an in-layer interface, single-hop projected reads, fields consumed only within the touched scope, and itemized scenario-parity ledgers. Those rules mistook a useful remedy for a universal constraint. The current design preserves their intent through principles and evidence requirements instead.

Binary completion criteria belong to delivery gates. Architectural findings need a concrete consequence and supporting evidence, rather than a mechanical count or an architectural label. Concision means one authoritative home per rule, not a physical line budget or unexplained slogans.

## 2. Failure Cases & Design Rationale

The examples below explain why the principles exist. They are neither an exhaustive checklist for implementations nor mandatory remedies.

### Asset Bypass

An agent can bypass a project's clock or logging wrapper with a raw library call, losing behavior supplied by the project. Asset Reuse addresses that loss before new code is written; it does not justify unrelated library consolidation.

### Speculative Generality & Artificial Seams

Adding a factory and interface solely to mock a small calculation can obscure otherwise direct code. Conversely, a single-implementation repository boundary can isolate storage details usefully. Production Shape asks whether an indirection would still improve production design if its tests disappeared; YAGNI, cohesion, and information hiding then evaluate that responsibility without counting implementations or treating every seam as waste.

A pass-through may protect a stable public contract even when it performs little computation. A small helper may likewise own a real domain decision. The production-shape check examines hidden knowledge, invariants, isolated change, and reduced caller complexity; line count and implementation count are not decision rules.

### Responsibility Leakage

Duplicating an entity's transition rules in several controllers spreads knowledge of its internals. Information Hiding puts that decision with its owner. Reading a public value is not itself leakage, and Deep Modules does not imply a mandatory controller/domain layering scheme or a large procedural function.

### Local Convenience vs. Shared Compatibility

A consumer needing only an ID does not make the name and status fields of an existing shared protocol obsolete; other consumers may rely on them. Compatibility protects those obligations, while YAGNI challenges additions made for hypothetical consumers. Narrowing a contract needs evidence about the affected consumers, not just the edited files.

### Projection vs. Actual Cost

Hydrating full database records only to extract IDs can waste I/O and memory. But reusing an already-populated cache can be cheaper than issuing a new projected query. A Cost Model weighs actual access paths, allocations, serialization, and round-trips instead of treating narrower data or a single hop as proof of efficiency.

### Test Shape vs. Behavioral Evidence

Replacing many detailed tests with one happy-path test can lose meaningful coverage. A behavior-preserving refactor therefore needs evidence that the effective coverage remains, not preservation of test names or a mandatory one-to-one ledger.

When a confirmed requirement removes a restriction, a test expecting its old rejection should change. The relevant distinction is the basis for the change: the new contract justifies a new expectation; a failing result alone does not. Real collaborators, boundary fakes, and transport interception are possible verification techniques rather than universal architectural requirements.

Test Value Admission keeps generated tests tied to durable evidence. New, defect, and changed-behavior tests establish a pre-change failure caused by the target behavior; characterization tests establish the existing contract before a behavior-preserving refactor and discriminate a plausible regression. A compile failure caused by an invented API shape does not reproduce a business defect. Reaching an unrelated nil dependency or merely avoiding a panic does not observe the requested result. An early return can be the target defect and is not disqualified by its control-flow shape alone. An assertion copied from the implementation cannot independently reject the same mistake, and a production seam created only to make such a test convenient fails Production Shape as well. These candidates add maintenance cost without useful regression discrimination.

A `No new test` decision is complete when it identifies why no candidate passed admission, which existing or substitute checks exercise the affected behavior, and what remains unverified. Review evaluates that evidence and its limits; the absence of a newly created test file is not itself a coverage defect.

### Presentation Details vs. Functional Contracts

Rapidly changing typography, spacing, decoration, and non-functional layout are poor default regression contracts. A visual requirement does not by itself request automated appearance checks. Phase 2 therefore gives presentation-only work a lightweight path: `Test admission not triggered`, a bounded scope, and relevant verification evidence rather than candidate enumeration or a complete `No new test` justification. Phase 3 owns browser inspection and static checks; Phase 4 accepts that evidence without inventing missing red-green obligations.

The boundary follows actual effects, not file types. A slight overflow that leaves content usable differs from an overlay that blocks submission; only the latter introduces a functional defect. Mixed changes retain behavioral admission for business and interaction outcomes without freezing accompanying visual choices. Accessibility semantics and actual keyboard or focus operation can carry meaningful contracts; an accessibility or layout label is not sufficient to introduce computed-style, pixel, or exact-geometry assertions.

Explicit user direction or project rules requiring appearance automation can open that testing scope, but the candidate still needs all four admission conditions. An unresolvable conflict remains a verification blocker pending clarification, not permission to silently substitute inspection. A design reference, brand guideline, existing visual test, or "stable contract" label cannot create this exception on its own. Existing required checks remain applicable; confirmed visual changes may justify revising obsolete appearance assertions, whereas a failure alone cannot.

Browser inspection supplies current-state evidence, not durable automated regression protection. Screenshots can support inspection without becoming baselines. Its recorded scope, results, and limits make the lightweight path reviewable. Review findings need a confirmed requirement or explicit rule violation, or reproducible actual user impact; absent style tests and minor visual differences alone are insufficient.

### Verification Scope & Workspace Context

A workspace root may only aggregate repositories; commands run there can use incompatible dependency configurations. An unconstrained suite or interactive watcher can also stall a local task. Phase 1 identifies the owning context and bounded commands; Phase 3 owns execution and evidence. Small projects can still use fast full suites.

Admitted new, changed, and defect behavior uses red-green slices by default: a target-specific test failure precedes the related business implementation, and the same test passes afterward. The recorded commands, results, and order make that claim reviewable; a later back-test against the old implementation proves regression protection but not test-first order. This is a bounded default within `yjx-implement`, not a claim that the full `/tdd` workflow is always active. Behavior-preserving refactors with an admitted characterization candidate record green evidence before and after the refactor; when no characterization candidate passes admission, a complete `No new test` decision with substitute verification is the valid path. Missing required evidence is a failed gate unless an authorized override or complete `No new test` decision applies; changes unsuitable for automated tests still need alternative evidence and disclosed limits.

### Causal Scope

Static file whitelists can exclude necessary companion tests or encourage workarounds inside approved files. Minimal Diff ties changes to the task's cause and uses the actual diff to assess scope, rather than imposing an extra file-list ceremony. Existing project scope restrictions still apply.

Phase 2 applies production-shape and counterfactual reasoning to material semantic additions without turning them into a universal checklist. Phase 4 keeps large standards and diff bodies out of the primary prompt: the primary resolves paths and scope, while independent Reviewers read the authoritative documents and execute the bounded commands.

### Review & Authorization

A structural self-check cannot replace independent review, and a comparison ending at `HEAD` misses work awaiting its first commit. Phase 1 owns the starting state; Phase 4 owns complete review input, finding classification, and the resolution loop. Preserve the distinction between pre-existing work and task changes even inside the same file.

Standards and Spec remain separate mandatory axes because primary-agent risk classification can itself be wrong. Their decision context preserves settled trade-offs without silencing evidence-based findings: a rejected branch can reopen for new evidence, contradiction, contract failure, or a previously omitted major risk. The same context makes the test decision reviewable from its actual evidence and limits.

Dispatch mechanics belong to `yjx-code-review`, while this skill requires both outcomes and supplies their common context. Phase 5 owns delivery authorization: invocation authorizes local commit and remote delivery by default after the required review and verification gates. Project rules and explicit user direction may withhold or narrow a specific step, and the skill must stop at that exact boundary. Successful automated review remains evidence rather than project-required human approval; when a project requires human review, automated review cannot satisfy that requirement.

## 3. Maintenance Validation

Check the changed runtime text against these questions; use the scenarios to expose ambiguity rather than to prescribe exact wording.

- Do leading terms have enough meaning to guide decisions without recreating incident-specific bans elsewhere in the pipeline?
- Do descriptions, completion criteria, and maintenance examples agree on which statements are principles and which are delivery gates?
- Are concrete techniques confined to explanatory examples unless needed to make a gate executable?
- Are existing project assets, causal scope, workspace context, and authorization boundaries preserved?
- Does Test Value Admission remain consistent with its behavioral branches: red-green changed behavior and green characterization for behavior-preserving refactors, with `No new test` available only when no new, modified, or existing candidate passes?
- Does presentation-only work use lightweight verification without candidate enumeration, a complete `No new test` justification, or manufactured red-green evidence, while mixed changes retain admitted behavioral evidence?
- Can only an explicit direction or project rule requiring appearance automation open that testing scope, without bypassing the four admission conditions or silently ignoring a conflict?
- Do browser inspection, existing visual-test handling, completion criteria, and review inputs agree on the presentation-only path and its disclosed limits?
- Does every admitted behavior slice require a target-specific red result before its related business implementation, with commands, results, and order available to reviewers?
- Does every behavior-preserving refactor with an admitted characterization candidate record green evidence before and after the refactor, while a refactor without such a candidate uses complete `No new test` evidence?
- Does the `No new test` path remain evidence-bearing and reviewable?
- Do authorized test-order overrides remain distinguishable from missing red-green evidence, with source, scope, and substitute verification recorded?
- Does the review gate start every subagent with a fresh context window (do not fork the current conversation), and retain the complete final change set, blocker disposition, independent re-review, and incomplete status when review cannot execute?
- Does the skill keep its established section-heading and terminology conventions consistent, execute runnable verification directly within agent authority, lead delivery reports with the completed outcome and verification entry without chronological recaps, report verification/delivery blockers with location, observed error, confirmed-or-unknown cause, and minimal next action, and remain manually invoked and independent of a particular programming language or application architecture?

| Scenario | Expected assessment |
| --- | --- |
| One implementation behind an interface that isolates storage changes | Evaluate the isolation benefit; implementation count alone is not a defect. |
| A helper or interface exists only to expose a convenient test seam and carries no production responsibility | Test convenience is insufficient justification; adapt verification to the production design and assess any review finding under Phase 4's Finding Classification rules. |
| A small helper owns a stable domain decision or frees callers from duplicating meaningful domain knowledge | The production responsibility justifies the indirection; line count alone is not a defect. |
| A proposed regression test fails only to compile because it assumes a nonexistent API | Reject it: the failure is unrelated to the business defect. |
| A new behavior needs a public declaration before its test can run | Permit only the minimum declaration or explicit unimplemented placeholder, then require the running test to fail on the missing behavior before business implementation. |
| A later back-test against the old implementation passes | Count it as regression evidence, not proof that the test was written and run before implementation. |
| The red command or its order cannot be located | Fail the verification gate and keep the task incomplete unless an authorized override or complete `No new test` decision applies; disclose the evidence gap. |
| A project rule or explicit user direction explicitly requires a different test order or waives red-green | Label it an `authorized override`, record the exact source and scope, run substitute verification, and do not treat ordinary implementation authorization or a lower-priority user direction as sufficient. |
| A project rule or explicit user direction requires TDD or test-first development | Also follow `/tdd`, including seam confirmation; the bounded default red-green loop does not replace that requirement. |
| Required red-green or refactor-green evidence is missing without an override or complete `No new test` decision | Fail the verification gate and keep the task incomplete. |
| A behavior-preserving refactor has no characterization candidate that passes admission | Use complete `No new test` with substitute verification and disclosed limits; do not manufacture a low-value characterization test. |
| A scheduler test succeeds by returning before it reaches nil collaborators but never observes the business outcome | Reject it: control-flow survival does not independently verify the contract. |
| No new, modified, or existing candidate test can observe the stable business result without unjustified production seams | Record `No new test`, run existing and substitute targeted checks, and disclose the remaining limit. An existing candidate that passes admission still requires the applicable red-green or refactor-green evidence even when no test file changes. |
| Typography, colors, or spacing change without changing functionality | Use `Test admission not triggered` and lightweight verification; do not manufacture style assertions, red-green evidence, or a complete `No new test` argument. |
| A minor overflow leaves content readable and controls usable, with no confirmed requirement violation | Assess the actual result through relevant inspection; overflow alone is not a regression or blocking finding. |
| A CSS-only overlay change blocks a required click or keyboard operation | Treat the affected interaction as functional behavior, use its applicable admission and evidence path, and verify the user outcome rather than exact geometry. |
| A task changes both form submission behavior and visual spacing | Retain admitted behavioral evidence for submission and lightweight presentation evidence for spacing; neither path substitutes for the other. |
| A design reference or accessibility label is used to justify new pixel, color-value, or exact-size assertions | The label does not authorize appearance automation; preserve meaningful behavioral contracts without freezing their visual mechanism. |
| An existing visual test fails after a confirmed appearance change | Run required checks, distinguish obsolete appearance expectations from actual regressions, and justify any assertion update from the changed requirement; its presence or failure does not force new style assertions or test-first evidence. |
| A user or project rule explicitly requires screenshot or computed-style automation | Permit that testing scope subject to all four admission conditions; if a required check cannot pass admission, disclose the conflict and keep verification incomplete pending clarification. |
| Browser inspection cannot execute for presentation-only work | Report the specific gap and actual substitute evidence and limits; do not claim inspection occurred or demand style tests solely to fill the gap. |
| Tests are reorganized during a behavior-preserving refactor | Check behavior and effective coverage, not one-to-one test correspondence. |
| Confirmed requirements remove an old rejection condition | Verify the replacement behavior and still-valid boundaries; the old assertion may be retired. |
| An assertion is weakened only because it fails | Treat as an evidence-integrity blocker. |
| A style preference or architectural label is the only finding | Do not turn it into a blocking defect. |
| An architectural change duplicates an invariant across independently changing callers | A blocker needs concrete evidence of the maintenance or correctness consequence. |
| Task changes are uncommitted, new, or mixed with pre-existing work | Review the full task changes with context, not just committed history. |
| The primary labels a change low-risk and proposes skipping one review axis | Run both Standards and Spec reviews; primary risk classification does not reduce the gate. |
| A Reviewer prefers a previously rejected architecture but has no new evidence or contract failure | Keep the branch closed and review the implemented contract. |
| A Reviewer flags `No new test` solely because the diff contains no new test file | Reassess the supplied evidence and limits; file absence alone is not a finding. |
| A Reviewer demands a complete `No new test` argument for a presentation-only scope | Assess the recorded scope and lightweight evidence instead; absence of behavioral test admission is intentional, not a missing red-green gate. |
| Independent review cannot execute, or a blocker remains disputed | Keep the task incomplete until the review gate is satisfied. |
| The current branch is `main`, `master`, a release branch, or remotely protected, and project rules permit local commits | Commit locally on that branch after review; branch names and remote protection do not redirect the work. |
| The checkout is detached, or project rules require a different branch | Read the repository naming policy and establish the approved branch before editing; if edits are already present on a detached checkout, create the approved branch before committing and preserve the full starting diff. |
| The user directs the skill to leave changes uncommitted, or project rules prohibit local commits | Preserve the working state and produce the delivery report. |
| No project rule or user instruction limits remote delivery | Push, create or update the pull request, wait for required checks, merge, and verify the merged state before completion. |
| A project rule requires human review before commit, push, pull-request creation, or merge | Stop at the named boundary; do not infer a broader restriction, and report the exact pending action. |
| A project requires human approval but automated review passes | Automated review is insufficient; preserve the changes and wait at the project-defined human approval boundary. |
| Remote delivery fails because of permissions, conflicts, failing checks, or infrastructure | Keep the task incomplete, preserve recoverable state, and report the concrete blocker and next action. |

## 上游来源与更新记录

来源：[Matt Pocock / skills 的 `implement`](https://github.com/mattpocock/skills/tree/4ae2317ddb22b046e26455e4f9c9b3aaaf62212d/skills/engineering/implement)，上游路径为 `skills/engineering/implement/`。本 skill 为其概念与工作流的个人演进/替换版；此记录不声明存在 Git fork 或可直接文本合并的关系。

- **最初参考版本：未知，未钉版本。** 仓库演进映射及引入历史能支持来源关系，不能确定当时参考的上游提交；不使用当前版本倒填历史。
- **本次对照快照（2026-11-01）：** 上游提交 `4ae2317ddb22b046e26455e4f9c9b3aaaf62212d`，本路径目录 Git tree `4804b466ab26c9b9d8d42917547db133d1f20a9f`。通过 GitHub Git Tree API 核实；这只是今后的可复现对照点，不是最初派生基线。
- **截至 2026-11-01，行为评估尚未建立。** 当时仅核对来源与路径/目录指纹，没有将上游全文与本地逐项比较，也没有据此吸收新行为。后续实际评估见下。
- **本地演化依据：** 本文件原有设计理由、维护检查与本仓库 Git 历史；来源补齐不改写这些既有取舍。

后续维护时，固定待比较的上游提交，核查相关变化与本地取舍，再记录日期、版本、核查范围、采用内容和理由、暂缓/不采用原因及验证限制。分别维护已核查和已吸收的范围；未知历史保持未知，不直接覆盖本地工作流。

| 日期 | 核查范围与版本 | 实际吸收 |
| --- | --- | --- |
| 2026-11-01 | 来源、路径及上述对照快照的目录指纹；未做行为增量评估 | 仅补来源维护记录，未吸收上游行为变更 |

### 2026-11-09 首次能力评估

固定上游仍为 `4ae2317ddb22b046e26455e4f9c9b3aaaf62212d`，与来源快照相同，无快照之后的提交增量。首次全文对照上游 `implement/SKILL.md`、入口配置与本地正文、维护记录和入口配置；不将历史来源核对当作行为评估。

- **已采用 I1（2026-11-09）：实施前核实 ticket 身份。** 上游 [6d6a5b9](https://github.com/mattpocock/skills/commit/6d6a5b9072f47ee7ba1d972d8ce0ee98b7ed4394) 要求读取传入的工单引用并展示标题，歧义时澄清。首次评估发现本地 Contract 尚未显式要求解析引用、读取正文。用户确认方案并指示实施后，已在 [SKILL.md](SKILL.md) Phase 1 Contract 补充该条件规则；完整运行要求以正文为准。收益是降低跨项目同号、陈旧转述或只看标题开工的风险；成本是引用场景的必要读取，不增加 tracker 写权限或改变交付授权。
- **已有覆盖/保留取舍：** 当前上游的 tdd、定向验证、code-review 和 commit，由本地证据准入、两轴独立评审、完整工作区范围与项目交付边界承接。不恢复无条件全量测试、固定测试 seam 或无视项目规则的当前分支提交。
- `implement-spec` 的 DAG 编排不塞入本技能；本仓库已有 `yjx-issue-flow` 承接，对照说明见其维护记录。

首次评估之后，I1 经独立方案审查、用户明确实施指令后落地；验证限于静态文档审阅、一致性和链接检查，未运行模拟行为测试，也未执行产品实施或 Git 交付。后续从上述版本比较 `implement/` 的增量，I1 不再作为待采用项。

### 2026-11-09 跨源高信噪比交付与验证直报规则吸收

借鉴 `ayghri/i-have-adhd` 与 `panda850819/i-have-adhd-zh-tw` 的高信噪比交互与自主闭环原则，经用户对齐确认后合入 Phase 3 与 Phase 5：
- **权限内自主执行检查：** Phase 3 Bounded Verification 明确在已建立的工作区与授权范围内直接运行可执行的编译、测试与验证命令，不把可安全运行的检查留给用户代跑。
- **失败与阻塞客观直报：** Phase 3 与 Phase 5 在检查失败或远程交付受阻时，直接输出失败位置（`file:line` 或命令）、已观察到的报错信息、已确认原因（若未知则明确标明未知）及最小修复或下一步可恢复动作。
- **交付报告结果先行：** Phase 5 交付报告首行直接呈现已完成的可观察功能结果、立即可运行的验证入口与交付终态，省略按时间顺序复述的过程流水账与首尾客套。同时修正第 3 节维护检查中与中英混排正文失实的纯英文检查项。

## 2026-12-09 上游增量核查

对照 [mattpocock/skills 的本次增量](https://github.com/mattpocock/skills/compare/4ae2317ddb22b046e26455e4f9c9b3aaaf62212d...9169c92c5e536f285f006f878095963b4afc675e)，范围为 `skills/engineering/implement/` 与相邻 `code-review/SKILL.md` 的变更，核对本地 Contract、评审基线及交付门禁。

- **已吸收 I2：读取工单指向的正式规格。** [f56eded](https://github.com/mattpocock/skills/commit/f56ededbf47d58775d2f18985744a6b0b7b06cb9) 要求取工单时同时获取关联规格。同日经用户批准，已在 [Phase 1 Contract](SKILL.md#phase-1范围与基线) 补充：工单明确引用具有规范效力的规格文档时，同步读取相关条款与跨票约束并作为 Phase 4 评审依据；无法读取时按现有歧义分支处理。仅静态核对，未做模型行为验证。
- 保留先完成独立审查再进入提交的本地门禁。上游扩大评审到未提交及未跟踪改动，本地 Phase 4 已要求覆盖全部待交付改动；不改变提交顺序。
