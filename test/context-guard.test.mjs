import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { run } from '../skills/yjx-context-guard/scripts/guard.mjs'

const body = '保留原文\r\n  数字 42\n代码 $&\n'
const initial = { task: null, version: null }
const start = { op: 'start', ...initial, goal: 'A', control: 'alpha', invariants: '严禁修改生产配置', body }
const DAY = 86400000

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-test-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const workspace = path.join(base, 'work')
  fs.mkdirSync(workspace)
  const call = (q, time) => run({ workspace, ...q }, base, time)
  const guardDir = () => path.join(base, fs.readdirSync(base).find(n => n.startsWith('yjx-context-guard-')))
  const readMetrics = () => {
    const file = path.join(guardDir(), 'metrics.jsonl')
    if (!fs.existsSync(file)) return []
    return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
  }
  return { base, workspace, call, guardDir, readMetrics }
}

function ref({ task, version }) { return { task, version } }
function bindingFile(dir, workspace, thread) {
  const key = createHash('sha256').update(JSON.stringify([fs.realpathSync(workspace), thread])).digest('hex')
  return path.join(dir, key + '.json')
}

test.before(() => { delete process.env.T3CODE_THREAD_ID })

test('host binding rejects a different thread without switching or overwriting records', t => {
  const { call } = fixture(t)
  assert.throws(() => call({ op: 'status' }), /missing binding/)
  const saved = call({ op: 'save', body, control: 'snapshot', invariants: 'inv-1' })
  const other = ref(call({ ...start, thread: 'other' }))
  process.env.T3CODE_THREAD_ID = 'host'
  t.after(() => { delete process.env.T3CODE_THREAD_ID })
  assert.deepEqual(call({ op: 'status' }), initial)
  assert.throws(() => call({ op: 'status', thread: saved.path }), /conflicting binding/)
  assert.throws(() => call({ ...other, thread: 'other', op: 'finish', control: 'done' }), /conflicting binding/)
  const current = ref(call({ ...initial, op: 'restore', source: saved.path, sourceVersion: saved.version, goal: 'B' }))
  assert.deepEqual(ref(call({ op: 'status', thread: 'host' })), current)
  const rec = call({ ...current, op: 'read' })
  assert.equal(rec.invariants, 'inv-1')
  assert.equal(rec.control, 'snapshot')
  assert.equal(rec.body, '')
  assert.equal(rec.source.path, saved.path)
  assert.equal(rec.source.version, saved.version)
  delete process.env.T3CODE_THREAD_ID
  assert.deepEqual(ref(call({ op: 'status', thread: 'other' })), other)
})

test('auto slot limits reject oversized payloads and log rejections without mutating state', t => {
  const { call, readMetrics } = fixture(t)
  const a = ref(call({ ...start, thread: 'a', body: '初始' }, 1000))
  assert.throws(() => call({ ...a, op: 'update', thread: 'a', body: 'x'.repeat(4001) }, 2000), /body too long/)
  assert.throws(() => call({ ...a, op: 'update', thread: 'a', control: 'c'.repeat(1001) }, 3000), /control too long/)
  assert.throws(() => call({ ...a, op: 'update', thread: 'a', invariants: 'i'.repeat(1501), invariantsReason: 'test' }, 4000), /invariants too long/)
  assert.throws(() => call({ ...a, op: 'update', thread: 'a', body: 'b', append: 'more' }, 4500), /conflicts/)
  assert.equal(call({ ...a, op: 'read', thread: 'a' }).body, '初始')
  assert.throws(() => call({ ...a, op: 'update', thread: 'a', append: 'y'.repeat(4000) }, 5000), /body too long/)
  const emptyStart = ref(call({ op: 'start', ...a, thread: 'a', goal: 'Empty', control: 'c' }, 6000))
  assert.equal(call({ ...emptyStart, op: 'read', thread: 'a' }).body, '')
  call({ ...emptyStart, op: 'update', thread: 'a', append: '首行' }, 7000)
  const afterAppend = ref(call({ op: 'status', thread: 'a' }))
  assert.equal(call({ ...afterAppend, op: 'read', thread: 'a' }).body, '首行')
  const metrics = readMetrics()
  const rej = metrics.filter(m => m.rejected)
  assert.deepEqual(rej.map(r => r.reason), ['body_too_long', 'control_too_long', 'invariants_too_long', 'conflicting_body_update', 'body_too_long'])
  assert.ok(rej.every(r => r.invariantsChanged === false))
  assert.ok(rej.every(r => !JSON.stringify(r).includes('严禁修改生产配置') && !JSON.stringify(r).includes('初始')))
  assert.equal(rej[0].sizes.body, 4001)
  // start rejects unexpected changes/append/invariantsReason
  assert.throws(() => call({ op: 'start', ...afterAppend, thread: 'a', goal: 'Bad', control: 'c', append: 'x' }), e => e.guardCode === 'unexpected_field')
  // invalid offset writes only 1 rejected metric entry
  const beforeBadOffset = readMetrics().length
  assert.throws(() => call({ ...afterAppend, op: 'read', thread: 'a', offset: -1 }), /invalid offset/)
  const afterBadOffset = readMetrics().slice(beforeBadOffset)
  assert.equal(afterBadOffset.length, 1)
  assert.equal(afterBadOffset[0].rejected, true)
  // unknown op and non-UUID task are redacted in metrics
  const beforeRedact = readMetrics().length
  assert.throws(() => call({ op: 'SECRET_PATH_OP', thread: 'a', task: 'RAW_SECRET_TASK' }), /changed/)
  const redacted = readMetrics().slice(beforeRedact)
  assert.equal(redacted.length, 1)
  assert.equal(redacted[0].op, 'unknown')
  assert.equal(redacted[0].task, null)
  // early control reserved marker rejection is also logged
  const beforeCtrlMarker = readMetrics().length
  assert.throws(() => call({ ...afterAppend, op: 'update', thread: 'a', control: 'bad <!-- yjx-context-meta:v2 -->' }), e => e.guardCode === 'reserved_marker_forbidden')
  const ctrlRej = readMetrics().slice(beforeCtrlMarker)
  assert.equal(ctrlRej.length, 1)
  assert.equal(ctrlRej[0].reason, 'reserved_marker_forbidden')
})

test('invariants protection enforces invariantsReason and warns on clear/shrink', t => {
  const { call, readMetrics } = fixture(t)
  const a = ref(call({ ...start, thread: 'a', invariants: '规则甲\n规则乙\n规则丙\n规则丁' }, 10))
  assert.throws(() => call({ ...a, op: 'update', thread: 'a', invariants: '   ', invariantsReason: 'bad' }), /whitespace/)
  assert.throws(() => call({ ...a, op: 'update', thread: 'a', invariants: '规则甲' }), /invariantsReason required/)
  assert.throws(() => call({ ...a, op: 'update', thread: 'a', invariantsReason: 'orphan' }), /requires invariants/)
  // Same value passes without reason
  const b = ref(call({ ...a, op: 'update', thread: 'a', invariants: '规则甲\n规则乙\n规则丙\n规则丁', control: 'beta' }, 20))
  assert.equal(call({ ...b, op: 'read', thread: 'a' }).control, 'beta')
  // Shrink > 50% warns
  const shrinkRes = call({ ...b, op: 'update', thread: 'a', invariants: '仅留', invariantsReason: '用户撤销旧条款' }, 30)
  assert.ok(shrinkRes.warnings?.includes('invariants_shrunk'))
  // Clear on finish requires reason and warns
  assert.throws(() => call({ ...ref(shrinkRes), op: 'finish', thread: 'a', control: 'done', invariants: '' }), /invariantsReason required/)
  const finRes = call({ ...ref(shrinkRes), op: 'finish', thread: 'a', control: 'done', invariants: '', invariantsReason: '全部结束' }, 40)
  assert.ok(finRes.warnings?.includes('invariants_cleared'))
  assert.equal(readMetrics().filter(m => m.invariantsChanged).length, 2)
})

test('legacy oversized v1 record avoids deadlock on resume/update/finish and enforces cap on body edit', t => {
  const { call, workspace, guardDir } = fixture(t)
  const huge = 'Z'.repeat(8000)
  const seed = ref(call({ ...start, thread: 'a', goal: 'Old', body: 'ok' }, 100))
  const other = ref(call({ ...start, ...seed, thread: 'a', goal: 'Other', body: 'small' }, 200))
  // Inject oversized v1 record without invariants/source fields
  const file = bindingFile(guardDir(), workspace, 'a')
  const db = JSON.parse(fs.readFileSync(file, 'utf8'))
  const oldRec = db.records.find(r => r.task === seed.task)
  delete oldRec.invariants
  delete oldRec.source
  oldRec.body = huge
  fs.writeFileSync(file, JSON.stringify(db))
  // resume works without shrinking legacy body
  const resumed = call({ ...other, op: 'resume', thread: 'a', target: seed.task, targetVersion: seed.version, control: 'resumed' }, 300)
  assert.ok(resumed.warnings?.includes('legacy_body_over_limit'))
  assert.throws(() => call({ ...ref(resumed), op: 'resume', thread: 'a', target: other.task, targetVersion: other.version, control: 'x', body: 'nope' }), e => e.guardCode === 'unexpected_field')
  assert.throws(() => call({ ...ref(resumed), op: 'resume', thread: 'a', target: other.task, targetVersion: other.version, control: 'x', invariants: 'nope' }), e => e.guardCode === 'unexpected_field')
  // read truncates oversized body cleanly, includeBody:false omits it, offset pages with hasMore
  const readFull = call({ ...ref(resumed), op: 'read', thread: 'a' })
  assert.equal(readFull.bodyTruncated, true)
  assert.equal(readFull.bodyPreview.length, 1000)
  assert.equal(readFull.length, 8000)
  const readMeta = call({ ...ref(resumed), op: 'read', thread: 'a', includeBody: false })
  assert.equal(readMeta.body, undefined)
  assert.throws(() => call({ ...ref(resumed), op: 'read', thread: 'a', includeBody: false, offset: 0 }), /conflicts/)
  const page = call({ ...ref(resumed), op: 'read', thread: 'a', offset: 6000 })
  assert.equal(page.excerpt.length, 2000)
  assert.equal(page.hasMore, false)
  // update touching only control/invariants passes with warning
  const u1 = call({ ...ref(resumed), op: 'update', thread: 'a', control: 'urgent stop', invariants: '停写', invariantsReason: '紧急' }, 400)
  assert.ok(u1.warnings?.includes('legacy_body_over_limit'))
  // finish touching body with oversized change is rejected
  assert.throws(() => call({ ...ref(u1), op: 'finish', thread: 'a', control: 'done', append: 'extra' }, 500), /body too long/)
  // finish without touching body succeeds with warning
  const fin = call({ ...ref(u1), op: 'finish', thread: 'a', control: 'done' }, 600)
  assert.ok(fin.warnings?.includes('legacy_body_over_limit'))
})

test('v2 snapshot save is non-blocking, supports fullBody/source warnings, and preserves bytes on restore', t => {
  const { call, base, workspace, guardDir } = fixture(t)
  // Standalone save > 12000 succeeds with warnings
  const big = call({ op: 'save', control: 'c'.repeat(1100), invariants: 'i'.repeat(1600), body: 'b'.repeat(12001) }, 1000)
  assert.ok(big.warnings?.includes('body_large'))
  assert.ok(big.warnings?.includes('invariants_over_auto_limit'))
  assert.ok(big.warnings?.includes('control_over_auto_limit'))
  assert.throws(() => call({ op: 'save', control: 'c', body: '   ' }), /empty/)
  assert.throws(() => call({ op: 'save', control: 'c', append: 'x' }), e => e.guardCode === 'empty_snapshot_body')
  assert.throws(() => call({ op: 'save', control: 'c', body: 'x', fullBody: 'y' }), /unexpected fullBody/)
  assert.throws(() => call({ op: 'save', control: 'c', body: 'x', invariantsReason: 'r' }), /unexpected invariantsReason/)
  // Reserved marker injection rejected
  assert.throws(() => call({ op: 'save', control: 'c', body: 'bad <!-- yjx-context-meta:v2 --> text' }), /reserved marker/)
  // v2 empty invariants + CRLF/trailing newline body roundtrip
  const s1 = call({ op: 'save', control: 'ctrl-1', invariants: '', body }, 2000)
  assert.equal(fs.readFileSync(s1.path, 'utf8').endsWith(body), true)
  const r1 = call({ ...initial, op: 'restore', thread: 't1', source: s1.path, sourceVersion: s1.version, goal: 'G1' }, 3000)
  const r1Read = call({ ...ref(r1), op: 'read', thread: 't1' })
  assert.equal(r1Read.invariants, '')
  assert.equal(r1Read.control, 'ctrl-1')
  assert.equal(r1Read.body, '')
  assert.ok(r1Read.source.savedAt)
  // restore rejects changes/append without explicit body
  assert.throws(() => call({ ...ref(r1), op: 'restore', thread: 't1', source: s1.path, sourceVersion: s1.version, goal: 'G2', append: 'x' }), /does not inline/)
  // restore rejects oversized v2 extracted control until overridden
  assert.throws(() => call({ ...initial, op: 'restore', thread: 't2', source: big.path, sourceVersion: big.version, goal: 'Big' }), /invariants too long/)
  const rBig = call({ ...initial, op: 'restore', thread: 't2', source: big.path, sourceVersion: big.version, goal: 'Big', invariants: '短红线', control: '短控制' }, 3100)
  assert.equal(call({ ...ref(rBig), op: 'read', thread: 't2' }).invariants, '短红线')
  // Chained record save guards body vs fullBody, empty body, and source pointer warning
  assert.throws(() => call({ ...ref(r1), op: 'save', thread: 't1', control: 'c2', body: 'bad' }), /fullBody/)
  assert.throws(() => call({ ...ref(r1), op: 'save', thread: 't1', control: 'c2', fullBody: 'x', append: 'y' }), /conflicts/)
  assert.throws(() => call({ ...ref(r1), op: 'save', thread: 't1', control: 'c2' }), /empty/)
  const u1 = ref(call({ ...ref(r1), op: 'update', thread: 't1', body: '只有增量' }, 3500))
  const s2Warn = call({ ...u1, op: 'save', thread: 't1', control: 'c2' }, 4000)
  assert.ok(s2Warn.warnings?.includes('source_pointer_not_inlined'))
  assert.ok(fs.readFileSync(s2Warn.path, 'utf8').includes(s1.path))
  const s2Full = call({ ...u1, op: 'save', thread: 't1', control: 'c2', fullBody: '完整可独立恢复正文' }, 4100)
  assert.ok(!s2Full.warnings?.includes('source_pointer_not_inlined'))
  // v1 snapshot strip meta regex extracts exact control and savedAt
  const v1File = path.join(guardDir(), 'legacy-v1.md')
  const v1SavedAt = '2026-12-20T01:02:03.000Z'
  const v1Data = `<!-- yjx-context-snapshot:v1 -->\n旧控制\n包含原始工作目录 示例\n\n原始工作目录 ${process.cwd()}，工作区 ${workspace}，保存于 ${v1SavedAt}。临时文件，可能被系统或用户删除。\n\n<!-- yjx-context-body:v1 -->\n${body}`
  fs.writeFileSync(v1File, v1Data)
  const v1Ver = call({ op: 'inspect', source: v1File }).version
  const rV1 = ref(call({ ...initial, op: 'restore', thread: 'v1t', source: v1File, sourceVersion: v1Ver, goal: 'V1' }, 5000))
  const rV1Read = call({ ...rV1, op: 'read', thread: 'v1t' })
  assert.equal(rV1Read.control, '旧控制\n包含原始工作目录 示例')
  assert.equal(rV1Read.source.savedAt, v1SavedAt)
  assert.equal(rV1Read.body, '')
  // Unmarked legacy file requires explicit control and checks marker ambiguity
  const rawLegacy = path.join(base, 'legacy.md')
  fs.writeFileSync(rawLegacy, body)
  const lv = () => call({ op: 'inspect', source: rawLegacy }).version
  assert.throws(() => call({ ...initial, op: 'restore', thread: 'lt', source: rawLegacy, sourceVersion: lv(), goal: 'L' }), /explicit control required/)
  const rLeg = ref(call({ ...initial, op: 'restore', thread: 'lt', source: rawLegacy, sourceVersion: lv(), goal: 'L', control: 'manual-ctrl' }, 6000))
  assert.equal(call({ ...rLeg, op: 'read', thread: 'lt' }).source.path, rawLegacy)
  fs.appendFileSync(rawLegacy, '<!-- yjx-context-body:v1 -->\n')
  assert.throws(() => call({ ...rLeg, op: 'restore', thread: 'lt', source: rawLegacy, sourceVersion: lv(), goal: 'L2', control: 'c' }), /ambiguous/)
})

test('metrics lock ignores injected fake clock and tolerates corrupt lines/failures', t => {
  const { call, guardDir, readMetrics } = fixture(t)
  const a = ref(call({ ...start, thread: 'a', body: 'init' }, 1000))
  const mPath = path.join(guardDir(), 'metrics.jsonl')
  const lockPath = mPath + '.lock'
  // Fresh real-clock lock must NOT be stolen even when business `now` is 31 days in the future
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999, at: Date.now() }))
  const future = Date.now() + 31 * DAY
  const busyRes = call({ ...a, op: 'update', thread: 'a', body: 'next' }, future)
  assert.equal(busyRes.metricsWarning, 'metrics_lock_busy')
  assert.equal(fs.existsSync(lockPath), true)
  // Stale real-clock lock (> 30s) is safely cleared and written
  const oldTime = new Date(Date.now() - 60000)
  fs.utimesSync(lockPath, oldTime, oldTime)
  const okRes = call({ ...ref(busyRes), op: 'update', thread: 'a', body: 'after' }, 2000)
  assert.equal(okRes.metricsWarning, undefined)
  assert.equal(fs.existsSync(lockPath), false)
  // Inject a corrupt line and an old line, then run clean
  const oldLine = JSON.stringify({ at: 1000, op: 'start', binding: null, task: null, sizes: null, rejected: false, reason: null, invariantsChanged: false, warnings: [] })
  fs.appendFileSync(mPath, '{broken json\n' + oldLine + '\n')
  const cleanRes = call({ ...ref(okRes), op: 'clean', thread: 'a' }, 40 * DAY)
  assert.ok(cleanRes.removed.metricsLines >= 2)
  assert.ok(readMetrics().every(m => typeof m.at === 'number'))
  // inspect never writes metrics
  const beforeCount = readMetrics().length
  const snap = call({ op: 'save', control: 'c', body: 'b' }, 40 * DAY + 10)
  const afterSave = readMetrics().length
  assert.equal(afterSave, beforeCount + 1)
  assert.equal(readMetrics()[afterSave - 1].binding, null)
  call({ op: 'inspect', source: snap.path })
  assert.equal(readMetrics().length, afterSave)
  // Dangling symlink metrics.jsonl must be blocked without creating symlink target
  fs.unlinkSync(mPath)
  const target = path.join(guardDir(), 'should-not-exist.txt')
  fs.symlinkSync(target, mPath)
  const symRes = call({ ...ref(cleanRes), op: 'update', thread: 'a', body: 'sym' }, 40 * DAY + 20)
  assert.equal(symRes.metricsWarning, 'metrics_unsafe_file')
  assert.equal(fs.existsSync(target), false)
})

test('clean stays conservative by default, scans other bindings without reading content, and validates opt-in flags', t => {
  const { call, workspace, guardDir } = fixture(t)
  const now = Date.now()
  const a = ref(call({ ...start, thread: 'a', goal: 'OldActive', body: 'a' }, now - 20 * DAY))
  const b = ref(call({ ...start, ...a, thread: 'a', goal: 'CurrentActive', body: 'b' }, now - 16 * DAY))
  const c = ref(call({ ...start, ...b, thread: 'a', goal: 'OldEnded', body: 'c' }, now - 10 * DAY))
  const cEnd = ref(call({ ...c, op: 'finish', thread: 'a', control: 'done' }, now - 8 * DAY))
  const cur = ref(call({ ...cEnd, op: 'resume', thread: 'a', target: b.task, targetVersion: b.version, control: 'cur' }, now - 15 * DAY))
  // Create aged snapshot and symlink
  const snap = call({ op: 'save', control: 'c', body: 'snap' }, now - 35 * DAY)
  const oldMtime = new Date(now - 35 * DAY)
  fs.utimesSync(snap.path, oldMtime, oldMtime)
  const linkPath = path.join(guardDir(), 'yjx-context-20261101-000000-fake-00000000-0000-4000-8000-000000000000.md')
  fs.symlinkSync(snap.path, linkPath)
  // Create other stale binding (one unlocked, one locked) with invalid JSON body to prove clean never parses it
  const otherUnlocked = path.join(guardDir(), 'a'.repeat(64) + '.json')
  const otherLocked = path.join(guardDir(), 'b'.repeat(64) + '.json')
  fs.writeFileSync(otherUnlocked, 'NOT-JSON-SECRET')
  fs.writeFileSync(otherLocked, 'LOCKED-SECRET')
  fs.writeFileSync(otherLocked + '.lock', '{}')
  const bindTime = new Date(now - 20 * DAY)
  fs.utimesSync(otherUnlocked, bindTime, bindTime)
  fs.utimesSync(otherLocked, bindTime, bindTime)
  // Invalid prune flags rejected
  assert.throws(() => call({ ...cur, op: 'clean', thread: 'a', pruneSnapshotsDays: 0 }, now), e => e.guardCode === 'invalid_prune_option')
  assert.throws(() => call({ ...cur, op: 'clean', thread: 'a', includeActive: true }, now), e => e.guardCode === 'invalid_prune_option')
  // Default clean deletes only ended >= 7d; returns redacted summaries
  const def = call({ ...cur, op: 'clean', thread: 'a' }, now)
  assert.equal(def.removed.endedRecords, 1)
  assert.equal(def.removed.staleActiveRecords, 0)
  assert.equal(def.removed.snapshots, 0)
  assert.equal(def.removed.otherBindings, 0)
  assert.equal(def.staleActive.total, 2)
  assert.equal(def.staleActive.items.find(i => i.task === b.task).isActive, true)
  assert.equal(def.staleSnapshots.total, 1)
  assert.equal(def.otherStaleBindings.total, 1)
  assert.equal(def.otherStaleBindings.items[0].binding, 'aaaaaaaa')
  assert.ok(!JSON.stringify(def).includes('NOT-JSON-SECRET'))
  assert.equal(fs.existsSync(snap.path), true)
  assert.equal(fs.existsSync(otherUnlocked), true)
  // Opt-in prune skips db.active by default, skips symlink and locked binding
  const opt1 = call({ ...ref(def), op: 'clean', thread: 'a', pruneStaleActiveDays: 14, pruneSnapshotsDays: 30, pruneOtherBindingsDays: 14 }, now)
  assert.equal(opt1.removed.staleActiveRecords, 1)
  assert.equal(opt1.removed.snapshots, 1)
  assert.equal(opt1.removed.otherBindings, 1)
  assert.equal(fs.existsSync(snap.path), false)
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true)
  assert.equal(fs.existsSync(otherUnlocked), false)
  assert.equal(fs.existsSync(otherLocked), true)
  assert.equal(call({ op: 'status', thread: 'a' }).task, b.task)
  // includeActive: true removes active and returns sizes: null
  const opt2 = call({ ...ref(opt1), op: 'clean', thread: 'a', pruneStaleActiveDays: 14, includeActive: true }, now)
  assert.equal(opt2.removed.staleActiveRecords, 1)
  assert.equal(opt2.task, null)
  assert.equal(opt2.sizes, null)
  // Ensure existing workspace state untouched
  assert.equal(fs.existsSync(workspace), true)
})

test('stale switch and interrupted publication leave old state readable', t => {
  const { call, base } = fixture(t)
  const invoke = q => call({ ...q, thread: 'a' })
  const a = ref(invoke(start))
  for (const changes of ['abc', [['原', 'x', 'y']], [['missing', 'x']], [[' ', 'x']]]) {
    assert.throws(() => invoke({ ...a, op: 'update', changes }))
  }
  const dir = path.join(base, fs.readdirSync(base).find(n => n.startsWith('yjx-')))
  const file = path.join(dir, fs.readdirSync(dir).find(n => n.endsWith('.json')))
  fs.writeFileSync(file + '.lock', 'interrupted')
  assert.throws(() => invoke({ ...start, ...a }), /EEXIST/)
  assert.deepEqual(ref(invoke({ op: 'status' })), a)
  fs.unlinkSync(file + '.lock')
  t.mock.method(fs, 'renameSync', () => { throw Error('interrupted') })
  assert.throws(() => invoke({ ...start, ...a }), /interrupted/)
  t.mock.restoreAll()
  assert.deepEqual(ref(invoke({ op: 'status' })), a)
  const b = ref(invoke({ ...a, op: 'update', append: 'progress' }))
  assert.throws(() => invoke({ ...start, ...a }), /changed/)
  assert.throws(() => invoke({ ...b, op: 'finish' }), /control/)
  assert.throws(() => call({ ...b, thread: 'b', op: 'update' }), /changed/)
  assert.throws(() => call({ op: 'status' }), /binding/)
  assert.throws(() => call({ op: 'status', workspace: base, thread: 'b' }), /unsafe temp/)
})

test('manual export requires no thread and does not overwrite', t => {
  const { call } = fixture(t)
  const q = { op: 'save', body, control: 'control' }
  const first = call(q)
  assert.notEqual(call(q).path, first.path)
  assert.ok(fs.readFileSync(first.path, 'utf8').endsWith(body))
})
