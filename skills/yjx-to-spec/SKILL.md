---
name: yjx-to-spec
description: 检查就绪度，将已对齐的讨论或决策产物编译并发布为领域原生 specification，含明确 contract、变更边界与可验证验收。
disable-model-invocation: true
---

# yjx-to-spec

把已达成共识的 destination 编译为 specification，并在项目配置的正式存储目标创建或更新。调用本 skill 即包含创建与发布，不设额外草稿审批步骤；但调用本身或上游声明“讨论完成”，均不构成输入已就绪的证据。

specification 描述承诺结果、contracts、变更边界与验证依据，独立于上游对齐工具与下游实施流。本 skill 不修改应用代码，也不创建、更新或执行 implementation tickets。评审或修改本 skill 前先读 [MAINTENANCE.md](MAINTENANCE.md)（普通执行不读）。

## 1. 固定请求基础

- 阅读对话、决策与引用产物，明确预期结果、已同意范围，以及这是新需求还是修订。
- 检查环境既有 contracts 与约束：软件任务读项目说明、领域词汇、ADR 与相关现有测试；其他领域取等价证据。
- 从项目说明或 `docs/agents/issue-tracker.md` 确定正式存储目标与 canonical triage 约定；缺失时不发明 tracker、目标或 label。
- 修订时凭明确路径、Issue 引用或可靠项目关联定位并读原 spec（仅标题相似不足以确认），替换前遵守 [存储、修订与发布验证](references/storage-and-revision.md)。

推理时区分 **confirmed choices**、**verified facts** 与 **inferences**，为关键决策、派生约束和剩余选择提供足够依据（无需逐句加 provenance 字段或输出分类台账）。批准提案不把 Agent 推导变成用户 requirement 或 verified fact。保留已知决策理由与实际讨论过的 rejected alternatives；无此历史时留空或说明未记录，不虚构过程。

## 2. 生成前检查就绪度（硬门禁）

整体检查请求交付物（多份 spec 时含共享承诺）：目标、范围、外部可观察行为、关键约束与验收依据必须清晰、有证据支持且一致。

- 仅当剩余选择既不改变上述承诺、也不依赖未解决关键承诺时，才可留作 **implementation freedom**；称其为“parameter”或改动小均不证明安全。不明确的影响须用证据调查，不用 Agent 自行选定关键设计代替对齐。
- 仅在有证据支持时写数值边界；虚构区间并不比虚构数字更安全，有效自由度无需强行填值。
- **缺口即停**：若重大缺口、冲突、缺失证据导致无法确认就绪，或缺失发布前置条件，必须在生成/修改前停止——简洁局部地说明未生成 spec、列出 blocker、依据及所需决策/证据，不产草稿或占位 spec、不改旧 spec、不加 ready label、不自动启新一轮访谈或 workflow。
- 就绪声明只陈述实际检查结果，不填预设完成百分比，也不宣称已解决全部开放选择。门禁通过后直接继续。

## 3. 按实际领域编译

标题、label 与正文用用户沟通语言，保留字面 protocol identifier 与 document marker。按主题组织结构，可合并或省略不适用章节，但不可省略必要承诺：

- **问题与结果**：需改变什么、承诺结果、范围内能力与明确排除项。
- **Contracts 与行为**：消除重大歧义所需的公开实体、接口、交互、生命周期转换、失败行为或物理/流程约束；引用权威 contracts 并写确切变更，不复制完整定义、不放私有 helper/可运行实现，优先直接领域描述而非套用冗长 user stories。
- **变更边界**：允许变化的能力、行为与 contracts；把预期模块或文件标为非穷尽影响位置（区分已检查与预测），不将其当作物理白名单。
- **不变量与禁止项**：保护性要求集中在一处；遵守用户、治理或设计确立的明确物理限制并写依据；越界须重新对齐。
- **决策与 implementation freedom**：保留已确认决策及已有理由，写清有依据的剩余自由度及其约束。
- **验收与验证**：写清必要行为、重要失败场景、不变量检查、观察点、前置条件与可复用检查方法。优先合适现有观察点与先例，测试承诺行为而非冻结私有实现，不强制绑定单一 framework 或最高测试层；缺现有测试不阻塞 spec（说明新增验证能力及影响，不静默加产品接口）。按清晰度选 scenarios 或紧凑矩阵（不双写）；明确已检证据与待实施/验收项。

按领域选用表达（软件用 typed interfaces/schema/错误契约/状态表，实体用图纸/材料规格，运营用责任与升级规则），仅为真实需要而写，不虚构 schema、尺寸、公差或时间值。

候选 multi-spec initiative 在定结构或发布前读 [多规格组织](references/multi-spec.md)；拆分文档不等于授权拆分 implementation tickets。

## 4. 稳定文档身份

本 skill 创建或更新的每份正式 specification（含 master 与各 sub-spec），首个非空行必须是无缩进的独占整行标记（允许 UTF-8 BOM、前导空行与 LF/CRLF；正文/引用/代码块中举例不算声明）：

```markdown
<!-- yjx:spec -->
```

该标记仅声明文档类型，不表示就绪、批准或实施进度；后续章节可使用原生语言与灵活结构，无需固定编号或 "Readiness Radar"。历史规格迁移与 `yjx-gh-kanban` 兼容边界见 [存储、修订与发布验证](references/storage-and-revision.md)。

## 5. 发布、修订与验证

在正式目标（Local Tracker 或 Remote Tracker）创建、原地修订、处理临时上传文件及执行发布后回读验证，全部遵循 [存储、修订与发布验证](references/storage-and-revision.md)。
