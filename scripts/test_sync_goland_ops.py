import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


MODULE_PATH = Path(__file__).with_name("sync-goland-ops.py")
SPEC = importlib.util.spec_from_file_location("sync_goland_ops", MODULE_PATH)
sync_goland_ops = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = sync_goland_ops
assert SPEC.loader is not None
SPEC.loader.exec_module(sync_goland_ops)

SOURCE_SKILL = "skills/yjx-goland-ops"
TARGET_SKILL = "skills/vk-goland-ops"
INSTALL_URL = "git@code.example.invalid:team/skills.git"


def run_git(repo: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        env=sync_goland_ops.clean_env(),
        check=True,
    )
    return result.stdout.decode("utf-8").strip()


def init_repo(path: Path, branch: str) -> Path:
    path.mkdir(parents=True)
    run_git(path, "init", "-q", "-b", branch)
    for key, value in (
        ("user.name", "tester"),
        ("user.email", "tester@example.com"),
        ("commit.gpgsign", "false"),
        ("core.autocrlf", "false"),
    ):
        run_git(path, "config", key, value)
    return path


def write(repo: Path, rel: str, text: str) -> None:
    path = repo / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(text.encode("utf-8"))


def commit_all(repo: Path, message: str) -> str:
    run_git(repo, "add", "-A")
    run_git(repo, "commit", "-q", "-m", message)
    return run_git(repo, "rev-parse", "HEAD")


class SyncTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.source = init_repo(root / "personal", "main")
        run_git(self.source, "config", "--local", "vk-goland-ops.install-url", INSTALL_URL)
        write(self.source, f"{SOURCE_SKILL}/SKILL.md", "---\nname: yjx-goland-ops\n---\nbody\n")
        write(self.source, f"{SOURCE_SKILL}/scripts/host.mjs", "dir('yjx-goland-ops'); key('yjx.goland.ops.v1');\n")
        write(self.source, f"{SOURCE_SKILL}/references/old.md", "obsolete\n")
        write(self.source, "skills/other/SKILL.md", "untouched\n")
        commit_all(self.source, "feat(yjx-goland-ops): 初始版本")

        self.target = init_repo(root / "vk-skills", "master")
        write(self.target, "README.md", f"| [vk-goland-ops]({TARGET_SKILL}/README.md) | x | y |\n")
        commit_all(self.target, "chore: init")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def target_log(self) -> list[str]:
        return run_git(self.target, "log", "--format=%s").splitlines()


class SyncBehaviourTest(SyncTestCase):
    def test_renames_paths_content_and_registry_key(self) -> None:
        commit = sync_goland_ops.sync(self.source, self.target)

        self.assertIsNotNone(commit)
        skill = (self.target / TARGET_SKILL / "SKILL.md").read_text(encoding="utf-8")
        host = (self.target / TARGET_SKILL / "scripts/host.mjs").read_text(encoding="utf-8")
        self.assertIn("name: vk-goland-ops", skill)
        self.assertIn("vk-goland-ops", host)
        self.assertIn("vk.goland.ops.v1", host)
        readme = run_git(self.target, "show", f"HEAD:{TARGET_SKILL}/README.md")
        self.assertIn(f"npx skills add {INSTALL_URL} --skill vk-goland-ops", readme)
        self.assertEqual(self.target_log()[0], "feat(vk-goland-ops): 新增 GoLand 运行与调试技能发布镜像")
        self.assertIn("- ", run_git(self.target, "log", "-1", "--format=%B"))
        files = run_git(self.target, "show", "--name-only", "--format=", "HEAD").splitlines()
        self.assertTrue(all(name.startswith(TARGET_SKILL + "/") for name in files))
        body = run_git(self.target, "log", "-1", "--format=%B")
        self.assertIn(f"Source-Commit: {run_git(self.source, 'rev-parse', 'HEAD')}", body)

    def test_missing_or_invalid_local_install_url_does_not_change_mirror(self) -> None:
        config = "vk-goland-ops.install-url"
        run_git(self.source, "config", "--local", "--unset", config)

        with self.assertRaisesRegex(sync_goland_ops.SyncError, "git config --local"):
            sync_goland_ops.sync(self.source, self.target)

        run_git(self.source, "config", "--local", config, "https://user:password@example.invalid/team/skills.git")
        with self.assertRaisesRegex(sync_goland_ops.SyncError, "不含凭据") as ctx:
            sync_goland_ops.sync(self.source, self.target)
        self.assertNotIn("password", str(ctx.exception))
        self.assertEqual(self.target_log(), ["chore: init"])
        self.assertEqual(run_git(self.target, "status", "--porcelain"), "")

    def test_repeated_sync_is_noop(self) -> None:
        sync_goland_ops.sync(self.source, self.target)

        self.assertIsNone(sync_goland_ops.sync(self.source, self.target))
        self.assertEqual(len(self.target_log()), 2)

    def test_propagates_deletion_and_lists_source_range(self) -> None:
        sync_goland_ops.sync(self.source, self.target)
        (self.source / SOURCE_SKILL / "references/old.md").unlink()
        commit_all(self.source, "refactor(yjx-goland-ops): 删除旧文档")
        write(self.source, f"{SOURCE_SKILL}/references/new.md", "new\n")
        commit_all(self.source, "fix(yjx-goland-ops): 新增文档")

        sync_goland_ops.sync(self.source, self.target)

        self.assertFalse((self.target / TARGET_SKILL / "references/old.md").exists())
        self.assertTrue((self.target / TARGET_SKILL / "references/new.md").exists())
        self.assertEqual(self.target_log()[0], "fix(vk-goland-ops): 新增文档 等 2 项")
        self.assertIn("refactor(vk-goland-ops): 删除旧文档", run_git(self.target, "log", "-1", "--format=%B"))

    def test_uncommitted_source_changes_are_excluded(self) -> None:
        write(self.source, f"{SOURCE_SKILL}/SKILL.md", "---\nname: yjx-goland-ops\n---\ndirty\n")

        sync_goland_ops.sync(self.source, self.target)

        self.assertIn("body", (self.target / TARGET_SKILL / "SKILL.md").read_text(encoding="utf-8"))

    def test_rejects_residual_personal_reference(self) -> None:
        write(self.source, f"{SOURCE_SKILL}/SKILL.md", "see yjx-grill\n")
        commit_all(self.source, "docs: residual")

        with self.assertRaisesRegex(sync_goland_ops.SyncError, "残留 yjx"):
            sync_goland_ops.sync(self.source, self.target)
        self.assertEqual(len(self.target_log()), 1)

    def test_rejects_crlf_source_blob(self) -> None:
        write(self.source, f"{SOURCE_SKILL}/SKILL.md", "---\r\nname: yjx-goland-ops\r\n---\r\n")
        commit_all(self.source, "docs: crlf")

        with self.assertRaisesRegex(sync_goland_ops.SyncError, "CRLF"):
            sync_goland_ops.sync(self.source, self.target)

    def test_git_environment_from_hook_does_not_leak(self) -> None:
        source_head = run_git(self.source, "rev-parse", "HEAD")
        leaked = {
            "GIT_DIR": str(self.source / ".git"),
            "GIT_INDEX_FILE": ".git/index",
            "GIT_AUTHOR_DATE": "2001-01-01T00:00:00+0000",
            "GIT_AUTHOR_NAME": "leaked",
        }
        with patch.dict(os.environ, leaked):
            sync_goland_ops.sync(self.source, self.target)

        self.assertEqual(run_git(self.source, "rev-parse", "HEAD"), source_head)
        self.assertEqual(len(self.target_log()), 2)
        author = run_git(self.target, "log", "-1", "--format=%an %ad", "--date=format:%Y")
        self.assertEqual(author.split()[0], "tester")
        self.assertNotEqual(author.split()[1], "2001")


class TargetStateTest(SyncTestCase):
    def master_log(self) -> list[str]:
        return run_git(self.target, "log", "--format=%s", "master").splitlines()

    def change_source(self, subject: str = "fix(yjx-goland-ops): 更新") -> None:
        write(self.source, f"{SOURCE_SKILL}/references/new.md", f"{subject}\n")
        commit_all(self.source, subject)

    def test_other_branch_appends_to_master_without_touching_worktree(self) -> None:
        sync_goland_ops.sync(self.source, self.target)
        run_git(self.target, "checkout", "-q", "-b", "feature", "HEAD~1")
        write(self.target, "work.txt", "feature work\n")
        run_git(self.target, "add", "work.txt")
        self.change_source()

        commit = sync_goland_ops.sync(self.source, self.target)

        self.assertEqual(run_git(self.target, "rev-parse", "master"), commit)
        self.assertEqual(self.master_log()[0], "fix(vk-goland-ops): 更新")
        self.assertEqual(run_git(self.target, "rev-parse", "--abbrev-ref", "HEAD"), "feature")
        self.assertFalse((self.target / TARGET_SKILL).exists())
        self.assertEqual(run_git(self.target, "status", "--porcelain"), "A  work.txt")
        run_git(self.target, "stash", "-q")
        run_git(self.target, "checkout", "-q", "master")
        self.assertTrue((self.target / TARGET_SKILL / "references/new.md").is_file())
        self.assertEqual(run_git(self.target, "status", "--porcelain"), "")

    def test_repeated_appends_on_feature_branch_with_older_mirror(self) -> None:
        sync_goland_ops.sync(self.source, self.target)
        run_git(self.target, "checkout", "-q", "-b", "feature")
        self.change_source("fix(yjx-goland-ops): 第一次追加")
        sync_goland_ops.sync(self.source, self.target)
        self.change_source("fix(yjx-goland-ops): 第二次追加")

        commit = sync_goland_ops.sync(self.source, self.target)

        self.assertEqual(run_git(self.target, "rev-parse", "master"), commit)
        self.assertEqual(self.master_log()[:2], ["fix(vk-goland-ops): 第二次追加", "fix(vk-goland-ops): 第一次追加"])
        self.assertEqual(run_git(self.target, "status", "--porcelain"), "")
        self.assertFalse((self.target / TARGET_SKILL / "references/new.md").exists())

    def test_case_only_rename_converges_on_master(self) -> None:
        sync_goland_ops.sync(self.source, self.target)
        run_git(self.source, "mv", f"{SOURCE_SKILL}/references/old.md", f"{SOURCE_SKILL}/references/tmp.md")
        run_git(self.source, "mv", f"{SOURCE_SKILL}/references/tmp.md", f"{SOURCE_SKILL}/references/Old.md")
        commit_all(self.source, "docs(yjx-goland-ops): 改名")

        self.assertIsNotNone(sync_goland_ops.sync(self.source, self.target))

        names = run_git(self.target, "ls-tree", "-r", "--name-only", "HEAD", "--", f"{TARGET_SKILL}/references")
        self.assertEqual(names, f"{TARGET_SKILL}/references/Old.md")
        self.assertIsNone(sync_goland_ops.sync(self.source, self.target))

    def test_other_branch_refuses_when_master_checked_out_elsewhere(self) -> None:
        run_git(self.target, "checkout", "-q", "-b", "feature")
        run_git(self.target, "worktree", "add", "-q", str(self.target.parent / "wt"), "master")
        before = run_git(self.target, "rev-parse", "master")

        with self.assertRaisesRegex(sync_goland_ops.SyncError, "其他 worktree"):
            sync_goland_ops.sync(self.source, self.target)
        self.assertEqual(run_git(self.target, "rev-parse", "master"), before)

    def test_other_staged_paths_stay_staged_and_excluded(self) -> None:
        write(self.target, "other.txt", "x\n")
        run_git(self.target, "add", "other.txt")

        sync_goland_ops.sync(self.source, self.target)

        files = run_git(self.target, "show", "--name-only", "--format=", "HEAD").splitlines()
        self.assertNotIn("other.txt", files)
        self.assertEqual(run_git(self.target, "diff", "--cached", "--name-only"), "other.txt")
        self.assertIsNone(sync_goland_ops.sync(self.source, self.target))

    def test_manual_edits_and_extra_files_are_overwritten(self) -> None:
        sync_goland_ops.sync(self.source, self.target)
        write(self.target, f"{TARGET_SKILL}/SKILL.md", "hand edit\n")
        write(self.target, f"{TARGET_SKILL}/extra.md", "extra\n")

        self.assertIsNone(sync_goland_ops.sync(self.source, self.target))

        self.assertIn("name: vk-goland-ops", (self.target / TARGET_SKILL / "SKILL.md").read_text(encoding="utf-8"))
        self.assertFalse((self.target / TARGET_SKILL / "extra.md").exists())
        self.assertEqual(run_git(self.target, "status", "--porcelain"), "")

    def test_crlf_checkout_is_not_rewritten(self) -> None:
        sync_goland_ops.sync(self.source, self.target)
        run_git(self.target, "config", "core.autocrlf", "true")
        skill = self.target / TARGET_SKILL / "SKILL.md"
        skill.unlink()
        run_git(self.target, "checkout", "--", TARGET_SKILL)

        self.assertIsNone(sync_goland_ops.sync(self.source, self.target))
        self.assertIn(b"\r\n", skill.read_bytes())
        self.assertEqual(run_git(self.target, "status", "--porcelain"), "")

    def test_operation_in_progress_skips_writing(self) -> None:
        sync_goland_ops.sync(self.source, self.target)
        self.change_source()
        (self.target / ".git" / "MERGE_HEAD").write_text(run_git(self.target, "rev-parse", "HEAD") + "\n")
        before = run_git(self.target, "rev-parse", "HEAD")

        with self.assertRaisesRegex(sync_goland_ops.SyncError, "MERGE_HEAD"):
            sync_goland_ops.sync(self.source, self.target)
        self.assertEqual(run_git(self.target, "rev-parse", "HEAD"), before)
        self.assertFalse((self.target / TARGET_SKILL / "references/new.md").exists())

    def test_ref_move_failure_leaves_index_with_new_mirror(self) -> None:
        sync_goland_ops.sync(self.source, self.target)
        self.change_source()
        before = run_git(self.target, "rev-parse", "HEAD")

        with patch.object(sync_goland_ops, "move_master", side_effect=sync_goland_ops.SyncError("cas")):
            with self.assertRaises(sync_goland_ops.SyncError):
                sync_goland_ops.sync(self.source, self.target)

        self.assertEqual(run_git(self.target, "rev-parse", "HEAD"), before)
        self.assertEqual(run_git(self.target, "diff", "--cached", "--name-only"), f"{TARGET_SKILL}/references/new.md")
        self.assertEqual(run_git(self.target, "diff", "--name-only"), "")

    def test_missing_readme_row_writes_files_but_does_not_commit(self) -> None:
        write(self.target, "README.md", "no row\n")
        commit_all(self.target, "chore: drop row")
        before = run_git(self.target, "rev-parse", "HEAD")

        with self.assertRaisesRegex(sync_goland_ops.SyncError, "缺少"):
            sync_goland_ops.sync(self.source, self.target)
        self.assertEqual(run_git(self.target, "rev-parse", "HEAD"), before)
        self.assertTrue((self.target / TARGET_SKILL / "SKILL.md").is_file())
        self.assertEqual(run_git(self.target, "diff", "--cached", "--name-only"), "")

    def test_unrelated_dirty_files_do_not_block(self) -> None:
        write(self.target, "README.md", f"| [vk-goland-ops]({TARGET_SKILL}/README.md) | edited |\n")

        self.assertIsNotNone(sync_goland_ops.sync(self.source, self.target))
        self.assertIn("edited", (self.target / "README.md").read_text(encoding="utf-8"))
        self.assertIn("README.md", run_git(self.target, "status", "--porcelain"))

    def test_source_range_survives_manual_commit_of_mirror(self) -> None:
        sync_goland_ops.sync(self.source, self.target)
        write(self.target, f"{TARGET_SKILL}/SKILL.md", "hand edit\n")
        commit_all(self.target, "chore: 顺带提交")
        self.change_source("fix(yjx-goland-ops): 后续更新")

        sync_goland_ops.sync(self.source, self.target)

        self.assertEqual(self.target_log()[0], "fix(vk-goland-ops): 后续更新")
        self.assertIn("源提交范围:", run_git(self.target, "log", "-1", "--format=%B"))


class HookTest(SyncTestCase):
    def hooks(self) -> Path:
        return self.source / ".git" / "hooks"

    def test_refuses_to_overwrite_foreign_hook(self) -> None:
        self.hooks().mkdir(exist_ok=True)
        (self.hooks() / "post-merge").write_text("#!/bin/sh\necho mine\n", encoding="utf-8")

        with self.assertRaisesRegex(sync_goland_ops.SyncError, "post-merge"):
            sync_goland_ops.install_hook(self.source, self.target)
        self.assertFalse((self.hooks() / "post-commit").exists())

    def test_install_replaces_legacy_hooks_with_personal_script(self) -> None:
        legacy = """#!/bin/sh
# managed-by: vk-skills/scripts/sync-goland-ops.py
"""
        self.hooks().mkdir(exist_ok=True)
        for name in sync_goland_ops.HOOK_NAMES:
            (self.hooks() / name).write_text(legacy, encoding="utf-8")

        sync_goland_ops.install_hook(self.source, self.target)

        content = (self.hooks() / "post-commit").read_text(encoding="utf-8")
        self.assertIn(sync_goland_ops.HOOK_MARKER, content)
        self.assertIn((self.source / "scripts" / "sync-goland-ops.py").resolve().as_posix(), content)
        self.assertNotIn("vk-skills/scripts/sync-goland-ops.py", content)

    def test_commit_on_main_triggers_sync_and_uninstall_removes_hooks(self) -> None:
        sync_goland_ops.sync(self.source, self.target)
        sync_goland_ops.install_hook(self.source, self.target)
        script = self.source / "scripts" / "sync-goland-ops.py"
        script.parent.mkdir()
        script.write_bytes(MODULE_PATH.read_bytes())

        write(self.source, f"{SOURCE_SKILL}/references/new.md", "new\n")
        commit_all(self.source, "fix(yjx-goland-ops): 经 hook 同步")

        self.assertEqual(self.target_log()[0], "fix(vk-goland-ops): 经 hook 同步")
        sync_goland_ops.uninstall_hook(self.source)
        self.assertFalse(any((self.hooks() / name).exists() for name in sync_goland_ops.HOOK_NAMES))

    def test_hook_failure_is_logged_without_raising(self) -> None:
        run_git(self.target, "checkout", "-q", "--detach")

        self.assertEqual(sync_goland_ops.run_hook(self.source, self.target), 0)
        log = self.source / ".git" / sync_goland_ops.FAILURE_LOG
        self.assertIn("分离 HEAD", log.read_text(encoding="utf-8"))

    def test_hook_skips_non_main_branch(self) -> None:
        run_git(self.source, "checkout", "-q", "-b", "topic")

        sync_goland_ops.run_hook(self.source, self.target)
        self.assertEqual(len(self.target_log()), 1)


if __name__ == "__main__":
    unittest.main()
