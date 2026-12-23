import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { analyzeT3Thread, cleanupTempEvidenceFile, preflightT3Thread, collectSubagentEvidence } from '../skills/yjx-retro/scripts/extract-session-evidence.mjs';

// Structural persistence fixtures; these do not evaluate model or prompt behavior.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retro-regression-'));
  const dbPath = path.join(dir, 'state.sqlite');
  const db = new DatabaseSync(dbPath);
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY,title TEXT,created_at TEXT,deleted_at TEXT,payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY,thread_id TEXT,ordinal INTEGER,provider TEXT,provider_instance_id TEXT,provider_thread_id TEXT,status TEXT,payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY,thread_id TEXT,run_id TEXT,provider_thread_id TEXT,ordinal INTEGER,type TEXT,status TEXT,updated_at TEXT,payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT,thread_id TEXT,payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT,thread_id TEXT,run_id TEXT,child_thread_id TEXT,origin TEXT,started_at TEXT);
  `);
  const ts = '2020-01-02T00:00:00.000Z';
  const thread = id => db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,NULL,?)').run(id,id,'2020-01-01T00:00:00Z','{}');
  const run = (id, n, status='completed') => db.prepare('INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,ordinal,provider,provider_instance_id,provider_thread_id,status,payload_json) VALUES (?,?,?,?,?,?,?,?)').run(id,'root',n,'codex','codex','pt',status,'{}');
  const item = (id, owner, runId, ordinal, type, payload={}) => db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?,?,?)').run(id,owner,runId,'pt',ordinal,type,'completed',ts,JSON.stringify({startedAt:ts,...payload}));
  thread('root');
  return {dir,dbPath,db,thread,run,item,ts};
}

test('rolled_back retro remains evidence but cannot become automatic baseline', t => {
  const f=fixture(t);
  f.run('r1',1); f.run('r2',2,'rolled_back'); f.run('r3',3,'running');
  f.item('old','root','r1',10,'user_message',{text:'$yjx-retro'});
  f.item('compaction','root','r2',15,'compaction');
  f.item('withdrawn','root','r2',20,'user_message',{text:'$yjx-retro'});
  f.item('current','root','r3',30,'user_message',{text:'$yjx-retro'});
  let result=preflightT3Thread(f.dbPath,'root');
  assert.equal(result.rangeStartOrdinal,10);
  assert.equal(result.route,'full');
  assert.equal(result.retroInvocations.find(i=>i.itemId==='withdrawn').runStatus,'rolled_back');
  assert.equal(preflightT3Thread(f.dbPath,'root',{sinceOrdinal:20}).rangeStartOrdinal,20);
  f.db.prepare("UPDATE orchestration_v2_projection_runs SET status='rolled_back' WHERE run_id='r1'").run();
  result=preflightT3Thread(f.dbPath,'root');
  assert.equal(result.previousRetro,null);
  assert.equal(result.rangeStartOrdinal,null);
});

test('structural child IDs are read despite unresolved parent points; actual body gaps stay distinct', async t => {
  const f=fixture(t); f.run('r1',1);
  f.item('root-item','root','r1',10,'assistant_message',{text:'root result'});
  f.thread('child'); f.thread('empty'); f.thread('late'); f.thread('nested');
  f.item('child-item','child',null,1,'assistant_message',{text:'child result'});
  f.item('nested-item','nested',null,1,'assistant_message',{text:'nested result'});
  const insert=f.db.prepare('INSERT INTO orchestration_v2_projection_subagents VALUES (?,?,?,?,?,?)');
  for (const id of ['child','empty','missing']) insert.run(id,'root','unresolved-run',id,'provider_native',f.ts);
  insert.run('late','root','unresolved-run','late','provider_native','2020-03-01T00:00:00Z');
  insert.run('nested','child','unresolved-run','nested','provider_native',f.ts);
  const result=await collectSubagentEvidence({sessionId:'root',t3Db:f.dbPath,untilOrdinal:10,untilTime:'2020-02-01T00:00:00Z'});
  const child=result.children.find(c=>c.id==='child');
  assert.equal(child.evidence.eventCount,1);
  assert.equal(child.evidence.result.preview,'child result');
  assert.ok(child.parents.some(p=>p.gaps.some(g=>g.reason==='root-association-run-unresolved')));
  assert.ok(result.gaps.some(g=>g.reason==='root-association-item-unresolved'));
  assert.ok(result.children.find(c=>c.id==='empty').evidence.gaps.some(g=>g.reason==='child-events-unavailable'));
  assert.equal(result.children.find(c=>c.id==='missing').evidence.coverage,'missing');
  assert.equal(result.children.some(c=>c.id==='late'),false);
  assert.equal(result.children.find(c=>c.id==='nested').evidence.eventCount,1);
});

test('tool-only child discovery expands its structural descendants without applying root ordinals', async t => {
  const f=fixture(t); f.run('r1',1); f.thread('child'); f.thread('nested');
  f.item('dispatch','root','r1',10,'dynamic_tool',{
    toolName:'spawn_agent', input:'{}', output:JSON.stringify({childThreadId:'child'}),
  });
  f.item('child-item','child',null,1000001,'assistant_message',{text:'child result'});
  f.item('nested-item','nested',null,2000001,'assistant_message',{text:'nested result'});
  f.db.prepare('INSERT INTO orchestration_v2_projection_subagents VALUES (?,?,?,?,?,?)')
    .run('nested','child','unresolved-run','nested','provider_native',f.ts);
  const result=await collectSubagentEvidence({sessionId:'root',t3Db:f.dbPath,untilOrdinal:10,untilTime:'2020-02-01T00:00:00Z'});
  assert.deepEqual(result.children.map(c=>c.id).sort(),['child','nested']);
  assert.equal(result.children.find(c=>c.id==='nested').evidence.eventCount,1);
});

test('cleanup canonicalizes actual temp aliases and preserves deletion restrictions', t => {
  const f=fixture(t);
  const target=path.join(f.dir,'retro-evidence.md');
  fs.writeFileSync(target,'evidence');
  let alias=path.join(fs.realpathSync.native(f.dir),'retro-evidence.md');
  if(process.platform==='win32') alias=alias.toUpperCase();
  assert.equal(cleanupTempEvidenceFile(alias).cleaned,true);
  assert.equal(fs.existsSync(target),false);
  assert.equal(cleanupTempEvidenceFile(target).reason,'not-found');
  assert.throws(()=>cleanupTempEvidenceFile(path.join(f.dir,'other.md')),/non-retro/);
  const directory=path.join(f.dir,'retro-directory.md'); fs.mkdirSync(directory);
  assert.throws(()=>cleanupTempEvidenceFile(directory),/non-regular/);
  const outside=fs.mkdtempSync(path.join(process.cwd(),'retro-outside-'));
  t.after(()=>fs.rmSync(outside,{recursive:true,force:true}));
  const outsideFile=path.join(outside,'retro-evidence.md'); fs.writeFileSync(outsideFile,'keep');
  assert.throws(()=>cleanupTempEvidenceFile(outsideFile),/outside system temp/);
  const link=path.join(f.dir,'escape');
  fs.symlinkSync(outside,link,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>cleanupTempEvidenceFile(path.join(link,'retro-evidence.md')),/outside system temp/);
  assert.equal(fs.readFileSync(outsideFile,'utf8'),'keep');
  if(process.platform!=='win32') {
    const fileLink=path.join(f.dir,'retro-link.md'); fs.symlinkSync(outsideFile,fileLink);
    assert.throws(()=>cleanupTempEvidenceFile(fileLink),/non-regular/);
  }
});

test('cancelled and canceled runs without turn_items surface user messages and count as cancelled', t => {
  const f = fixture(t);
  f.db.exec(`
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      role TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);
  f.db.prepare('ALTER TABLE orchestration_v2_projection_threads ADD COLUMN updated_at TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN provider_instance_id TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN driver TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN first_run_ordinal INTEGER').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN last_run_ordinal INTEGER').run();
  f.run('r1', 1, 'completed');
  f.run('r2', 2, 'cancelled');
  f.run('r3', 3, 'canceled');
  f.run('r4', 4, 'completed');
  f.db.prepare('ALTER TABLE orchestration_v2_projection_runs ADD COLUMN requested_at TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_runs ADD COLUMN completed_at TEXT').run();
  f.db.prepare('UPDATE orchestration_v2_projection_runs SET requested_at=?, completed_at=? WHERE run_id=?').run('2020-01-02T00:00:00.000Z', '2020-01-02T00:01:00.000Z', 'r1');
  f.db.prepare('UPDATE orchestration_v2_projection_runs SET requested_at=?, completed_at=? WHERE run_id=?').run('2020-01-02T00:02:00.000Z', '2020-01-02T00:02:10.000Z', 'r2');
  f.db.prepare('UPDATE orchestration_v2_projection_runs SET requested_at=?, completed_at=? WHERE run_id=?').run('2020-01-02T00:03:00.000Z', '2020-01-02T00:03:10.000Z', 'r3');
  f.db.prepare('UPDATE orchestration_v2_projection_runs SET requested_at=?, completed_at=? WHERE run_id=?').run('2020-01-02T00:04:00.000Z', '2020-01-02T00:05:00.000Z', 'r4');
  f.item('i1', 'root', 'r1', 1000001, 'user_message', { text: 'first message', startedAt: '2020-01-02T00:00:00.000Z' });
  f.item('i4', 'root', 'r4', 4000001, 'user_message', { text: 'fourth message', startedAt: '2020-01-02T00:04:00.000Z' });
  const insMsg = f.db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?,?,?,?,?,?,?)');
  insMsg.run('m2', 'root', 'r2', 'user', '2020-01-02T00:02:00.000Z', '2020-01-02T00:02:00.000Z', JSON.stringify({ createdBy: 'user', text: 'queued british cancelled', createdAt: '2020-01-02T00:02:00.000Z', updatedAt: '2020-01-02T00:02:00.000Z' }));
  insMsg.run('m3', 'root', 'r3', 'user', '2020-01-02T00:03:00.000Z', '2020-01-02T00:03:00.000Z', JSON.stringify({ createdBy: 'user', text: 'queued us canceled', createdAt: '2020-01-02T00:03:00.000Z', updatedAt: '2020-01-02T00:03:00.000Z' }));
  const report = analyzeT3Thread(f.dbPath, 'root', {
    sinceOrdinal: 1000001,
    untilOrdinal: 3999999,
    untilTime: '2020-01-02T00:03:30.000Z',
  });
  const texts = report.humanInputs.map((h) => h.text);
  assert.deepEqual(texts, ['first message', 'queued british cancelled', 'queued us canceled']);
  assert.equal(report.humanInputs[1].source, 'cancelled_run_message');
  assert.match(report.humanInputs[1].deliveryNote, /cancelled-run user message/);
  assert.equal(report.humanInputs[2].runStatus, 'canceled');
  assert.equal(report.contextSegments[0].failedRuns, 0);
  // Ensure cancelled and canceled runs also increment failedRuns when present in a context segment.
  f.item('i2', 'root', 'r2', 2000001, 'assistant_message', { text: 'partial', startedAt: '2020-01-02T00:02:05.000Z' });
  f.item('i3', 'root', 'r3', 3000001, 'assistant_message', { text: 'partial', startedAt: '2020-01-02T00:03:05.000Z' });
  const report2 = analyzeT3Thread(f.dbPath, 'root', {
    sinceOrdinal: 1000001,
    untilOrdinal: 3999999,
    untilTime: '2020-01-02T00:03:30.000Z',
  });
  assert.equal(report2.contextSegments[0].failedRuns, 2);
  assert.equal(report2.humanInputs.filter((h) => h.source === 'cancelled_run_message').length, 0);
});

test('cancelled-run recovery enforces bounds intersection, filters non-human roles, and tolerates legacy message tables', t => {
  const f = fixture(t);
  f.db.exec(`
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);
  f.db.prepare('ALTER TABLE orchestration_v2_projection_threads ADD COLUMN updated_at TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN provider_instance_id TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN driver TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN first_run_ordinal INTEGER').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN last_run_ordinal INTEGER').run();
  f.run('r1', 1, 'completed');
  f.run('r2', 2, 'cancelled');
  f.run('r0', 0, 'cancelled');
  f.run('r3', 3, 'cancelled');
  f.run('r4', 4, 'cancelled');
  f.run('r5', 5, 'completed');
  f.db.prepare('ALTER TABLE orchestration_v2_projection_runs ADD COLUMN requested_at TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_runs ADD COLUMN completed_at TEXT').run();
  f.item('i1', 'root', 'r1', 1000001, 'user_message', { text: 'kept', startedAt: '2020-01-02T00:05:00.000Z' });
  const legacyReport = analyzeT3Thread(f.dbPath, 'root', { sinceOrdinal: 1000001, untilOrdinal: 2999999 });
  assert.ok(legacyReport.historicalGaps.some((g) => g.reason.includes('messages-table-schema-incompatible')));
  assert.deepEqual(legacyReport.humanInputs.map((h) => h.text), ['kept']);

  f.db.prepare('ALTER TABLE orchestration_v2_projection_messages ADD COLUMN role TEXT').run();
  f.db.prepare('UPDATE orchestration_v2_projection_runs SET requested_at=? WHERE run_id=?').run('2020-01-02T00:01:00.000Z', 'r0');
  f.db.prepare('UPDATE orchestration_v2_projection_runs SET requested_at=? WHERE run_id=?').run('2020-01-02T00:06:00.000Z', 'r2');
  f.db.prepare('UPDATE orchestration_v2_projection_runs SET requested_at=? WHERE run_id=?').run('2020-01-02T00:07:00.000Z', 'r3');
  f.db.prepare('UPDATE orchestration_v2_projection_runs SET requested_at=? WHERE run_id=?').run('2020-01-02T00:08:00.000Z', 'r4');
  const ins = f.db.prepare('INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,created_at,updated_at,payload_json) VALUES (?,?,?,?,?,?,?)');
  // Earlier than first item (should still be recovered when no sinceTime is passed and ordinal >= sinceOrdinal).
  ins.run('m0', 'root', 'r0', 'user', '2020-01-02T00:01:00.000Z', '2020-01-02T00:01:00.000Z', JSON.stringify({ createdBy: 'user', text: 'early cancelled', createdAt: '2020-01-02T00:01:00.000Z', updatedAt: '2020-01-02T00:01:00.000Z' }));
  // Agent relay and system-created user-role payloads must be excluded.
  ins.run('m2_relay', 'root', 'r2', 'user', '2020-01-02T00:06:00.000Z', '2020-01-02T00:06:00.000Z', JSON.stringify({ createdBy: 'agent', creationSource: 'relay', text: 'relay note', createdAt: '2020-01-02T00:06:00.000Z' }));
  ins.run('m2_nocreator', 'root', 'r2', 'user', '2020-01-02T00:06:01.000Z', '2020-01-02T00:06:01.000Z', JSON.stringify({ text: 'unknown creator', createdAt: '2020-01-02T00:06:01.000Z', updatedAt: '2020-01-02T00:06:01.000Z' }));
  ins.run('scheduled-task-message:task-1:1577923562000:scheduled', 'root', 'r2', 'user', '2020-01-02T00:06:02.000Z', '2020-01-02T00:06:02.000Z', JSON.stringify({ createdBy: 'user', text: 'scheduled raw id', createdAt: '2020-01-02T00:06:02.000Z', updatedAt: '2020-01-02T00:06:02.000Z' }));
  ins.run('m2_null', 'root', 'r2', 'user', '2020-01-02T00:06:03.000Z', '2020-01-02T00:06:03.000Z', 'null');
  ins.run('m2_noupdated', 'root', 'r2', 'user', '2020-01-02T00:06:04.000Z', '', JSON.stringify({ createdBy: 'user', text: 'missing updatedAt', createdAt: '2020-01-02T00:06:04.000Z' }));
  ins.run('m2_human', 'root', 'r2', 'user', '2020-01-02T00:06:05.000Z', '2020-01-02T00:06:05.000Z', JSON.stringify({ createdBy: 'user', text: 'real human queued', createdAt: '2020-01-02T00:06:05.000Z', updatedAt: '2020-01-02T00:06:05.000Z' }));
  // Column updated_at after untilTime even when payload.updatedAt precedes cutoff: must record gap and not leak run into inRangeRunIds.
  ins.run('m3_late', 'root', 'r3', 'user', '2020-01-02T00:07:00.000Z', '2020-01-02T00:10:00.000Z', JSON.stringify({ createdBy: 'user', text: 'mutated late', createdAt: '2020-01-02T00:07:00.000Z', updatedAt: '2020-01-02T00:07:30.000Z' }));
  // Beyond untilOrdinal (4000000 > 3999999): must be excluded even though timestamp is inside untilTime.
  ins.run('m4_out', 'root', 'r4', 'user', '2020-01-02T00:08:00.000Z', '2020-01-02T00:08:00.000Z', JSON.stringify({ createdBy: 'user', text: 'outside ordinal', createdAt: '2020-01-02T00:08:00.000Z', updatedAt: '2020-01-02T00:08:00.000Z' }));

  const report = analyzeT3Thread(f.dbPath, 'root', {
    sinceOrdinal: 0,
    untilOrdinal: 3999999,
    untilTime: '2020-01-02T00:09:00.000Z',
  });
  assert.deepEqual(report.humanInputs.map((h) => h.text), ['early cancelled', 'kept', 'real human queued']);
  assert.equal(report.inRangeRunIds.includes('r3'), false);
  assert.equal(report.inRangeRunIds.includes('r4'), false);
  assert.ok(report.historicalGaps.some((g) => g.itemId === 'm2_null' && g.reason.includes('payload-invalid')));
  assert.ok(report.historicalGaps.some((g) => g.itemId === 'm2_noupdated' && g.reason.includes('updated-timestamp-missing')));
  assert.ok(report.historicalGaps.some((g) => g.itemId === 'm3_late' && g.reason.includes('updated-after-cutoff')));

  // Inverted ordinal bounds must return no recovered cancelled-run messages.
  const inverted = analyzeT3Thread(f.dbPath, 'root', {
    sinceOrdinal: 2999999,
    untilOrdinal: 2000000,
  });
  assert.equal(inverted.humanInputs.filter((h) => h.source === 'cancelled_run_message').length, 0);
});

test('cancelled-run insertion preserves non-monotonic turn_item projection order', t => {
  const f = fixture(t);
  f.db.exec(`
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      role TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_turn_item_positions (thread_id TEXT, turn_item_id TEXT, ordinal INTEGER);
  `);
  f.db.prepare('ALTER TABLE orchestration_v2_projection_threads ADD COLUMN updated_at TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN provider_instance_id TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN driver TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN first_run_ordinal INTEGER').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN last_run_ordinal INTEGER').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_runs ADD COLUMN requested_at TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_runs ADD COLUMN completed_at TEXT').run();
  f.run('r1', 1, 'completed');
  f.run('r2', 2, 'cancelled');
  f.run('r5', 5, 'completed');
  f.db.prepare('UPDATE orchestration_v2_projection_runs SET requested_at=? WHERE run_id=?').run('2020-01-02T00:06:00.000Z', 'r2');
  f.item('i1', 'root', 'r1', 1000001, 'user_message', { text: 'kept', startedAt: '2020-01-02T00:05:00.000Z' });
  f.item('i5', 'root', 'r5', 5000001, 'user_message', { text: 'proj-first-r5', startedAt: '2020-01-02T00:05:30.000Z' });
  f.db.prepare('INSERT INTO orchestration_v2_turn_item_positions VALUES (?,?,?)').run('root', 'i5', 1);
  f.db.prepare('INSERT INTO orchestration_v2_turn_item_positions VALUES (?,?,?)').run('root', 'i1', 2);
  f.db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?,?,?,?,?,?,?)').run(
    'm2', 'root', 'r2', 'user', '2020-01-02T00:06:00.000Z', '2020-01-02T00:06:00.000Z',
    JSON.stringify({ createdBy: 'user', text: 'queued-r2', createdAt: '2020-01-02T00:06:00.000Z', updatedAt: '2020-01-02T00:06:00.000Z' })
  );
  const ordered = analyzeT3Thread(f.dbPath, 'root', {
    sinceOrdinal: 1000001,
    untilOrdinal: 5999999,
    untilTime: '2020-01-02T00:09:00.000Z',
  });
  assert.deepEqual(ordered.humanInputs.map((h) => h.text), ['queued-r2', 'proj-first-r5', 'kept']);
});

test('T3 preflight keeps incidental references outside the invocation range', t => {
  const f = fixture(t);
  f.run('r1', 1); f.run('r2', 2); f.run('r3', 3);
  f.item('reset', 'root', 'r1', 10, 'compaction');
  f.item('reference', 'root', 'r2', 20, 'user_message',
    {text: '$yjx-grill 我平时实际上会使用 yjx-retro 和 yjx-retro-sessions skill 进行复盘'});
  f.item('command', 'root', 'r3', 30, 'user_message', {text: '/yjx-retro'});
  for (const options of [{}, {untilOrdinal: 29}]) {
    const result = preflightT3Thread(f.dbPath, 'root', options);
    assert.equal(result.rangeStartOrdinal, null);
    assert.equal(result.route, 'full');
    assert.deepEqual(result.retroMentions.map(m => m.ordinal), [20]);
    assert.equal(result.currentRetro?.ordinal, options.untilOrdinal ? undefined : 30);
  }
  f.run('r4', 4);
  f.item('inline', 'root', 'r4', 40, 'user_message', {text: '使用 $yjx-retro'});
  const later = preflightT3Thread(f.dbPath, 'root');
  assert.equal(later.currentRetro, null);
  assert.equal(later.previousRetro.ordinal, 30);
});

test('short run ordinals are rejected across analyze, preflight, subagents, and relations', async t => {
  const { collectSubagentEvidence, collectT3Relations } = await import('../skills/yjx-retro/scripts/extract-session-evidence.mjs');
  const f = fixture(t);
  f.db.prepare('ALTER TABLE orchestration_v2_projection_threads ADD COLUMN updated_at TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN provider_instance_id TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN driver TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN first_run_ordinal INTEGER').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN last_run_ordinal INTEGER').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_runs ADD COLUMN requested_at TEXT').run();
  f.db.prepare('ALTER TABLE orchestration_v2_projection_runs ADD COLUMN completed_at TEXT').run();
  f.run('r10', 10);
  f.run('r12', 12);
  f.item('i10', 'root', 'r10', 10000001, 'user_message', { text: 'start', startedAt: '2020-01-02T00:00:00.000Z' });
  f.item('i12', 'root', 'r12', 12000001, 'assistant_message', { text: 'end', startedAt: '2020-01-02T00:05:00.000Z' });

  // analyzeT3Thread rejects short run ordinals and boundary cases (13 > maxRun=12, --until-ordinal=0) while allowing --since-ordinal=0.
  assert.throws(
    () => analyzeT3Thread(f.dbPath, 'root', { sinceOrdinal: 10, untilOrdinal: 12 }),
    /--since-ordinal=10.*10000000/
  );
  assert.throws(
    () => analyzeT3Thread(f.dbPath, 'root', { sinceOrdinal: 10000000, untilOrdinal: 12 }),
    /--until-ordinal=12.*12999999/
  );
  assert.throws(
    () => analyzeT3Thread(f.dbPath, 'root', { sinceOrdinal: 13 }),
    /--since-ordinal=13.*13000000/
  );
  assert.throws(
    () => analyzeT3Thread(f.dbPath, 'root', { untilOrdinal: 0 }),
    /--until-ordinal=0.*>= 10000001/
  );
  const fromZero = analyzeT3Thread(f.dbPath, 'root', { sinceOrdinal: 0, untilOrdinal: 12999999 });
  assert.equal(fromZero.humanInputs.length, 1);
  const ok = analyzeT3Thread(f.dbPath, 'root', { sinceOrdinal: 10000000, untilOrdinal: 12999999 });
  assert.equal(ok.humanInputs.length, 1);
  assert.equal(ok.humanInputs[0].text, 'start');

  // Mixed thread with an early small ordinal (run 0) still rejects short run ordinals above it.
  f.run('r0', 0);
  f.item('i0', 'root', 'r0', 1, 'user_message', { text: 'early', startedAt: '2020-01-01T23:59:00.000Z' });
  assert.throws(
    () => preflightT3Thread(f.dbPath, 'root', { untilOrdinal: 12 }),
    /--until-ordinal=12.*12999999/
  );
  assert.doesNotThrow(() => preflightT3Thread(f.dbPath, 'root', { untilOrdinal: 1 }));

  // preflightT3Thread rejects short run ordinals.
  assert.throws(
    () => preflightT3Thread(f.dbPath, 'root', { untilOrdinal: 12 }),
    /--until-ordinal=12.*12999999/
  );
  assert.throws(
    () => preflightT3Thread(f.dbPath, 'root', { sinceOrdinal: 10 }),
    /--since-ordinal=10.*10000000/
  );

  // collectT3Relations rejects short run ordinals.
  assert.throws(
    () => collectT3Relations(f.dbPath, 'root', { untilOrdinal: 12 }),
    /--until-ordinal=12.*12999999/
  );

  // collectSubagentEvidence rejects short run ordinals even when --since-time is supplied.
  await assert.rejects(
    () => collectSubagentEvidence({
      t3Db: f.dbPath,
      sessionId: 'root',
      sinceTime: '2020-01-02T00:01:00.000Z',
      untilOrdinal: 12,
    }),
    /--until-ordinal=12.*12999999/
  );
});
