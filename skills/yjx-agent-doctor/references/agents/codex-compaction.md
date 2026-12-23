# Codex 远程压缩与缓存核查

从 [Codex 适配](codex.md#压缩与缓存用量) 按需读取。用于判断压缩协议是否启用、某次压缩是否报告缓存命中；只读核查不发送模型请求，真实压缩实验沿用任务授权。

## 设置远程压缩

先核对实际 Codex CLI 版本、用户级配置及宿主启动参数。宿主显示名称不一定是 `model_provider` ID；以下 `custom` 要替换为实际 ID。在现有 Provider 表内增加点号键即可：

```toml
[model_providers.custom]
capabilities.remote_compaction = "v2"
```

这行等价于单独的 `[model_providers.custom.capabilities]` 表下写 `remote_compaction = "v2"`，两种写法择一。保留已有地址和凭据，不为开启压缩更改认证方式、WebSocket 开关或模型目录。CLI 临时覆盖为 `-c model_providers.custom.capabilities.remote_compaction=v2`；持久配置优先按用户现有管理方式修改。

Codex CLI 0.177.4 已验证接受该配置。`v2` 在 Responses 请求中发送 `compaction_trigger`，上游须返回 `compaction` 条目；仅能处理普通 Responses 对话或独立 `/responses/compact` 接口，不能证明支持本协议。配置接受、远程压缩完成、缓存命中是三项独立验收。保存后让目标运行进程重新加载配置，再用目标 Provider 的新会话验证；旧会话绑定问题见 [Provider 路由](codex-provider-routing.md)。

2026-12-15，Windows、T3 Code、Codex CLI 0.177.4、自定义 Responses 中转链路完成手动压缩并返回加密压缩条目，服务报告缓存命中。该实测仅证明这条链路可用，不代表所有中转站兼容，也不证明中转站收费已透传缓存折扣。切换运行时版本、上游或请求转换方式后，重新核对协议与实际记录。

配置语义参考 [官方配置说明](https://learn.chatgpt.com/docs/config-file/config-reference)；[0.174.0 协议定义](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/model-provider-info/src/capabilities.rs) 与 [能力选择](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/model-provider/src/capabilities.rs) 是当时交叉核对的源码依据，不将该版本默认值当作所有版本的常量。

## 上下文归属与自动压缩

1. 在 T3 中按运行轮次定位手动消息和压缩事件。若中间有定时任务，对照任务前后两次手动运行及定时运行的 `providerThreadId`，必要时核对各轮绑定的原生会话 ID。前后手动运行绑定相同、定时运行另有绑定，说明手动消息接回了原会话。仅凭同一窗口内的显示顺序或压缩提示无法判断上下文归属。
2. 沿续接的会话查上一轮结束时的 `tokenUsage.usedTokens`，再核对两轮实际模型和窗口容量。当前轮可查原生日志的 `task_started.model_context_window`。若切换模型后窗口缩小到容不下原上下文，且本轮开始即压缩，可据此推断容量不足。窗口容量与自动压缩阈值可能不同，日志未明确触发原因时保留推断口径。
3. 按下节用目标轮次读取压缩请求的 `input_tokens`，与上一轮用量交叉核对。两者统计的是不同请求，数值接近只能佐证，不能单独证明会话归属或触发原因。

## 读取一次压缩的用量

从当前宿主发现技能目录，在目标所在本机运行 [只读脚本](../../scripts/codex-compaction-usage.py)：

```text
python "<技能目录>/scripts/codex-compaction-usage.py" --thread-id "<T3会话ID>"
python "<技能目录>/scripts/codex-compaction-usage.py" --thread-id "<T3会话ID>" --run-ordinal <运行轮次>
python "<技能目录>/scripts/codex-compaction-usage.py" --file "<原生rollout.jsonl>"
```

`--thread-id` 选择最近已完成的压缩事件，用该轮次的 Provider 绑定定位原生日志，并限制在运行起止时间内；不以当前活动绑定替代历史绑定。`--file` 选择该文件最后一次压缩，文件范围由调用者确认。目录默认取 `T3CODE_HOME`、`CODEX_HOME` 或用户目录，可用 `--t3-home`、`--codex-home` 指定；独立 Codex home 必须对应目标原生会话。脚本只查询 SQLite、流式读取日志，不修改配置或会话。

核查顺序：

1. 取目标 `compacted.compaction_response_id`，与 `token_usage_record.response_id` 匹配；独立记录缺失时可用同 ID 的 `compacted.latest_token_usage_record`。核对原生会话身份及内嵌、独立用量一致性。
2. 只读该请求的 `usage`，不用整会话累计值或普通聊天请求的用量替代。输出原始文件与行号，保留可追溯位置。
3. 缓存命中率为 `cached_input_tokens / input_tokens × 100%`，未命中输入为两者之差；零输入不计算比例。缓存字段缺失时返回 `cache_usage_status: not_reported` 和 `null`，不能解读为未命中。
4. `remote_compaction_evidence: encrypted_compaction_item` 表示记录包含加密压缩条目；`not_identified` 表示未从该证据确认远程协议，不直接断言为本地压缩。上游返回的用量与实际收费分开核验。

同日核查的 Codex CLI 0.174.0 记录中，压缩后的普通 `event_msg.token_count` 保留了旧累计值，部分最近用量归零；与压缩响应匹配的 `token_usage_record` 则有完整用量。因此不能凭最后一条 `token_count` 的零值判断压缩未命中。脚本对缺少响应 ID、会话身份不符或用量矛盾直接返回错误，不猜测关联；支持已观察的 0.174.0 / 0.177.4 JSONL 与 T3 投影结构，结构变化时需重新核对。

缓存复用依赖上游可用缓存及匹配的请求前缀，远程压缩不是缓存命中的保证。压缩生成的新上下文也可能改变下一轮前缀；这次压缩命中，不代表压缩后第一轮也保持相同比例。原理参考 [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)。
