import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, readFile, mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createReceiver, digest, resultText, writeJournal} from '../scripts/feishu-core.mjs';
import {reserveRecord} from '../scripts/state.mjs';
import {createDeliveryJobs} from '../scripts/delivery-jobs.mjs';
import {createMessageRouter, withRoutes} from '../scripts/message-routes.mjs';

const appId='cli_test', source='11111111-1111-4111-8111-111111111111', target='22222222-2222-4222-8222-222222222222';
async function fixture(t, overrides={}) {
  const stateDir=await mkdtemp(path.join(os.tmpdir(),'feishu-deliveries-'));
  t.after(()=>rm(stateDir,{recursive:true,force:true}));
  const directory=path.join(stateDir,'feishu',digest(appId),'messages');
  await mkdir(directory,{recursive:true});
  let clock=100000;
  const calls=[], marks=[], router=createMessageRouter({stateDir,appId});
  const options={directory,stateDir,appId,operationMs:1000,now:()=>clock,
    prepareReply:text=>({msgType:'text',content:{text},mode:'text'}),
    reply:async(id,text,key)=>{calls.push({id,text,key});return {message_id:`om_${calls.length}`};},
    confirmReply:router.rememberReply,feedback:{update:(r,state)=>marks.push(state)},log:()=>{},
    refresh:async()=>({agent:'t3',status:'completed',submitted:true,answer:'final answer'}),...overrides};
  const record={requestId:`fs-${digest('input')}`,messageId:'om_input',chatId:'oc_test',threadId:source,
    agentTarget:{kind:'t3',threadId:target},feedbackVersion:1};
  return {stateDir,directory,calls,marks,options,record,jobs:createDeliveryJobs(options),
    advance:ms=>clock+=ms,read:async()=>JSON.parse(await readFile(path.join(directory,record.requestId+'.json'),'utf8'))};
}

test('placeholder and answer have separate stable identities and both preserve quote routing',async t=>{
  const f=await fixture(t);
  await f.jobs.track(f.record,{binding:{chatId:'oc_test'}},{agent:'t3',status:'queued',submitted:true,delivery:'queued'});
  await f.jobs.drain();
  assert.equal(f.calls.length,1);
  f.jobs.tick();await f.jobs.drain();
  assert.equal(f.calls.length,2);assert.notEqual(f.calls[0].key,f.calls[1].key);
  assert.equal(f.calls[1].text,'final answer');
  const record=await f.read();assert.equal(record.answerMessageId,'om_2');
  const routes=await withRoutes({stateDir:f.stateDir,appId,chatId:'oc_test'},data=>data.messages);
  assert.equal(routes.om_1.sourceThreadId,source);assert.equal(routes.om_2.sourceThreadId,source);
  assert.equal(f.marks.at(-1),'completed');await f.jobs.stop();
});

test('one processing reply survives internal state changes, waiting, and restart',async t=>{
  let latest={status:'running',submitted:true,delivery:'started'};
  const f=await fixture(t,{refresh:async()=>latest});
  await f.jobs.track(f.record,{binding:{chatId:'oc_test'}},{status:'submitted',submitted:true,delivery:'started'});
  await f.jobs.drain();
  const processingMessage=f.calls[0];
  f.advance(2200);f.jobs.tick();await f.jobs.drain();
  assert.equal((await f.read()).codexStatus,'running');
  assert.equal(f.calls.length,1);

  latest={status:'waiting',submitted:true,error:{code:'HOST_INTERACTION_REQUIRED'}};
  f.advance(20000);f.jobs.tick();await f.jobs.drain();f.jobs.tick();await f.jobs.drain();
  assert.equal(f.calls.length,2);
  assert.notEqual(f.calls[1].text,processingMessage.text);
  await f.jobs.stop();

  const restarted=createDeliveryJobs(f.options);
  latest={status:'running',submitted:true,delivery:'started'};
  await restarted.recover();restarted.tick();await restarted.drain();
  assert.equal((await f.read()).codexStatus,'running');
  assert.equal(f.calls.length,2);
  assert.equal((await f.read()).statusDelivery.key,processingMessage.key);
  latest={status:'completed',submitted:true,answer:'final answer'};
  f.advance(20000);restarted.tick();await restarted.drain();restarted.tick();await restarted.drain();
  assert.equal(f.calls.length,3);
  assert.equal((await f.read()).answerDelivery.state,'confirmed');
  await restarted.stop();
});

test('processing reply with a lost receipt keeps its original identity and deadline when the run starts',async t=>{
  const calls=[];
  const f=await fixture(t,{
    refresh:async()=>({status:'running',submitted:true,delivery:'started'}),
    reply:async(_id,_text,key,_rendered,{deadlineMs})=>{
      calls.push({key,deadlineMs});
      if(calls.length===1) throw new Error('lost receipt');
      return {message_id:'om_processing'};
    },
  });
  await f.jobs.track(f.record,{binding:{chatId:'oc_test'}},{status:'queued',submitted:true,delivery:'queued'});
  await f.jobs.drain();
  f.advance(2200);f.jobs.tick();await f.jobs.drain();
  assert.equal((await f.read()).codexStatus,'running');
  assert.equal(calls.length,1);
  f.advance(3000);f.jobs.tick();await f.jobs.drain();
  assert.deepEqual(calls,[calls[0],calls[0]]);
  assert.equal((await f.read()).statusDelivery.state,'confirmed');
  await f.jobs.stop();
});

test('legacy recovery does not replace a lost processing identity with a fresh delivery',async t=>{
  for(const codexStatus of ['running','waiting']) await t.test(codexStatus,async t=>{
    let latest={status:'running',submitted:true,delivery:'started'};
    const f=await fixture(t,{refresh:async()=>latest});
    const file=path.join(f.directory,f.record.requestId+'.json');
    const statusDelivery=codexStatus==='waiting' ? {state:'confirmed',attempts:1,key:`${f.record.requestId}:status:2`} : null;
    await writeJournal(file,{...f.record,deliveryVersion:2,outcomeKey:`${codexStatus}::started`,feedbackRevision:2,
      codexStatus,codexSubmitted:true,awaitingResult:true,replyAttempted:true,statusDelivery});
    await f.jobs.recover();f.jobs.tick();await f.jobs.drain();
    assert.equal((await f.read()).codexStatus,'running');
    assert.equal(f.calls.length,0);
    latest={status:'completed',submitted:true,answer:'final answer'};
    f.advance(20000);f.jobs.tick();await f.jobs.drain();f.jobs.tick();await f.jobs.drain();
    assert.equal(f.calls.length,1);
    assert.equal((await f.read()).answerDelivery.state,'confirmed');
    await f.jobs.stop();
  });
});

test('lost answer receipts retry only the frozen delivery within the Feishu dedupe window',async t=>{
  const remote=new Map();let calls=0;
  const f=await fixture(t,{reply:async(id,text,key,rendered)=>{
    calls++;remote.set(key,{message_id:'om_answer',content:structuredClone(rendered)});
    if(calls===1) throw new Error('lost response');
    return remote.get(key);
  }});
  await f.jobs.track(f.record,{binding:{chatId:'oc_test'}},{agent:'t3',status:'completed',submitted:true,answer:'answer'});
  await f.jobs.drain();const pending=await f.read();assert.equal(pending.answerDelivery.state,'unknown');
  f.advance(10000);f.jobs.tick();await f.jobs.drain();
  assert.equal(calls,2);assert.equal(remote.size,1);assert.equal((await f.read()).answerDelivery.state,'confirmed');
  await f.jobs.stop();
});

test('in-flight T3 unconfirmed does not raise CrossMark',async t=>{
  const f=await fixture(t);
  await f.jobs.track(f.record,{binding:{chatId:'oc_test'}},{agent:'t3',status:'unconfirmed',submitted:true});
  assert.equal(f.marks.at(-1),'accepted');
  assert.ok(!f.marks.includes('attention'));
  await f.jobs.stop();
});

test('an ambiguous write past the dedupe window is retained and marked, never blindly resent',async t=>{
  let calls=0;
  const f=await fixture(t,{reply:async()=>{calls++;throw new Error('lost');}});
  await f.jobs.track(f.record,{binding:{chatId:'oc_test'}},{agent:'t3',status:'completed',submitted:true,answer:'answer'});
  await f.jobs.drain();f.advance(3600000);f.jobs.tick();await f.jobs.drain();
  assert.equal(calls,1);assert.equal((await f.read()).feedbackFailure.code,'DELIVERY_REQUIRES_RECONCILIATION');
  assert.equal(f.marks.at(-1),'attention');await f.jobs.stop();
});

test('restart resumes observation and delivery, without submitting or losing original source identity',async t=>{
  const f=await fixture(t);
  await f.jobs.track(f.record,{binding:{chatId:'oc_test'}},{agent:'t3',status:'unconfirmed',submitted:true});
  await f.jobs.stop();
  const restarted=createDeliveryJobs(f.options);await restarted.recover();restarted.tick();await restarted.drain();
  assert.equal(f.calls.length,2);assert.equal((await f.read()).answerMessageId,'om_2');
  await restarted.stop();
});

test('recovery covers a crash after submission but before the first notification was scheduled',async t=>{
  const f=await fixture(t);
  await writeJournal(path.join(f.directory,f.record.requestId+'.json'),{...f.record,deliveryVersion:2,status:'processing'});
  await reserveRecord(f.stateDir,{...f.record,agent:'t3',status:'completed',submitted:true,answer:'recovered answer'});
  await f.jobs.recover();f.jobs.tick();await f.jobs.drain();
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].text,'recovered answer');
  assert.equal((await f.read()).answerDelivery.state,'confirmed');await f.jobs.stop();
});

test('recovery reports a known pre-submission crash without observing or resubmitting',async t=>{
  const f=await fixture(t,{refresh:()=>assert.fail('non-submitted request must not be observed')});
  await writeJournal(path.join(f.directory,f.record.requestId+'.json'),{...f.record,deliveryVersion:2,status:'processing'});
  await reserveRecord(f.stateDir,{...f.record,agent:'t3',status:'waiting',submitted:false});
  await f.jobs.recover();f.jobs.tick();await f.jobs.drain();
  const record=await f.read();
  assert.equal(record.codexStatus,'blocked');assert.equal(record.codexSubmitted,false);
  assert.equal(record.codexCode,'NOT_SUBMITTED');assert.equal(f.calls.length,1);
  assert.equal(record.statusDelivery.state,'confirmed');await f.jobs.stop();
});

test('rejection feedback cannot contradict a durable admitted request',async t=>{
  const f=await fixture(t),messageId='om_admitted';
  const requestId=`fs-${digest(`${appId}:${messageId}`)}`;
  await writeJournal(path.join(f.directory,requestId+'.json'),{requestId,status:'processing',codexSubmitted:true});
  await f.jobs.reject({binding:{chatId:'oc_test'},messageId},'ADMISSION_QUEUE_FULL');
  await f.jobs.drain();assert.equal(f.calls.length,0);await f.jobs.stop();
});

test('delivery passes the original deduplication deadline across retries',async t=>{
  const deadlines=[];
  const f=await fixture(t,{reply:async(_id,_text,_key,_rendered,options)=>{
    deadlines.push(options.deadlineMs);throw new Error('lost receipt');
  }});
  await f.jobs.track(f.record,{binding:{chatId:'oc_test'}},{status:'completed',submitted:true,answer:'answer'});
  await f.jobs.drain();f.advance(10000);f.jobs.tick();await f.jobs.drain();
  assert.deepEqual(deadlines,[100000+3540000,100000+3540000]);await f.jobs.stop();
});

test('routing failure retries bookkeeping independently and never sends the answer again',async t=>{
  let routes=0;
  const f=await fixture(t,{confirmReply:async()=>{if(++routes===1) throw new Error('disk unavailable');}});
  await f.jobs.track(f.record,{binding:{chatId:'oc_test'}},{agent:'t3',status:'completed',submitted:true,answer:'answer'});
  await f.jobs.drain();assert.equal(f.calls.length,1);assert.ok((await f.read()).routeConfirmationsPending.length);
  f.advance(20000);f.jobs.tick();await f.jobs.drain();
  assert.equal(f.calls.length,1);assert.equal(routes,2);assert.equal((await f.read()).routeConfirmationsPending.length,0);
  await f.jobs.stop();
});

test('a later rejected retry cannot erase an earlier uncertain write or extend its dedupe window',async t=>{
  let calls=0;
  const f=await fixture(t,{reply:async()=>{
    calls++;
    if(calls===1) throw new Error('lost first receipt');
    throw Object.assign(new Error('retry rejected'),{notSent:true});
  }});
  await f.jobs.track(f.record,{binding:{chatId:'oc_test'}},{agent:'t3',status:'completed',submitted:true,answer:'answer'});
  await f.jobs.drain();const first=(await f.read()).answerDelivery.firstAttemptAt;
  f.advance(10000);f.jobs.tick();await f.jobs.drain();
  assert.equal((await f.read()).answerDelivery.state,'unknown');
  assert.equal((await f.read()).answerDelivery.firstAttemptAt,first);
  f.advance(3600000);f.jobs.tick();await f.jobs.drain();assert.equal(calls,2);await f.jobs.stop();
});

test('answer routing cannot replace the failed placeholder routing obligation',async t=>{
  let allowPlaceholder=false;const routes=[];
  const f=await fixture(t,{confirmReply:async(item,message)=>{
    routes.push(message.message_id);
    if(message.message_id==='om_1' && !allowPlaceholder) throw new Error('placeholder routing unavailable');
  }});
  await f.jobs.track(f.record,{binding:{chatId:'oc_test'}},{agent:'t3',status:'queued',submitted:true});
  await f.jobs.drain();f.jobs.tick();await f.jobs.drain();
  assert.equal(f.calls.length,2);
  assert.deepEqual((await f.read()).routeConfirmationsPending.map(item=>item.message_id),['om_1']);
  allowPlaceholder=true;f.advance(20000);f.jobs.tick();await f.jobs.drain();
  assert.equal((await f.read()).routeConfirmationsPending.length,0);assert.equal(f.calls.length,2);
  assert.ok(routes.filter(id=>id==='om_1').length>=2);await f.jobs.stop();
});

test('a persistently failing placeholder route cannot starve a later answer route retry',async t=>{
  let answerAttempts=0;
  const f=await fixture(t,{confirmReply:async(item,message)=>{
    if(message.message_id==='om_1') throw new Error('persistent placeholder conflict');
    if(++answerAttempts===1) throw new Error('temporary answer bookkeeping failure');
  }});
  await f.jobs.track(f.record,{binding:{chatId:'oc_test'}},{agent:'t3',status:'queued',submitted:true});
  await f.jobs.drain();f.jobs.tick();await f.jobs.drain();
  for(let i=0;i<2;i++) {f.advance(20000);f.jobs.tick();await f.jobs.drain();}
  assert.equal(answerAttempts,2);assert.equal(f.calls.length,2);
  assert.deepEqual((await f.read()).routeConfirmationsPending.map(item=>item.message_id),['om_1']);
  await f.jobs.stop();
});

test('rejection feedback uses its own durable lane and is deduplicated without a normal request record',async t=>{
  const f=await fixture(t),item={binding:{chatId:'oc_test'},messageId:'om_rejected'};
  await f.jobs.reject(item,'QUEUE_FULL');await f.jobs.drain();
  await f.jobs.reject(item,'QUEUE_FULL');await f.jobs.drain();
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].id,'om_rejected');
  const file=path.join(path.dirname(f.directory),'rejections',`fs-${digest(`${appId}:om_rejected`)}.json`);
  assert.equal(JSON.parse(await readFile(file,'utf8')).statusDelivery.state,'confirmed');await f.jobs.stop();
});

const event=id=>({sender:{sender_type:'user',sender_id:{open_id:'ou_user'}},message:{message_id:id,
  chat_id:'oc_test',chat_type:'group',message_type:'text',content:JSON.stringify({text:'@bot input'}),mentions:[{key:'@bot',id:{open_id:'ou_bot'}}]}});

test('overflow rejection waits for earlier admission of the same event before deciding feedback',async t=>{
  const f=await fixture(t);let release,submissions=0;
  const gate=new Promise(resolve=>release=resolve);
  const receiver=createReceiver({appId,botId:'ou_bot',stateDir:f.stateDir,
    config:{version:1,bindings:[{chatId:'oc_test',threadId:source,users:['ou_user']}]},
    admitRoute:async(_item,save)=>{await gate;await save({threadId:source});},
    send:async()=>{submissions++;return {status:'completed',submitted:true,answer:'answer'};},
    reply:f.options.reply,feedback:f.options.feedback});
  const admitted=Array.from({length:32},()=>receiver.handle(event('om_duplicate')));
  const overflow=assert.rejects(receiver.handle(event('om_duplicate')),/admission queue is full/);
  release();await Promise.all(admitted);await overflow;await receiver.drain();await receiver.stop();
  assert.equal(submissions,1);assert.equal(f.calls.length,1);assert.equal(f.calls[0].text,'answer');
});

test('old unknown observation and failed feedback do not occupy fresh submission slots',async t=>{
  const f=await fixture(t);let finishObservation,observationStarted,nextSubmitted;
  const observationGate=new Promise(r=>finishObservation=r),started=new Promise(r=>observationStarted=r),next=new Promise(r=>nextSubmitted=r);
  const sent=[];
  const receiver=createReceiver({appId,botId:'ou_bot',stateDir:f.stateDir,operationMs:500,config:{version:1,maxConcurrentThreads:1,
    bindings:[{chatId:'oc_test',threadId:source,users:['ou_user'],threadTargets:{[source]:{kind:'t3',threadId:target}}}]},
    admitRoute:async(item,save)=>save({threadId:source,agentTarget:{kind:'t3',threadId:target}}),
    refresh:async()=>{observationStarted();await observationGate;return {agent:'t3',submitted:true,status:'unconfirmed'};},
    send:async input=>{sent.push(input.requestId);if(sent.length===2) nextSubmitted();return {agent:'t3',submitted:true,status:'unconfirmed'};},
    reply:async()=>{throw new Error('network down');},feedback:{update(){}}});
  await receiver.handle(event('om_first'));await receiver.drain();receiver.tick();await started;
  await receiver.handle(event('om_second'));await next;
  assert.equal(sent.length,2);finishObservation();await receiver.stop();
});

test('one submission timeout releases the same target for the next request and preserves feedback',async t=>{
  const f=await fixture(t);let calls=0,submitted;
  const next=new Promise(resolve=>submitted=resolve);
  const receiver=createReceiver({appId,botId:'ou_bot',stateDir:f.stateDir,operationMs:100,config:{version:1,maxConcurrentThreads:1,
    bindings:[{chatId:'oc_test',threadId:source,users:['ou_user']}]},
    admitRoute:async(item,save)=>save({threadId:source,agentTarget:{kind:'t3',threadId:target}}),
    send:async()=>{if(++calls===1) return new Promise(()=>{});submitted();return {agent:'t3',status:'completed',submitted:true,answer:'next answer'};},
    reply:f.options.reply,feedback:f.options.feedback,refresh:async()=>({agent:'t3',submitted:true,status:'unconfirmed'})});
  await receiver.handle(event('om_timeout'));await receiver.handle(event('om_next'));
  await next;await receiver.drain();
  assert.equal(calls,2);assert.ok(f.calls.some(call=>call.id==='om_timeout'));
  assert.ok(f.calls.some(call=>call.id==='om_next' && call.text==='next answer'));
  await receiver.stop();
});

test('resultText renders all structured failure categories, local codes, resetAt and suppresses redundant detail',()=>{
  const cases=[
    [{status:'interrupted',failureReason:{category:'delegated_stopped',detail:'manual stop',resetAt:null}},'这次没答上：后台子任务已停止（manual stop）。'],
    [{status:'failed',failureReason:{category:'delegated_disposed',detail:null,resetAt:null}},'这次没答上：后台子任务已取消或失效。'],
    [{status:'interrupted',failureReason:{category:'interrupted',detail:'interrupted',resetAt:null}},'这次没答上：任务被手动中断。'],
    [{status:'interrupted',failureReason:{category:'cancelled',detail:'Run cancelled',resetAt:null}},'这次没答上：任务在排队时被取消。'],
    [{status:'failed',failureReason:{category:'provider_error',detail:'HTTP 503',resetAt:null}},'这次没答上：模型服务出错（HTTP 503）。'],
    [{status:'failed',failureReason:{category:'transport_error',detail:'ECONNRESET',resetAt:null}},'这次没答上：网络或连接中断（ECONNRESET）。'],
    [{status:'failed',failureReason:{category:'permission_error',detail:'forbidden',resetAt:null}},'这次没答上：权限或鉴权受限（forbidden）。'],
    [{status:'failed',failureReason:{category:'validation_error',detail:'bad schema',resetAt:null}},'这次没答上：请求参数校验失败（bad schema）。'],
    [{status:'failed',failureReason:{category:'failed',detail:'执行出错',resetAt:null}},'这次没答上：执行出错。'],
    [{status:'blocked',submitted:false,error:{code:'TARGET_ARCHIVED'}},'这次没答上：目标会话已归档。'],
    [{status:'blocked',submitted:false,error:{code:'TARGET_UNKNOWN'}},'这次没答上：目标会话不可用。'],
    [{status:'failed',submitted:true},'这次没答上。'],
  ];
  for(const [input,expected] of cases) assert.equal(resultText(input,'fs-req'),expected);

  // usage_limit same-day HH:mm and cross-day MM-DD HH:mm and invalid resetAt
  const sameDay=new Date();sameDay.setHours(23,59,0,0);
  const sameDayText=resultText({status:'failed',failureReason:{category:'usage_limit',detail:'429',resetAt:sameDay.toISOString()}},'fs-req');
  assert.equal(sameDayText,'这次没答上：触发额度或频率限制，预计 23:59 恢复（429）。');

  const crossDay=new Date(Date.now()+48*3600*1000);crossDay.setHours(9,5,0,0);
  const pad=n=>String(n).padStart(2,'0');
  const expectedCross=`${pad(crossDay.getMonth()+1)}-${pad(crossDay.getDate())} 09:05`;
  assert.equal(
    resultText({status:'failed',failureReason:{category:'usage_limit',detail:null,resetAt:crossDay.toISOString()}},'fs-req'),
    `这次没答上：触发额度或频率限制，预计 ${expectedCross} 恢复。`,
  );
  assert.equal(
    resultText({status:'failed',failureReason:{category:'usage_limit',detail:null,resetAt:'not-a-date'}},'fs-req'),
    '这次没答上：触发额度或频率限制。',
  );
});

test('outcomeKey stays 3-segment compatible for pre-upgrade running journals and appends failure category on terminal failure',async t=>{
  const f=await fixture(t,{
    refresh:async()=>({agent:'t3',status:'failed',submitted:true,error:{code:'TURN_FAILED'},
      failureReason:{category:'provider_error',detail:'upstream timeout',resetAt:null}}),
  });
  // Simulate pre-upgrade running journal with 3-segment outcomeKey and confirmed statusDelivery
  const existing={...f.record,deliveryVersion:2,outcomeKey:'running::',feedbackRevision:1,
    codexStatus:'running',codexSubmitted:true,awaitingResult:true,
    statusDelivery:{key:`${f.record.requestId}:status:1`,state:'confirmed',attempts:1,text:'还在处理，有结果会再回。可以继续发新消息。'}};
  await f.jobs.track(existing,{binding:{chatId:'oc_test'}},{agent:'t3',status:'running',submitted:true});
  const afterRunning=await f.read();
  assert.equal(afterRunning.outcomeKey,'running::');
  assert.equal(afterRunning.feedbackRevision,1);
  assert.equal(afterRunning.statusDelivery.state,'confirmed');

  // Next observation transitions to terminal failure with category -> 4th segment triggers failure reply
  f.advance(5000);f.jobs.tick();await f.jobs.drain();
  const afterFail=await f.read();
  assert.equal(afterFail.outcomeKey,'failed:TURN_FAILED::provider_error');
  assert.equal(afterFail.failureCategory,'provider_error');
  assert.equal(afterFail.statusDelivery.state,'confirmed');
  assert.equal(f.calls.at(-1).text,'这次没答上：模型服务出错（upstream timeout）。');
  await f.jobs.stop();
});
