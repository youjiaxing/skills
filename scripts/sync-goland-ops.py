#!/usr/bin/env python3
"""把个人仓的 yjx-goland-ops 同步为团队仓只读发布镜像 skills/vk-goland-ops。

本脚本属于个人技能仓，真源是本仓 main 分支的 skills/yjx-goland-ops/。脚本从指定提交读取原始 blob，
按固定规则改名、生成 README，在目标仓 master 上产生本地提交；从不推送。
镜像目录由本脚本全权管理：当前检出 master 时写入工作区（覆盖手工改动），只提交该目录；
当前在其他分支时不触碰工作区，直接把提交追加到 master 引用。

子命令：
  sync            同步并在本地提交（--hook 供个人仓 git hook 调用，失败只告警）
  status          报告镜像对应的源提交、是否滞后及最近一次 hook 失败原因
  install-hook    在个人仓写入 post-commit/post-merge/post-rewrite hook
  uninstall-hook  移除本工具写入的 hook
"""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path


SOURCE_SKILL = "skills/yjx-goland-ops"
TARGET_SKILL = "skills/vk-goland-ops"
SOURCE_BRANCH = "main"
TARGET_BRANCH = "master"
# 名称、状态目录、断点分组前缀与 IDE 注册表 Key 全部改为 vk 命名空间。
REPLACEMENTS: tuple[tuple[bytes, bytes], ...] = (
    (b"yjx-goland-ops", b"vk-goland-ops"),
    (b"yjx.goland.ops", b"vk.goland.ops"),
)
RESIDUAL_PATTERN = re.compile(rb"yjx", re.IGNORECASE)
README_LINK = f"{TARGET_SKILL}/README.md"
INSTALL_URL_CONFIG = "vk-goland-ops.install-url"
INSTALL_URL_PATTERN = re.compile(
    r"(?:git@[A-Za-z0-9.-]+:|(?:https://|ssh://git@)[A-Za-z0-9.-]+(?::[0-9]+)?/)"
    r"[A-Za-z0-9._/-]+"
)
HOOK_NAMES = ("post-commit", "post-merge", "post-rewrite")
HOOK_MARKER = "# managed-by: yjx-goland-ops sync script"
LEGACY_HOOK_MARKERS = ("# managed-by: vk-skills/scripts/sync-goland-ops.py",)
FAILURE_LOG = "vk-goland-ops-sync.log"
BUSY_MARKERS = (
    "index.lock",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "rebase-merge",
    "rebase-apply",
    "sequencer",
)
SUBJECT_PATTERN = re.compile(r"^(?P<type>[a-z]+)(?:\([^)]*\))?(?P<bang>!?):\s*(?P<summary>.+)$")

GENERATED_README = """\
# vk-goland-ops

> 本目录是**只读发布镜像**，由同步脚本从个人技能仓自动生成。禁止在本仓直接编辑、新增或删除其中文件；
> 真源位置与同步方式见仓库根 README 的「发布镜像」一节，修改意见请提给维护人。

通过 GoLand 官方 `ideScript` 入口管理项目、运行配置和服务，查询启动失败与日志，并进行本地 Go 断点调试。
无需注册 MCP、安装额外插件或向 IDE 注入网络服务。

## 适用场景

- 在 GoLand 中启动、停止、重启本地 Go 服务，查看运行状态与日志片段。
- 查看、复制或修改运行配置（工作目录、参数、环境变量等）。
- 让 Agent 设置行断点、等待暂停，读取调用栈和变量，单步定位问题。

## 运行前提

- Node.js 20+（仅使用标准库，无需 npm 安装）。
- 已安装 GoLand（带内置 Groovy 脚本引擎），目标项目可在 GoLand 中正常打开。
- 兼容性与已验证范围见 [references/compatibility.md](references/compatibility.md)，命令与结果说明见
  [references/commands.md](references/commands.md)。

## 安装

```shell
npx skills add {install_url} --skill vk-goland-ops
```
"""


class SyncError(Exception):
    """同步被拒绝或失败；消息直接面向使用者。"""


# ---------------------------------------------------------------- git 基础


def clean_env() -> dict[str, str]:
    """剔除全部 GIT_* 变量，避免 hook 上下文（GIT_DIR、GIT_INDEX_FILE、作者时间等）泄漏。"""
    return {key: value for key, value in os.environ.items() if not key.upper().startswith("GIT_")}


def git(
    repo: Path,
    *args: str,
    input_bytes: bytes | None = None,
    check: bool = True,
    index_file: Path | None = None,
) -> subprocess.CompletedProcess:
    env = clean_env()
    if index_file is not None:
        env["GIT_INDEX_FILE"] = str(index_file)
    result = subprocess.run(
        ["git", "-C", str(repo), *args],
        input=input_bytes,
        capture_output=True,
        env=env,
    )
    if check and result.returncode != 0:
        stderr = result.stderr.decode("utf-8", "replace").strip()
        raise SyncError(f"git {' '.join(args)} 失败（{repo}）：{stderr}")
    return result


def git_text(repo: Path, *args: str) -> str:
    return git(repo, *args).stdout.decode("utf-8").strip()


def resolve_commit(repo: Path, ref: str) -> str | None:
    result = git(repo, "rev-parse", "--verify", "-q", f"{ref}^{{commit}}", check=False)
    return result.stdout.decode().strip() if result.returncode == 0 else None


def read_tree(repo: Path, ref: str, prefix: str) -> dict[str, bytes]:
    """读取提交中 prefix 目录下全部文件的原始 blob（不经过换行转换）。"""
    listing = git(repo, "ls-tree", "-r", "-z", ref, "--", prefix).stdout
    entries: list[tuple[str, str]] = []
    for record in listing.split(b"\0"):
        if not record:
            continue
        meta, path = record.split(b"\t", 1)
        mode, kind, sha = meta.decode().split()
        rel = path.decode("utf-8")[len(prefix) + 1 :]
        if kind != "blob" or mode != "100644":
            raise SyncError(f"{path.decode('utf-8')}: 不支持的条目类型 {mode} {kind}")
        entries.append((rel, sha))
    if not entries:
        return {}
    request = b"".join(f"{sha}\n".encode() for _, sha in entries)
    output = git(repo, "cat-file", "--batch", input_bytes=request).stdout
    files: dict[str, bytes] = {}
    offset = 0
    for rel, sha in entries:
        header_end = output.index(b"\n", offset)
        size = int(output[offset:header_end].split()[2])
        start = header_end + 1
        files[rel] = output[start : start + size]
        offset = start + size + 1
    return files


# ---------------------------------------------------------------- 转换


def rename(data: bytes) -> bytes:
    for old, new in REPLACEMENTS:
        data = data.replace(old, new)
    return data


def read_install_url(source: Path) -> str:
    """读取维护人写入个人仓本地 Git 配置的团队安装地址。"""
    result = git(source, "config", "--local", "--get", INSTALL_URL_CONFIG, check=False)
    if result.returncode != 0:
        raise SyncError(f"请在个人仓配置安装地址：git config --local {INSTALL_URL_CONFIG} <团队仓安装地址>")
    url = result.stdout.decode("utf-8", "replace").removesuffix("\n").removesuffix("\r")
    if not INSTALL_URL_PATTERN.fullmatch(url):
        raise SyncError(f"{INSTALL_URL_CONFIG} 须为不含凭据的 Git SSH 或 HTTPS 克隆地址")
    return url


def build_mirror(source_files: dict[str, bytes], install_url: str) -> dict[str, bytes]:
    if not source_files:
        raise SyncError(f"源提交中没有 {SOURCE_SKILL}/")
    if "README.md" in source_files:
        raise SyncError(f"{SOURCE_SKILL}/README.md 已存在：镜像 README 由脚本生成，需先决定如何合并")
    mirror: dict[str, bytes] = {}
    residual: list[str] = []
    crlf: list[str] = []
    for rel, data in source_files.items():
        new_rel = rename(rel.encode("utf-8")).decode("utf-8")
        new_data = rename(data)
        if RESIDUAL_PATTERN.search(new_rel.encode("utf-8")) or RESIDUAL_PATTERN.search(new_data):
            residual.append(new_rel)
        if b"\r\n" in new_data:
            crlf.append(new_rel)
        mirror[new_rel] = new_data
    if residual:
        raise SyncError("改名后仍残留 yjx 引用，拒绝同步：" + ", ".join(sorted(residual)))
    if crlf:
        # 镜像按 LF 原样入库；CRLF blob 在 autocrlf 检出路径与追加路径上会得到不同结果。
        raise SyncError("源文件以 CRLF 入库，先在真源规范为 LF：" + ", ".join(sorted(crlf)))
    mirror["README.md"] = GENERATED_README.format(install_url=install_url).encode("utf-8")
    return mirror


def map_subject(subject: str) -> str:
    subject = rename(subject.encode("utf-8")).decode("utf-8")
    match = SUBJECT_PATTERN.match(subject)
    if match:
        return f"{match['type']}(vk-goland-ops){match['bang']}: {match['summary']}"
    return f"chore(vk-goland-ops): {subject}"


# ---------------------------------------------------------------- 同步


def last_source_commit(target: Path) -> str | None:
    """最近一个带 Source-Commit 的 master 提交记录的源提交；手工顺带提交镜像目录不影响判断。"""
    message = git(
        target, "log", "-1", "--format=%B", "--grep=^Source-Commit: ", TARGET_BRANCH, "--", TARGET_SKILL, check=False
    )
    found = re.findall(r"^Source-Commit:\s*([0-9a-f]{40})\s*$", message.stdout.decode("utf-8", "replace"), re.MULTILINE)
    return found[-1] if found else None


def build_message(source: Path, source_sha: str, previous: str | None) -> str:
    in_source = previous is not None and git(source, "merge-base", "--is-ancestor", previous, source_sha, check=False).returncode == 0
    log_args = ["log", "--format=%h%x00%s", "-z"]
    if in_source:
        log_args.append(f"{previous}..{source_sha}")
    else:
        log_args += ["-n", "1", source_sha]
    raw = git(source, *log_args, "--", SOURCE_SKILL).stdout.decode("utf-8")
    fields = [item.strip("\n") for item in raw.split("\0")]
    commits = [(fields[i], fields[i + 1]) for i in range(0, len(fields) - 1, 2)]

    if previous is None:
        title = "feat(vk-goland-ops): 新增 GoLand 运行与调试技能发布镜像"
    elif commits:
        title = map_subject(commits[0][1])
        if len(commits) > 1:
            title += f" 等 {len(commits)} 项"
    else:
        title = "chore(vk-goland-ops): 更新发布镜像生成内容"

    short = source_sha[:7]
    lines = [title, ""]
    lines.append(f"源提交范围: {previous[:7]}..{short}" if in_source else f"源提交: {short}")
    lines += [f"- {sha} {map_subject(subject)}" for sha, subject in commits]
    lines += ["", f"Source-Commit: {source_sha}", ""]
    return "\n".join(lines)


def blob_sha(data: bytes) -> str:
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def current_branch(target: Path) -> str:
    return git(target, "symbolic-ref", "--short", "-q", "HEAD", check=False).stdout.decode().strip()


def busy_reason(target: Path) -> str | None:
    """返回进行中的 git 操作或并发 git 进程的标记；按 --git-path 定位，兼容 linked worktree。"""
    for marker in BUSY_MARKERS:
        if (target / git_text(target, "rev-parse", "--git-path", marker)).exists():
            return marker
    return None


def require_readme_row(target: Path) -> None:
    readme = git(target, "show", f"{TARGET_BRANCH}:README.md", check=False).stdout.decode("utf-8", "replace")
    if README_LINK not in readme:
        raise SyncError(f"vk-skills master 的 README.md 缺少 {README_LINK} 登记行")


def worktree_plan(target: Path, mirror: dict[str, bytes]) -> tuple[list[str], set[str]]:
    """返回需删除的多余文件（已跟踪及未忽略的未跟踪文件）与内容不符的镜像文件。

    内容比较经过换行转换（hash-object 按路径套用 autocrlf/attributes），CRLF 检出不算差异。
    """
    prefix = TARGET_SKILL + "/"
    listed = git(target, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", TARGET_SKILL).stdout
    extras = sorted({path for path in listed.decode("utf-8").split("\0") if path and path[len(prefix) :] not in mirror})
    existing = [rel for rel in mirror if (target / TARGET_SKILL / rel).is_file()]
    current: dict[str, str] = {}
    if existing:
        paths = "".join(f"{prefix}{rel}\n" for rel in existing).encode("utf-8")
        hashes = git(target, "hash-object", "--stdin-paths", input_bytes=paths).stdout.decode().split()
        current = dict(zip(existing, hashes))
    stale = {rel for rel, data in mirror.items() if current.get(rel) != blob_sha(data)}
    return extras, stale


def write_worktree(target: Path, mirror: dict[str, bytes], extras: list[str], stale: set[str]) -> None:
    """先删后写：大小写不敏感的文件系统上，仅改大小写的文件不会因删除旧名而丢失。"""
    for path in extras:
        (target / path).unlink(missing_ok=True)
    for rel, data in mirror.items():
        destination = target / TARGET_SKILL / rel
        if rel in stale or not destination.is_file():
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(data)
    git(target, "update-index", "-q", "--refresh", check=False)


def sync_checked_out_master(target: Path, mirror: dict[str, bytes], message: Callable[[], str]) -> str | None:
    """当前检出 master：写入工作区并提交镜像目录；其他已暂存内容保持原样。"""
    extras, stale = worktree_plan(target, mirror)
    index_clean = git(target, "diff", "--cached", "--quiet", "HEAD", "--", TARGET_SKILL, check=False).returncode == 0
    head_sha = git_text(target, "rev-parse", "HEAD")
    head_current = read_tree(target, head_sha, TARGET_SKILL) == mirror
    if not extras and not stale and index_clean and head_current:
        return None
    reason = busy_reason(target)
    if reason:
        raise SyncError(f"vk-skills 有进行中的 git 操作或并发 git 进程（{reason}），未写入镜像，结束后再同步")
    if git_text(target, "ls-files", "-u", "--", TARGET_SKILL):
        raise SyncError(f"vk-skills 的 {TARGET_SKILL}/ 有未合并文件，未写入镜像，解决冲突后再同步")

    write_worktree(target, mirror, extras, stale)
    entries = mirror_entries(target, mirror)
    commit_sha = None
    if not head_current:
        require_readme_row(target)
        commit_sha = build_commit(target, entries, head_sha, message)
    # 先把用户索引中的镜像目录对齐到镜像内容，再移动 master：对齐失败时 ref 未动，状态仍一致。
    # 先移除多余条目，避免大小写不敏感时的别名冲突。
    if extras:
        git(target, "rm", "-q", "--cached", "-f", "--ignore-unmatch", "--", *extras)
    git(target, "update-index", "--index-info", input_bytes=entries.encode("utf-8"))
    if commit_sha:
        move_master(target, commit_sha, head_sha)
    git(target, "update-index", "-q", "--refresh", check=False)
    return commit_sha


def mirror_entries(target: Path, mirror: dict[str, bytes]) -> str:
    """把镜像文件按原始字节写入对象库，返回 update-index --index-info 格式的条目。"""
    names = sorted(mirror)
    with tempfile.TemporaryDirectory(prefix="vk-goland-ops-sync-") as tmp:
        blob_files = []
        for number, rel in enumerate(names):
            blob_file = Path(tmp) / f"{number}.blob"
            blob_file.write_bytes(mirror[rel])
            blob_files.append(blob_file.as_posix())
        paths = "".join(f"{path}\n" for path in blob_files).encode("utf-8")
        shas = git(target, "hash-object", "-w", "--no-filters", "--stdin-paths", input_bytes=paths).stdout.decode().split()
    return "".join(f"100644 {sha}\t{TARGET_SKILL}/{rel}\n" for rel, sha in zip(names, shas))


def build_commit(target: Path, entries: str, parent_sha: str, message: Callable[[], str]) -> str:
    """以 parent 的树为基础替换镜像目录，用临时索引生成提交；不读写用户索引，不移动任何 ref。"""
    with tempfile.TemporaryDirectory(prefix="vk-goland-ops-sync-") as tmp:
        index = Path(tmp) / "index"
        git(target, "read-tree", parent_sha, index_file=index)
        git(target, "rm", "-r", "-q", "--cached", "-f", "--ignore-unmatch", "--", TARGET_SKILL, index_file=index)
        git(target, "update-index", "--index-info", input_bytes=entries.encode("utf-8"), index_file=index)
        tree = git(target, "write-tree", index_file=index).stdout.decode().strip()
    commit = git(target, "commit-tree", tree, "-p", parent_sha, "-F", "-", input_bytes=message().encode("utf-8"))
    return commit.stdout.decode().strip()


def move_master(target: Path, new_sha: str, old_sha: str) -> None:
    """CAS 更新 master：期间 master 被其他操作移动时拒绝，不覆盖他人提交。"""
    git(target, "update-ref", "-m", "sync-goland-ops: 同步发布镜像", f"refs/heads/{TARGET_BRANCH}", new_sha, old_sha)


def append_to_master(target: Path, mirror: dict[str, bytes], master_sha: str, message: Callable[[], str]) -> str:
    """当前不在 master：直接追加提交到 master 引用，不触碰当前工作区与索引。"""
    if f"branch refs/heads/{TARGET_BRANCH}" in git_text(target, "worktree", "list", "--porcelain").splitlines():
        raise SyncError(f"vk-skills 的 {TARGET_BRANCH} 已在其他 worktree 检出，请在该 worktree 中同步")
    require_readme_row(target)
    commit_sha = build_commit(target, mirror_entries(target, mirror), master_sha, message)
    move_master(target, commit_sha, master_sha)
    return commit_sha


def sync(source: Path, target: Path, ref: str = SOURCE_BRANCH) -> str | None:
    """同步镜像到 vk-skills master；返回新提交 sha，无需提交返回 None。从不推送。"""
    source_sha = resolve_commit(source, ref)
    if source_sha is None:
        raise SyncError(f"个人仓中找不到 {ref}")
    mirror = build_mirror(read_tree(source, source_sha, SOURCE_SKILL), read_install_url(source))
    master_sha = resolve_commit(target, TARGET_BRANCH)
    if master_sha is None:
        raise SyncError(f"vk-skills 中找不到 {TARGET_BRANCH}")

    def message() -> str:
        return build_message(source, source_sha, last_source_commit(target))

    branch = current_branch(target)
    if branch == TARGET_BRANCH:
        return sync_checked_out_master(target, mirror, message)
    if read_tree(target, master_sha, TARGET_SKILL) == mirror:
        return None
    if not branch:
        raise SyncError("vk-skills 处于分离 HEAD（可能正在 rebase 或 bisect），未同步，结束后再同步")
    reason = busy_reason(target)
    if reason:
        raise SyncError(f"vk-skills 有进行中的 git 操作或并发 git 进程（{reason}），未同步，结束后再同步")
    return append_to_master(target, mirror, master_sha, message)


# ---------------------------------------------------------------- hook 与状态


def failure_log(source: Path) -> Path:
    return Path(git_text(source, "rev-parse", "--absolute-git-dir")) / FAILURE_LOG


def run_hook(source: Path, target: Path) -> int:
    """hook 入口：只在 main 上执行，任何失败都只告警并记录，不影响源仓操作。"""
    try:
        branch = git(source, "symbolic-ref", "--short", "-q", "HEAD", check=False).stdout.decode().strip()
        if branch != SOURCE_BRANCH:
            return 0
        commit = sync(source, target, SOURCE_BRANCH)
        failure_log(source).unlink(missing_ok=True)
        if commit:
            print(f"vk-goland-ops 已同步，vk-skills {TARGET_BRANCH} 本地新增提交 {commit[:7]}（未推送）", file=sys.stderr)
    except Exception as exc:  # noqa: BLE001 - hook 不得中断源仓操作
        reason = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {exc}"
        try:
            failure_log(source).write_text(reason + "\n", encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass
        print(f"警告：vk-goland-ops 未同步：{exc}", file=sys.stderr)
    return 0


def status(source: Path, target: Path) -> int:
    source_sha = resolve_commit(source, SOURCE_BRANCH)
    mirrored = last_source_commit(target)
    print(f"镜像记录的源提交: {mirrored or '无'}")
    print(f"个人仓 {SOURCE_BRANCH}: {source_sha or '不存在'}")
    up_to_date = False
    state = f"无法比较，个人仓缺少 {SOURCE_BRANCH}"
    if source_sha:
        try:
            mirror = build_mirror(read_tree(source, source_sha, SOURCE_SKILL), read_install_url(source))
            up_to_date = bool(resolve_commit(target, TARGET_BRANCH)) and read_tree(target, TARGET_BRANCH, TARGET_SKILL) == mirror
            state = "已同步" if up_to_date else "滞后，执行 sync 追平"
        except SyncError as exc:
            state = f"无法比较，{exc}"
    print(f"状态: {state}")
    log = failure_log(source)
    if log.exists():
        print(f"最近一次 hook 失败: {log.read_text(encoding='utf-8').strip()}")
    return 0 if up_to_date else 1


def hooks_dir(source: Path) -> Path:
    if git(source, "config", "--get", "core.hooksPath", check=False).stdout.strip():
        raise SyncError("个人仓设置了 core.hooksPath，请手工接入 hook")
    return Path(git_text(source, "rev-parse", "--absolute-git-dir")) / "hooks"


def hook_script(source: Path, target: Path) -> str:
    python = Path(sys.executable).resolve().as_posix()
    script = (source / "scripts" / "sync-goland-ops.py").as_posix()
    return f"""#!/bin/sh
{HOOK_MARKER}
# 个人仓提交后把 yjx-goland-ops 同步为目标仓本地提交；失败只告警，不影响本仓操作。
[ "$(basename "$0")" = post-rewrite ] && cat >/dev/null
if [ ! -f "{script}" ]; then
  echo "警告：vk-goland-ops 未同步：找不到个人仓同步脚本 {script}" >&2
  exit 0
fi
"{python}" "{script}" sync --hook --source "{source.as_posix()}" --target "{target.as_posix()}" || true
exit 0
"""


def install_hook(source: Path, target: Path) -> None:
    directory = hooks_dir(source)
    def is_managed(path: Path) -> bool:
        content = path.read_text(encoding="utf-8", errors="replace")
        return HOOK_MARKER in content or any(marker in content for marker in LEGACY_HOOK_MARKERS)

    foreign = [name for name in HOOK_NAMES if (directory / name).exists() and not is_managed(directory / name)]
    if foreign:
        raise SyncError("个人仓已有非本工具管理的 hook，拒绝覆盖：" + ", ".join(foreign))
    directory.mkdir(parents=True, exist_ok=True)
    content = hook_script(source.resolve(), target.resolve())
    for name in HOOK_NAMES:
        path = directory / name
        path.write_text(content, encoding="utf-8", newline="\n")
        path.chmod(0o755)


def uninstall_hook(source: Path) -> None:
    directory = hooks_dir(source)
    for name in HOOK_NAMES:
        path = directory / name
        if path.exists():
            content = path.read_text(encoding="utf-8", errors="replace")
            if HOOK_MARKER in content or any(marker in content for marker in LEGACY_HOOK_MARKERS):
                path.unlink()


# ---------------------------------------------------------------- CLI


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("sync", "status", "install-hook", "uninstall-hook"):
        command = sub.add_parser(name)
        command.add_argument(
            "--source",
            type=Path,
            default=Path(__file__).resolve().parents[1],
            help="个人技能仓路径（默认本脚本所在仓）",
        )
        command.add_argument("--target", required=True, type=Path, help="vk-skills 仓路径")
        if name == "sync":
            command.add_argument("--ref", default=SOURCE_BRANCH, help="源提交，默认 main")
            command.add_argument("--hook", action="store_true", help="hook 模式：仅 main 上执行，失败只告警")
    args = parser.parse_args(argv)
    source, target = args.source.resolve(), args.target.resolve()

    if args.command == "sync" and args.hook:
        return run_hook(source, target)
    try:
        if args.command == "sync":
            commit = sync(source, target, args.ref)
            print(f"已在 vk-skills {TARGET_BRANCH} 本地提交 {commit[:7]}（未推送）" if commit else "镜像已是最新，无需提交")
        elif args.command == "status":
            return status(source, target)
        elif args.command == "install-hook":
            install_hook(source, target)
            print("已安装 hook：" + ", ".join(HOOK_NAMES))
        else:
            uninstall_hook(source)
            print("已移除本工具管理的 hook")
    except SyncError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
