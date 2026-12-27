import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {run} from '../skills/yjx-context-guard/scripts/guard.mjs'

const body = '保留原文\r\n  数字 42\n代码 $&\n'
const initial = {task:null,version:null}
const start = {op:'start',...initial,goal:'A',control:'alpha',body}
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'guard-test-'))
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}))
  const workspace = path.join(base,'work')
  fs.mkdirSync(workspace)
  const call = (q,time) => run({workspace,...q},base,time)
  return {base,workspace,call}
}
function ref({task,version}) { return {task,version} }

test.before(()=>{ delete process.env.T3CODE_THREAD_ID })
test('host binding rejects a different thread without switching or overwriting records',t=>{
  const {call}=fixture(t)
  assert.throws(()=>call({op:'status'}),/missing binding/)
  const saved=call({op:'save',body,control:'snapshot'})
  const other=ref(call({...start,thread:'other'}))
  process.env.T3CODE_THREAD_ID='host'
  t.after(()=>{ delete process.env.T3CODE_THREAD_ID })
  assert.deepEqual(call({op:'status'}),initial)
  assert.throws(()=>call({op:'status',thread:saved.path}),/conflicting binding/)
  assert.throws(()=>call({...other,thread:'other',op:'finish',control:'done'}),/conflicting binding/)
  const current=ref(call({...initial,op:'restore',source:saved.path,sourceVersion:saved.version,goal:'B',control:'restored'}))
  assert.deepEqual(ref(call({op:'status',thread:'host'})),current)
  assert.equal(call({...current,op:'read',offset:0}).excerpt,body)
  delete process.env.T3CODE_THREAD_ID
  assert.deepEqual(ref(call({op:'status',thread:'other'})),other)
})
test('snapshot remains usable after cleanup and immutable after independent restore',t=>{
  const {call}=fixture(t)
  const a=ref(call({...start,thread:'a'},1))
  const b=call({...a,op:'save',thread:'a',control:'beta',changes:[['42','43']]})
  assert.ok(!JSON.stringify(b).includes('保留'))
  const saved=fs.readFileSync(b.path,'utf8')
  assert.ok(saved.endsWith(body.replace('42','43')))
  const done=ref(call({...a,op:'finish',thread:'a',control:'closed'},2))
  assert.deepEqual(call({...done,op:'clean',thread:'a'},2+7*86400000),initial)
  const c=ref(call({...initial,op:'restore',source:b.path,sourceVersion:b.version,thread:'c',goal:'C',control:'gamma'}))
  assert.equal(call({...c,op:'read',thread:'c',offset:0}).excerpt,body.replace('42','43'))
  assert.equal(call({...c,op:'read',thread:'c'}).control,'gamma')
  call({...c,op:'update',thread:'c',append:'new'})
  assert.equal(fs.readFileSync(b.path,'utf8'),saved)
})
test('legacy import checks version, rejects ambiguous marker and preserves original bytes',t=>{
  const {call,base}=fixture(t)
  const source=path.join(base,'legacy.md')
  fs.writeFileSync(source,body)
  const inspect=()=>call({op:'inspect',source}).version
  const q={...initial,op:'restore',thread:'b',goal:'B',source,sourceVersion:inspect(),control:'new'}
  fs.appendFileSync(source,'<!-- yjx-context-body:v1 -->\n')
  assert.throws(()=>call(q),/source changed/)
  assert.throws(()=>call({...q,sourceVersion:inspect()}),/ambiguous/)
  fs.writeFileSync(source,body)
  const a=ref(call(q))
  assert.ok(call({...a,op:'read',thread:'b',offset:0}).excerpt.endsWith(body))
})
test('stale switch, conflicting edits and interrupted publication leave old state readable',t=>{
  const {call,base}=fixture(t)
  const invoke=q=>call({...q,thread:'a'})
  const a=ref(invoke(start))
  for (const changes of [['abc'],[['原','x','y']],[['missing','x']],[[' ','x']]]) {
    assert.throws(()=>invoke({...a,op:'update',changes}))
  }
  const dir=path.join(base,fs.readdirSync(base).find(n=>n.startsWith('yjx-')))
  const file=path.join(dir,fs.readdirSync(dir)[0])
  fs.writeFileSync(file+'.lock','interrupted')
  assert.throws(()=>invoke({...start,...a}),/EEXIST/)
  assert.deepEqual(ref(invoke({op:'status'})),a)
  fs.unlinkSync(file+'.lock')
  t.mock.method(fs,'renameSync',()=>{throw Error('interrupted')})
  assert.throws(()=>invoke({...start,...a}),/interrupted/)
  t.mock.restoreAll()
  assert.deepEqual(ref(invoke({op:'status'})),a)
  const b=ref(invoke({...a,op:'update',append:'progress'}))
  assert.throws(()=>invoke({...start,...a}),/changed/)
  assert.throws(()=>invoke({...b,op:'finish'}),/control/)
  assert.throws(()=>call({...b,thread:'b',op:'update'}),/changed/)
  assert.throws(()=>call({op:'status'}),/binding/)
  assert.throws(()=>call({op:'status',workspace:base,thread:'b'}),/unsafe temp/)
})
test('cleanup excludes paused work and recent completions, detects damaged ownership',t=>{
  const {call,base}=fixture(t)
  const invoke=(q,time)=>call({...q,thread:'a'},time)
  const a=ref(invoke(start,1))
  const b=ref(invoke({...start,...a,goal:'B'},2))
  const c=ref(invoke({...b,op:'finish',control:'closed'},3))
  invoke({...c,op:'clean'},7*86400000)
  assert.equal(invoke({op:'list'}).length,2)
  const d=ref(invoke({...c,op:'resume',target:a.task,targetVersion:a.version,control:'active'}))
  invoke({...d,op:'clean'},7*86400000+3)
  assert.deepEqual(invoke({op:'list'}).map(r=>r.task),[a.task])
  const dir=path.join(base,fs.readdirSync(base).find(n=>n.startsWith('yjx-')))
  const file=path.join(dir,fs.readdirSync(dir)[0])
  const db=JSON.parse(fs.readFileSync(file))
  db.records[0].key='wrong'
  fs.writeFileSync(file,JSON.stringify(db))
  assert.throws(()=>invoke({...d,op:'clean'}),/invalid record/)
})
test('manual export requires no thread and does not overwrite',t=>{
  const {call}=fixture(t)
  const q={op:'save',body,control:'control'}
  const first=call(q)
  assert.notEqual(call(q).path,first.path)
  assert.ok(fs.readFileSync(first.path,'utf8').endsWith(body))
})
