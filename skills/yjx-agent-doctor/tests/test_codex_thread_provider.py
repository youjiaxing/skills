"""Core persistence tests with isolated SQLite databases and rollout files."""
import importlib.util
import contextlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/codex-thread-provider.py'
SPEC = importlib.util.spec_from_file_location('codex_thread_provider', SCRIPT)
repair = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(repair)
THREAD = '11111111-1111-1111-1111-111111111111'
NATIVE = '22222222-2222-2222-2222-222222222222'
OTHER = '33333333-3333-3333-3333-333333333333'
TURNS = [{'id': 'turn-1', 'items': [{'id': 'item-1', 'type': 'commandExecution'}]}]

@contextlib.contextmanager
def database(path):
    connection = sqlite3.connect(path)
    try:
        with connection:
            yield connection
    finally:
        connection.close()

class MigrationTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='codex-provider-test-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.home, self.t3 = self.root / 'codex', self.root / 't3'
        self.rollout = self.home / 'sessions/rollout.jsonl'
        self.rollout.parent.mkdir(parents=True)
        (self.t3 / 'userdata/logs/provider').mkdir(parents=True)
        self.original = (json.dumps({'type': 'session_meta', 'payload': {
            'id': NATIVE, 'model_provider': 'custom', 'history_mode': 'paginated',
            'history_base': {'thread_id': OTHER, 'end_ordinal_exclusive': 7, 'end_byte_offset': 42},
            'unknown_field': 'preserve'
        }}) + '\n{"type":"event_msg","payload":{"type":"task_complete"}}\n').encode()
        self.rollout.write_bytes(self.original)
        with database(self.home / 'state_5.sqlite') as db:
            db.execute('CREATE TABLE threads(id TEXT PRIMARY KEY,model_provider TEXT,rollout_path TEXT,model TEXT)')
            db.executemany('INSERT INTO threads VALUES(?,?,?,?)', [
                (NATIVE, 'custom', str(self.rollout), 'original-model'), (OTHER, 'custom', 'unchanged', 'other-model')])
        with database(self.t3 / 'userdata/statev2.sqlite') as db:
            db.executescript('''
                CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT,active_provider_thread_id TEXT,deleted_at TEXT);
                CREATE TABLE orchestration_v2_projection_provider_threads(thread_id TEXT,provider_thread_id TEXT,driver TEXT,status TEXT,payload_json TEXT);
                CREATE TABLE orchestration_v2_projection_runs(thread_id TEXT,status TEXT);
                CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id TEXT,resolved_at TEXT);
            ''')
            db.execute('INSERT INTO orchestration_v2_projection_threads VALUES(?,?,NULL)', (THREAD, 'binding'))
            db.execute('INSERT INTO orchestration_v2_projection_provider_threads VALUES(?,?,?,?,?)',
                       (THREAD, 'binding', 'codex', 'idle', json.dumps({'nativeThreadRef': {'nativeId': NATIVE}})))
        self.log = self.t3 / f'userdata/logs/provider/events.{THREAD}.log'
        self.event('thread/resume', '2026-12-09T00:00:00.000Z')
        self.event('thread/closed', '2026-12-09T00:01:00.000Z')
        self.task = repair.Maintenance(self.home, self.t3, THREAD)
        reader = patch.object(self.task, 'history', return_value=TURNS)
        reader.start()
        self.addCleanup(reader.stop)
        self.backup = self.task.backup_path(NATIVE, None)

    def event(self, method, stamp, native=NATIVE):
        payload = {'event': {'payload': {'method': method, 'params': {'threadId': native}}}}
        with self.log.open('a', encoding='utf-8') as stream:
            stream.write(f'[{stamp}] NTIVE: ' + json.dumps(payload) + '\n')

    def row(self, native=NATIVE):
        with database(self.home / 'state_5.sqlite') as db:
            return db.execute('SELECT model_provider,model FROM threads WHERE id=?', (native,)).fetchone()

    def test_scoped_migration_preserves_body_pagination_and_model(self):
        result = self.task.migrate()
        self.assertEqual(result['status'], 'migrated')
        self.assertFalse(result['model_request_tested'])
        self.assertEqual(self.row(), ('openai', 'original-model'))
        self.assertEqual(self.row(OTHER), ('custom', 'other-model'))
        changed = self.rollout.read_bytes()
        self.assertEqual(len(changed), len(self.original))
        self.assertEqual(changed.partition(b'\n')[2], self.original.partition(b'\n')[2])
        before = json.loads(self.original.partition(b'\n')[0])['payload']
        self.assertEqual(json.loads(changed.partition(b'\n')[0])['payload'], dict(before, model_provider='openai'))
        self.assertEqual((self.backup / 'rollout.before.jsonl').read_bytes(), self.original)

    def test_repeat_migration_does_not_rewrite_or_create_backup(self):
        self.task.migrate()
        names, raw = sorted(p.name for p in self.backup.iterdir()), self.rollout.read_bytes()
        self.assertEqual(self.task.migrate()['status'], 'already_openai')
        self.assertEqual(self.rollout.read_bytes(), raw)
        self.assertEqual(sorted(p.name for p in self.backup.iterdir()), names)

    def test_restore_reverses_migration_and_is_repeatable(self):
        self.task.migrate()
        for _ in range(2):
            self.assertEqual(self.task.restore(self.backup)['status'], 'restored')
            self.assertEqual(self.rollout.read_bytes(), self.original)
            self.assertEqual(self.row(), ('custom', 'original-model'))

    def test_active_run_blocks_writes(self):
        with database(self.t3 / 'userdata/statev2.sqlite') as db:
            db.execute('INSERT INTO orchestration_v2_projection_runs VALUES(?,?)', (THREAD, 'running'))
        with self.assertRaises(repair.RepairError): self.task.migrate()
        self.assertEqual(self.rollout.read_bytes(), self.original)
        self.assertFalse(self.backup.exists())

    def test_pending_request_blocks_writes(self):
        with database(self.t3 / 'userdata/statev2.sqlite') as db:
            db.execute('INSERT INTO orchestration_v2_projection_runtime_requests VALUES(?,NULL)', (THREAD,))
        with self.assertRaises(repair.RepairError): self.task.migrate()
        self.assertFalse(self.backup.exists())

    def test_queued_message_is_preserved_while_unloaded_thread_is_migrated(self):
        with database(self.t3 / 'userdata/statev2.sqlite') as db:
            db.execute('INSERT INTO orchestration_v2_projection_runs VALUES(?,?)', (THREAD, 'queued'))
        self.assertEqual(self.task.migrate()['status'], 'migrated')
        with database(self.t3 / 'userdata/statev2.sqlite') as db:
            rows = db.execute('SELECT thread_id,status FROM orchestration_v2_projection_runs').fetchall()
        self.assertEqual(rows, [(THREAD, 'queued')])

    def test_guard_serializes_persisted_run_starts(self):
        with self.task.guard(NATIVE):
            connection = sqlite3.connect(self.t3 / 'userdata/statev2.sqlite', timeout=0.01)
            try:
                with self.assertRaises(sqlite3.OperationalError):
                    connection.execute('BEGIN IMMEDIATE')
            finally:
                connection.close()

    def test_loaded_thread_cannot_use_old_close_evidence(self):
        self.event('thread/resume', '2026-12-09T00:02:00.000Z')
        with self.assertRaises(repair.RepairError): self.task.migrate()
        self.assertEqual(self.row()[0], 'custom')
        self.assertFalse(self.backup.exists())

    def test_another_thread_close_is_not_target_unload_evidence(self):
        self.log.unlink()
        self.event('thread/closed', '2026-12-09T00:03:00.000Z', OTHER)
        with self.assertRaises(repair.RepairError): self.task.migrate()
        self.assertFalse(self.backup.exists())

    def test_database_error_restores_file(self):
        with database(self.home / 'state_5.sqlite') as db:
            db.execute("CREATE TRIGGER block_migration BEFORE UPDATE ON threads BEGIN SELECT RAISE(ABORT,'blocked'); END")
        with self.assertRaises(sqlite3.IntegrityError): self.task.migrate()
        self.assertEqual(self.row()[0], 'custom')
        self.assertEqual(self.rollout.read_bytes(), self.original)
        self.assertTrue((self.backup / 'manifest.json').is_file())

    def test_process_exit_between_file_and_db_can_be_restored(self):
        helper = self.root / 'crash.py'
        helper.write_text(f'''import importlib.util,os
from pathlib import Path
s=importlib.util.spec_from_file_location('repair',{str(SCRIPT)!r});m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
t=m.Maintenance({str(self.home)!r},{str(self.t3)!r},{THREAD!r});t.history=lambda native:{TURNS!r}
original=m.atomic_write
def crash(path,data):
 original(path,data)
 if path==Path({str(self.rollout)!r}).resolve():os._exit(73)
m.atomic_write=crash
t.migrate()
''', encoding='utf-8')
        result = subprocess.run([sys.executable, str(helper)], capture_output=True, timeout=15)
        self.assertEqual(result.returncode, 73, result.stderr.decode(errors='replace'))
        self.assertEqual(self.row()[0], 'custom')
        self.assertEqual(json.loads(self.rollout.read_bytes().partition(b'\n')[0])['payload']['model_provider'], 'openai')
        self.task.restore(self.backup)
        self.assertEqual(self.rollout.read_bytes(), self.original)

    def test_restore_does_not_discard_appended_history(self):
        self.task.migrate()
        with self.rollout.open('ab') as stream: stream.write(b'{"type":"event_msg","payload":{"type":"new_event"}}\n')
        before = self.rollout.read_bytes()
        with self.assertRaises(repair.RepairError): self.task.restore(self.backup)
        self.assertEqual(self.rollout.read_bytes(), before)
        self.assertEqual(self.row()[0], 'openai')

    def test_exit_before_manifest_publication_does_not_block_retry(self):
        helper = self.root / 'crash_before_manifest.py'
        helper.write_text(f'''import importlib.util,os
s=importlib.util.spec_from_file_location('repair',{str(SCRIPT)!r});m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
t=m.Maintenance({str(self.home)!r},{str(self.t3)!r},{THREAD!r});t.history=lambda native:{TURNS!r}
original=m.atomic_json
def crash(path,data):
 if path.name=='manifest.json':os._exit(74)
 original(path,data)
m.atomic_json=crash
t.migrate()
''', encoding='utf-8')
        result = subprocess.run([sys.executable, str(helper)], capture_output=True, timeout=15)
        self.assertEqual(result.returncode, 74, result.stderr.decode(errors='replace'))
        self.assertFalse(self.backup.exists())
        self.assertEqual(self.rollout.read_bytes(), self.original)
        self.assertEqual(self.row()[0], 'custom')
        self.assertEqual(self.task.migrate()['status'], 'migrated')

    def test_exit_after_backup_publication_reuses_complete_backup(self):
        helper = self.root / 'crash_after_manifest.py'
        helper.write_text(f'''import importlib.util,os
s=importlib.util.spec_from_file_location('repair',{str(SCRIPT)!r});m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
t=m.Maintenance({str(self.home)!r},{str(self.t3)!r},{THREAD!r});t.history=lambda native:{TURNS!r}
t.replace_pair=lambda *args:os._exit(75)
t.migrate()
''', encoding='utf-8')
        result = subprocess.run([sys.executable, str(helper)], capture_output=True, timeout=15)
        self.assertEqual(result.returncode, 75, result.stderr.decode(errors='replace'))
        manifest = (self.backup / 'manifest.json').read_bytes()
        self.assertEqual(self.rollout.read_bytes(), self.original)
        self.assertEqual(self.task.migrate()['status'], 'migrated')
        self.assertEqual((self.backup / 'manifest.json').read_bytes(), manifest)

    def test_existing_valid_backup_is_not_overwritten_on_mismatch(self):
        self.task.migrate()
        self.task.restore(self.backup)
        self.rollout.write_bytes(self.original + b'\n')
        manifest = (self.backup / 'manifest.json').read_bytes()
        with self.assertRaises(repair.RepairError): self.task.migrate()
        self.assertEqual((self.backup / 'manifest.json').read_bytes(), manifest)
        self.assertEqual(self.row()[0], 'custom')

    def test_verify_allows_new_turns_but_checks_old_content(self):
        self.task.migrate()
        self.task.history.return_value = TURNS + [{'id': 'turn-2', 'items': []}]
        self.assertEqual(self.task.verify(self.backup)['additional_turns'], 1)
        self.task.history.return_value = [{'id': 'changed', 'items': []}]
        with self.assertRaises(repair.RepairError): self.task.verify(self.backup)

    def test_backup_identity_and_integrity_are_enforced(self):
        self.task.migrate()
        manifest = self.backup / 'manifest.json'
        data = json.loads(manifest.read_text(encoding='utf-8'));data['thread_id'] = OTHER
        manifest.write_text(json.dumps(data), encoding='utf-8')
        with self.assertRaises(repair.RepairError): self.task.restore(self.backup)
        data['thread_id'] = THREAD;manifest.write_text(json.dumps(data), encoding='utf-8')
        (self.backup / 'rollout.before.jsonl').write_bytes(b'corrupt')
        with self.assertRaises(repair.RepairError): self.task.restore(self.backup)
        self.assertEqual(self.row()[0], 'openai')

    def test_concurrent_history_change_is_not_overwritten(self):
        def change(native):
            self.rollout.write_bytes(self.original + b'\n')
            return TURNS
        self.task.history.side_effect = change
        with self.assertRaises(repair.RepairError): self.task.migrate()
        self.assertEqual(self.rollout.read_bytes(), self.original + b'\n')
        self.assertFalse(self.backup.exists())

    def test_rollout_outside_home_is_not_modified(self):
        outside = self.root / 'outside.jsonl';outside.write_bytes(self.original)
        with database(self.home / 'state_5.sqlite') as db:
            db.execute('UPDATE threads SET rollout_path=? WHERE id=?', (str(outside), NATIVE))
        with self.assertRaises(repair.RepairError): self.task.migrate()
        self.assertEqual(outside.read_bytes(), self.original)

if __name__ == '__main__':
    unittest.main()
