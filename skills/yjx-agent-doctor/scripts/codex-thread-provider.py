#!/usr/bin/env python3
"""Inspect and repair one local T3/Codex provider binding; no model requests."""

import argparse
import contextlib
import datetime
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import shutil
import sqlite3
import stat
import subprocess
import threading
import time
import uuid


SUPPORTED_CLI = "0.174.0"
# Queued messages do not hold a native session; preserve them under the T3 write lock.
ACTIVE_RUNS = ("preparing", "starting", "running", "waiting")


class RepairError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise RepairError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def native_path(value):
    # Windows long-path prefixes must be normalized before containment checks.
    if os.name == "nt" and value.startswith("\\\\?\\"):
        value = "\\\\" + value[8:] if value.startswith("\\\\?\\UNC\\") else value[4:]
    return Path(value).resolve()


def connect(path, writable=False):
    require(path.is_file(), f"数据库不存在：{path}")
    db = sqlite3.connect(path.as_uri() + ("?mode=rw" if writable else "?mode=ro"), uri=True, timeout=5)
    db.row_factory = sqlite3.Row
    return db


def t3_target(db, thread_id):
    row = db.execute(
        "SELECT active_provider_thread_id FROM orchestration_v2_projection_threads "
        "WHERE thread_id=? AND deleted_at IS NULL", (thread_id,)
    ).fetchone()
    require(row is not None, "本机 T3 数据库中没有目标会话")
    target = db.execute(
        "SELECT driver, status, payload_json FROM orchestration_v2_projection_provider_threads "
        "WHERE thread_id=? AND provider_thread_id=?", (thread_id, row[0])
    ).fetchone()
    require(target is not None and target["driver"] == "codex", "当前活动绑定不是 Codex")
    payload = json.loads(target["payload_json"])
    native = payload.get("nativeThreadRef", {}).get("nativeId")
    require(isinstance(native, str) and re.fullmatch(r"[0-9a-f-]{36}", native), "没有可用的原生 Codex 线程标识")
    placeholders = ",".join("?" for _ in ACTIVE_RUNS)
    active = db.execute(
        f"SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id=? AND status IN ({placeholders}) LIMIT 1",
        (thread_id, *ACTIVE_RUNS)
    ).fetchone()
    pending = db.execute(
        "SELECT 1 FROM orchestration_v2_projection_runtime_requests WHERE thread_id=? AND resolved_at IS NULL LIMIT 1",
        (thread_id,)
    ).fetchone()
    return {"thread_id": thread_id, "native_thread_id": native,
            "idle": active is None and pending is None and target["status"] == "idle"}


def unloaded(t3_home, thread_id, native):
    """Read only this thread's logs, including rotations; retain its latest load/close."""
    prefix = re.sub(r"[^A-Za-z0-9._-]", "-", thread_id)[:64]
    latest = None
    for path in (t3_home / "userdata/logs/provider").glob(f"events.{prefix}*"):
        if not path.is_file():
            continue
        with path.open(encoding="utf-8") as stream:
            for line in stream:
                if native not in line or not any(s in line for s in ("thread/closed", "thread/resume", "thread/started", "turn/start", '"modelProvider"')):
                    continue
                try:
                    event = json.loads(line[line.index("{"):])["event"]
                    payload = event["payload"]
                    method = payload.get("method")
                    params = payload.get("params", {})
                    thread = payload.get("result", {}).get("thread", {})
                    matching = params.get("threadId") == native or params.get("thread", {}).get("id") == native or thread.get("id") == native
                    if not matching:
                        continue
                    closed = method == "thread/closed"
                    loaded = method in ("thread/resume", "thread/started", "turn/start") or thread.get("id") == native
                    if closed or loaded:
                        stamp = line[1:line.index("]")]
                        if latest is None or stamp > latest[0] or (stamp == latest[0] and not closed):
                            latest = (stamp, closed)
                except (KeyError, ValueError, TypeError):
                    continue
    return latest is not None and latest[1]


class AppServer:
    """Bounded stdio RPC for thread/read only; stdout and stderr never reach reports."""

    def __init__(self, executable, home):
        env = os.environ.copy()
        env["CODEX_HOME"] = str(home)
        self.process = subprocess.Popen(
            [str(executable), "app-server", "-c", "thread_unload_delay_secs=0"],
            env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, encoding="utf-8", bufsize=1
        )
        self.messages = queue.Queue()
        self.sequence = 0
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()
        try:
            self.call("initialize", {"clientInfo": {"name": "codex_provider_maintenance", "version": "1.0"},
                                     "capabilities": {"experimentalApi": True}})
            self.process.stdin.write(json.dumps({"method": "initialized", "params": {}}) + "\n")
            self.process.stdin.flush()
        except BaseException:
            self.close()
            raise

    def _read(self):
        for line in self.process.stdout:
            try:
                self.messages.put(json.loads(line))
            except ValueError:
                continue
        self.messages.put(None)

    def call(self, method, params):
        require(method in ("initialize", "thread/read"), "维护工具只允许初始化和读取历史")
        self.sequence += 1
        self.process.stdin.write(json.dumps({"id": self.sequence, "method": method, "params": params}) + "\n")
        self.process.stdin.flush()
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            try:
                message = self.messages.get(timeout=max(0.01, deadline - time.monotonic()))
            except queue.Empty:
                break
            require(message is not None, "Codex app-server 提前退出")
            if message.get("id") == self.sequence:
                require("error" not in message, f"Codex 读取请求失败：{method}；服务端错误正文未输出")
                return message["result"]
        raise RepairError(f"Codex 请求超时：{method}")

    def close(self):
        with contextlib.suppress(OSError):
            self.process.stdin.close()
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=5)
        self.reader.join(timeout=1)
        self.process.stdout.close()


class Maintenance:
    def __init__(self, home, t3_home, thread_id, executable=None):
        self.home = Path(home).resolve()
        self.t3_home = Path(t3_home).resolve()
        self.thread_id = thread_id
        self.executable = Path(executable).resolve() if executable else None
        self.t3_db = self.t3_home / "userdata/statev2.sqlite"
        self.codex_db = self.home / "state_5.sqlite"

    def target(self, db=None):
        if db is not None:
            return t3_target(db, self.thread_id)
        with contextlib.closing(connect(self.t3_db)) as connection:
            return t3_target(connection, self.thread_id)

    def snapshot(self, native):
        with contextlib.closing(connect(self.codex_db)) as db:
            row = db.execute("SELECT id,model_provider,rollout_path FROM threads WHERE id=?", (native,)).fetchone()
        require(row is not None, "Codex 数据库中没有对应线程")
        row = dict(row)
        path = native_path(row["rollout_path"])
        require(path.is_relative_to(self.home / "sessions"), "rollout 不在指定 Codex 目录内")
        raw = path.read_bytes()
        first, separator, body = raw.partition(b"\n")
        meta = json.loads(first)
        require(separator and meta.get("type") == "session_meta" and meta["payload"].get("id") == native,
                "rollout 身份或首行格式与目标不符")
        return {"row": row, "path": path, "raw": raw, "first": first,
                "separator": separator, "body": body, "meta": meta}

    def history(self, native):
        require(self.executable is not None, "此动作需要 --codex-cli 指定实际原生可执行文件")
        version = subprocess.run([str(self.executable), "--version"], capture_output=True, text=True, timeout=10, check=True)
        require(version.stdout.strip() == f"codex-cli {SUPPORTED_CLI}", f"当前仅验证过 Codex CLI {SUPPORTED_CLI}；未启动迁移")
        server = AppServer(self.executable, self.home)
        try:
            response = server.call("thread/read", {"threadId": native, "includeTurns": True})
            require(response["thread"]["id"] == native, "读取响应的线程身份不符")
            return response["thread"]["turns"]
        finally:
            server.close()

    @staticmethod
    def history_summary(turns):
        return {"turns": len(turns), "items": sum(len(t.get("items", [])) for t in turns),
                "sha256": digest(json.dumps(turns, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode())}

    @contextlib.contextmanager
    def guard(self, expected_native):
        # Serialize against persisted T3 run starts as well as other maintenance writers.
        db = connect(self.t3_db, writable=True)
        try:
            db.execute("BEGIN IMMEDIATE")
            target = self.target(db)
            require(target["native_thread_id"] == expected_native, "T3 活动线程绑定已改变")
            require(target["idle"], "目标线程有运行中任务或待处理请求")
            require(unloaded(self.t3_home, self.thread_id, expected_native), "未找到目标线程最后一次已卸载的日志证据")
            yield
        finally:
            db.rollback()
            db.close()

    def inspect(self):
        target = self.target()
        state = self.snapshot(target["native_thread_id"])
        return {**target, "unloaded": unloaded(self.t3_home, self.thread_id, target["native_thread_id"]),
                "database_provider": state["row"]["model_provider"],
                "rollout_provider": state["meta"]["payload"].get("model_provider"),
                "rollout_path": str(state["path"]), "rollout_bytes": len(state["raw"])}

    def backup_path(self, native, override):
        return Path(override).resolve() if override else self.home / "backups" / f"provider-migration-{native}-custom-to-openai"

    def migrate(self, backup=None):
        target = self.target()
        native = target["native_thread_id"]
        state = self.snapshot(native)
        provider = state["row"]["model_provider"]
        require(provider == state["meta"]["payload"].get("model_provider"), "两处 provider 不一致；先使用原备份 restore")
        if provider == "openai":
            return {"status": "already_openai", "native_thread_id": native}
        require(provider == "custom", "当前只支持已验证的 custom→openai 迁移")
        require(target["idle"], "目标线程不空闲")
        history = self.history_summary(self.history(native))
        before, count = re.subn(rb'("model_provider"\s*:\s*)"custom"', rb'\1"openai"', state["first"])
        updated = before + state["separator"] + state["body"]
        require(count == 1 and len(updated) == len(state["raw"]) and
                json.loads(before)["payload"] == dict(state["meta"]["payload"], model_provider="openai"),
                "无法仅替换目标 provider 并保持分页偏移")
        folder = self.backup_path(native, backup)
        with self.guard(native):
            current = self.snapshot(native)
            require(current["row"] == state["row"] and current["raw"] == state["raw"], "目标记录在检查后发生变化")
            manifest = {"format": 1, "thread_id": self.thread_id, "native_thread_id": native,
                        "codex_home": str(self.home), "row": state["row"], "rollout_path": str(state["path"]),
                        "before_sha256": digest(state["raw"]), "after_sha256": digest(updated),
                        "history": history, "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat()}
            publish_backup(folder, manifest, state["raw"])
            self.replace_pair(native, state, updated, "custom", "openai")
        # If the reader fails here, leave the durable journal for verify/restore.
        result = self.verify(folder)
        result["status"] = "migrated"
        return result

    def replace_pair(self, native, state, replacement, expected_provider, provider):
        db = connect(self.codex_db, writable=True)
        replaced = False
        try:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT model_provider,rollout_path FROM threads WHERE id=?", (native,)).fetchone()
            require(row is not None and tuple(row) == (expected_provider, state["row"]["rollout_path"])
                    and state["path"].read_bytes() == state["raw"], "写入前的目标记录已改变")
            replaced = True
            atomic_write(state["path"], replacement)
            changed = db.execute("UPDATE threads SET model_provider=? WHERE id=? AND model_provider=?",
                                 (provider, native, expected_provider))
            require(changed.rowcount == 1, "数据库目标行更新数量不符")
            db.commit()
        except BaseException:
            db.rollback()
            if replaced:
                atomic_write(state["path"], state["raw"])
            raise
        finally:
            db.close()

    def load_backup(self, backup):
        folder = Path(backup).resolve()
        manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
        require(manifest.get("format") == 1 and manifest.get("thread_id") == self.thread_id
                and native_path(manifest["codex_home"]) == self.home, "备份不属于指定环境或会话")
        original = (folder / "rollout.before.jsonl").read_bytes()
        require(digest(original) == manifest["before_sha256"], "备份内容校验失败")
        return folder, manifest, original

    def verify(self, backup):
        folder, manifest, _ = self.load_backup(backup)
        native = self.target()["native_thread_id"]
        require(native == manifest["native_thread_id"], "备份对应的原生绑定已改变")
        state = self.snapshot(native)
        require(str(state["path"]) == manifest["rollout_path"] and
                state["row"]["model_provider"] == state["meta"]["payload"].get("model_provider") == "openai",
                "持久化 provider 或 rollout 路径不符合迁移结果")
        turns = self.history(native)
        count = manifest["history"]["turns"]
        require(len(turns) >= count and self.history_summary(turns[:count]) == manifest["history"], "迁移前的继承历史发生变化")
        result = {"status": "verified", "thread_id": self.thread_id, "native_thread_id": native,
                  "provider": "openai", "history": manifest["history"], "additional_turns": len(turns) - count,
                  "backup": str(folder), "model_request_tested": False}
        atomic_json(folder / "verification.json", result)
        return result

    def restore(self, backup):
        folder, manifest, original = self.load_backup(backup)
        native = manifest["native_thread_id"]
        with self.guard(native):
            state = self.snapshot(native)
            require(str(state["path"]) == manifest["rollout_path"] and state["row"]["rollout_path"] == manifest["row"]["rollout_path"],
                    "目标 rollout 已改变，拒绝覆盖")
            require(digest(state["raw"]) in (manifest["before_sha256"], manifest["after_sha256"]),
                    "历史已新增或修改，拒绝以旧备份覆盖")
            require(state["row"]["model_provider"] in ("custom", "openai"), "数据库 provider 已被其他操作修改")
            self.replace_pair(native, state, original, state["row"]["model_provider"], "custom")
        atomic_json(folder / "restored.json", {"native_thread_id": native, "provider": "custom"})
        return {"status": "restored", "native_thread_id": native, "provider": "custom", "backup": str(folder)}


def sync_directory(path):
    if os.name != "nt":
        fd = os.open(path, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def publish_backup(folder, manifest, original):
    if folder.exists():
        require((folder / "manifest.json").is_file() and (folder / "rollout.before.jsonl").is_file(),
                "备份目录不完整，目标尚未修改；请为 --backup 指定新的空目录路径")
        saved = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
        expected = {k: v for k, v in manifest.items() if k != "created_at"}
        require({k: v for k, v in saved.items() if k != "created_at"} == expected
                and (folder / "rollout.before.jsonl").read_bytes() == original,
                "已有备份与当前目标不一致，拒绝覆盖")
        return
    folder.parent.mkdir(parents=True, exist_ok=True)
    staging = folder.with_name(f".{folder.name}.{uuid.uuid4().hex}.preparing")
    staging.mkdir(mode=0o700)
    try:
        atomic_write(staging / "rollout.before.jsonl", original)
        atomic_json(staging / "manifest.json", manifest)
        staging.rename(folder)
        sync_directory(folder.parent)
    finally:
        if staging.exists():
            require(not staging.is_symlink() and staging.resolve().parent == folder.parent.resolve(),
                    "临时备份清理范围不符")
            shutil.rmtree(staging)


def atomic_write(path, data):
    mode = stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600
    temporary = path.with_name(path.name + f".{uuid.uuid4().hex}.tmp")
    try:
        with temporary.open("xb") as stream:
            os.chmod(temporary, mode)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        sync_directory(path.parent)
    finally:
        if temporary.exists():
            temporary.unlink()


def atomic_json(path, data):
    atomic_write(path, (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode())


def main():
    parser = argparse.ArgumentParser(description="检查或迁移本机 T3/Codex 单线程 provider，不发送模型请求")
    parser.add_argument("action", choices=("inspect", "migrate", "verify", "restore"))
    parser.add_argument("--thread-id", required=True, help="T3 会话 ID")
    parser.add_argument("--codex-home", default=os.environ.get("CODEX_HOME", str(Path.home() / ".codex")))
    parser.add_argument("--t3-home", default=os.environ.get("T3CODE_HOME", str(Path.home() / ".t3")))
    parser.add_argument("--codex-cli", help="当前宿主实际使用的原生 Codex 可执行文件绝对路径")
    parser.add_argument("--backup", help="migrate 可指定新备份目录；verify/restore 必填")
    args = parser.parse_args()
    if args.action in ("verify", "restore") and not args.backup:
        parser.error("verify/restore 需要 --backup")
    try:
        task = Maintenance(args.codex_home, args.t3_home, args.thread_id, args.codex_cli)
        result = task.inspect() if args.action == "inspect" else getattr(task, args.action)(args.backup)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except (RepairError, OSError, ValueError, KeyError, sqlite3.Error, subprocess.SubprocessError):
        # Unknown errors may contain private payloads, paths or environment values.
        import sys
        error = sys.exc_info()[1]
        message = str(error) if isinstance(error, RepairError) else "本地维护操作失败；请核对目标、数据库结构、备份及实际 CLI 路径"
        print(json.dumps({"status": "failed", "error": message}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
