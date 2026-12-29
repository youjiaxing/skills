import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const hash = s => createHash('sha256').update(s).digest('hex')
const SIG_V1 = '<!-- yjx-context-snapshot:v1 -->'
const SIG_V2 = '<!-- yjx-context-snapshot:v2 -->'
const MARKER_INV = '<!-- yjx-context-invariants:v2 -->'
const MARKER_CTRL = '<!-- yjx-context-control:v2 -->'
const MARKER_META = '<!-- yjx-context-meta:v2 -->'
const MARKER_BODY = '<!-- yjx-context-body:v1 -->'
const RESERVED_RE = /<!--\s*yjx-context-[a-z0-9-]+:v\d+\s*-->/i
const V1_META_RE = /\n\n原始工作目录 [^\n]+，工作区 [^\n]+，保存于 ([^\s。]+)。临时文件，可能被系统或用户删除。\n\n$/
const V2_SAVED_AT_RE = /保存于 ([^\s，。]+)/
const SNAPSHOT_NAME_RE = /^yjx-context-\d{8}-\d{6}-[\p{L}\d_-]{1,60}-[0-9a-f-]{36}\.md$/u
const BINDING_NAME_RE = /^[0-9a-f]{64}\.json$/
const TOPIC_RE = /^[\p{L}\d_-]{1,60}$/u
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KNOWN_OPS = new Set(['status', 'list', 'read', 'start', 'restore', 'resume', 'update', 'finish', 'save', 'clean'])

const LIMIT_INVARIANTS = 1500
const LIMIT_CONTROL = 1000
const LIMIT_BODY = 4000
const SAVE_WARN_BODY = 12000
const NEAR_LIMIT_RATIO = 0.85
const DAY_MS = 86400000
const ENDED_TTL_DAYS = 7
const STALE_ACTIVE_DAYS = 14
const STALE_SNAPSHOT_DAYS = 30
const OTHER_BINDING_STALE_DAYS = 14
const METRICS_TTL_DAYS = 30
const STALE_LOCK_MS = 30000
const LIST_CAP = 50
const PREVIEW_CHARS = 1000
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4))

const REASON_CODES = new Set([
  'invariants_too_long',
  'control_too_long',
  'body_too_long',
  'invalid_invariants',
  'invariants_reason_required',
  'unexpected_invariants_reason',
  'conflicting_body_update',
  'use_full_body_for_record_save',
  'unexpected_full_body',
  'empty_snapshot_body',
  'restore_body_not_inlined',
  'reserved_marker_forbidden',
  'control_required_for_legacy_snapshot',
  'invalid_prune_option',
  'conflicting_read_options',
  'unexpected_field',
  'other',
])

class GuardError extends Error {
  constructor(code, message) {
    super(message)
    this.guardCode = REASON_CODES.has(code) ? code : 'other'
  }
}

const requireThat = (ok, reason, code = 'other') => {
  if (!ok) throw new GuardError(code, reason)
}
const valid = s => typeof s === 'string' && !!s.trim()
const inside = (a, b) => {
  const rel = path.relative(a, b)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}
const limitsObj = () => ({ invariants: LIMIT_INVARIANTS, control: LIMIT_CONTROL, body: LIMIT_BODY })
const sizesOf = (invariants, control, body) => ({
  invariants: (invariants ?? '').length,
  control: (control ?? '').length,
  body: (body ?? '').length,
})
const dedupe = arr => [...new Set(arr)]
const ageDays = (now, ts) => Math.max(0, Math.floor((now - ts) / DAY_MS))
const capList = items => ({
  items: items.slice(0, LIST_CAP),
  total: items.length,
  truncated: items.length > LIST_CAP,
})

function sleepMs(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms)
}

function assertNoMarker(text, slot) {
  requireThat(!RESERVED_RE.test(text), `${slot} contains reserved marker`, 'reserved_marker_forbidden')
}

function validateInvariants(val) {
  requireThat(typeof val === 'string', 'invalid invariants', 'invalid_invariants')
  requireThat(val === '' || !!val.trim(), 'invariants must be empty or contain non-whitespace text', 'invalid_invariants')
  assertNoMarker(val, 'invariants')
  return val
}

function validateControl(val, msg = 'invalid control') {
  requireThat(valid(val), msg)
  assertNoMarker(val, 'control')
  return val
}

function validateBody(val, slot = 'body') {
  requireThat(typeof val === 'string', `invalid ${slot}`)
  assertNoMarker(val, slot)
  return val
}

function checkAutoLimit(slot, value, limit, code) {
  if (value.length > limit) {
    throw new GuardError(
      code,
      `${slot} too long (${value.length} > ${limit} UTF-16 chars); compact it or move durable details into repo docs`,
    )
  }
}

function collectAutoWarnings(invariants, control, body, extra = []) {
  const w = [...extra]
  if (invariants.length > LIMIT_INVARIANTS) w.push('legacy_invariants_over_limit')
  else if (invariants.length >= Math.ceil(LIMIT_INVARIANTS * NEAR_LIMIT_RATIO)) w.push('near_limit')
  if (control.length >= Math.ceil(LIMIT_CONTROL * NEAR_LIMIT_RATIO)) w.push('near_limit')
  if (body.length > LIMIT_BODY) w.push('legacy_body_over_limit')
  else if (body.length >= Math.ceil(LIMIT_BODY * NEAR_LIMIT_RATIO)) w.push('near_limit')
  return dedupe(w)
}

function collectSaveWarnings(invariants, control, body, extra = []) {
  const w = [...extra]
  if (body.length > SAVE_WARN_BODY) w.push('body_large')
  if (invariants.length > LIMIT_INVARIANTS) w.push('invariants_over_auto_limit')
  if (control.length > LIMIT_CONTROL) w.push('control_over_auto_limit')
  return dedupe(w)
}

function invariantsDeltaWarnings(prev, next) {
  const w = []
  if (prev.length > 0 && next.length === 0) w.push('invariants_cleared')
  else if (prev.length > 0 && next.length > 0 && next.length < prev.length * 0.5) w.push('invariants_shrunk')
  return w
}

function attachOptionalWarnings(res, warnings, metricsWarning) {
  if (warnings.length) res.warnings = warnings
  if (metricsWarning) res.metricsWarning = metricsWarning
  return res
}

function publish(file, data, replace = false) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    if (replace) fs.renameSync(tmp, file)
    else fs.linkSync(tmp, file)
  } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) }
}

function edit(baseBody, q) {
  requireThat(q.changes === undefined || (Array.isArray(q.changes) && q.changes.every(pair => Array.isArray(pair) && pair.length === 2)), 'invalid changes')
  let body = baseBody
  for (const [from, to] of q.changes ?? []) {
    requireThat(valid(from) && typeof to === 'string', 'invalid change')
    const i = body.indexOf(from)
    requireThat(i >= 0 && i === body.lastIndexOf(from), 'missing or ambiguous text')
    body = body.slice(0, i) + to + body.slice(i + from.length)
  }
  if (q.append !== undefined) {
    requireThat(valid(q.append), 'invalid append')
    body = body ? body + '\n\n' + q.append : q.append
  }
  validateBody(body)
  return body
}

function parseSource(q) {
  requireThat(typeof q.source === 'string' && path.isAbsolute(q.source) && fs.statSync(q.source).isFile(), 'explicit file required')
  const bytes = fs.readFileSync(q.source)
  const version = hash(bytes)
  if (q.op === 'inspect') return { version }
  requireThat(version === q.sourceVersion, 'source changed')
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  const v2Prefix = SIG_V2 + '\n' + MARKER_INV + '\n'
  if (raw.startsWith(v2Prefix)) {
    const ctrlTok = '\n' + MARKER_CTRL + '\n'
    const metaTok = '\n' + MARKER_META + '\n'
    const bodyTok = '\n' + MARKER_BODY + '\n'
    const afterInv = v2Prefix.length
    const iCtrl = raw.indexOf(ctrlTok, afterInv)
    requireThat(iCtrl >= afterInv && raw.indexOf(ctrlTok, iCtrl + ctrlTok.length) === -1, 'ambiguous snapshot')
    const afterCtrl = iCtrl + ctrlTok.length
    const iMeta = raw.indexOf(metaTok, afterCtrl)
    requireThat(iMeta >= afterCtrl && raw.indexOf(metaTok, iMeta + metaTok.length) === -1, 'ambiguous snapshot')
    const afterMeta = iMeta + metaTok.length
    const iBody = raw.indexOf(bodyTok, afterMeta)
    requireThat(iBody >= afterMeta && raw.indexOf(bodyTok, iBody + bodyTok.length) === -1, 'ambiguous snapshot')
    const invariants = raw.slice(afterInv, iCtrl)
    const control = raw.slice(afterCtrl, iMeta)
    const meta = raw.slice(afterMeta, iBody)
    const body = raw.slice(iBody + bodyTok.length)
    requireThat(!RESERVED_RE.test(invariants) && !RESERVED_RE.test(control) && !RESERVED_RE.test(meta) && !RESERVED_RE.test(body), 'ambiguous snapshot', 'reserved_marker_forbidden')
    const savedAt = meta.match(V2_SAVED_AT_RE)?.[1]
    return { format: 'v2', invariants, control, meta, body, savedAt, version }
  }
  if (raw.startsWith(SIG_V1 + '\n')) {
    const parts = raw.split(MARKER_BODY)
    requireThat(parts.length === 2 && parts[0].endsWith('\n') && parts[1].startsWith('\n'), 'ambiguous snapshot')
    const head = parts[0].slice(SIG_V1.length + 1)
    const m = head.match(V1_META_RE)
    const control = m ? head.slice(0, m.index) : null
    const savedAt = m ? m[1] : fs.statSync(q.source).mtime.toISOString()
    return { format: 'v1', invariants: '', control, body: parts[1].slice(1), savedAt, version }
  }
  requireThat(!RESERVED_RE.test(raw), 'ambiguous snapshot')
  return { format: 'legacy', invariants: '', control: null, body: raw, savedAt: fs.statSync(q.source).mtime.toISOString(), version }
}

function buildSnapshotContent(workspace, invariants, control, body, upstreamSource, now) {
  const date = new Date(now).toISOString()
  const upstream = upstreamSource ? `，上游快照 ${upstreamSource.path}（版本 ${upstreamSource.version}）` : ''
  const meta = `原始工作目录 ${process.cwd()}，工作区 ${workspace}，保存于 ${date}${upstream}。临时文件，可能被系统或用户删除。`
  return [
    SIG_V2,
    MARKER_INV,
    invariants,
    MARKER_CTRL,
    control,
    MARKER_META,
    meta,
    MARKER_BODY,
    body,
  ].join('\n')
}

function writeSnapshot(dir, workspace, q, invariants, control, body, upstreamSource, now) {
  validateInvariants(invariants)
  validateControl(control, 'new control required')
  requireThat(valid(body), 'snapshot body cannot be empty', 'empty_snapshot_body')
  assertNoMarker(body, 'body')
  const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  const topic = q.topic ?? 'task'
  requireThat(typeof topic === 'string' && TOPIC_RE.test(topic), 'invalid topic')
  const file = path.join(dir, 'yjx-context-' + stamp + '-' + topic + '-' + randomUUID() + '.md')
  const data = buildSnapshotContent(workspace, invariants, control, body, upstreamSource, now)
  publish(file, data)
  return { path: file, version: hash(data) }
}

function resolveDir(workspaceArg, temp) {
  requireThat(typeof workspaceArg === 'string' && path.isAbsolute(workspaceArg), 'absolute workspace required')
  const workspace = fs.realpathSync(workspaceArg)
  const base = fs.realpathSync(temp)
  requireThat(fs.statSync(workspace).isDirectory() && !inside(workspace, base), 'unsafe temp')
  const dir = path.join(base, 'yjx-context-guard-' + (process.getuid?.() ?? 'user'))
  requireThat(!inside(workspace, dir), 'inside workspace')
  fs.mkdirSync(dir, { mode: 0o700, recursive: true })
  const stat = fs.lstatSync(dir)
  requireThat(stat.isDirectory() && (!process.getuid || (stat.uid === process.getuid() && !(stat.mode & 0o077))), 'unsafe directory')
  return { workspace, dir }
}

function withMetricsLock(dir, fn) {
  const lockPath = path.join(dir, 'metrics.jsonl.lock')
  const metricsPath = path.join(dir, 'metrics.jsonl')
  let acquired = false
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx', mode: 0o600 })
        acquired = true
        break
      } catch (e) {
        if (e?.code !== 'EEXIST') return { ok: false, warning: 'metrics_io_error' }
        try {
          const st = fs.lstatSync(lockPath)
          if (st.isFile() && Date.now() - st.mtimeMs > STALE_LOCK_MS) {
            try { fs.unlinkSync(lockPath) } catch (ue) { if (ue?.code !== 'ENOENT') return { ok: false, warning: 'metrics_lock_busy' } }
            continue
          }
        } catch (se) {
          if (se?.code === 'ENOENT') continue
          return { ok: false, warning: 'metrics_lock_busy' }
        }
        if (attempt < 5) sleepMs(10 + attempt * 5)
      }
    }
    if (!acquired) return { ok: false, warning: 'metrics_lock_busy' }
    try {
      if (!fs.lstatSync(metricsPath).isFile()) return { ok: false, warning: 'metrics_unsafe_file' }
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e
    }
    return { ok: true, value: fn(metricsPath), warning: null }
  } catch {
    return { ok: false, warning: 'metrics_io_error' }
  } finally {
    if (acquired) {
      try { fs.unlinkSync(lockPath) } catch {}
    }
  }
}

function appendMetric(dir, entry) {
  if (!dir) return null
  const safeReason = entry.reason && REASON_CODES.has(entry.reason) ? entry.reason : (entry.rejected ? 'other' : null)
  const line = JSON.stringify({
    at: entry.at,
    op: KNOWN_OPS.has(entry.op) ? entry.op : 'unknown',
    binding: typeof entry.binding === 'string' ? entry.binding.slice(0, 8) : null,
    task: typeof entry.task === 'string' && UUID_RE.test(entry.task) ? entry.task.slice(0, 8) : null,
    sizes: entry.sizes ?? null,
    rejected: Boolean(entry.rejected),
    reason: safeReason,
    invariantsChanged: Boolean(entry.invariantsChanged),
    warnings: Array.isArray(entry.warnings) ? dedupe(entry.warnings) : [],
  }) + '\n'
  const res = withMetricsLock(dir, metricsPath => {
    const fd = fs.openSync(metricsPath, 'a', 0o600)
    try { fs.writeFileSync(fd, line) } finally { fs.closeSync(fd) }
  })
  return res.warning
}

function pruneMetrics(dir, now) {
  const res = withMetricsLock(dir, metricsPath => {
    if (!fs.existsSync(metricsPath)) return 0
    const text = fs.readFileSync(metricsPath, 'utf8')
    const rawLines = text.split(/\r?\n/).filter(l => l.length > 0)
    const kept = []
    for (const line of rawLines) {
      try {
        const obj = JSON.parse(line)
        if (obj && typeof obj === 'object' && typeof obj.at === 'number' && Number.isFinite(obj.at) && now - obj.at < METRICS_TTL_DAYS * DAY_MS) {
          kept.push(line)
        }
      } catch {}
    }
    const removed = rawLines.length - kept.length
    if (removed > 0) {
      publish(metricsPath, kept.length ? kept.join('\n') + '\n' : '', true)
    }
    return removed
  })
  return { removed: res.ok ? res.value : 0, warning: res.warning }
}

function validatePruneDays(val, name) {
  if (val === undefined) return null
  requireThat(Number.isSafeInteger(val) && val >= 1, `invalid ${name}: positive integer required`, 'invalid_prune_option')
  return val
}

function scanAndPruneSnapshots(dir, now, pruneDays) {
  const stale = []
  let removed = 0
  for (const name of fs.readdirSync(dir)) {
    if (!SNAPSHOT_NAME_RE.test(name)) continue
    const full = path.join(dir, name)
    let st
    try { st = fs.lstatSync(full) } catch { continue }
    if (!st.isFile()) continue
    const ageMs = now - st.mtimeMs
    if (pruneDays !== null && ageMs >= pruneDays * DAY_MS) {
      try { fs.unlinkSync(full); removed++ } catch (e) { if (e?.code !== 'ENOENT') throw e }
      continue
    }
    if (ageMs >= STALE_SNAPSHOT_DAYS * DAY_MS) {
      stale.push({ path: full, updated: Math.floor(st.mtimeMs), ageDays: ageDays(now, st.mtimeMs), bytes: st.size })
    }
  }
  stale.sort((a, b) => a.updated - b.updated)
  return { stale: capList(stale), removed }
}

function scanAndPruneOtherBindings(dir, currentFileName, now, pruneDays) {
  const stale = []
  let removed = 0
  for (const name of fs.readdirSync(dir)) {
    if (!BINDING_NAME_RE.test(name) || name === currentFileName) continue
    const full = path.join(dir, name)
    const lockFull = full + '.lock'
    let st
    try { st = fs.lstatSync(full) } catch { continue }
    if (!st.isFile() || fs.existsSync(lockFull)) continue
    const ageMs = now - st.mtimeMs
    if (pruneDays !== null && ageMs >= pruneDays * DAY_MS) {
      let locked = false
      try {
        fs.writeFileSync(lockFull, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx', mode: 0o600 })
        locked = true
      } catch (e) {
        if (e?.code === 'EEXIST') continue
        throw e
      }
      try {
        const recheck = fs.lstatSync(full)
        if (recheck.isFile() && now - recheck.mtimeMs >= pruneDays * DAY_MS) {
          fs.unlinkSync(full)
          removed++
        }
      } catch (e) {
        if (e?.code !== 'ENOENT') throw e
      } finally {
        if (locked) {
          try { fs.unlinkSync(lockFull) } catch {}
        }
      }
      continue
    }
    if (ageMs >= OTHER_BINDING_STALE_DAYS * DAY_MS) {
      stale.push({
        binding: name.slice(0, 8),
        file: name,
        bytes: st.size,
        updated: Math.floor(st.mtimeMs),
        ageDays: ageDays(now, st.mtimeMs),
      })
    }
  }
  stale.sort((a, b) => a.updated - b.updated)
  return { stale: capList(stale), removed }
}

function rejectUnexpectedFields(q, fields) {
  for (const f of fields) {
    requireThat(q[f] === undefined, `unexpected field ${f} for ${q.op}`, 'unexpected_field')
  }
}

// One atomic state image per binding. A failed switch leaves the old pointer and body together.
export function run(q, temp, now = Date.now()) {
  if (q.op === 'inspect') return parseSource(q)
  const metaCtx = {
    dir: null,
    op: typeof q.op === 'string' && KNOWN_OPS.has(q.op) ? q.op : 'unknown',
    binding: null,
    task: typeof q.task === 'string' && UUID_RE.test(q.task) ? q.task : null,
    sizes: null,
    invariantsChanged: false,
    warnings: [],
  }
  try {
    const { workspace, dir } = resolveDir(q.workspace, temp)
    metaCtx.dir = dir

    requireThat(q.source === undefined || q.op === 'restore', 'unexpected source')
    requireThat(q.control === undefined || (valid(q.control) && !RESERVED_RE.test(q.control)),
      q.control !== undefined && typeof q.control === 'string' && RESERVED_RE.test(q.control)
        ? 'control contains reserved marker'
        : 'invalid control',
      q.control !== undefined && typeof q.control === 'string' && RESERVED_RE.test(q.control)
        ? 'reserved_marker_forbidden'
        : 'other')

    // Standalone save (no task/version binding required)
    if (q.op === 'save' && q.task === undefined && q.version === undefined) {
      rejectUnexpectedFields(q, ['source'])
      requireThat(q.fullBody === undefined, 'unexpected fullBody for standalone save', 'unexpected_full_body')
      requireThat(q.invariantsReason === undefined, 'unexpected invariantsReason without record', 'unexpected_invariants_reason')
      const invariants = validateInvariants(q.invariants ?? '')
      const control = validateControl(q.control, 'new control required')
      requireThat(valid(q.body), 'snapshot body cannot be empty', 'empty_snapshot_body')
      const body = edit(validateBody(q.body), q)
      metaCtx.sizes = sizesOf(invariants, control, body)
      const warnings = collectSaveWarnings(invariants, control, body)
      metaCtx.warnings = warnings
      const saved = writeSnapshot(dir, workspace, q, invariants, control, body, null, now)
      const mw = appendMetric(dir, { at: now, ...metaCtx, rejected: false, reason: null })
      return attachOptionalWarnings({ ...saved, sizes: metaCtx.sizes }, warnings, mw)
    }

    requireThat(q.body === undefined || ['start', 'update', 'restore', 'finish'].includes(q.op),
      q.op === 'save' ? 'use fullBody for record save' : 'unexpected body',
      q.op === 'save' ? 'use_full_body_for_record_save' : 'unexpected_field')
    requireThat(q.fullBody === undefined || q.op === 'save', 'unexpected fullBody', 'unexpected_full_body')

    const thread = process.env.T3CODE_THREAD_ID || q.thread
    requireThat(valid(thread), 'missing binding: supply thread using a reliable host thread ID or an explicit task binding')
    requireThat(!q.thread || q.thread === thread, 'conflicting binding: verify the current T3 thread and omit thread when T3CODE_THREAD_ID is set. Use source for inspect/restore snapshot paths')
    const key = hash(JSON.stringify([workspace, thread]))
    metaCtx.binding = key
    const currentFileName = key + '.json'
    const file = path.join(dir, currentFileName)
    const lock = file + '.lock'
    const writing = !['read', 'list', 'status'].includes(q.op)
    if (writing) fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: now }), { flag: 'wx', mode: 0o600 })
    try {
      const db = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { key, active: null, records: [] }
      requireThat(db.key === key && Array.isArray(db.records), 'invalid state')
      const ids = new Set()
      for (const r of db.records) {
        const validSource = r.source === undefined || r.source === null || (
          typeof r.source === 'object' && valid(r.source.path) && valid(r.source.version) &&
          (r.source.savedAt === undefined || typeof r.source.savedAt === 'string')
        )
        requireThat(
          r.key === key && valid(r.task) && !ids.has(r.task) && valid(r.version) &&
          valid(r.goal) && typeof r.body === 'string' &&
          (r.invariants === undefined || typeof r.invariants === 'string') &&
          valid(r.control) && validSource && typeof r.ended === 'boolean' &&
          Number.isSafeInteger(r.updated) && r.updated > 0,
          'invalid record',
        )
        r.invariants = r.invariants ?? ''
        r.source = r.source ?? null
        ids.add(r.task)
      }
      const current = db.records.find(r => r.task === db.active)
      requireThat(db.active === null || current, 'broken pointer')
      const info = r => r ? { task: r.task, version: r.version, goal: r.goal, ended: r.ended, updated: r.updated } : { task: null, version: null }

      if (q.op === 'status') return info(current)
      if (q.op === 'list') return db.records.map(info)

      const record = db.records.find(r => r.task === q.task)
      if (q.op === 'read') {
        requireThat(record && record.version === q.version, 'record changed')
        requireThat(q.includeBody === undefined || typeof q.includeBody === 'boolean', 'invalid includeBody')
        requireThat(!(q.includeBody === false && q.offset !== undefined), 'includeBody false conflicts with offset', 'conflicting_read_options')
        if (q.offset !== undefined) {
          requireThat(Number.isSafeInteger(q.offset) && q.offset >= 0, 'invalid offset')
        }
        metaCtx.task = record.task
        const sizes = sizesOf(record.invariants, record.control, record.body)
        metaCtx.sizes = sizes
        const warnings = collectAutoWarnings(record.invariants, record.control, record.body)
        metaCtx.warnings = warnings
        const mw = appendMetric(dir, { at: now, ...metaCtx, rejected: false, reason: null })
        if (q.offset !== undefined) {
          return attachOptionalWarnings({
            excerpt: record.body.slice(q.offset, q.offset + 2000),
            length: record.body.length,
            hasMore: q.offset + 2000 < record.body.length,
          }, warnings, mw)
        }
        const baseRes = {
          ended: record.ended,
          invariants: record.invariants,
          control: record.control,
          source: record.source,
          sizes,
          updated: record.updated,
        }
        if (q.includeBody === false) return attachOptionalWarnings(baseRes, warnings, mw)
        if (record.body.length <= LIMIT_BODY) {
          return attachOptionalWarnings({ ...baseRes, body: record.body }, warnings, mw)
        }
        return attachOptionalWarnings({
          ...baseRes,
          bodyPreview: record.body.slice(0, PREVIEW_CHARS),
          bodyTruncated: true,
          length: record.body.length,
        }, warnings, mw)
      }

      requireThat(q.task === db.active && q.version === (current?.version ?? null), 'current task or version changed')
      let next
      let warnings = []
      switch (q.op) {
        case 'save': {
          requireThat(current && !q.source, 'no current record')
          metaCtx.task = current.task
          requireThat(!(q.fullBody !== undefined && (q.changes !== undefined || q.append !== undefined)), 'fullBody conflicts with changes/append', 'conflicting_body_update')
          const hasInv = q.invariants !== undefined
          requireThat(hasInv || q.invariantsReason === undefined, 'invariantsReason requires invariants', 'unexpected_invariants_reason')
          const invariants = hasInv ? validateInvariants(q.invariants) : current.invariants
          if (hasInv && invariants !== current.invariants) {
            requireThat(valid(q.invariantsReason), 'invariantsReason required when changing invariants', 'invariants_reason_required')
            metaCtx.invariantsChanged = true
          }
          const control = validateControl(q.control, 'new control required')
          const finalBody = q.fullBody !== undefined ? validateBody(q.fullBody, 'fullBody') : edit(current.body, q)
          metaCtx.sizes = sizesOf(invariants, control, finalBody)
          const extra = invariantsDeltaWarnings(current.invariants, invariants)
          if (current.source && q.fullBody === undefined) extra.push('source_pointer_not_inlined')
          warnings = collectSaveWarnings(invariants, control, finalBody, extra)
          metaCtx.warnings = warnings
          const saved = writeSnapshot(dir, workspace, q, invariants, control, finalBody, current.source, now)
          const mw = appendMetric(dir, { at: now, ...metaCtx, rejected: false, reason: null })
          return attachOptionalWarnings({ ...saved, sizes: metaCtx.sizes }, warnings, mw)
        }
        case 'start': {
          rejectUnexpectedFields(q, ['changes', 'append', 'invariantsReason'])
          requireThat(valid(q.goal) && valid(q.control), 'goal and control required')
          const invariants = validateInvariants(q.invariants ?? '')
          const control = validateControl(q.control)
          const body = validateBody(q.body ?? '')
          metaCtx.sizes = sizesOf(invariants, control, body)
          checkAutoLimit('invariants', invariants, LIMIT_INVARIANTS, 'invariants_too_long')
          checkAutoLimit('control', control, LIMIT_CONTROL, 'control_too_long')
          checkAutoLimit('body', body, LIMIT_BODY, 'body_too_long')
          next = { key, task: randomUUID(), goal: q.goal, invariants, control, body, source: null, ended: false }
          metaCtx.task = next.task
          warnings = collectAutoWarnings(invariants, control, body)
          db.records.push(next)
          db.active = next.task
          break
        }
        case 'restore': {
          requireThat(valid(q.goal), 'goal and control required')
          requireThat(!(q.body === undefined && (q.changes !== undefined || q.append !== undefined)), 'restore does not inline source body; pass explicit body or omit changes/append', 'restore_body_not_inlined')
          requireThat(!(q.body !== undefined && (q.changes !== undefined || q.append !== undefined)), 'body conflicts with changes/append', 'conflicting_body_update')
          const parsed = parseSource(q)
          const invariants = validateInvariants(q.invariants !== undefined ? q.invariants : parsed.invariants)
          const rawControl = q.control !== undefined ? q.control : parsed.control
          if (rawControl === null) {
            throw new GuardError('control_required_for_legacy_snapshot', 'explicit control required for legacy snapshot')
          }
          const control = validateControl(rawControl, 'goal and control required')
          const body = validateBody(q.body ?? '')
          metaCtx.sizes = sizesOf(invariants, control, body)
          checkAutoLimit('invariants', invariants, LIMIT_INVARIANTS, 'invariants_too_long')
          checkAutoLimit('control', control, LIMIT_CONTROL, 'control_too_long')
          checkAutoLimit('body', body, LIMIT_BODY, 'body_too_long')
          const srcInfo = { path: q.source, version: parsed.version }
          if (parsed.savedAt) srcInfo.savedAt = parsed.savedAt
          next = { key, task: randomUUID(), goal: q.goal, invariants, control, body, source: srcInfo, ended: false }
          metaCtx.task = next.task
          warnings = collectAutoWarnings(invariants, control, body)
          db.records.push(next)
          db.active = next.task
          break
        }
        case 'resume': {
          rejectUnexpectedFields(q, ['body', 'changes', 'append', 'invariants', 'invariantsReason'])
          next = db.records.find(r => r.task === q.target)
          requireThat(next && !next.ended && next.version === q.targetVersion && valid(q.control), 'invalid target')
          metaCtx.task = next.task
          const control = validateControl(q.control)
          metaCtx.sizes = sizesOf(next.invariants, control, next.body)
          checkAutoLimit('control', control, LIMIT_CONTROL, 'control_too_long')
          next.control = control
          warnings = collectAutoWarnings(next.invariants, next.control, next.body)
          db.active = next.task
          break
        }
        case 'update':
        case 'finish': {
          requireThat(current && !current.ended && valid(q.control ?? current.control), 'inactive record')
          metaCtx.task = current.task
          if (q.op === 'finish') requireThat(valid(q.control), 'final control required')
          const bodyTouched = q.body !== undefined || q.changes !== undefined || q.append !== undefined
          requireThat(!(q.body !== undefined && (q.changes !== undefined || q.append !== undefined)), 'body conflicts with changes/append', 'conflicting_body_update')
          const hasInv = q.invariants !== undefined
          requireThat(hasInv || q.invariantsReason === undefined, 'invariantsReason requires invariants', 'unexpected_invariants_reason')
          const prevInvariants = current.invariants
          const invariants = hasInv ? validateInvariants(q.invariants) : prevInvariants
          const invChanged = hasInv && invariants !== prevInvariants
          if (invChanged) {
            requireThat(valid(q.invariantsReason), 'invariantsReason required when changing invariants', 'invariants_reason_required')
            metaCtx.invariantsChanged = true
          }
          const control = q.control !== undefined ? validateControl(q.control) : current.control
          const ctrlChanged = q.control !== undefined
          const body = !bodyTouched
            ? current.body
            : (q.body !== undefined ? validateBody(q.body) : edit(current.body, q))
          metaCtx.sizes = sizesOf(invariants, control, body)
          if (invChanged) checkAutoLimit('invariants', invariants, LIMIT_INVARIANTS, 'invariants_too_long')
          if (ctrlChanged) checkAutoLimit('control', control, LIMIT_CONTROL, 'control_too_long')
          if (bodyTouched) checkAutoLimit('body', body, LIMIT_BODY, 'body_too_long')
          next = current
          next.invariants = invariants
          next.control = control
          next.body = body
          next.ended = q.op === 'finish'
          warnings = collectAutoWarnings(next.invariants, next.control, next.body, invariantsDeltaWarnings(prevInvariants, invariants))
          break
        }
        case 'clean': {
          const pruneStaleActiveDays = validatePruneDays(q.pruneStaleActiveDays, 'pruneStaleActiveDays')
          const pruneSnapshotsDays = validatePruneDays(q.pruneSnapshotsDays, 'pruneSnapshotsDays')
          const pruneOtherBindingsDays = validatePruneDays(q.pruneOtherBindingsDays, 'pruneOtherBindingsDays')
          if (q.includeActive !== undefined) {
            requireThat(typeof q.includeActive === 'boolean' && pruneStaleActiveDays !== null,
              'includeActive must be boolean and requires pruneStaleActiveDays', 'invalid_prune_option')
          }
          const includeActive = q.includeActive === true
          let endedRemoved = 0
          let staleActiveRemoved = 0
          const kept = []
          const staleActive = []
          for (const r of db.records) {
            const ageMs = now - r.updated
            if (r.ended === true && Number.isSafeInteger(r.updated) && ageMs >= ENDED_TTL_DAYS * DAY_MS) {
              endedRemoved++
              continue
            }
            if (!r.ended && pruneStaleActiveDays !== null && ageMs >= pruneStaleActiveDays * DAY_MS) {
              if (r.task !== db.active || includeActive) {
                staleActiveRemoved++
                continue
              }
            }
            if (!r.ended && ageMs >= STALE_ACTIVE_DAYS * DAY_MS) {
              staleActive.push({
                task: r.task,
                goal: r.goal,
                updated: r.updated,
                ageDays: ageDays(now, r.updated),
                isActive: r.task === db.active,
              })
            }
            kept.push(r)
          }
          staleActive.sort((a, b) => a.updated - b.updated)
          db.records = kept
          const newCurrent = db.records.find(r => r.task === db.active)
          if (!newCurrent) db.active = null

          const snapRes = scanAndPruneSnapshots(dir, now, pruneSnapshotsDays)
          const otherRes = scanAndPruneOtherBindings(dir, currentFileName, now, pruneOtherBindingsDays)
          const metricsRes = pruneMetrics(dir, now)

          if (fs.existsSync(file) || db.records.length > 0) {
            publish(file, JSON.stringify(db), true)
          }
          metaCtx.task = newCurrent?.task ?? null
          metaCtx.sizes = newCurrent ? sizesOf(newCurrent.invariants, newCurrent.control, newCurrent.body) : null
          const cleanWarnings = newCurrent ? collectAutoWarnings(newCurrent.invariants, newCurrent.control, newCurrent.body) : []
          metaCtx.warnings = cleanWarnings
          const mw = appendMetric(dir, { at: now, ...metaCtx, rejected: false, reason: null }) ?? metricsRes.warning
          const out = {
            ...info(newCurrent),
            sizes: metaCtx.sizes,
            removed: {
              endedRecords: endedRemoved,
              staleActiveRecords: staleActiveRemoved,
              snapshots: snapRes.removed,
              otherBindings: otherRes.removed,
              metricsLines: metricsRes.removed,
            },
            staleActive: capList(staleActive),
            staleSnapshots: snapRes.stale,
            otherStaleBindings: otherRes.stale,
          }
          return attachOptionalWarnings(out, cleanWarnings, mw)
        }
        default: throw new GuardError('other', 'unknown operation')
      }

      if (next) {
        next.version = randomUUID()
        next.updated = now
      }
      publish(file, JSON.stringify(db), true)
      const active = db.records.find(r => r.task === db.active)
      metaCtx.sizes = active ? sizesOf(active.invariants, active.control, active.body) : null
      metaCtx.warnings = warnings
      const mw = appendMetric(dir, { at: now, ...metaCtx, rejected: false, reason: null })
      return attachOptionalWarnings({
        ...info(active),
        sizes: metaCtx.sizes,
        limits: limitsObj(),
      }, warnings, mw)
    } finally {
      if (writing) {
        try { fs.unlinkSync(lock) } catch (e) { if (e?.code !== 'ENOENT') throw e }
      }
    }
  } catch (e) {
    if (metaCtx.dir && metaCtx.op !== 'inspect') {
      appendMetric(metaCtx.dir, {
        at: now,
        ...metaCtx,
        invariantsChanged: false,
        rejected: true,
        reason: e instanceof GuardError ? e.guardCode : 'other',
      })
    }
    throw e
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    const q = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, ''))
    if (process.platform === 'win32') requireThat(path.isAbsolute(process.env.LOCALAPPDATA ?? ''), 'missing local app data')
    const temp = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA, 'Temp') : '/tmp'
    console.log(JSON.stringify(run(q, temp)))
  } catch (e) {
    console.error(JSON.stringify({ error: e.code || (e instanceof SyntaxError || e instanceof TypeError ? 'invalid input or state' : e.message) }))
    process.exitCode = 1
  }
}
