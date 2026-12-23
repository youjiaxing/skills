# 台账、落地回查与改进介质分流

本参考在 [SKILL.md 第 3 节](../SKILL.md#3-筛选落点与知识收获) 评估修改落点、读写跨会话台账或执行落地回查时加载。

## 跨会话双账本与操作契约

原决策账本仅管理过程改进的弱候选、决策与落地回查，不存知识正文或覆盖缓存。`>= 2` 独立会话晋升门槛仅用于改进弱候选，不套用到已有依据的知识；同源已拒绝建议受 `rejectedKeys` 约束，不能换名重推。

[效果观察](effectiveness.md)由同一 CLI 单独存放，不参与晋升或核销。所有台账操作统一通过 `scripts/retro-ledger.mjs` 执行（状态默认在 `~/.yjx-retro/`，可用 `YJX_RETRO_STATE_DIR` 覆盖，不写入业务仓库），禁止直接手工编辑台账文件；参数与过期/上限策略见脚本 `--help`。

1. **前置查询**：
   ```bash
   node "<skill-dir>/scripts/retro-ledger.mjs" query --cwd "<workspace>" --format md [--pending-only] [--commit "<sha>"] [--touch "<path>"]
   ```
   `--format json` 额外返回 `deferredItems[]` 与完整保留期 `rejectedKeys[]`（无明确新反证或用户重审要求不重推）。本轮有明确改动文件或提交时，可重复传 `--touch <path>`、`--commit <sha>` 并配 `--pending-only`，聚焦尚未核销的旧 `applied` 条目。
2. **弱信号暂存与晋升**：单次证据不足以立刻改正式文件时记候选，不同独立会话达 `>= 2` 次或高危安全红线（`--safety`）自动进入提案：
   ```bash
   node "<skill-dir>/scripts/retro-ledger.mjs" record-candidate --pattern-key "<slug>" --summary "<不超过200字短述>" --session-id "<id>" --scope "<project|global>" --cwd "<workspace>" [--file "<relative-path>"] [--safety]
   ```
3. **决策记录与回读**：确认延后或拒绝后即可写入；采纳实施项须待验证与 [评审闭环](delivery-and-review.md#实施验证独立评审与台账闭环) 完成后再记 `applied`。**按“每条独立可验证的改动一个 `patternKey`”建档**（不把多项无关主题打包成一个大 key，避免后续 Follow-through 无法单独核销）；重复传 `--file` 登记全部真实路径（上限 50 个，溢出时返回 `truncatedFiles` 与 `warnings`），按需附 `--commit <sha>`；更新同一 key 且需重设文件清单时加 `--replace-files`：
   ```bash
   node "<skill-dir>/scripts/retro-ledger.mjs" record-decision --pattern-key "<slug>" --decision "<applied|deferred|rejected>" --summary "<短述>" --target "<目标摘要或主路径>" --session-id "<id>" --scope "<project|global>" --cwd "<workspace>" [--commit "<sha>"] --file "<path-1>" [--file "<path-2>"] [--replace-files]
   node "<skill-dir>/scripts/retro-ledger.mjs" query --scope "<project|global>" --cwd "<workspace>" --format json
   ```
   写入后用相同 `--scope` 执行 `query --format json` 核对落位：`applied` 在 `followThrough[]`（且 `missingFiles`、`unverifiedFiles` 均为空），`deferred` 在 `deferredItems[]`，`rejected` 在 `rejectedKeys[]`。

## 前次建议落地回查（Follow-through）

前置 `query` 返回同作用域最近 `applied` 记录时：

1. 核对目标文件或近期提交中是否仍能定位到规则/脚本；找不到或脚本报 `missingFiles` 时记 `missing`，不猜已完成。
2. 对照本次会话（或 `yjx-retro-sessions` 窗口）评估实际效果，不把“规则还在”或“没再报错”直接记有效：
   - **verified**：目标情境复现且浪费动作减少/消失，未在范围外添乱。
   - **ineffective**：目标情境复现但同类纠错/绕过仍在，或引发明显无用功；优先提议精简、删改或下沉脚本/Hook（不同于知识的“最近未用不等于该删”）。
   - **保持原状态**：本轮未碰到目标情境时不调用 `mark-followthrough`。
   ```bash
   node "<skill-dir>/scripts/retro-ledger.mjs" mark-followthrough --pattern-key "<slug>" --status "<verified|ineffective|missing>" --scope "<project|global>" --cwd "<workspace>" [--note "<简述>"]
   ```

## 整改介质分流（脚本/Hook 优先于加文字）

提出改进前，先判断问题是否属**条件可机器判定、靠口头提醒仍反复漏跑或误改**的机械约束：

1. **跨宿主护栏优先**：优先新增或加固确定性脚本、`package.json` script、构建校验或 Git Hook，而非继续追加提示词；文档/Skill 遵循仓库 `AGENTS.md` 测试禁令（不写模拟对话行为测试）。
   - **防过度工程边界**：护栏复杂度须匹配真实收益与输入分布；需要精确语法/结构判定时复用成熟解析器或运行时检查，不用手写正则/轻量词法器硬扛通用语言全部边角语法。
2. **宿主专属 Hook（可选）**：仅确认环境运行 Claude Code（且项目用 `.claude/` hooks 或 `hookify`）时，可补充建议 Hook 或防呆规则，不将其强加为通用前提。
3. **判断型规则进文档四层**：需结合上下文做语义权衡的准则，按 [SKILL.md 第 3 节](../SKILL.md#3-筛选落点与知识收获) 四层作用域落位。
4. **常驻动作先看添乱风险**：每次默认执行的规定须确认高频适用且步骤完整；仅部分任务成立时写成带条件脚本/Hook 或写清适用边界。

## 目标文件陈旧性与体量核查

向已有规则文件或 Skill 提议修改前，必须核查：

1. **体量与预算**：优先用目标仓库自带检查器；也可按名发现 `yjx-retro-sessions`，从其安装目录运行 `scripts/health-check.mjs --root <目标所属仓库>`。独立安装且未被检查器识别的 Skill 直接只读统计入口、描述与参考的体积。预警后先查重复和适用分支，再决定合并、删除或拆分。
2. **区段陈旧性**：核对所涉区段引用的路径、脚本命令和依赖是否仍存在；失效或断链一并提议清理修正，不向已废弃结构打补丁。
3. **跨层一致性**：对照贯穿当前任务的脚本、项目文档、`AGENTS.md` 与 Skill 同阶段规则（排除归档、交接快照、已标注覆盖项与只做目录的索引），清除多处抄录导致的模型、参数或门禁漂移。
