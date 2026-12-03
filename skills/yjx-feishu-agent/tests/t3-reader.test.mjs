import test from 'node:test';
import assert from 'node:assert/strict';
import {createT3Reader} from '../scripts/t3-reader.mjs';
import {applyT3Projection} from '../scripts/t3.mjs';

const threadId='thread';
const record={t3Command:['test-cli'],t3BaseDir:'/fixture',threadId,turnId:'run-2',wireMessage:'marker-2'};
const item=(runId,type,extra={})=>({id:`${runId}-${type}-${extra.n ?? 0}`,threadId,runId,type,status:'completed',
  startedAt:extra.at ?? '2026-11-20T00:00:00Z',completedAt:extra.at ?? '2026-11-20T00:00:00Z',...extra});
const runRecord=(id,status,startedAt,completedAt=status==='running'?null:startedAt)=>({id,threadId,status,startedAt,completedAt});

function fixture({bounded,pages=[],...overrides}={}) {
  const calls=[],paths=[];
  let clock = 0;
  const reader=createT3Reader({readRuntime:async()=>({origin:'http://127.0.0.1:3773'}),
    run:async(command,args)=>{calls.push(args);return {code:0,data:args[2]==='issue'?{sessionId:'session',token:'private-token'}:null};},
    fetchImpl:async(url,options)=>{
      const parsed=new URL(url);paths.push(parsed.pathname+parsed.search);
      assert.equal(options.headers.Authorization,'Bearer private-token');
      assert.equal(options.headers['x-t3-orchestration-protocol'],'2');
      if(parsed.pathname===`/api/orchestration/threads/${threadId}/bounded`) return new Response(JSON.stringify(bounded));
      assert.equal(parsed.pathname,`/api/orchestration/threads/${threadId}/history`);
      const index=Number(parsed.searchParams.get('cursor'));
      return new Response(JSON.stringify(pages[index]));
    },...overrides,now:overrides.now ?? (()=>clock)});
  return {calls,paths,reader,advance:(ms)=>{clock += ms;}};
}
const windowOnly=(turnItems,runs,hasMoreHistory=false,extra={})=>({projection:{thread:{id:threadId,...(extra.thread ?? {})},runs,turnItems,messages:extra.messages ?? [],subagents:extra.subagents ?? []},historyCursor:hasMoreHistory?'0':null,hasMoreHistory});

test('read-only session is revoked after a bounded read; concurrent observers share one read',async()=>{
  const f=fixture({bounded:windowOnly([item('run-2','user_message',{text:'marker-2'}),item('run-2','assistant_message',{text:'answer',n:1})],
    [runRecord('run-2','completed','2026-11-20T00:00:00Z')])});
  const [projection]=await Promise.all([f.reader(record),f.reader(record)]);
  assert.equal(f.calls.length,2);assert.deepEqual(f.calls[0].slice(0,7),['auth','session','issue','--scope','orchestration:read','--ttl','1m']);
  assert.deepEqual(f.calls[1].slice(0,4),['auth','session','revoke','session']);
  assert.deepEqual(f.paths,[`/api/orchestration/threads/${threadId}/bounded`]);
  const updated={...record,status:'unconfirmed'};
  applyT3Projection(updated,projection);
  applyT3Projection(updated,projection);
  assert.equal(updated.status,'unconfirmed');
  assert.equal(updated.observedFinalAnswerCount,1);
  f.advance(2001);
  const nextProjection=await f.reader(record);
  assert.notEqual(nextProjection.observationBatchId,projection.observationBatchId);
  assert.equal(f.paths.length,2);
  applyT3Projection(updated,nextProjection);
  assert.equal(updated.answer,'answer');
});

test('cached refreshes cannot settle a persisted candidate until a fresh upstream read',async()=>{
  const bounded=windowOnly([item('run-2','user_message',{text:'marker-2'}),
    item('run-2','assistant_message',{text:'answer',n:1})],
    [runRecord('run-2','completed','2026-11-20T00:00:00Z')]);
  const f=fixture({bounded});
  // Keep the tracking key stable, as it is after initial chain discovery.
  let updated={...record,status:'unconfirmed',trackedRunIds:['run-2'],trackedSubagents:[]};
  const first=await f.reader(updated);
  applyT3Projection(updated,first);
  updated=JSON.parse(JSON.stringify(updated));
  f.advance(1999);
  const cached=await f.reader(updated);
  assert.equal(cached.observationBatchId,first.observationBatchId);
  assert.equal(f.paths.length,1);
  applyT3Projection(updated,cached);
  assert.equal(updated.status,'unconfirmed');
  assert.equal(updated.answer,undefined);
  assert.equal(updated.observedFinalAnswerCount,1);
  f.advance(1);
  const fresh=await f.reader(updated);
  assert.notEqual(fresh.observationBatchId,first.observationBatchId);
  assert.equal(f.paths.length,2);
  applyT3Projection(updated,fresh);
  assert.equal(updated.status,'completed');
  assert.equal(updated.answer,'answer');

  // A reader recreated after process restart also produces independent evidence.
  const restartedRecord={...record,status:'unconfirmed',trackedRunIds:['run-2'],trackedSubagents:[]};
  applyT3Projection(restartedRecord,first);
  const afterRestart=await fixture({bounded}).reader(restartedRecord);
  assert.notEqual(afterRestart.observationBatchId,first.observationBatchId);
  applyT3Projection(restartedRecord,afterRestart);
  assert.equal(restartedRecord.status,'completed');
});

test('pages history backwards only until the target user message, keeping assistant phases',async()=>{
  const bounded=windowOnly([item('run-3','user_message',{text:'marker-3',at:'2026-11-20T02:00:00Z'})],
    [runRecord('run-2','completed','2026-11-20T01:00:00Z'),runRecord('run-3','running','2026-11-20T02:00:00Z')],true);
  const pages=[
    {items:[{item:item('run-2','assistant_message',{text:'progress',phase:'commentary',n:1})},{item:item('run-2','assistant_message',{text:'answer',phase:'final_answer',n:2})}],hasMoreHistory:true,nextCursor:'1'},
    {items:[{item:item('run-2','user_message',{text:'marker-2'})}],hasMoreHistory:true,nextCursor:'2'},
    {items:[{item:item('run-1','user_message',{text:'marker-1'})}],hasMoreHistory:false},
  ];
  const f=fixture({bounded,pages});
  const projection=await f.reader(record);
  assert.equal(f.paths.length,3);
  const updated={...record,status:'unconfirmed'};
  applyT3Projection(updated,projection);
  f.advance(2001);
  const nextProjection=await f.reader(record);
  applyT3Projection(updated,nextProjection);
  assert.equal(updated.status,'completed');assert.equal(updated.answer,'answer');
});

test('runs older than the bounded window are ended only after a later run started; errors stay failures',async()=>{
  const later=[runRecord('run-3','completed','2026-11-20T03:00:00Z')];
  const older=(extra=[])=>({items:[{item:item('run-2','user_message',{text:'marker-2',at:'2026-11-20T01:00:00Z'})},
    {item:item('run-2','assistant_message',{text:'done',n:1,at:'2026-11-20T01:30:00Z'})},...extra],hasMoreHistory:false});
  const firstFixture=fixture({bounded:windowOnly([],later,true),pages:[older()]});
  let projection=await firstFixture.reader(record);
  assert.equal(projection.runs.find(run=>run.id==='run-2').status,'completed');
  let updated={...record,status:'unconfirmed'};
  applyT3Projection(updated,projection);
  firstFixture.advance(2001);
  projection=await firstFixture.reader(record);
  applyT3Projection(updated,projection);
  assert.equal(updated.answer,'done');

  projection=await fixture({bounded:windowOnly([],later,true),pages:[older([{item:item('run-2','error',{status:'failed',n:2,at:'2026-11-20T01:40:00Z'})}])]}).reader(record);
  const failed=applyT3Projection({...record,status:'unconfirmed'},projection);
  assert.equal(failed.status,'failed');assert.equal(failed.answer,undefined);

  projection=await fixture({bounded:windowOnly([],[runRecord('run-3','queued','2026-11-20T00:30:00Z')],true),pages:[older()]}).reader(record);
  assert.equal(projection.runs.some(run=>run.id==='run-2'),false);
  assert.equal(applyT3Projection({...record,status:'unconfirmed'},projection).status,'unconfirmed');

  const nested=item('run-2','error',{status:'failed',n:3,parentItemId:'tool',at:'2026-11-20T01:10:00Z'});
  const recovered=item('run-2','error',{status:'failed',n:4,at:'2026-11-20T01:20:00Z'});
  projection=await fixture({bounded:windowOnly([],later,true),pages:[{...older(),items:[older().items[0],{item:nested},{item:recovered},older().items[1]]}]}).reader(record);
  assert.equal(projection.runs.find(run=>run.id==='run-2').status,'completed');

  const interruptResult=item('run-2','run_interrupt_result',{status:'interrupted',n:5,parentItemId:'request',at:'2026-11-20T01:35:00Z'});
  projection=await fixture({bounded:windowOnly([],later,true),pages:[older([{item:interruptResult}])]}).reader(record);
  assert.equal(applyT3Projection({...record,status:'unconfirmed'},projection).status,'interrupted');
});

test('cancelled or rolled-back requests end without scanning history older than their submission',async()=>{
  const submitted={...record,createdAt:'2026-11-20T05:00:00Z'};
  const bounded=windowOnly([],[runRecord('run-3','completed','2026-11-20T06:00:00Z')],true);
  const pages=[
    {items:[{item:item('run-1','assistant_message',{text:'newer',at:'2026-11-20T05:30:00Z'})}],hasMoreHistory:true,nextCursor:'1'},
    {items:[{item:item('run-0','user_message',{text:'old',at:'2026-11-19T00:00:00Z'})}],hasMoreHistory:true,nextCursor:'2'},
  ];
  const f=fixture({bounded,pages});
  const projection=await f.reader(submitted);
  assert.equal(f.paths.length,3);
  const updated=applyT3Projection({...submitted,status:'unconfirmed'},projection);
  assert.equal(updated.status,'interrupted');assert.equal(updated.answer,undefined);

  const failedInWindow=fixture({bounded:windowOnly([],[runRecord('run-2','failed','2026-11-20T06:00:00Z')],true),pages});
  assert.equal(applyT3Projection({...submitted,status:'unconfirmed'},await failedInWindow.reader(submitted)).status,'failed');
  assert.equal(failedInWindow.paths.length,3);

  const failedWithBoundedError=fixture({
    bounded:windowOnly([item('run-2','error',{status:'failed',failure:{class:'provider_error',message:'upstream 502'}})],
      [runRecord('run-2','failed','2026-11-20T06:00:00Z')],true),
    pages,
  });
  const boundedErrProj=await failedWithBoundedError.reader(submitted);
  assert.equal(failedWithBoundedError.paths.length,1);
  assert.equal(boundedErrProj.errors.length,1);
  assert.equal(boundedErrProj.errors[0].failureClass,'provider_error');
});

test('history budget, HTTP errors and identity mismatches fail closed and revoke sessions without exposing tokens',async()=>{
  const endless={items:[{item:item('run-9','assistant_message',{text:'x'})}],hasMoreHistory:true,nextCursor:'0'};
  const budget=fixture({bounded:windowOnly([],[runRecord('run-9','running','2026-11-20T09:00:00Z')],true),pages:[endless],maxPages:3});
  await assert.rejects(budget.reader(record));assert.equal(budget.paths.length,4);assert.equal(budget.calls.at(-1)[2],'revoke');
  for(const fetchImpl of [async()=>new Response('',{status:401}),async()=>new Response(JSON.stringify(windowOnly([],[])).replace(`"id":"${threadId}"`,'"id":"other"'))]) {
    const f=fixture({fetchImpl});await assert.rejects(f.reader(record),error=>!error.message.includes('private-token'));
    assert.equal(f.calls.at(-1)[2],'revoke');
  }
});

test('a modified runtime origin cannot receive a locally issued bearer token',async()=>{
  const f=fixture({readRuntime:async()=>({origin:'https://untrusted.invalid'})});
  await assert.rejects(f.reader(record));assert.equal(f.calls.length,0);
});

test('in-window terminal detail fetch stops on first matching error and degrades gracefully on budget exhaustion',async()=>{
  const pages=[
    {items:[{item:item('run-2','error',{status:'failed',failure:{class:'usage_limit',message:'rate limit',resetAt:'2026-11-20T12:00:00Z'}})}],hasMoreHistory:true,nextCursor:'1'},
    {items:[{item:item('run-2','user_message',{text:'marker-2'})}],hasMoreHistory:false},
  ];
  const early=fixture({bounded:windowOnly([],[runRecord('run-2','failed','2026-11-20T06:00:00Z')],true),pages});
  const earlyProj=await early.reader(record);
  assert.equal(early.paths.length,2);
  assert.equal(earlyProj.errors[0].failureClass,'usage_limit');
  assert.equal(earlyProj.errors[0].resetAt,'2026-11-20T12:00:00Z');

  const endless={items:[{item:item('run-9','assistant_message',{text:'noise'})}],hasMoreHistory:true,nextCursor:'0'};
  const degraded=fixture({bounded:windowOnly([],[runRecord('run-2','failed','2026-11-20T06:00:00Z')],true),pages:[endless],maxPages:2});
  const degradedProj=await degraded.reader(record);
  assert.equal(degraded.paths.length,3);
  assert.equal(degraded.calls.at(-1)[2],'revoke');
  const updated=applyT3Projection({...record,status:'unconfirmed'},degradedProj);
  assert.equal(updated.status,'failed');
  assert.equal(updated.failureReason.category,'failed');
});

test('inferOlderRun ignores subagent completedAt/updatedAt and preserves startedAt and firstSequence',async()=>{
  const later=[runRecord('run-3','completed','2026-11-20T02:00:00Z')];
  const page={
    items:[
      {item:item('run-2','user_message',{text:'marker-2',at:'2026-11-20T01:00:00Z'})},
      {item:{id:'run-2-sub-0',threadId,runId:'run-2',type:'subagent',subagentId:'sub-1',origin:'app_owned',status:'completed',
        startedAt:'2026-11-20T01:05:00Z',updatedAt:'2026-11-20T05:00:00Z',completedAt:'2026-11-20T05:00:00Z'}},
      {item:item('run-2','assistant_message',{text:'delegated',n:1,at:'2026-11-20T01:10:00Z'})},
    ],
    hasMoreHistory:false,
  };
  const proj=await fixture({bounded:windowOnly([],later,true),pages:[page]}).reader(record);
  const inferred=proj.runs.find(r=>r.id==='run-2');
  assert.equal(inferred.status,'completed');
  assert.equal(inferred.inferred,true);
  assert.equal(inferred.startedAt,'2026-11-20T01:00:00.000Z');
  assert.equal(inferred.completedAt,'2026-11-20T01:10:00.000Z');
  assert.equal(inferred.firstSequence,0);
});

test('hidden non-root wake runs infer cancelled only after a non-ancestor later run past lowerBound',async()=>{
  const baseSub={id:'sub-1',runId:'run-2',origin:'app_owned',status:'completed',
    completedAt:'2026-11-20T01:30:00Z',completionDelivery:{state:'acknowledged',observedByRunId:'run-wake'}};
  const page={items:[{item:item('run-2','user_message',{text:'marker-2',at:'2026-11-20T01:00:00Z'})}],hasMoreHistory:false};
  const tracked={...record,trackedRunIds:['run-2','run-wake'],trackedSubagents:[{id:'sub-1',runId:'run-2',settled:false}]};

  const onlyAncestor=await fixture({
    bounded:windowOnly([],[runRecord('run-2','completed','2026-11-20T01:00:00Z','2026-11-20T01:10:00Z')],true,{subagents:[baseSub]}),
    pages:[page],
  }).reader(tracked);
  assert.equal(onlyAncestor.runs.some(r=>r.id==='run-wake'),false);

  const tooEarly=await fixture({
    bounded:windowOnly([],[
      runRecord('run-2','completed','2026-11-20T01:00:00Z','2026-11-20T01:10:00Z'),
      runRecord('run-other','completed','2026-11-20T01:20:00Z','2026-11-20T01:25:00Z'),
    ],true,{subagents:[baseSub]}),
    pages:[page],
  }).reader(tracked);
  assert.equal(tooEarly.runs.some(r=>r.id==='run-wake'),false);

  const afterLowerBound=await fixture({
    bounded:windowOnly([],[
      runRecord('run-2','completed','2026-11-20T01:00:00Z','2026-11-20T01:10:00Z'),
      runRecord('run-other','completed','2026-11-20T01:40:00Z','2026-11-20T01:45:00Z'),
    ],true,{subagents:[baseSub]}),
    pages:[page],
  }).reader(tracked);
  const inferredWake=afterLowerBound.runs.find(r=>r.id==='run-wake');
  assert.equal(inferredWake.status,'cancelled');
  assert.equal(inferredWake.inferred,true);
});

test('normalizes interrupts with parentItemId, filters failed task_cancel calls, and prefers fresher subagent snapshots',async()=>{
  const bounded=windowOnly([
    item('run-2','user_message',{text:'marker-2'}),
    item('run-2','run_interrupt_result',{status:'interrupted',parentItemId:'req-1',message:'stopped by user'}),
    item('run-2','error',{status:'failed',parentItemId:'tool-1',failure:{class:'provider_error',message:'nested ignored'}}),
    {id:'cancel-ok',threadId,runId:'run-2',type:'dynamic_tool',status:'completed',toolName:'mcp__t3__task_cancel',input:{taskId:'sub-a'},output:{isError:false}},
    {id:'cancel-err',threadId,runId:'run-2',type:'dynamic_tool',status:'completed',toolName:'task_cancel',input:{taskId:'sub-b'},output:{isError:true}},
  ],[runRecord('run-2','completed','2026-11-20T01:00:00Z')],true,{
    thread:{archivedAt:'2026-11-20T09:00:00Z'},
    subagents:[{id:'sub-a',runId:'run-2',origin:'app_owned',status:'cancelled'}],
    messages:[{runId:'run-3',delegatedCompletion:{parentRunId:'run-2',generation:1,taskIds:['sub-a']}}],
  });
  const pages=[{items:[],subagents:[{id:'sub-a',runId:'run-2',origin:'app_owned',status:'running'},{id:'sub-old',runId:'run-2',origin:'app_owned',status:'completed'}],hasMoreHistory:false}];
  const proj=await fixture({bounded,pages}).reader({...record,trackedSubagents:[{id:'sub-a',runId:'run-2'}]});
  assert.equal(proj.thread.archivedAt,'2026-11-20T09:00:00Z');
  assert.equal(proj.interrupts.length,1);
  assert.equal(proj.interrupts[0].message,'stopped by user');
  assert.equal(proj.errors.length,0);
  assert.deepEqual(proj.cancelledTaskCalls,[{runId:'run-2',taskId:'sub-a'}]);
  assert.equal(proj.subagents.find(s=>s.id==='sub-a').status,'cancelled');
  assert.equal(proj.wakeMessages.length,1);
  assert.equal(proj.wakeMessages[0].runId,'run-3');
});
