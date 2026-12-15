#!/usr/bin/env python3
"""Read one Codex compaction's reported usage without sending model requests."""

import argparse
import contextlib
import datetime
import importlib.util
import json
import os
from pathlib import Path
import sqlite3


SPEC = importlib.util.spec_from_file_location(
    "codex_thread_provider", Path(__file__).with_name("codex-thread-provider.py")
)
provider = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(provider)
require = provider.require


def timestamp(value):
    require(isinstance(value, str), "缺少时间字段，无法限定压缩运行段")
    try:
        result = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise provider.RepairError("时间字段格式无效") from None
    require(result.tzinfo is not None, "时间字段缺少时区")
    return result


def locate_thread(thread_id, ordinal, t3_home, codex_home):
    """Use the compaction's binding, which may differ from the active binding."""
    with contextlib.closing(provider.connect(t3_home / "userdata/statev2.sqlite")) as db:
        clause = " AND r.ordinal=?" if ordinal is not None else ""
        params = (thread_id, ordinal) if ordinal is not None else (thread_id,)
        row = db.execute(
            "SELECT r.ordinal,r.payload_json,i.provider_thread_id FROM "
            "orchestration_v2_projection_turn_items i JOIN "
            "orchestration_v2_projection_runs r ON i.run_id=r.run_id "
            "WHERE i.thread_id=? AND i.type='compaction' AND i.status='completed'"
            + clause + " ORDER BY r.ordinal DESC,i.updated_at DESC LIMIT 1", params
        ).fetchone()
        require(row is not None, "指定范围没有已完成的压缩事件")
        run = json.loads(row["payload_json"])
        binding = db.execute(
            "SELECT driver,payload_json FROM orchestration_v2_projection_provider_threads "
            "WHERE thread_id=? AND provider_thread_id=?",
            (thread_id, row["provider_thread_id"]),
        ).fetchone()
        require(binding is not None and binding["driver"] == "codex", "压缩事件没有可用的 Codex 绑定")
        native = json.loads(binding["payload_json"]).get("nativeThreadRef", {}).get("nativeId")
        require(isinstance(native, str) and native, "缺少原生 Codex 会话标识")
    with contextlib.closing(provider.connect(codex_home / "state_5.sqlite")) as db:
        state = db.execute("SELECT rollout_path FROM threads WHERE id=?", (native,)).fetchone()
        require(state is not None, "指定 Codex home 中没有对应原生会话")
        path = provider.native_path(state["rollout_path"])
    start, end = timestamp(run.get("startedAt")), timestamp(run.get("completedAt"))
    require(start <= end, "运行时间范围无效")
    return path, native, (start, end), row["ordinal"]


def metric(usage, name):
    value = usage.get(name)
    require(value is None or (type(value) is int and value >= 0), "用量字段必须是非负整数或缺省")
    return value


def read_usage(path, expected_native=None, window=None):
    records, conflicts, selected = {}, set(), None
    session = None
    incomplete_tail = False
    with path.open(encoding="utf-8") as stream:
        for line_number, line in enumerate(stream, 1):
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                # A writer can still be appending the final record. Never skip a broken full line.
                require(not line.endswith("\n"), f"日志第 {line_number} 行不是有效 JSON")
                incomplete_tail = True
                continue
            require(isinstance(entry, dict), f"日志第 {line_number} 行结构无效")
            payload = entry.get("payload")
            if not isinstance(payload, dict):
                continue
            kind = entry.get("type")
            if kind == "session_meta":
                require(session is None, "日志中出现多个会话标识")
                session = payload
            elif kind == "token_usage_record":
                response = payload.get("response_id")
                if isinstance(response, str) and response:
                    previous = records.get(response)
                    if previous and previous[0].get("usage") != payload.get("usage"):
                        conflicts.add(response)
                    records[response] = (payload, line_number, entry.get("timestamp"))
            elif kind == "compacted":
                at = timestamp(entry.get("timestamp"))
                if window is None or window[0] <= at <= window[1]:
                    selected = (payload, line_number, entry.get("timestamp"))
    require(session is not None and isinstance(session.get("id"), str), "日志缺少原生会话身份")
    require(expected_native is None or session["id"] == expected_native, "日志身份与 T3 绑定不一致")
    require(selected is not None, "指定范围没有原生压缩记录")
    compact, compact_line, compact_at = selected
    response = compact.get("compaction_response_id")
    require(isinstance(response, str) and response, "压缩事件未返回响应 ID，无法可靠关联用量")
    require(response not in conflicts, "同一响应 ID 的用量记录不一致")
    standalone = records.get(response)
    embedded = compact.get("latest_token_usage_record")
    if isinstance(embedded, dict):
        require(embedded.get("response_id") == response, "压缩内嵌用量的响应 ID 不匹配")
        if standalone:
            require(standalone[0].get("usage") == embedded.get("usage"), "压缩内嵌用量与独立记录不一致")
    else:
        embedded = None
    record = standalone[0] if standalone else embedded
    require(record is not None, "该压缩响应没有返回可关联的用量记录")
    require(record.get("thread_id") == session["id"], "用量记录与日志会话身份不一致")
    usage = record.get("usage")
    require(isinstance(usage, dict), "该压缩响应没有返回用量字段")
    input_tokens = metric(usage, "input_tokens")
    cached = metric(usage, "cached_input_tokens")
    output = metric(usage, "output_tokens")
    require(input_tokens is None or cached is None or cached <= input_tokens, "缓存 token 数超过总输入")
    encrypted = any(
        isinstance(item, dict) and item.get("type") == "compaction"
        and isinstance(item.get("encrypted_content"), str) and bool(item["encrypted_content"])
        for item in compact.get("replacement_history") or []
    )
    return {
        "native_thread_id": session["id"],
        "model_provider": session.get("model_provider"),
        "cli_version": session.get("cli_version"),
        "model": record.get("model"),
        "compacted_at": compact_at,
        "remote_compaction_evidence": "encrypted_compaction_item" if encrypted else "not_identified",
        "response_id_matched": True,
        "cache_usage_status": "reported" if cached is not None else "not_reported",
        "input_tokens": input_tokens,
        "cached_input_tokens": cached,
        "uncached_input_tokens": input_tokens - cached if input_tokens is not None and cached is not None else None,
        "cache_hit_percent": round(100 * cached / input_tokens, 4) if input_tokens and cached is not None else None,
        "output_tokens": output,
        "evidence": {
            "file": str(path), "compaction_line": compact_line,
            "usage_line": standalone[1] if standalone else compact_line,
            "usage_source": "token_usage_record" if standalone else "compacted.latest_token_usage_record",
        },
        "incomplete_tail_ignored": incomplete_tail,
    }


def main():
    parser = argparse.ArgumentParser(description="只读核查一次 Codex 压缩的缓存用量；不发送模型请求")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--thread-id", help="本机 T3 会话 ID；默认选择最近已完成的压缩轮次")
    source.add_argument("--file", type=Path, help="原生 rollout JSONL；选择文件中最后一次压缩")
    parser.add_argument("--run-ordinal", type=int, help="只选指定 T3 运行轮次")
    parser.add_argument("--t3-home", type=Path, default=Path(os.environ.get("T3CODE_HOME", Path.home() / ".t3")))
    parser.add_argument("--codex-home", type=Path, default=Path(os.environ.get("CODEX_HOME", Path.home() / ".codex")))
    args = parser.parse_args()
    if args.run_ordinal is not None and (not args.thread_id or args.run_ordinal < 1):
        parser.error("--run-ordinal 需要 --thread-id 且必须大于零")
    try:
        if args.thread_id:
            path, native, window, ordinal = locate_thread(
                args.thread_id, args.run_ordinal, args.t3_home.resolve(), args.codex_home.resolve()
            )
            result = read_usage(path, native, window)
            result.update({"t3_thread_id": args.thread_id, "run_ordinal": ordinal})
        else:
            result = read_usage(args.file.resolve())
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except provider.RepairError as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
    except (OSError, ValueError, TypeError, KeyError, sqlite3.Error):
        # Do not echo raw records, SQL or exception text that can contain private data.
        print(json.dumps({"error": "无法读取记录或数据结构不兼容；请核对路径、权限与当前运行时 schema"}, ensure_ascii=False))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
