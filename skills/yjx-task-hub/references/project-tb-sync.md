# 模块关联工单同步

用于已授权的项目内 TB 工单库。一张工单一行，以 `来源标识=TB:<taskId>` 去重，`所属模块` 为指向模块数据源的关系。工单保存 TB 状态、负责人、完成和归档事实；模块开发阶段、文档和总单个人状态仍按项目证据维护。

## 发现与完整读取

每次 TB 同步先 `hub.mjs status --project`，从项目绑定中定位 `modules-source`、`tb-tasks-db`、`tb-tasks-source`。没有工单库的项目跳过。逐个 fetch 项目根、工单库和模块数据源核对父链与 schema，完整读取无过滤全字段 rows；超过 100 行时使用 view 完整分页后按低层协议处理，不假定短页完整。

工单库字段：工单（title）、来源标识（text）、来源链接（url）、TB状态（text）、负责人（text）、已完成/已归档（checkbox）、所属模块（relation）。双向关系让模块页直接显示关联工单。来源归属以 Notion 当前记录为准，本地只保存已核实的资源身份；创建提交的稳定资源 key 为 `tb:<taskId>`。

## 采集、刷新与覆盖

向收集器输入附加 `projectInventories` 数组，每项为 `{projectId, schema, request, rows, modulePages}`：schema 为工单源 fetch 原始响应，request 是实际 `{mode:"rows",data_source_url,limit:100}`，rows 是完整无过滤原始响应；modulePages 是该项目全部已绑定模块页的 fetch 原始响应数组。收集器读取所有已绑定工单的最新详情，包括已完成、归档和不再本人负责的事项，并为活跃新单补查实际父链，结果放入 ancestorDetails。

在项目会话提交 `{...收集器输出, action:"tb-sync-plan"}`。返回 `keys` 与 `changes`；每项 changes 含 projectId/pageId/key/patch。先核对 changes，再逐项沿 [项目写入协议](project-operations.md)的 prepare、写前 fetch、dispatch、Notion 更新、回读、commit 执行。补丁仅维护 TB状态、负责人、已完成、已归档、来源链接；保留人工标题、模块归属和正文。无变化不写。未知写入保留未决，不重发。

工单全部刷新后重新完整读取工单库，将最新响应放回 `projectInventories`，结束项目会话，再启动个人完整同步。向个人 `sync-plan` 提交同批 TB 详情和项目清单：代码核对来源、关系、已绑定页面守恒及最新状态一致，已覆盖的工单从个人新候选中排除，不写忽略名单。项目清单遗漏、重复来源、绑定漂移或未刷新差异不允许宣称完整；项目未决操作也阻止最终 attestation，其余已核实个人事项可继续。

新单按模块正文中显式的 `[TB父需求 编号](https://www.teambition.com/task/<id>)` 链接核对归属。tb-sync-plan 的 intakes 列出本人负责、未完成、未归档、处于活跃窗口且父链唯一匹配已有模块的新工单；已有项目收录授权覆盖这类新单，无需重复询问。按 properties 创建到 sourceId，资源 key 使用 `tb:<taskId>`，仍逐项 prepare/dispatch/回读/commit。重新读取工单库后再提交个人同步；未完成 intakes 或 decisions 会阻止完整性声明，避免误入个人清单。

decisions 表示模块身份、日期或父链不足以确定归属，仅在当前会话报告具体缺口；不按标题猜测，不自行新建业务模块。没有匹配且已核实完整父链的新单继续走普通个人收录规则。模块内现有过滤视图会自动显示新关联记录，不重复建视图、改布局或填充说明。已有项目工单与个人清单重复时报告归属冲突，不自动删除用户记录。

完成仍须核对本轮 TB 分页、项目工单、个人清单、全部写入回执和锁释放。项目工单完结不自动结束模块或总单。
