"""Protocol/accounting checks using isolated records; no model requests."""
import importlib.util
import contextlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/codex-compaction-usage.py"
SPEC = importlib.util.spec_from_file_location("codex_compaction_usage", SCRIPT)
usage = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(usage)


def record(kind, payload, at="2026-12-15T08:00:05Z"):
    return {"type": kind, "payload": payload, "timestamp": at}


class UsageTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.path = self.root / "rollout.jsonl"
        self.tokens = {
            "thread_id": "native", "response_id": "compact-response", "model": "model",
            "usage": {"input_tokens": 1000, "cached_input_tokens": 900, "output_tokens": 10},
        }
        self.compact = {
            "compaction_response_id": "compact-response",
            "latest_token_usage_record": self.tokens,
            "replacement_history": [{"type": "compaction", "encrypted_content": "opaque"}],
        }

    def write(self, extra=None, standalone=True):
        rows = [record("session_meta", {"id": "native"})]
        if standalone:
            rows.append(record("token_usage_record", self.tokens))
        rows += [record("compacted", self.compact)] + (extra or [])
        self.path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf8")

    def test_matches_compaction_instead_of_last_chat_or_token_count(self):
        self.write([
            record("token_usage_record", {**self.tokens, "response_id": "chat", "usage": {"cached_input_tokens": 0}}),
            record("event_msg", {"type": "token_count", "info": {"last_token_usage": {"cached_input_tokens": 0}}}),
        ])
        result = usage.read_usage(self.path)
        self.assertEqual((result["cached_input_tokens"], result["uncached_input_tokens"], result["cache_hit_percent"]), (900, 100, 90))

    def test_missing_cache_is_distinct_from_reported_zero(self):
        del self.tokens["usage"]["cached_input_tokens"]
        self.write()
        result = usage.read_usage(self.path)
        self.assertEqual(result["cache_usage_status"], "not_reported")
        self.assertIsNone(result["cached_input_tokens"])
        self.assertIsNone(result["cache_hit_percent"])
        self.tokens["usage"]["cached_input_tokens"] = 0
        self.write()
        self.assertEqual(usage.read_usage(self.path)["cache_usage_status"], "reported")

    def test_embedded_only_record_and_zero_input(self):
        self.tokens["usage"].update(input_tokens=0, cached_input_tokens=0)
        self.write(standalone=False)
        self.assertIsNone(usage.read_usage(self.path)["cache_hit_percent"])

    def test_refuses_identity_mismatch(self):
        self.write()
        with self.assertRaises(usage.provider.RepairError):
            usage.read_usage(self.path, expected_native="other-native")
        self.tokens["thread_id"] = "other-native"
        self.write()
        with self.assertRaises(usage.provider.RepairError):
            usage.read_usage(self.path)

    def test_refuses_mismatched_response_or_conflicting_usage(self):
        self.compact["latest_token_usage_record"] = {**self.tokens, "response_id": "other"}
        self.write()
        with self.assertRaises(usage.provider.RepairError):
            usage.read_usage(self.path)
        self.compact["latest_token_usage_record"] = {**self.tokens, "usage": {"input_tokens": 1}}
        self.write()
        with self.assertRaises(usage.provider.RepairError):
            usage.read_usage(self.path)

    def test_refuses_invalid_usage_numbers(self):
        for value in [1001, -1, True, "900"]:
            with self.subTest(value=value):
                self.tokens["usage"]["cached_input_tokens"] = value
                self.write()
                with self.assertRaises(usage.provider.RepairError):
                    usage.read_usage(self.path)

    def test_time_window_excludes_later_compaction(self):
        other = {**self.tokens, "response_id": "later", "usage": {"input_tokens": 1000, "cached_input_tokens": 0}}
        self.write([
            record("token_usage_record", other, "2026-12-15T09:00:00Z"),
            record("compacted", {"compaction_response_id": "later"}, "2026-12-15T09:00:01Z"),
        ])
        window = tuple(usage.timestamp(t) for t in ["2026-12-15T08:00:00Z", "2026-12-15T08:00:10Z"])
        self.assertEqual(usage.read_usage(self.path, window=window)["cached_input_tokens"], 900)

    def test_partial_tail_does_not_hide_corrupt_full_line(self):
        self.write()
        with self.path.open("a", encoding="utf8") as stream:
            stream.write('{"type":')
        self.assertTrue(usage.read_usage(self.path)["incomplete_tail_ignored"])
        with self.path.open("a", encoding="utf8") as stream:
            stream.write("\n")
        with self.assertRaises(usage.provider.RepairError):
            usage.read_usage(self.path)

    def test_t3_uses_historical_compaction_binding_read_only(self):
        t3_home, codex_home = self.root / "t3", self.root / "codex"
        (t3_home / "userdata").mkdir(parents=True)
        codex_home.mkdir()
        db_path = t3_home / "userdata/statev2.sqlite"
        with contextlib.closing(sqlite3.connect(db_path)) as db, db:
            db.executescript("""
                CREATE TABLE orchestration_v2_projection_runs(run_id TEXT,ordinal INTEGER,payload_json TEXT);
                CREATE TABLE orchestration_v2_projection_turn_items(run_id TEXT,thread_id TEXT,type TEXT,status TEXT,provider_thread_id TEXT,updated_at TEXT);
                CREATE TABLE orchestration_v2_projection_provider_threads(thread_id TEXT,provider_thread_id TEXT,driver TEXT,payload_json TEXT);
            """)
            for ordinal, native in [(1, "native"), (2, "new-native")]:
                times = {"startedAt": f"2026-12-15T0{ordinal + 7}:00:00Z", "completedAt": f"2026-12-15T0{ordinal + 7}:00:10Z"}
                db.execute("INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?)", (str(ordinal), ordinal, json.dumps(times)))
                db.execute("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?)", (str(ordinal), "thread", "compaction", "completed", native, times["completedAt"]))
                db.execute("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?,?,?,?)", ("thread", native, "codex", json.dumps({"nativeThreadRef": {"nativeId": native}})))
        with contextlib.closing(sqlite3.connect(codex_home / "state_5.sqlite")) as db, db:
            db.execute("CREATE TABLE threads(id TEXT,rollout_path TEXT)")
            db.executemany("INSERT INTO threads VALUES (?,?)", [("native", str(self.path)), ("new-native", str(self.root / "new.jsonl"))])
        before = db_path.read_bytes()
        self.assertEqual(usage.locate_thread("thread", 1, t3_home, codex_home)[1], "native")
        self.assertEqual(usage.locate_thread("thread", None, t3_home, codex_home)[1], "new-native")
        self.assertEqual(db_path.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
