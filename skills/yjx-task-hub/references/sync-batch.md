# 批量同步准备

`sync-plan` 统一消费本轮已读取的 Notion MCP 与 TB CLI 响应，完成完整性校验、标准化、候选分组和逐项计划。它只操作本地协调器，不访问外部服务；写入仍遵循[本地写入协议](operations.md#计划与外部执行)。适用于无过滤、全字段且完整返回的 Notion rows；rows 超过容量或改用 view 时走低层协议。

## 收集与提交

项目工单库的 `projectInventories` 输入、逐项刷新和个人候选去重见[模块关联工单同步](project-tb-sync.md)。已绑定工单库时必须提交对应的完整清单。

读取 Notion schema 与完整 rows 后，先按[批量响应落盘](operations.md#批量响应落盘)通过文件 API 保存原始响应，完成 JSON 解析核对，再使用可复用收集器；收集器命令只传路径：

```text
node <skill-dir>/scripts/collect-tb.mjs --file <私有输入.json> --output <新建私有输出.json>
```

输入为 `{notion: {schema, request, rows}, autoCompleteOnTbEnd: true或false}`；三个 Notion 字段沿用下表的原始响应与请求形状。收集器读取同一私有配置，只读获取 TB 身份、完整发现分页、详情和映射，输出可提交 `sync-plan` 的完整输入。输出文件须不存在，用后删除。它不取锁，不写 TB/Notion，不替代会话核验和收尾；日常同步在已取得的同步会话内使用。

Windows 调用官方 `teambition.cmd`，macOS/Linux 调用 `teambition`；参数经 stdin 传递。CLI 失败、分页断裂或详情缺失时不生成输出。未知日期、迭代等语义缺口仍交 `sync-plan` 判定。输出仅有身份白名单，其他业务响应按下表保留，须存仓外私有目录。

先验证 Notion MCP 与 TB CLI 可调用并 `start --sync`。核对配置、任务指定的 `autoCompleteOnTbEnd` 策略和 pending，读取 Notion schema、完整 rows、本人身份与全部 TB 发现页。按完整清单来源与 watchedTasks 收集详情，并为活跃新候选重读详情；查询按 ID 去重、分批，状态及迭代映射保留所属项目。陈年/忽略任务无需额外查状态。候选分组规则见[生命周期](sync.md#候选发现)。

把响应直接保存到仓库外私有临时 JSON 文件，提交 `hub.mjs request --session <token> --file <path>`，用后删除。不要手工摘取任务正文、身份字段或自己拼标准化快照；下表定义文件结构，Notion“响应”是工具原始返回（MCP envelope 的 `content[].text` JSON、`structuredContent`，或宿主直接给出的对象）；TB“响应”是 [TB CLI](sync.md#tb-读取入口) `--json` 的原样 stdout 对象（旧 MCP envelope 仍兼容）。都不是已经摘出的 `result`。

| 字段 | 形状与来源 |
| --- | --- |
| action | `"sync-plan"` |
| autoCompleteOnTbEnd | 本任务策略的显式 boolean，必须与配置一致；配置未设置表示 false |
| identity | 从 `user.me` 响应只取 `{userId, name}`；原始响应含联系方式等其他字段，整段粘贴会被拒绝 |
| notion.schema | fetch 配置数据源的响应，含绑定一致的 `<data-source-state>` |
| notion.request | 实际 rows 请求的 data：`{mode:"rows", data_source_url:<绑定URL>, limit:100}`；不带 filter 或 filter_properties |
| notion.rows | rows 响应，必须 results 数组、has_more:false、未截断且无 next_cursor；超过容量不可声称完整 |
| discovery.request | 实际发现请求范围：`{roleTypes:"executor", tql:"isDone = false AND isArchived = false"}` |
| discovery.pages | `[{pageToken:null, response:<首轮响应>}, {pageToken:<前页nextPageToken>, response:<下一轮响应>}]`；首 token 为 null，末响应 nextPageToken 必须空串 |
| statuses | `[{projectId:<所属项目>, response:<project.tfs-query 响应>}]` |
| sprints | `[{projectId:<所属项目>, response:<project.sprint-query 响应>}]` |
| projects | `[{response:<project.query 响应>}]`，核实 uniqueIdPrefix |
| members | `[{response:<member.query 响应>}]`，非本人负责人姓名映射 |
| details | `[{taskIds:[<本批请求ID>], response:<task.query 响应>}]`，只接受声明范围内的任务 |

映射使用精确 ID 查询，所有映射批次须 `result` 数组，`code` 存在时为 200，`nextPageToken` 为空串或不存在；状态/迭代响应缺少 projectId 时由批次补入，返回的项目若冲突则拒绝该批。无须查询的映射字段仍传空数组。详情同样检查业务成功与 ID 唯一匹配，缺少任何应刷新任务时该项报错。有 uniqueId 但项目前缀不唯一时不生成该项计划。

Notion 页 ID 从 rows 的页面 URL 提取，按 schema 保留所有可写属性及 date 展开字段，省略的空字段规范为 null；按类型和 readOnly 标记排除计算/系统属性，未知属性类型停止批量准备。每个实际计划的补丁须属于可写 schema，初始化截止日期须有可写 date 字段。自定义 url/id 使用 userDefined 列；受控同步字段只在 inventory 入口解码一次。人工属性保护与写前/写后回读要求保持原协议。

## 消费摘要与结束

返回值只含核实后的身份白名单、清单数量/重复冲突、覆盖率、无变化 key 及提示、实际变化计划（planId/key/pageId/type/properties/notices）、逐项 errors/warnings，以及候选分组、标题/链接和时间未知项；不返回原始任务正文、认证字段、计划 before/next 或完整 Notion 行。

- `unchanged`：已确认本地基线，无需 prepare 或外部写入。
- `changes`：仅生成计划；逐项走 `prepare → dispatch → MCP → 回读 → commit`。自动独立候选的既有收录规则仍有效，prepare 的 confirmed 记录该授权。
- `errors`/`warnings`、重复来源、待决候选或时间未知项：保留缺口，本轮不可提交 sync-attest。单条发现数据异常不阻断已核实的跟踪项刷新；任一自动候选详情缺失、失效或父任务变化时，本批全部自动新建暂停，重读发现列表后重新分组。未知迭代不覆盖 Notion 原值。pending 按原门禁阻断对应事项，其他项继续。
- `readyToAttest:true`：当前本地覆盖和计划均已完成；调用方仍须核实外部证据后显式提交 sync-attest。false 不是写入许可或自动重试指令。

修复缺口或完成用户决策后重新提交本轮完整响应给 sync-plan；低层 inventory 会清除本批准备标记并重置覆盖，改用低层协议时须自行完成同样的外部核实。按[持锁会话协议](operations.md#持锁会话与标准输入)收尾。
