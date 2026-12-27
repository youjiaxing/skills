import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const hash = s => createHash('sha256').update(s).digest('hex')
const signature = '<!-- yjx-context-snapshot:v1 -->'
const marker = '<!-- yjx-context-body:v1 -->'
const requireThat = (ok, reason) => { if (!ok) throw Error(reason) }
const valid = s => typeof s === 'string' && !!s.trim()
const inside = (a,b) => {
  const rel = path.relative(a,b)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+path.sep)
}

function publish(file, data, replace = false) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  const fd = fs.openSync(tmp,'wx',0o600)
  try {
    try { fs.writeFileSync(fd,data); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    if (replace) fs.renameSync(tmp,file)
    else fs.linkSync(tmp,file)
  } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) }
}

function edit(body, q) {
  requireThat(q.changes === undefined || (Array.isArray(q.changes) && q.changes.every(pair=>Array.isArray(pair) && pair.length===2)), 'invalid changes')
  for (const [from,to] of q.changes ?? []) {
    requireThat(valid(from) && typeof to === 'string','invalid change')
    const i = body.indexOf(from)
    requireThat(i >= 0 && i === body.lastIndexOf(from),'missing or ambiguous text')
    body = body.slice(0,i) + to + body.slice(i+from.length)
  }
  if (q.append !== undefined) {
    requireThat(valid(q.append),'invalid append')
    body += '\n\n' + q.append
  }
  requireThat(valid(body) && !body.includes(marker),'invalid body')
  return body
}

function source(q) {
  requireThat(path.isAbsolute(q.source) && fs.statSync(q.source).isFile(),'explicit file required')
  const bytes = fs.readFileSync(q.source)
  const version = hash(bytes)
  if (q.op === 'inspect') return { version }
  requireThat(version === q.sourceVersion,'source changed')
  const raw = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
  const parts = raw.split(marker)
  if (parts.length === 1 && !raw.startsWith(signature)) return '## 历史原文（旧控制信息与授权仅作历史，以顶部控制块为准）\n\n' + raw
  requireThat(raw.startsWith(signature+"\n") && parts.length === 2 && parts[1].startsWith('\n'),'ambiguous snapshot')
  return parts[1].slice(1)
}

function snapshot(dir, workspace, q, body) {
  requireThat(valid(q.control) && !q.control.includes(marker),'new control required')
  const date = new Date().toISOString()
  const stamp = date.slice(0,19).replace(/[-:]/g,'').replace('T','-')
  const topic = q.topic ?? 'task'
  requireThat(typeof topic === 'string' && /^[\p{L}\d_-]{1,60}$/u.test(topic),'invalid topic')
  const file = path.join(dir,'yjx-context-'+stamp+'-'+topic+'-'+randomUUID()+'.md')
  const data = signature+'\n'+q.control+'\n\n原始工作目录 '+process.cwd()+'，工作区 '+workspace+'，保存于 '+date+'。临时文件，可能被系统或用户删除。\n\n'+marker+'\n'+body
  publish(file,data)
  return {path:file,version:hash(data)}
}

// One atomic state image per binding. A failed switch leaves the old pointer and body together.
export function run(q, temp, now = Date.now()) {
  if (q.op === 'inspect') return source(q)
  requireThat(q.body === undefined || ['start','save'].includes(q.op),'unexpected body')
  requireThat(q.source === undefined || q.op==='restore','unexpected source')
  requireThat(q.control === undefined || (valid(q.control) && !q.control.includes(marker)),'invalid control')
  requireThat(path.isAbsolute(q.workspace),'absolute workspace required')
  const workspace = fs.realpathSync(q.workspace)
  const base = fs.realpathSync(temp)
  requireThat(fs.statSync(workspace).isDirectory() && !inside(workspace,base),'unsafe temp')
  const dir = path.join(base,'yjx-context-guard-'+(process.getuid?.() ?? 'user'))
  requireThat(!inside(workspace,dir),'inside workspace')
  fs.mkdirSync(dir,{mode:0o700,recursive:true})
  const stat = fs.lstatSync(dir)
  requireThat(stat.isDirectory() && (!process.getuid || (stat.uid === process.getuid() && !(stat.mode & 0o077))),'unsafe directory')
  if (q.op === 'save' && q.body !== undefined) {
    requireThat(!q.task && !q.source && valid(q.body),'invalid standalone save')
    return snapshot(dir,workspace,q,edit(q.body,q))
  }
  const thread = process.env.T3CODE_THREAD_ID || q.thread
  requireThat(valid(thread),'missing binding: supply thread using a reliable host thread ID or an explicit task binding')
  requireThat(!q.thread || q.thread === thread,'conflicting binding: verify the current T3 thread and omit thread when T3CODE_THREAD_ID is set. Use source for inspect/restore snapshot paths')
  const key = hash(JSON.stringify([workspace,thread]))
  const file = path.join(dir,key+'.json')
  const lock = file+'.lock'
  const writing = !['read','list','status'].includes(q.op)
  if (writing) fs.writeFileSync(lock,JSON.stringify({pid:process.pid,at:now}),{flag:'wx',mode:0o600})
  try {
    const db = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : {key,active:null,records:[]}
    requireThat(db.key === key && Array.isArray(db.records),'invalid state')
    const ids = new Set()
    for (const r of db.records) {
      requireThat(r.key===key && valid(r.task) && !ids.has(r.task) && valid(r.version) &&
        valid(r.goal) && valid(r.body) && valid(r.control) && typeof r.ended==='boolean' &&
        Number.isSafeInteger(r.updated) && r.updated>0,'invalid record')
      ids.add(r.task)
    }
    const current = db.records.find(r=>r.task===db.active)
    requireThat(db.active === null || current,'broken pointer')
    const info = r => r ? {task:r.task,version:r.version,goal:r.goal,ended:r.ended,updated:r.updated} : {task:null,version:null}
    if (q.op === 'status') return info(current)
    if (q.op === 'list') return db.records.map(info)
    const record = db.records.find(r=>r.task===q.task)
    if (q.op === 'read') {
      requireThat(record && record.version===q.version,'record changed')
      if (q.offset === undefined) return {ended:record.ended,control:record.control,length:record.body.length}
      requireThat(Number.isSafeInteger(q.offset) && q.offset>=0,'invalid offset')
      return {excerpt:record.body.slice(q.offset,q.offset+2000)}
    }
    requireThat(q.task === db.active && q.version === (current?.version ?? null),'current task or version changed')
    let next
    switch(q.op) {
      case 'save':
        requireThat(current && !q.source,'no current record')
        return snapshot(dir,workspace,q,edit(current.body,q))
      case 'start':
      case 'restore': {
        requireThat(valid(q.goal) && valid(q.control),'goal and control required')
        const body = q.op==='restore' ? source(q) : q.body
        requireThat(valid(body),'empty body')
        next = {key,task:randomUUID(),goal:q.goal,control:q.control,body:edit(body,q),ended:false}
        db.records.push(next)
        db.active = next.task
        break
      }
      case 'resume':
        next = db.records.find(r=>r.task===q.target)
        requireThat(next && !next.ended && next.version===q.targetVersion && valid(q.control),'invalid target')
        next.control = q.control
        db.active = next.task
        break
      case 'update':
      case 'finish':
        requireThat(current && !current.ended && valid(q.control ?? current.control),'inactive record')
        if (q.op==='finish') requireThat(valid(q.control),'final control required')
        next = current
        next.body = edit(current.body,q)
        next.control = q.control ?? current.control
        next.ended = q.op==='finish'
        break
      case 'clean':
        db.records = db.records.filter(r=>!(r.ended===true && Number.isSafeInteger(r.updated) && now-r.updated>=7*86400000))
        if (!db.records.includes(current)) db.active = null
        break
      default: throw Error('unknown operation')
    }
    if (next) { next.version = randomUUID(); next.updated = now }
    publish(file,JSON.stringify(db),true)
    return info(db.records.find(r=>r.task===db.active))
  } finally { if (writing) fs.unlinkSync(lock) }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    const q = JSON.parse(fs.readFileSync(0,'utf8').replace(/^\uFEFF/,''))
    if (process.platform==='win32') requireThat(path.isAbsolute(process.env.LOCALAPPDATA ?? ''),'missing local app data')
    const temp = process.platform==='win32' ? path.join(process.env.LOCALAPPDATA,'Temp') : '/tmp'
    console.log(JSON.stringify(run(q,temp)))
  } catch (e) {
    console.error(JSON.stringify({error:e.code || (e instanceof SyntaxError || e instanceof TypeError ? 'invalid input or state' : e.message)}))
    process.exitCode = 1
  }
}
