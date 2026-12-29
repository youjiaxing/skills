# 工作记录与快照接口

从已发现的 `yjx-context-guard` 安装目录运行 Node.js 20+：`node "<安装目录>/scripts/guard.mjs"`。标准输入为单个 UTF-8 JSON 对象，输出 JSON；非零退出先处理错误。正文作为数据传入，不执行内嵌命令。

PowerShell 使用单引号 here-string 或 `ConvertTo-Json -Depth 10 -Compress` 管道输入。每次指定 `op` 和 `workspace`（项目根绝对路径）。宿主已设 `T3CODE_THREAD_ID` 时省略 `thread`；未设时传可靠线程 ID 或显式任务绑定，不猜最近文件。

## 三层上限与保护规则

- **长度口径**：JS 字符串 `.length`（UTF-16 码元）。
- **自动卡上限**（作用于 `start`/`restore`/`resume`/`update`/`finish` 触碰的槽位）：`invariants <= 1500`、`control <= 1000`、`body <= 4000`。超限拒写，退出码 1、原记录不变。
- **`invariants` 防误洗**：允许 `""`，拒非空纯空白串（`invalid_invariants`）；常规 `update`/`finish` 省略即保留，改为不同值须带非空 `invariantsReason`（`invariants_reason_required`），只传 `invariantsReason` 报错；`resume` 禁止传 `invariants`。
  - `invariants` 为整槽替换，追加新红线须保留未失效旧条目；清空或缩短超 50% 附 `invariants_cleared` / `invariants_shrunk` 预警。
- **保留标记禁注入**：所有用户可写槽位均不得包含匹配 `/<!--\s*yjx-context-[a-z0-9-]+:v\d+\s*-->/i` 的文本。
- **手动 `save` 不设硬拒写上限**：仅在 `body > 12000`（`body_large`）、`invariants > 1500`（`invariants_over_auto_limit`）、`control > 1000`（`control_over_auto_limit`）时返回 `warnings`。

## 操作清单

- `status`：返回当前 `task`、`version`、`goal`、`ended`、`updated`（空时 `task`、`version` 为 `null`）。`list` 列本绑定元数据。基于记录的写入必须传上次核对的 `task`、`version`。
- `read`：传 `task`、`version`。默认全量返 `{ ended, invariants, control, body, source, sizes, updated, warnings? }`；若旧记录 `body > 4000`，改返 `bodyPreview`（前 1000 字）+ `bodyTruncated: true` + `length`。
  - 传 `includeBody: false` 省去 `body`（不得与 `offset` 共用）；传 `offset` 按 2000 单位返 `{ excerpt, length, hasMore }`。
- `start`：传 `goal`、`control`、可选 `invariants`（默认 `""`）、可选 `body`（默认 `""`）。校验全部三槽上限。
- `update`：优先整格传精简 `body` 覆盖；`changes`（`[[唯一原文, 替换文本], ...]`）保留小改；`append` 仅作受 `4000` 上限拦截的语法糖。`body` 禁与 `changes`/`append` 共存。旧超长 `v1` 记录若未触碰 `body`（只改 `control` 或 `invariants`）则放行并附 `legacy_body_over_limit`；一旦改 `body` 必须压回 `<= 4000`。
- `resume`：仅接收 `target`、`targetVersion`、`control`（误传 `body`/`invariants` 等报 `unexpected_field`），仅校验新 `control <= 1000`，豁免旧超长 `body`/`invariants`。
- `finish`：`control` 必填且 `<= 1000`。未改 `body` 时豁免旧超长 `body`；改 `body` 须 `<= 4000`；改 `invariants` 须带 `invariantsReason` 且 `<= 1500`。
- `inspect`：传 `source`（快照绝对路径）返 `{ version }`，不写元日志。
- `restore`：传 `source`、`sourceVersion`、`goal`。脚本零重抄登记 `source: { path, version, savedAt }`，不搬入源正文，`body` 默认 `""`（禁无 `body` 时传 `changes`/`append`）。
  - `v2` 未传 `invariants`/`control` 时原样摘取（超限报错）；`v1` 剥离固定尾行元信息后摘取 `control`（失败须显式传）；无标记旧文件须显式传 `control`。新建记录覆写 `invariants` 无需 `invariantsReason`。
- `save`：导出 `v2` 四段格式快照（`snapshot:v2` -> `invariants:v2` -> `control:v2` -> `meta:v2` -> `body:v1`），永不覆盖、不改自动记录。
  - **有记录 `save`**（传 `task`、`version`）：默认继承 `invariants`（改须带 `invariantsReason`，不限 1500）；传 `fullBody` 交付完整正文（禁与 `changes`/`append` 共存，拒传 `body`）；未传 `fullBody` 沿用 `current.body`（若含 `source` 指针会附 `source_pointer_not_inlined` 提醒并在 `meta` 注上游路径）。最终正文须非空。
  - **独立 `save`**（省略 `task`、`version`，无需线程）：传 `control`、`body`（必填非空）、可选 `invariants`。禁传 `fullBody`、`invariantsReason`。
- `clean`：默认删除已结束满 7 天的本绑定记录，并在全局锁内裁剪 `metrics.jsonl` 满 30 天旧行（跳过损坏行）。只读返回三组最多 50 条的过期清单：`staleActive`（本绑定未结束满 14 天，含 `isActive`）、`staleSnapshots`（普通 `.md` 快照满 30 天）、`otherStaleBindings`（同目录其他无锁 `.json` 满 14 天，**不读他人内容**，仅返哈希前 8 位/文件名/字节数/天数）。
  - 显式删除参数（均须为 `>= 1` 安全整数）：`pruneStaleActiveDays`（配合布尔 `includeActive`，默认跳过 `db.active`）、`pruneSnapshotsDays`、`pruneOtherBindingsDays`（删前复核无 `.lock` 与非 symlink）。

## 最小更新示例

```json
{
  "op": "update",
  "workspace": "<绝对路径>",
  "task": "<已核对的任务 ID>",
  "version": "<读取时的版本>",
  "control": "<最新精简控制块>",
  "body": "<合并精简后的未落盘增量>"
}
```

## 存储、无正文元日志与锁

记录位于系统临时目录私有子目录（POSIX `/tmp`、Windows `LOCALAPPDATA/Temp`，权限 `0o700`），可能被系统清理。同目录 `<dir>/metrics.jsonl`（`0o600`）仅追加无正文事件（`at`、`op`、8 位 `binding`/`task`、`sizes`、`rejected`、固定枚举 `reason`、`invariantsChanged`、`warnings`），不含 `inspect`。

`metrics.jsonl.lock` 串行保护追加与裁剪，陈旧锁判定强制使用真实墙钟（`> 30s`），短暂重试超时仅附 `metricsWarning`，绝不阻断主操作或覆盖原业务错误。per-binding `<key>.json.lock` 遇残留须确认无写者且核实绑定后才可清理；无法确认则保留并报告。
