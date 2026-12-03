import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sendT3, requestT3Status, inspectT3Target, applyT3Snapshot, applyT3Projection, selectT3FinalAnswer, sanitizeFailureDetail, extractSubagentResultText } from '../scripts/t3.mjs';
import { deliverHarvestedFollowUp, writeJournal, createReceiver, digest } from '../scripts/feishu-core.mjs';
import { targetFor, validateAgentTargets } from '../scripts/agent-targets.mjs';
import { createMessageRouter } from '../scripts/message-routes.mjs';
import { reserveRecord, claimThreadRequest } from '../scripts/state.mjs';

const source='11111111-1111-4111-8111-111111111111',target='22222222-2222-4222-8222-222222222222';
async function setup(t) {
  const stateDir=await mkdtemp(path.join(os.tmpdir(),'feishu-t3-'));
  t.after(()=>rm(stateDir,{recursive:true,force:true}));
  return {stateDir,threadId:source,agentTarget:{kind:'t3',threadId:target},t3Command:['fictional-t3'],message:'payload',requestId:'r1'};
}
const readable={code:0,data:{thread:{threadId:target,archived:false},messages:[]}};

test('submission is durable, bounded, non-waiting and deduplicated per request',async t=>{
  const input=await setup(t),calls=[];
  const run=async(cmd,args,message,options)=>{
    calls.push(args[1]);
    if(args[1]==='show') return readable;
    const stored=await requestT3Status(input);
    assert.equal(stored.submitted,true);assert.equal(stored.status,'submitted');
    assert.equal(message,stored.wireMessage);
    assert.ok(!args.includes('--wait'));assert.ok(options.timeoutMs>0 && options.timeoutMs<=15000);
    return {code:0,data:{threadId:target,runId:'run-1',delivery:'queued'}};
  };
  const first=await sendT3(input,{run});assert.equal(first.status,'queued');assert.equal(first.turnId,'run-1');
  const duplicate=await sendT3(input,{run});assert.equal(duplicate.deduplicated,true);
  assert.deepEqual(calls,['show','send']);
  await assert.rejects(sendT3({...input,message:'different'},{run}),/different input/);
});

test('an unknown prior and stale target gate cannot stop a fresh request',async t=>{
  const input=await setup(t);let sends=0;
  const run=async(cmd,args)=>{
    if(args[1]==='show') return readable;
    sends++;
    if(sends===1) throw new Error('lost receipt');
    return {code:0,data:{threadId:target,runId:'run-2',delivery:'queued'}};
  };
  const first=await sendT3(input,{run});assert.equal(first.status,'unconfirmed');
  await claimThreadRequest(input.stateDir,{...first,threadId:'t3-'+target});
  await mkdir(path.join(input.stateDir,'locks','t3-'+target),{recursive:true});
  const second=await sendT3({...input,requestId:'r2',message:'next'},{run});
  assert.equal(second.status,'queued');assert.equal(second.turnId,'run-2');assert.equal(sends,2);
  const stored=await requestT3Status(input);assert.equal(stored.status,'unconfirmed');
});

test('wrong receipt remains unknown; archived target is not submitted',async t=>{
  const input=await setup(t);let sends=0;
  const wrong=await sendT3(input,{run:async(cmd,args)=>{
    if(args[1]==='show') return readable;
    sends++;return {code:0,data:{threadId:source,runId:'wrong',status:'completed',reply:'wrong'}};
  }});
  assert.equal(wrong.status,'unconfirmed');assert.equal(wrong.turnId,null);assert.equal(sends,1);
  const blocked=await sendT3({...input,requestId:'archived'},{run:async()=>({code:0,data:{thread:{threadId:target,archived:true}}})});
  assert.equal(blocked.submitted,false);assert.equal(blocked.error.code,'TARGET_ARCHIVED');
});

const baseRecord=()=>({agent:'t3',threadId:target,wireMessage:'unique-marker',turnId:null,status:'unconfirmed',baselineLatestRunId:'old'});
const projection=(runId='run-1',status='completed',text='final')=>({thread:{id:target},
  runs:[{id:runId,threadId:target,status,completedAt:status==='completed'?'2026-11-18T10:00:00Z':null}],
  messages:[{threadId:target,runId,role:'user',text:'unique-marker'},
    {threadId:target,runId,role:'assistant',text,streaming:false,createdAt:'2026-11-18T10:00:00Z'}]});

test('baseline/latest changes and running assistant text are not terminal evidence',()=>{
  for(const turnId of [null,'queued-run']) {
    const record={...baseRecord(),turnId};
    applyT3Snapshot(record,{thread:{threadId:target,latestRunId:'old',activeRunId:'old',status:'running'},messages:[]});
    assert.equal(record.status,'unconfirmed');
  }
  const record=baseRecord();applyT3Projection(record,projection('run-1','running','progress'));
  assert.equal(record.status,'running');assert.equal(record.answer,undefined);
  const waiting=applyT3Projection(baseRecord(),projection('run-1','waiting','prompt'));
  assert.equal(waiting.status,'waiting');assert.equal(waiting.error.code,'HOST_INTERACTION_REQUIRED');
});

test('completed unphased runs deliver their last assistant message; phased progress needs a final answer',()=>{
  const data=projection();
  data.messages.push({threadId:target,runId:'run-1',role:'assistant',text:'最终结论',streaming:false,createdAt:'2026-11-18T10:00:01Z'});
  assert.equal(selectT3FinalAnswer(data.messages,'run-1'),'最终结论');
  const record=baseRecord();
  assert.equal(applyT3Projection(record,data).status,'unconfirmed');
  assert.equal(applyT3Projection(record,data).status,'completed');
  assert.equal(record.answer,'最终结论');

  const ordered=[{runId:'run-1',role:'assistant',text:'later',sequence:2,createdAt:'2026-11-18T09:00:00Z'},
    {runId:'run-1',role:'assistant',text:'earlier',sequence:1,createdAt:'2026-11-18T11:00:00Z'}];
  assert.equal(selectT3FinalAnswer(ordered,'run-1'),'later');

  const phased=data.messages.map(message=>message.role==='assistant'?{...message,phase:'commentary'}:message);
  assert.equal(selectT3FinalAnswer(phased,'run-1'),null);
  assert.equal(applyT3Projection(baseRecord(),{...data,messages:phased}).status,'unconfirmed');
  const explicit={...phased[1],phase:'final_answer'};
  assert.equal(selectT3FinalAnswer([phased[0],explicit,phased[2]],'run-1'),explicit.text);
});

test('completed projections require a stable answer across observations',()=>{
  const first=projection();
  first.messages=first.messages.slice(0,2);
  const record=baseRecord();
  assert.equal(applyT3Projection(record,first).status,'unconfirmed');
  const complete=projection('run-1','completed','最终答复');
  assert.equal(applyT3Projection(record,complete).status,'unconfirmed');
  assert.equal(record.answer,undefined);
  assert.equal(applyT3Projection(record,complete).status,'completed');
  assert.equal(record.answer,'最终答复');
});

test('a later unphased answer wins over an earlier mislabeled final message',()=>{
  const messages=[
    {runId:'run-1',role:'assistant',text:'过程说明',phase:'final_answer',sequence:1},
    {runId:'run-1',role:'assistant',text:'完整答复',sequence:2},
  ];
  assert.equal(selectT3FinalAnswer(messages,'run-1'),'完整答复');
});

test('snapshot fallback delivers only for the completed original run',()=>{
  const record={...baseRecord(),turnId:null};
  const data={thread:{threadId:target,latestRunId:'run-1',activeRunId:null,status:'completed'},messages:[
    {role:'user',text:'unique-marker',runId:'run-1'},
    {role:'assistant',text:'正在检查实现。',runId:'run-1'},
    {role:'assistant',text:'最终结论',runId:'run-1'},
  ]};
  applyT3Snapshot(record,data);
  assert.equal(record.status,'unconfirmed');
  applyT3Snapshot(record,data);
  assert.equal(record.status,'completed');
  assert.equal(record.answer,'最终结论');
  const running={...baseRecord(),turnId:null};
  applyT3Snapshot(running,{...data,thread:{...data.thread,activeRunId:'run-1',status:'running'}});
  assert.equal(running.status,'unconfirmed');
  assert.equal(running.answer,undefined);
});

test('original run result is recovered after later runs without accepting conflicting identity',()=>{
  const data=projection();data.thread.latestRunId='later';
  const record=baseRecord();
  applyT3Projection(record,data);
  applyT3Projection(record,data);
  assert.equal(record.status,'completed');assert.equal(record.answer,'final');assert.equal(record.turnId,'run-1');
  const conflict=applyT3Projection({...baseRecord(),turnId:'original'},projection('copy'));
  assert.equal(conflict.status,'unconfirmed');assert.equal(conflict.turnId,'original');assert.equal(conflict.answer,undefined);
  const streaming=projection();streaming.messages[1].streaming=true;
  assert.equal(applyT3Projection(baseRecord(),streaming).status,'unconfirmed');
});

test('status refresh repairs inferred NO_FINAL_REPLY without resending; true failures stay terminal',async t=>{
  const input=await setup(t),record={...baseRecord(),requestId:input.requestId,submitted:true,status:'failed',error:{code:'NO_FINAL_REPLY'}};
  await reserveRecord(input.stateDir,record);
  let reads=0;
  const refreshed=await requestT3Status({...input,refresh:true},{run:async()=>{throw new Error('must not invoke CLI');},projectionReader:async()=>{reads++;return projection();}});
  assert.equal(refreshed.status,'unconfirmed');
  const recovered=await requestT3Status({...input,refresh:true},{run:async()=>{throw new Error('must not invoke CLI');},projectionReader:async()=>{reads++;return projection();}});
  assert.equal(recovered.status,'completed');
  assert.equal(recovered.answer,'final');assert.equal(reads,2);
  const other=await setup(t);other.requestId='true-failure';
  await reserveRecord(other.stateDir,{...record,requestId:other.requestId,error:{code:'TURN_FAILED'}});
  const failed=await requestT3Status({...other,refresh:true},{projectionReader:async()=>{throw new Error('must not query');}});
  assert.equal(failed.error.code,'TURN_FAILED');
});

test('status refresh falls back to CLI snapshot when projection observation fails',async t=>{
  const input=await setup(t),record={...baseRecord(),requestId:input.requestId,submitted:true,
    t3Command:input.t3Command,t3BaseDir:'/fixture',route:'t3',createdAt:'2026-11-18T09:00:00Z'};
  await reserveRecord(input.stateDir,record);
  const calls=[];
  const run=async(_command,args)=>{
    calls.push(args);
    assert.equal(args[1],'show');
    return {code:0,data:{thread:{threadId:target,latestRunId:'run-1',activeRunId:null,status:'completed'},messages:[
      {role:'user',text:'unique-marker',runId:'run-1'},
      {role:'assistant',text:'完整答复',runId:'run-1'},
    ]}};
  };
  const projectionReader=async()=>{throw new Error('projection unavailable');};
  const first=await requestT3Status({...input,refresh:true},{run,projectionReader});
  assert.equal(first.status,'unconfirmed');
  assert.equal(first.answer,undefined);
  const second=await requestT3Status({...input,refresh:true},{run,projectionReader});
  assert.equal(second.status,'completed');
  assert.equal(second.answer,'完整答复');
  assert.equal(calls.length,2);
});

test('mappings are group-scoped and frozen when routing is admitted',async t=>{
  const input=await setup(t),binding={threadId:source,threadTargets:{[source]:{kind:'t3',threadId:target}}};
  validateAgentTargets({bindings:[binding],t3Command:['fictional-t3']});
  assert.equal(targetFor({threadId:source},source),undefined);
  const router=createMessageRouter({stateDir:input.stateDir,appId:'cli_fictional'});let route;
  await router.admit({binding},async selected=>{route=selected;});
  binding.threadTargets[source].threadId=source;
  assert.equal(route.agentTarget.threadId,target);assert.equal(route.threadId,source);
  assert.throws(()=>validateAgentTargets({bindings:[{threadTargets:{[source]:{kind:'unknown',threadId:target}}}],t3Command:['fictional-t3']}));
});


test('receiver persists and forwards the admitted T3 target, leaving source routing intact',async t=>{
  const input=await setup(t),binding={chatId:'oc_test',threadId:source,users:['ou_user'],threadTargets:{[source]:{kind:'t3',threadId:target}}};
  const router=createMessageRouter({stateDir:input.stateDir,appId:'cli_test'});
  const calls=[];
  const receiver=createReceiver({appId:'cli_test',botId:'ou_bot',stateDir:input.stateDir,
    config:{version:1,bindings:[binding],t3Command:['fictional-t3']},admitRoute:router.admit,
    send:async args=>{calls.push(args);return {status:'completed',answer:'response'};},reply:async()=>({message_id:'om_reply'})});
  await receiver.handle({sender:{sender_id:{open_id:'ou_user'},sender_type:'user'},message:{message_id:'om_in',chat_id:'oc_test',chat_type:'group',message_type:'text',content:JSON.stringify({text:'@bot request'}),mentions:[{key:'@bot',id:{open_id:'ou_bot'}}]}});
  await receiver.stop();
  assert.equal(calls.length,1);assert.deepEqual(calls[0].agentTarget,{kind:'t3',threadId:target});assert.equal(calls[0].threadId,source);
  const record=JSON.parse(await readFile(path.join(input.stateDir,'feishu',digest('cli_test'),'messages',`fs-${digest('cli_test:om_in')}.json`),'utf8'));
  assert.deepEqual(record.agentTarget,{kind:'t3',threadId:target});
});

test('hung read-only CLI is bounded without submitting or accepting a result',async()=>{
  const before=performance.now();
  const result=await inspectT3Target({threadId:target,timeoutMs:50,
    t3Command:[process.execPath,'-e','setInterval(()=>{},1000)','--']});
  assert.equal(result.state,'unknown');assert.ok(performance.now()-before<2000);
});

test('placeholder Feishu reply is followed up once after harvest',async t=>{
  const input=await setup(t);
  const directory=path.join(input.stateDir,'messages');
  await mkdir(directory,{recursive:true});
  const requestId='fs-old';
  await writeJournal(path.join(directory,requestId+'.json'),{
    requestId, messageId:'om_old', codexStatus:'unconfirmed', replyMessageId:'om_placeholder', replyAttempted:true,
  });
  const replies=[];
  const sent=await deliverHarvestedFollowUp({
    directory, requestId, answer:'real answer',
    reply:async(id,text)=>{replies.push({id,text});return {message_id:'om_follow'};},
    prepareReply:answer=>({msgType:'text',content:{text:answer},mode:'text'}),
  });
  assert.equal(sent.message_id,'om_follow');
  assert.deepEqual(replies,[{id:'om_old',text:'real answer'}]);
  const again=await deliverHarvestedFollowUp({
    directory, requestId, answer:'real answer',
    reply:async()=>{throw new Error('should not retry');},
    prepareReply:answer=>({msgType:'text',content:{text:answer},mode:'text'}),
  });
  assert.equal(again,null);
});

test('receiver delivers a harvested prior follow-up before the current reply',async t=>{
  const input=await setup(t),binding={chatId:'oc_test',threadId:source,users:['ou_user'],threadTargets:{[source]:{kind:'t3',threadId:target}}};
  const directory=path.join(input.stateDir,'feishu',digest('cli_follow'),'messages');
  await mkdir(directory,{recursive:true});
  const priorId='fs-old';
  await writeJournal(path.join(directory,priorId + '.json'),{
    requestId:priorId, messageId:'om_old', codexStatus:'unconfirmed', replyMessageId:'om_placeholder', replyAttempted:true,
  });
  const router=createMessageRouter({stateDir:input.stateDir,appId:'cli_follow'});
  const replies=[];
  const receiver=createReceiver({appId:'cli_follow',botId:'ou_bot',stateDir:input.stateDir,
    config:{version:1,bindings:[binding],t3Command:['fictional-t3']},admitRoute:router.admit,
    send:async()=>({status:'completed',answer:'new answer',releasedPriors:[{requestId:priorId,status:'completed',answer:'old answer'}]}),
    reply:async(id,text)=>{replies.push({id,text});return {message_id:'om_' + String(replies.length)};}});
  await receiver.handle({sender:{sender_id:{open_id:'ou_user'},sender_type:'user'},message:{message_id:'om_in',chat_id:'oc_test',chat_type:'group',message_type:'text',content:JSON.stringify({text:'@bot request'}),mentions:[{key:'@bot',id:{open_id:'ou_bot'}}]}});
  await receiver.stop();
  assert.deepEqual(replies,[{id:'om_old',text:'old answer'},{id:'om_in',text:'new answer'}]);
  const prior=JSON.parse(await readFile(path.join(directory,priorId + '.json'),'utf8'));
  assert.equal(prior.codexStatus,'completed');assert.equal(prior.answerFollowUpAttempted,true);
});

test('applySendReceipt keeps non-terminal submitted/queued even when receipt carries terminal status',async t=>{
  const input=await setup(t);
  const res=await sendT3(input,{run:async(_cmd,args)=>{
    if(args[1]==='show') return readable;
    return {code:0,data:{threadId:target,runId:'run-1',status:'completed',reply:'early',delivery:'started'}};
  }});
  assert.equal(res.turnId,'run-1');
  assert.equal(res.status,'submitted');
  assert.equal(res.answer,null);

  const failedReceipt=await sendT3({...input,requestId:'r-fail-receipt',message:'m2'},{run:async(_cmd,args)=>{
    if(args[1]==='show') return readable;
    return {code:0,data:{threadId:target,runId:'run-2',status:'failed',delivery:'queued'}};
  }});
  assert.equal(failedReceipt.turnId,'run-2');
  assert.equal(failedReceipt.status,'queued');
  assert.equal(failedReceipt.error,null);
});

test('same-turn consumed subagent and active task_cancel settle cleanly while holding sibling waits',()=>{
  // 1. Same-turn consumed subagent (observedByRunId === runId)
  const sameRunProj={
    thread:{id:target},
    runs:[{id:'run-1',threadId:target,ordinal:1,status:'completed',startedAt:'2026-11-18T10:00:00Z',completedAt:'2026-11-18T10:01:00Z'}],
    messages:[
      {threadId:target,runId:'run-1',role:'user',text:'unique-marker',sequence:0},
      {threadId:target,runId:'run-1',role:'assistant',text:'同轮完成答复',streaming:false,sequence:1},
    ],
    subagents:[{id:'sub-sync',runId:'run-1',origin:'app_owned',status:'completed',completedAt:'2026-11-18T10:00:30Z',
      completionDelivery:{state:'acknowledged',observedByRunId:'run-1'}}],
  };
  const r1=baseRecord();
  assert.equal(applyT3Projection(r1,sameRunProj).status,'unconfirmed');
  assert.equal(applyT3Projection(r1,sameRunProj).status,'completed');
  assert.equal(r1.answer,'同轮完成答复');
  assert.equal(r1.resolvedRunId,'run-1');

  // 2. Active task_cancel with a sibling still running -> keeps holding until sibling finishes
  const cancelWithSibling={
    thread:{id:target},
    runs:[{id:'run-1',threadId:target,ordinal:1,status:'completed',startedAt:'2026-11-18T10:00:00Z',completedAt:'2026-11-18T10:01:00Z'}],
    messages:[
      {threadId:target,runId:'run-1',role:'user',text:'unique-marker',sequence:0},
      {threadId:target,runId:'run-1',role:'assistant',text:'已派发后台任务',streaming:false,sequence:1},
    ],
    subagents:[
      {id:'sub-cancel',runId:'run-1',origin:'app_owned',status:'cancelled',completedAt:'2026-11-18T10:00:20Z',completionDelivery:{state:'disposed'}},
      {id:'sub-alive',runId:'run-1',origin:'app_owned',status:'running',completionDelivery:{state:'pending'}},
    ],
    cancelledTaskCalls:[{runId:'run-1',taskId:'sub-cancel'}],
  };
  const r2=baseRecord();
  applyT3Projection(r2,cancelWithSibling);
  assert.equal(r2.status,'running');
  assert.equal(r2.observationState,'awaiting_delegated');
  assert.ok(r2.delegationPendingRunIds.includes('run-1'));
  assert.equal(r2.trackedSubagents.find(s=>s.id==='sub-cancel').settled,true);

  // Sibling finishes and wakes run-2
  const siblingDone={
    ...cancelWithSibling,
    runs:[
      ...cancelWithSibling.runs,
      {id:'run-2',threadId:target,ordinal:2,status:'completed',startedAt:'2026-11-18T10:02:00Z',completedAt:'2026-11-18T10:03:00Z'},
    ],
    messages:[
      ...cancelWithSibling.messages,
      {threadId:target,runId:'run-2',role:'assistant',text:'兄弟完成后最终答复',streaming:false,sequence:2},
    ],
    subagents:[
      cancelWithSibling.subagents[0],
      {id:'sub-alive',runId:'run-1',origin:'app_owned',status:'completed',completedAt:'2026-11-18T10:01:50Z',
        completionDelivery:{state:'acknowledged',observedByRunId:'run-2'}},
    ],
    notifications:[{runId:'run-2',kind:'delegated_task',taskIds:['sub-alive']}],
  };
  assert.equal(applyT3Projection(r2,siblingDone).status,'unconfirmed');
  assert.equal(applyT3Projection(r2,siblingDone).status,'completed');
  assert.equal(r2.resolvedRunId,'run-2');
  assert.equal(r2.answer,'兄弟完成后最终答复');
});

test('a known wake without state evidence cannot settle on the parent reply or fail the chain',()=>{
  for (const pending of [false,true]) {
    const record={...baseRecord(),turnId:'run-1',trackedRunIds:['run-1','run-wake'],
      ...(pending ? {delegationPendingRunIds:['run-1']} : {})};
    const data={...projection(),subagents:[{id:'sub-1',runId:'run-1',origin:'app_owned',status:'completed',
      completedAt:'2026-11-18T10:01:00Z',completionDelivery:{state:'acknowledged',observedByRunId:'run-wake'}}]};
    for(let i=0;i<2;i++) {
      applyT3Projection(record,data);
      assert.equal(record.status,'unconfirmed');
      assert.equal(record.observationState,'awaiting_delegated');
      assert.equal(record.answer,undefined);
      assert.ok(record.trackedRunIds.includes('run-wake'));
    }
    data.runs.push({id:'run-wake',threadId:target,status:'completed',ordinal:2,completedAt:'2026-11-18T10:02:00Z'});
    data.messages.push({threadId:target,runId:'run-wake',role:'assistant',text:'wake final',streaming:false});
    applyT3Projection(record,data);applyT3Projection(record,data);
    assert.equal(record.status,'completed');assert.equal(record.answer,'wake final');
  }
});

test('multi-hop async subagent chain tracks across runs and resets stability counter across runIds',()=>{
  const r=baseRecord();
  // Step 1: parent run still running without delegatedCompletion, sub-1 running
  applyT3Projection(r,{
    thread:{id:target},
    runs:[{id:'run-1',threadId:target,ordinal:1,status:'running',startedAt:'2026-11-18T10:00:00Z',completedAt:null}],
    messages:[{threadId:target,runId:'run-1',role:'user',text:'unique-marker',sequence:0}],
    subagents:[{id:'sub-1',runId:'run-1',origin:'app_owned',status:'running'}],
  });
  assert.equal(r.status,'running');
  assert.equal(r.delegationPendingRunIds,undefined);

  // Step 2: parent run completes while sub-1 still running -> holds & marks run-1 pending
  applyT3Projection(r,{
    thread:{id:target},
    runs:[{id:'run-1',threadId:target,ordinal:1,status:'completed',startedAt:'2026-11-18T10:00:00Z',completedAt:'2026-11-18T10:01:00Z'}],
    messages:[
      {threadId:target,runId:'run-1',role:'user',text:'unique-marker',sequence:0},
      {threadId:target,runId:'run-1',role:'assistant',text:'正在后台调研',streaming:false,sequence:1},
    ],
    subagents:[{id:'sub-1',runId:'run-1',origin:'app_owned',status:'running'}],
  });
  assert.equal(r.status,'running');
  assert.equal(r.observationState,'awaiting_delegated');
  assert.deepEqual(r.delegationPendingRunIds,['run-1']);

  // Step 3: sub-1 wakes run-2 which spawns sub-2 and completes while sub-2 holds
  applyT3Projection(r,{
    thread:{id:target},
    runs:[
      {id:'run-1',threadId:target,ordinal:1,status:'completed',startedAt:'2026-11-18T10:00:00Z',completedAt:'2026-11-18T10:01:00Z'},
      {id:'run-2',threadId:target,ordinal:2,status:'completed',startedAt:'2026-11-18T10:02:00Z',completedAt:'2026-11-18T10:03:00Z'},
    ],
    messages:[
      {threadId:target,runId:'run-1',role:'user',text:'unique-marker',sequence:0},
      {threadId:target,runId:'run-2',role:'assistant',text:'继续二跳检查',streaming:false,sequence:2},
    ],
    subagents:[
      {id:'sub-1',runId:'run-1',origin:'app_owned',status:'completed',completedAt:'2026-11-18T10:01:50Z',completionDelivery:{state:'acknowledged',observedByRunId:'run-2'}},
      {id:'sub-2',runId:'run-2',origin:'app_owned',status:'completed',completedAt:'2026-11-18T10:03:20Z',completionDelivery:{state:'pending'}},
    ],
    notifications:[{runId:'run-2',kind:'delegated_task',taskIds:['sub-1']}],
  });
  assert.equal(r.status,'running');
  assert.equal(r.observationState,'awaiting_delegated');
  assert.ok(r.delegationPendingRunIds.includes('run-2'));

  // Step 4: sub-2 wakes run-3 -> completes after two observations for run-3
  const finalProj={
    thread:{id:target},
    runs:[
      {id:'run-1',threadId:target,ordinal:1,status:'completed',startedAt:'2026-11-18T10:00:00Z',completedAt:'2026-11-18T10:01:00Z'},
      {id:'run-2',threadId:target,ordinal:2,status:'completed',startedAt:'2026-11-18T10:02:00Z',completedAt:'2026-11-18T10:03:00Z'},
      {id:'run-3',threadId:target,ordinal:3,status:'completed',startedAt:'2026-11-18T10:04:00Z',completedAt:'2026-11-18T10:05:00Z'},
    ],
    messages:[
      {threadId:target,runId:'run-1',role:'user',text:'unique-marker',sequence:0},
      {threadId:target,runId:'run-3',role:'assistant',text:'多跳最终结论',streaming:false,sequence:3},
    ],
    subagents:[
      {id:'sub-1',runId:'run-1',origin:'app_owned',status:'completed',completionDelivery:{state:'acknowledged',observedByRunId:'run-2'}},
      {id:'sub-2',runId:'run-2',origin:'app_owned',status:'completed',completionDelivery:{state:'acknowledged',observedByRunId:'run-3'}},
    ],
    wakeMessages:[{runId:'run-3',parentRunId:'run-2',generation:2,taskIds:['sub-2']}],
  };
  // Pre-seed observedFinalAnswer with same text from a different runId -> must reset count to 1
  r.observedFinalRunId='run-2';
  r.observedFinalAnswer='多跳最终结论';
  r.observedFinalAnswerCount=1;
  assert.equal(applyT3Projection(r,finalProj).status,'unconfirmed');
  assert.equal(r.observedFinalRunId,'run-3');
  assert.equal(applyT3Projection(r,finalProj).status,'completed');
  assert.equal(r.resolvedRunId,'run-3');
  assert.equal(r.answer,'多跳最终结论');
});

test('concurrent interleaved requests on the same thread stay isolated across delegated wakes',()=>{
  const sharedProjection={
    thread:{id:target},
    runs:[
      {id:'run-a1',threadId:target,ordinal:1,status:'completed',startedAt:'2026-11-18T10:00:00Z',completedAt:'2026-11-18T10:01:00Z'},
      {id:'run-b1',threadId:target,ordinal:2,status:'completed',startedAt:'2026-11-18T10:01:10Z',completedAt:'2026-11-18T10:02:00Z'},
      {id:'run-a2',threadId:target,ordinal:3,status:'completed',startedAt:'2026-11-18T10:03:00Z',completedAt:'2026-11-18T10:04:00Z'},
      {id:'run-b2',threadId:target,ordinal:4,status:'completed',startedAt:'2026-11-18T10:05:00Z',completedAt:'2026-11-18T10:06:00Z'},
    ],
    messages:[
      {threadId:target,runId:'run-a1',role:'user',text:'marker-a',sequence:0},
      {threadId:target,runId:'run-a1',role:'assistant',text:'A 过渡语',streaming:false,sequence:1},
      {threadId:target,runId:'run-b1',role:'user',text:'marker-b',sequence:2},
      {threadId:target,runId:'run-b1',role:'assistant',text:'B 过渡语',streaming:false,sequence:3},
      {threadId:target,runId:'run-a2',role:'assistant',text:'A 最终答复',streaming:false,sequence:4},
      {threadId:target,runId:'run-b2',role:'assistant',text:'B 最终答复',streaming:false,sequence:5},
    ],
    subagents:[
      {id:'sub-a',runId:'run-a1',origin:'app_owned',status:'completed',completionDelivery:{state:'acknowledged',observedByRunId:'run-a2'}},
      {id:'sub-b',runId:'run-b1',origin:'app_owned',status:'completed',completionDelivery:{state:'acknowledged',observedByRunId:'run-b2'}},
    ],
    notifications:[
      {runId:'run-a2',kind:'delegated_task',taskIds:['sub-a']},
      {runId:'run-b2',kind:'delegated_task',taskIds:['sub-b']},
    ],
  };
  const reqA={...baseRecord(),wireMessage:'marker-a',turnId:'run-a1'};
  const reqB={...baseRecord(),wireMessage:'marker-b',turnId:'run-b1'};
  applyT3Projection(reqA,sharedProjection);
  applyT3Projection(reqA,sharedProjection);
  applyT3Projection(reqB,sharedProjection);
  applyT3Projection(reqB,sharedProjection);
  assert.equal(reqA.status,'completed');assert.equal(reqA.answer,'A 最终答复');assert.deepEqual(reqA.trackedRunIds,['run-a1','run-a2']);
  assert.equal(reqB.status,'completed');assert.equal(reqB.answer,'B 最终答复');assert.deepEqual(reqB.trackedRunIds,['run-b1','run-b2']);
});

test('aborted delegated work without wake (stopped, archived, or dropped) fails cleanly without delivering transitional reply',()=>{
  const stoppedRec={...baseRecord(),turnId:'run-1',delegationPendingRunIds:['run-1'],trackedSubagents:[{id:'sub-1',runId:'run-1',settled:false}]};
  applyT3Projection(stoppedRec,{
    thread:{id:target},
    runs:[{id:'run-1',threadId:target,ordinal:1,status:'completed',startedAt:'2026-11-18T10:00:00Z',completedAt:'2026-11-18T10:01:00Z',delegatedCompletion:{disposition:'stopped'}}],
    messages:[{threadId:target,runId:'run-1',role:'assistant',text:'过渡语',streaming:false,sequence:1}],
    subagents:[{id:'sub-1',runId:'run-1',origin:'app_owned',status:'cancelled',result:{error:'child cancelled by stop'},completionDelivery:{state:'disposed'}}],
  });
  assert.equal(stoppedRec.status,'interrupted');
  assert.equal(stoppedRec.error.code,'DELEGATED_WORK_STOPPED');
  assert.equal(stoppedRec.failureReason.category,'delegated_stopped');
  assert.equal(stoppedRec.failureReason.detail,'child cancelled by stop');
  assert.equal(stoppedRec.answer,undefined);

  const archivedRec={...baseRecord(),turnId:'run-1',trackedSubagents:[{id:'sub-1',runId:'run-1',settled:false}]};
  applyT3Projection(archivedRec,{
    thread:{id:target,archivedAt:'2026-11-18T10:05:00Z'},
    runs:[{id:'run-1',threadId:target,ordinal:1,status:'completed',startedAt:'2026-11-18T10:00:00Z',completedAt:'2026-11-18T10:01:00Z'}],
    messages:[{threadId:target,runId:'run-1',role:'assistant',text:'过渡语',streaming:false,sequence:1}],
    subagents:[{id:'sub-1',runId:'run-1',origin:'app_owned',status:'running'}],
  });
  assert.equal(archivedRec.status,'failed');
  assert.equal(archivedRec.error.code,'DELEGATED_WORK_DISPOSED');
  assert.equal(archivedRec.failureReason.category,'delegated_disposed');

  // Dropped unknown subagent that was not previously settled -> delegated_disposed
  const droppedRec={...baseRecord(),turnId:'run-1',delegationPendingRunIds:['run-1'],trackedSubagents:[{id:'sub-gone',runId:'run-1',settled:false}]};
  applyT3Projection(droppedRec,{
    thread:{id:target},
    runs:[{id:'run-1',threadId:target,ordinal:1,status:'completed',startedAt:'2026-11-18T10:00:00Z',completedAt:'2026-11-18T10:01:00Z'}],
    messages:[{threadId:target,runId:'run-1',role:'assistant',text:'过渡语',streaming:false,sequence:1}],
    subagents:[],
  });
  assert.equal(droppedRec.status,'failed');
  assert.equal(droppedRec.error.code,'DELEGATED_WORK_DISPOSED');
  assert.equal(droppedRec.answer,undefined);
});

test('extracts structured T3 failure reasons and sanitizes credentials, IDs, stacks and length',()=>{
  assert.equal(extractSubagentResultText('plain error'),'plain error');
  assert.equal(extractSubagentResultText({message:'nested msg'}),'nested msg');
  assert.equal(extractSubagentResultText({nested:{}}),null);

  const sanitized=sanitizeFailureDetail(
    'Error: upstream fail fs-0123456789abcdef0123456789abcdef om_msg123 Bearer tok_abc sk-1234567890abcdef api_key=secret_val\n    at run (/app/index.js:10:2)'
  );
  assert.ok(!sanitized.includes('fs-0123456789'));
  assert.ok(!sanitized.includes('om_msg123'));
  assert.ok(!sanitized.includes('tok_abc'));
  assert.ok(!sanitized.includes('sk-1234567890'));
  assert.ok(!sanitized.includes('secret_val'));
  assert.ok(!sanitized.includes('/app/index.js'));
  assert.ok(sanitized.includes('[redacted]'));

  const longText='x'.repeat(240);
  const truncated=sanitizeFailureDetail(longText,160);
  assert.equal(truncated.length,160);
  assert.ok(truncated.endsWith('…'));

  const usageLimitRec=baseRecord();
  applyT3Projection(usageLimitRec,{
    thread:{id:target},
    runs:[{id:'run-1',threadId:target,status:'failed',completedAt:'2026-11-18T10:00:00Z'}],
    messages:[{threadId:target,runId:'run-1',role:'user',text:'unique-marker'}],
    errors:[{runId:'run-1',status:'failed',failureClass:'usage_limit',message:'quota exceeded',resetAt:'2026-11-18T12:30:00Z',sequence:1}],
  });
  assert.equal(usageLimitRec.status,'failed');
  assert.deepEqual(usageLimitRec.failureReason,{category:'usage_limit',detail:'quota exceeded',resetAt:'2026-11-18T12:30:00Z'});

  const interruptedRec=baseRecord();
  applyT3Projection(interruptedRec,{
    thread:{id:target},
    runs:[{id:'run-1',threadId:target,status:'interrupted',completedAt:'2026-11-18T10:00:00Z'}],
    messages:[{threadId:target,runId:'run-1',role:'user',text:'unique-marker'}],
    interrupts:[{runId:'run-1',status:'interrupted',message:'user clicked stop',sequence:2}],
  });
  assert.equal(interruptedRec.status,'interrupted');
  assert.deepEqual(interruptedRec.failureReason,{category:'interrupted',detail:'user clicked stop',resetAt:null});
});

test('CLI snapshot fallback refuses terminal settlement under delegation context and preserves active status',()=>{
  const completedSnap={
    thread:{threadId:target,latestRunId:'run-1',activeRunId:null,status:'completed'},
    messages:[
      {role:'user',text:'unique-marker',runId:'run-1'},
      {role:'assistant',text:'过渡语',runId:'run-1'},
    ],
  };
  for(const extra of [
    {delegationPendingRunIds:['run-1']},
    {trackedRunIds:['run-1','run-2']},
    {trackedSubagents:[{id:'sub-1',runId:'run-1',settled:false}]},
  ]) {
    const rec={...baseRecord(),turnId:'run-1',status:'running',...extra};
    applyT3Snapshot(rec,completedSnap);
    applyT3Snapshot(rec,completedSnap);
    assert.equal(rec.status,'running');
    assert.equal(rec.answer,undefined);
  }
  const withBgTasks={...baseRecord(),turnId:'run-1',status:'running'};
  applyT3Snapshot(withBgTasks,{...completedSnap,pendingBackgroundTasks:[{id:'sub-1'}]});
  assert.equal(withBgTasks.status,'running');
  assert.equal(withBgTasks.answer,undefined);

  // Single-turn CLI failure records base failureReason
  const cliFail={...baseRecord(),turnId:'run-1',status:'running'};
  applyT3Snapshot(cliFail,{
    thread:{threadId:target,latestRunId:'run-1',activeRunId:null,status:'cancelled'},
    messages:[{role:'user',text:'unique-marker',runId:'run-1'}],
  });
  assert.equal(cliFail.status,'interrupted');
  assert.deepEqual(cliFail.failureReason,{category:'cancelled',detail:null,resetAt:null});
});
