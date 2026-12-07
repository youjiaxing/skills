# 台账、落地回查与改进介质分流

本参考在 [SKILL.md 第 3 节](../SKILL.md) 评估修改落点、读写跨会话双账本或执行建议落地回查时加载。

## 跨会话双账本与防膨胀边界

台账仅管理过程改进的弱候选、决策与落地回查，不存知识正文或覆盖缓存。`>= 2` 独立会话门槛用于改进弱候选晋升，不套用到已有可靠依据的知识；知识按 [知识筛选与沉淀](knowledge-capture.md) 进入已有真源。同源已拒绝建议仍受 `rejectedKeys` 约束，不能换成“知识”名称重复推销。

统一由确定性脚本 `scripts/retro-ledger.mjs` 管理状态（默认位于 `~/.yjx-retro/`，可通过环境变量 `YJX_RETRO_STATE_DIR` 覆盖，按 `global` 与项目哈希分片，不写入业务仓库）。**严禁由模型直接读写或编辑台账文件**；脚本使用原子文件锁、临时文件原子替换及 `(patternKey, sessionId)` 幂等计数，支持多个并行 `yjx-retro` 会话同时操作。

1. **前置查询（只读压缩切片）：**
   ```bash
   node "<skill-dir>/scripts/retro-ledger.mjs" query --cwd "<workspace>" --format md
   ```
   Markdown 输出按 `--limit`（默认 10）展示最近 `applied`（落地回查）、`Candidates Ready to Promote`、`Active Weak Candidates`，以及前 20 条 `Rejected Fingerprints`；`--format json` 中 `followThrough[]`、`readyCandidates[]`、`activeCandidates[]` 与 `deferredItems[]`（延后项仅在 JSON 返回）均受 `--limit` 约束，`rejectedKeys[]` 返回保留期内的全部指纹（已拒绝项默认 180 天滚动保留、单作用域至多 200 条 LRU，不向用户反复推销，除非本次出现新反证或用户显式要求重审）。
2. **弱信号暂存与晋升：**
   单次会话证据不足以立刻改正式规则或 Skill 时，记录为候选（非高危安全条目默认 60 天未复发自动过期，单作用域上限 50 条 LRU）：
   ```bash
   node "<skill-dir>/scripts/retro-ledger.mjs" record-candidate --pattern-key "<slug>" --summary "<不超过200字短述>" --session-id "<id>" --scope "<project|global>" --cwd "<workspace>" [--file "<relative-path>"] [--safety]
   ```
   当不同独立会话累积达 `>= 2` 次（或属高危安全红线 `--safety`），自动进入正式修改提案。
3. **决策落地记录：**
   用户确认延后或明确拒绝后即可写入最终状态；确认采纳实施的条目须待改动验证及 [SKILL.md 第 4 节](../SKILL.md) 要求的必要独立评审闭环（在单层执行与轮次上限内完成实质缺陷归零，或对低风险小修/极端合成边界按规定自测披露，或对未决异议项经用户拍板）后再记为 `applied`（`applied` 与 `rejected` 会自动将同 `patternKey` 从活跃候选池移除）。涉及多个文件或工作区外路径时，逐个用可重复的 `--file` 登记真实路径，`--target` 只填主路径或简短摘要；写入后沿用相同 `--scope` 执行 `query --format json` 并按 `scope` 与 `patternKey` 回读核对，确认目标记录落位无误后再报告完成（`applied` 在 `followThrough[]`，含 `relatedFiles`、`missingFiles`、`unverifiedFiles`，不含 `decision`，需核对路径且 `missingFiles` 与 `unverifiedFiles` 均为空；`deferred` 与 `rejected` 分别在 `deferredItems[]` 与 `rejectedKeys[]`）：
   ```bash
   node "<skill-dir>/scripts/retro-ledger.mjs" record-decision --pattern-key "<slug>" --decision "<applied|deferred|rejected>" --summary "<短述>" --target "<目标摘要或主路径>" --session-id "<id>" --scope "<project|global>" --cwd "<workspace>" --file "<path-1>" [--file "<path-2>"]
   node "<skill-dir>/scripts/retro-ledger.mjs" query --scope "<project|global>" --cwd "<workspace>" --format json
   ```

## 前次建议落地回查（Follow-through）

若前置 `query` 返回了同作用域最近 `applied` 记录：

1. 检查目标文件或近期提交中是否仍能定位到对应规则/脚本；若找不到（或脚本已自动报 `missingFiles`），诚实记为 `missing`（未见落地证据），不得猜成已完成。
2. 对照本次会话（或 `yjx-retro-sessions` 的跨会话窗口）过程，判断这条规则要管的情况有没有再次出现，以及出现后有没有少做冤枉活、有没有在无关任务上添乱。不要把「规则还在文件里」或「这轮没再报同样的错」直接记成有效：
   - 要管的情况再次出现，且目标浪费动作已减少或消失、也未见在范围外添乱：标为 `verified`。
   - 要管的情况再次出现，但同类纠错或绕过仍在，或能明确把多做的无用功连到这条规则：标为 `ineffective`。过程规则失效或有副作用时，优先提议精简、删改或下沉为确定性脚本/Hook；这与知识沉淀中「最近没用过不等于该删」不是同一标准。
   - 这轮根本没碰到它要管的情况：不要调用 `mark-followthrough` 写成 `verified`，保持原状态。
   ```bash
   node "<skill-dir>/scripts/retro-ledger.mjs" mark-followthrough --pattern-key "<slug>" --status "<verified|ineffective|missing>" --scope "<project|global>" --cwd "<workspace>" [--note "<简述>"]
   ```

## 整改介质分流（脚本/Hook 优先于加文字）

提出任何改进前，先判断问题是否属于**条件可机器判定、靠口头提醒仍反复漏跑或误改**的机械约束（例如：特定危险命令拦截、敏感/生成文件误编辑、提交或收尾前忘跑校验、固定格式检查）：

1. **跨宿主通用护栏优先**：优先建议新增或加固仓库内确定性脚本、`package.json` script、构建校验或 Git Hook，而非继续给 `AGENTS.md` / `SKILL.md` 追加提示词；**严禁为 Markdown、Prompt、Skill、`AGENTS.md` 等文本型文件创建模拟对话行为测试或对应单元测试**。
2. **宿主专属 Hook（仅条件匹配时可选）**：仅当确认目标工作环境运行 Claude Code（且项目使用 `.claude/` hooks 或 `hookify`）时，才可补充建议 `PreToolUse` / `PostToolUse` / `Stop` Hook 或 `.claude/hookify.<name>.local.md` 正则防呆规则；不得把单一宿主的 Hook 格式强加为通用前置条件。
3. **判断型规则才进文档四层**：需要结合上下文做语义权衡的准则，按主 `SKILL.md` 第 3 节四层作用域精确落位。
4. **常驻动作先看会不会添乱**：提议「结束前必须做 X」这类每次默认都要执行的规定前，先确认它是否经常适用、步骤是否完整；只在部分任务成立或不完整时，写成带条件的脚本/Hook，或写清适用边界，避免在无关任务上空转。

## 目标文件陈旧性与体量核查

向已有规则文件或 Skill 提议修改前，必须核查：

1. **体量与截断**：检查目标文件当前字节数/行数及适用宿主的上下文预算（如 Antigravity 单规则文件上限约 24,000 字节、Skill 正文建议控制在 500 行内或拆分到 `references/`）；接近上限或已显臃肿时，优先提议精简合并旧条文、清理冗余或按作用域拆分，而非继续追加。
2. **涉及区段陈旧性**：核对本次修改所涉区段引用的本地路径、脚本命令和依赖名称是否仍真实存在；若已失效或断链，一并提议清理或修正，不向已废弃结构继续打补丁。
