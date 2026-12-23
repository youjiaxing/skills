import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Coordinator } from '../scripts/coordinator.mjs';
import { adaptTasks } from '../scripts/adapt.mjs';
import { mcpJson, prepareSyncInput } from '../scripts/sync-input.mjs';
import { privateRoot, atomicJson, readJson } from '../scripts/storage.mjs';
import { collectTb } from '../scripts/collect-tb.mjs';
import { projectTaskPlans } from '../scripts/project-sync.mjs';

const me = 'aaaaaaaaaaaaaaaaaaaaaaaa', id = 'bbbbbbbbbbbbbbbbbbbbbbbb', fresh = 'cccccccccccccccccccccccc';
const second = 'dddddddddddddddddddddddd', parent = 'eeeeeeeeeeeeeeeeeeeeeeee';
const pageId = '33333333-3333-4333-8333-333333333333';
const config = { version: 1, notionDatabaseId: '11111111-1111-4111-8111-111111111111', notionDataSourceId: 'collection://22222222-2222-4222-8222-222222222222', tbUserId: me, activeWindowDays: 90, watchedTasks: [], ignoredTaskIds: [] };
const envelope = body => ({ content: [{ type: 'text', text: JSON.stringify(body) }] });
const rows = (result, nextPageToken = '') => envelope({ code: 200, result, nextPageToken });
const raw = (taskId = id, extra = {}) => ({ taskId, content: '示例事项', executorId: me, isDone: false, isArchived: false, projectId: 'demo-project', tfsId: 'active', uniqueId: 12, sprintId: null, created: new Date().toISOString(), note: 'private-note-sentinel', ...extra });
const properties = () => ({ '任务': '个人标题', '个人状态': '进行中', '来源标识': `TB:${id}`, '来源状态': '进行中 · 示例甲 (Demo-12)', '来源链接': `https://www.teambition.com/task/${id}`, '迭代': null, '人工备注': '保留\\_人工', 'date:截止时间:start': '2026-01-01', 'date:截止时间:end': null, 'date:截止时间:is_datetime': 0 });
function input() {
  const schema = { '任务': { type: 'title' }, '个人状态': { type: 'status' }, '来源标识': { type: 'text' }, '来源状态': { type: 'text' }, '来源链接': { type: 'url' }, '迭代': { type: 'text' }, '人工备注': { type: 'text' }, '截止时间': { type: 'date' }, '计算字段': { type: 'formula' } };
  return {
    action: 'sync-plan', autoCompleteOnTbEnd: false,
    identity: { userId: me, name: '示例甲' },
    notion: {
      schema: envelope({ id: config.notionDataSourceId, text: `<data-source-state>${JSON.stringify({ url: config.notionDataSourceId, schema })}</data-source-state>` }),
      request: { mode: 'rows', data_source_url: config.notionDataSourceId, limit: 100 },
      rows: envelope({ results: [{ url: `https://www.notion.so/${pageId.replaceAll('-', '')}`, ...properties(), '计算字段': 9 }], has_more: false }),
    },
    discovery: { request: { roleTypes: 'executor', tql: 'isDone = false AND isArchived = false' }, pages: [{ pageToken: null, response: rows([raw()]) }] },
    statuses: [{ projectId: 'demo-project', response: rows([{ id: 'active', name: '进行中' }]) }],
    sprints: [], projects: [{ response: rows([{ id: 'demo-project', uniqueIdPrefix: 'Demo' }]) }], members: [],
    details: [{ taskIds: [id], response: rows([raw()]) }],
  };
}
function fixture(t, overrides = {}) {
  const root = privateRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'yjx-hub-sync-test-')), true);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  atomicJson(root, 'config.json', { ...config, ...overrides });
  atomicJson(root, 'state.json', { version: 1, binding: config.notionDataSourceId, entries: {} });
  return { root, hub: new Coordinator(root) };
}
const attest = { action: 'sync-attest', identityVerified: true, paginationVerified: true, iterationsVerified: true, writesVerified: true, candidatesHandled: true };
function discover(batch, tasks) { batch.discovery.pages = [{ pageToken: null, response: rows(tasks) }]; }
function details(batch, tasks) { batch.details = [{ taskIds: tasks.map(t => t.taskId), response: rows(tasks) }]; }
function updateSchema(batch, update) {
  const body = mcpJson(batch.notion.schema);
  const state = JSON.parse(body.text.match(/<data-source-state>([\s\S]*)<\/data-source-state>/)[1]);
  update(state.schema);
  batch.notion.schema = envelope({ ...body, text: `<data-source-state>${JSON.stringify(state)}</data-source-state>` });
}

function withProject(batch) {
  const projectId = '66666666-6666-4666-8666-666666666666', source = 'collection://77777777-7777-4777-8777-777777777777', moduleSource = 'collection://88888888-8888-4888-8888-888888888888', moduleId = '99999999-9999-4999-8999-999999999999', taskPage = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const schema = Object.fromEntries(Object.entries({ 工单: 'title', 来源标识: 'text', 来源链接: 'url', TB状态: 'text', 负责人: 'text', 已完成: 'checkbox', 已归档: 'checkbox', 所属模块: 'relation' }).map(([k,type]) => [k,{type}]));
  schema.所属模块.dataSourceUrl = moduleSource;
  const row = { url: `https://app.notion.com/p/${taskPage}`, 工单: '事项', 来源标识: `TB:${fresh}`, 来源链接: `https://www.teambition.com/task/${fresh}`, TB状态: '进行中', 负责人: '示例甲', 已完成: '__NO__', 已归档: '__NO__', 所属模块: [`https://app.notion.com/p/${moduleId}`] };
  batch.projectInventories = [{ projectId, request: { mode: 'rows', data_source_url: source, limit: 100 }, schema: envelope({text:`<data-source-state>${JSON.stringify({url:source,schema})}</data-source-state>`}), rows: envelope({results:[row],has_more:false}) }];
  details(batch,[raw(),raw(fresh)]); discover(batch,[raw(),raw(fresh)]);
  const bindings = { [projectId]: { resources: { source:{key:'tb-tasks-source',id:source}, modules:{key:'modules-source',id:moduleSource}, module:{key:'module:demo',id:moduleId}, task:{key:`tb:${fresh}`,id:taskPage} } } };
  return {bindings,projectId,row};
}

function addModulePage(batch, bindings, seed = parent) {
  const project=Object.values(bindings)[0], module=project.resources.module, source=project.resources.modules.id;
  batch.projectInventories[0].modulePages=[envelope({text:`<page url="https://app.notion.com/p/${module.id}">\n<parent-data-source url="${source}" />\n<content>\n[TB父需求 Demo-1](https://www.teambition.com/task/${seed})\n</content>\n</page>`})];
}

test('new module tasks route by latest parent chain, reuse module relation and cannot enter personal intake', () => {
  const batch=input(),{bindings}=withProject(batch);addModulePage(batch,bindings);
  details(batch,[raw(),raw(fresh),raw(second,{parentTaskId:parent})]);discover(batch,[raw(),raw(fresh),raw(second,{parentTaskId:'111111111111111111111111'})]);
  const planned=projectTaskPlans(batch,bindings,mcpJson);
  assert.equal(planned.intakes.length,1);assert.equal(planned.decisions.length,0);
  assert.equal(planned.intakes[0].key,`TB:${second}`);
  assert.equal(planned.intakes[0].properties.所属模块.length,1);
  assert.throws(()=>prepareSyncInput(batch,config,{},bindings),/项目新工单/);
  assert.equal(projectTaskPlans(batch,bindings,mcpJson,{ignoredTaskIds:[second]}).intakes.length,0);
  const watched=projectTaskPlans(batch,bindings,mcpJson,{watchedTasks:[second]});
  assert.equal(watched.intakes.length,0);assert.equal(watched.decisions.length,1);
});

test('collector CLI executes through the installed junction rather than silently exiting', t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'yjx-collector-cli-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.dirname(fileURLToPath(new URL('../scripts/collect-tb.mjs',import.meta.url))),link=path.join(root,'installed-skill');
  fs.symlinkSync(dir,link,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>execFileSync(process.execPath,[path.join(link,'collect-tb.mjs')],{encoding:'utf8',stdio:['pipe','pipe','pipe']}),e=>e.status===1&&e.stderr.includes('--output'));
});

test('nested module ancestry is queried and unresolved or cyclic parent chains are not guessed', () => {
  const batch=input(),{bindings}=withProject(batch);addModulePage(batch,bindings);
  const intermediate='123456789012345678901234';
  details(batch,[raw(),raw(fresh),raw(second,{parentTaskId:intermediate})]);discover(batch,[raw(),raw(fresh),raw(second)]);
  let p=projectTaskPlans(batch,bindings,mcpJson);assert.equal(p.intakes.length,0);assert.equal(p.decisions.length,1);
  batch.ancestorDetails=[{taskIds:[intermediate],response:rows([{taskId:intermediate,parentTaskId:parent}])}];
  assert.equal(projectTaskPlans(batch,bindings,mcpJson).intakes.length,1);
  batch.ancestorDetails=[{taskIds:[intermediate],response:rows([{taskId:intermediate,parentTaskId:intermediate}])}];
  assert.equal(projectTaskPlans(batch,bindings,mcpJson).decisions.length,1);
});

test('collector obtains exact ancestor details for new tasks using persisted module anchors', async () => {
  const batch=input(),{bindings}=withProject(batch);addModulePage(batch,bindings);
  const intermediate='123456789012345678901234',queries=[];
  const call=async(tool,args)=>{
    if(tool==='user.me')return {userId:me,name:'示例甲'};
    if(tool==='task.user-search')return {result:[raw(second,{parentTaskId:intermediate})],nextPageToken:''};
    if(tool==='task.query'){queries.push(args.taskId);return {result:args.taskId.split(',').map(id=>id===intermediate?{taskId:id,parentTaskId:parent}:raw(id,{parentTaskId:id===second?intermediate:null}))};}
    if(tool==='project.tfs-query')return {result:[{id:'active',name:'进行中'}]};
    if(tool==='project.query')return {result:[{id:'demo-project',uniqueIdPrefix:'Demo'}]};
    throw Error(tool);
  };
  const collected=await collectTb(batch,config,call,Date.now(),bindings);
  assert.equal(collected.ancestorDetails.length,1);
  assert.ok(queries.includes(intermediate));
  assert.equal(projectTaskPlans(collected,bindings,mcpJson).intakes[0].key,`TB:${second}`);
});

test('project rows exclude linked tasks, require refreshed values, complete inventory and stable identities', () => {
  const batch=input(), {bindings,row}=withProject(batch);
  const result=prepareSyncInput(batch,config,{},bindings);
  assert.equal(result.candidates.some(t=>t.id===fresh),false);
  row.TB状态='旧状态'; batch.projectInventories[0].rows=envelope({results:[row],has_more:false}); assert.equal(projectTaskPlans(batch,bindings,mcpJson).changes.length,1);
  assert.throws(()=>prepareSyncInput(batch,config,{},bindings),/项目工单有变化/);
  row.TB状态='进行中';
  batch.projectInventories[0].rows=envelope({results:[],has_more:false});
  assert.throws(()=>prepareSyncInput(batch,config,{},bindings),/缺失/);
  batch.projectInventories[0].rows=envelope({results:[{...row,url:`https://app.notion.com/p/${pageId}`}],has_more:false});
  assert.throws(()=>prepareSyncInput(batch,config,{},bindings),/绑定不符/);
});

test('project dispatched unknown operations block attestation while personal refresh still proceeds', async t => {
  const batch=input(), {bindings,projectId}=withProject(batch),{root,hub}=fixture(t);
  atomicJson(root,'project-state.json',{version:1,projects:bindings,operations:{unknown:{opId:'unknown',projectId,phase:'dispatched'}}});
  const result=await hub.handle(batch);
  assert.equal(result.unchanged.length,1);
  assert.equal(result.errors.some(e=>e.opId==='unknown'),true);
  assert.equal(result.readyToAttest,false);
  await assert.rejects(hub.handle(attest),/未完成/);
});

test('collector follows empty terminal page, strips identity secrets and queries tracked details', async () => {
  const batch = input(), calls = [];
  const call = async (tool, args) => {
    calls.push([tool, args]);
    if (tool === 'user.me') return { userId: me, name: '示例甲', accessCode: 'secret-sentinel' };
    if (tool === 'task.user-search') return { result: args.pageToken ? [] : [raw()], nextPageToken: args.pageToken ? '' : 'next' };
    if (tool === 'task.query') return { result: [raw()] };
    if (tool === 'project.tfs-query') return { result: [{ id: 'active', name: '进行中' }] };
    if (tool === 'project.query') return { result: [{ id: 'demo-project', uniqueIdPrefix: 'Demo' }] };
    throw new Error('unexpected call');
  };
  const result = await collectTb(batch, config, call);
  assert.equal(result.discovery.pages.length, 2);
  assert.equal(JSON.stringify(result).includes('secret-sentinel'), false);
  assert.equal(result.details[0].taskIds[0], id);
  assert.doesNotThrow(() => prepareSyncInput(result, config, {}));
  assert.equal(calls.filter(([tool]) => tool === 'task.user-search').length, 2);
});

test('collector fails closed on business errors, repeating pagination and missing detail', async () => {
  for (const mode of ['business', 'repeat', 'missing']) {
    const call = async (tool) => {
      if (tool === 'user.me') return { userId: me, name: '示例甲' };
      if (tool === 'task.user-search') return mode === 'business' ? { businessCode: 'invalid', result: [] } : { result: [], nextPageToken: mode === 'repeat' ? 'same' : '' };
      return { result: [] };
    };
    await assert.rejects(collectTb(input(), config, call));
  }
});

test('missing, duplicate or invalid short ID mappings block only the affected item', async t => {
  const { hub } = fixture(t);
  for (const projects of [[], [{ id: 'demo-project', uniqueIdPrefix: 'Demo' }, { id: 'demo-project', uniqueIdPrefix: 'Other' }]]) {
    const batch = input();
    batch.projects = [{ response: rows(projects) }];
    details(batch, [raw(), raw(fresh, { uniqueId: undefined })]);
    discover(batch, [raw(), raw(fresh, { uniqueId: undefined })]);
    const out = await hub.handle(batch);
    assert.match(out.errors.find(e => e.key === `TB:${id}`).error, /项目编号/);
    assert.equal(out.changes.some(p => p.key === `TB:${id}`), false);
    assert.equal(out.changes.find(p => p.key === `TB:${fresh}`).type, 'create');
    await assert.rejects(hub.handle(attest), /尚未完成/);
  }
  const out = adaptTasks({ tasks: [raw(id, { uniqueId: '12' })], statuses: [{ projectId: 'demo-project', id: 'active', name: '进行中' }], sprints: [], projects: [], members: [], tbUserId: me, tbUserName: '示例甲' });
  assert.match(out[0].error, /uniqueId/);
});

test('MCP batch maps project-scoped statuses and preserves all writable Notion properties', async t => {
  const { root, hub } = fixture(t);
  const batch = input();
  const prepared = prepareSyncInput(batch, config, {});
  assert.equal(prepared.results[0].task.statusName, '进行中');
  assert.deepEqual(prepared.inventory.pages[0].properties, properties());
  const out = await hub.handle(batch);
  assert.equal(out.unchanged.length, 1);
  assert.equal(out.changes.length, 0);
  assert.equal(hub.pending().length, 0);
  assert.equal(out.readyToAttest, true);
  assert.equal(hub.plans.size, 0);
  assert.equal(readJson(root, 'state.json').entries[`TB:${id}`].pageId.replaceAll('-', ''), pageId.replaceAll('-', ''));
  assert.deepEqual(await hub.handle(attest), { attested: true });
  const serialized = JSON.stringify(out);
  assert.equal(/credential-sentinel|private-note-sentinel|accessCode|"before"|"next"/.test(serialized), false);
});

test('real changes generate plans only, retaining prepare, dispatch and readback gates', async t => {
  const { hub } = fixture(t);
  const batch = input();
  details(batch, [raw(id, { tfsId: 'closed', isDone: true })]);
  batch.statuses.push({ projectId: 'demo-project', response: rows([{ id: 'closed', name: '已结束' }]) });
  const out = await hub.handle(batch);
  assert.equal(out.changes.length, 1);
  const plan = out.changes[0];
  assert.deepEqual(plan.properties, { '来源状态': '已结束 · 示例甲 (Demo-12)', '来源链接': `https://www.teambition.com/task/${id}`, '迭代': null });
  assert.equal(hub.pending().length, 0);
  assert.equal(out.readyToAttest, false);
  await assert.rejects(hub.handle(attest));
  const op = await hub.handle({ action: 'prepare', planId: plan.planId });
  await assert.rejects(hub.handle({ action: 'commit', opId: op.opId, apiSucceeded: true }), /需要当前请求/);
  await assert.rejects(hub.handle({ action: 'dispatch', opId: op.opId, currentPage: { pageId, properties: { ...properties(), '人工备注': '已改' } } }), /页面有变化/);
});

test('unknown dispatched intent survives a new batch and is not overwritten', async t => {
  const { hub, root } = fixture(t);
  const batch = input();
  details(batch, [raw(id, { uniqueId: 13 })]);
  const first = await hub.handle(batch);
  const op = await hub.handle({ action: 'prepare', planId: first.changes[0].planId });
  await hub.handle({ action: 'dispatch', opId: op.opId });
  const before = readJson(root, 'state.json');
  const out = await hub.handle(input());
  assert.match(out.errors[0].error, /未决/);
  assert.deepEqual(readJson(root, 'state.json'), before);
  assert.equal(out.readyToAttest, false);
});

test('discovery requires the complete token chain and successful business responses', () => {
  const batch = input();
  batch.discovery.pages = [{ pageToken: null, response: rows([raw()], 'next') }, { pageToken: 'next', response: rows([]) }];
  assert.equal(prepareSyncInput(batch, config, {}).candidateResult.candidates.length, 0);
  for (const pages of [batch.discovery.pages.slice(0, 1), [batch.discovery.pages[0], { pageToken: 'wrong', response: rows([]) }], [{ pageToken: null, response: rows([], 'next') }, { pageToken: 'next', response: rows([], 'next') }, { pageToken: 'next', response: rows([]) }], [{ pageToken: null, response: envelope({ code: 200, result: [] }) }], [{ pageToken: null, response: rows([]) }, { pageToken: '', response: rows([]) }]]) {
    assert.throws(() => prepareSyncInput({ ...batch, discovery: { ...batch.discovery, pages } }, config, {}));
  }
  for (const response of [{ isError: true }, envelope({ code: 500, result: [] }), envelope({ error: 'private-message' }), { content: [{ type: 'text', text: 'not JSON' }] }]) assert.throws(() => mcpJson(response));
  assert.deepEqual(mcpJson({ structuredContent: { code: 200, result: [] } }), { code: 200, result: [] });
});

test('binding, policy, Notion schema and incomplete or filtered inventory fail before local updates', async t => {
  const { root, hub } = fixture(t);
  const original = readJson(root, 'state.json');
  const mutations = [
    b => { b.identity = { userId: fresh, name: '示例乙' }; },
    b => { b.identity = envelope({ userId: me, name: '示例甲' }); },
    b => { b.identity = { userId: me, name: '示例甲', accessCode: 'credential-sentinel' }; },
    b => { b.identity = { userId: me, name: ' ' }; },
    b => { b.autoCompleteOnTbEnd = true; },
    b => { b.notion.schema = envelope({ id: 'wrong', text: '<data-source-state>{}</data-source-state>' }); },
    b => { b.notion.schema = envelope({ id: config.notionDataSourceId, text: `<data-source-state>${JSON.stringify({ url: config.notionDataSourceId, schema: {} })}</data-source-state>` }); },
    b => { b.notion.request.filter = {}; },
    b => { b.notion.request.filter_properties = ['任务']; },
    b => { b.notion.rows = envelope({ results: [], has_more: true }); },
    b => { b.notion.rows = envelope({ results: [], has_more: false, truncated: true }); },
    b => { b.notion.rows = envelope({ results: [], has_more: false, next_cursor: 'next' }); },
  ];
  for (const mutate of mutations) {
    const batch = input(); mutate(batch);
    await assert.rejects(hub.handle(batch));
    assert.deepEqual(readJson(root, 'state.json'), original);
    await assert.rejects(hub.handle(attest));
  }
});

test('a rejected replacement batch invalidates old plans and any earlier successful attestation', async t => {
  const { hub } = fixture(t);
  await hub.handle(input());
  await hub.handle(attest);
  const changed = input();
  details(changed, [raw(id, { uniqueId: 13 })]);
  const plan = (await hub.handle(changed)).changes[0];
  const rejected = input();
  rejected.identity = { isError: true };
  await assert.rejects(hub.handle(rejected));
  assert.equal(hub.syncAttested, false);
  assert.equal(hub.syncCoverage(), null);
  await assert.rejects(hub.handle({ action: 'prepare', planId: plan.planId }), /计划不存在/);
  await assert.rejects(hub.handle(attest));
});

test('old and ignored tasks do not need state mappings; candidate gaps block attestation', async t => {
  const { hub } = fixture(t, { ignoredTaskIds: [second] });
  const batch = input();
  discover(batch, [raw(), raw(fresh, { created: '2000-01-01', tfsId: 'missing' }), raw(second, { tfsId: 'missing' })]);
  assert.equal((await hub.handle(batch)).readyToAttest, true);
  discover(batch, [raw(), raw(fresh, { tfsId: 'missing' })]);
  const out = await hub.handle(batch);
  assert.equal(out.candidates, null);
  assert.match(out.errors[0].error, /候选状态/);
  assert.equal(out.coverage.candidatesChecked, false);
  await assert.rejects(hub.handle(attest));
});

test('automatic candidates are re-read and scoped; missing, moved and regrouped details stay blocked', async t => {
  const { hub } = fixture(t);
  const batch = input();
  discover(batch, [raw(), raw(fresh)]);
  for (const task of [null, raw(fresh, { executorId: second }), raw(fresh, { isDone: true }), raw(fresh, { parentTaskId: parent })]) {
    details(batch, task ? [raw(), task] : [raw()]);
    const out = await hub.handle(batch);
    assert.equal(out.changes.length, 0);
    assert.ok(out.errors.some(e => e.key === `TB:${fresh}`));
    await assert.rejects(hub.handle(attest));
  }
  details(batch, [raw(), raw(fresh)]);
  const out = await hub.handle(batch);
  assert.equal(out.changes[0].type, 'create');
  assert.equal(hub.pending().length, 0);
  await assert.rejects(hub.handle({ action: 'prepare', planId: out.changes[0].planId }), /明确指令/);
  batch.details[0].taskIds = [id];
  const bad = await hub.handle(batch);
  assert.ok(bad.errors.some(e => e.source === 'details'));
});

test('a candidate moving into another automatic group blocks the whole intake until fresh discovery', async t => {
  const { hub } = fixture(t);
  const batch = input();
  discover(batch, [raw(), raw(fresh, { parentTaskId: parent }), raw(second, { parentTaskId: 'ffffffffffffffffffffffff' })]);
  details(batch, [raw(), raw(fresh, { parentTaskId: parent }), raw(second, { parentTaskId: parent })]);
  const out = await hub.handle(batch);
  assert.equal(out.unchanged.length, 1);
  assert.equal(out.changes.length, 0);
  assert.ok(out.errors.some(e => e.key === `TB:${fresh}`));
  assert.ok(out.errors.some(e => e.key === `TB:${second}`));
  assert.equal(hub.plans.size, 0);
  await assert.rejects(hub.handle(attest));
  discover(batch, [raw(), raw(fresh, { parentTaskId: parent }), raw(second, { parentTaskId: parent })]);
  const regrouped = await hub.handle(batch);
  assert.equal(regrouped.candidates.decisionGroups.length, 0);
  assert.deepEqual(regrouped.changes.map(p => [p.key, p.type]), [[`TB:${fresh}`, 'create'], [`TB:${second}`, 'create']]);
});

test('invalid discovery items leave a candidate gap while verified tracked refreshes continue', async t => {
  const { hub } = fixture(t);
  for (const malformed of [raw(fresh, { executorId: undefined }), raw(fresh, { content: '' }), raw(fresh, { parentTaskId: 'invalid' }), raw(fresh, { isDone: true }), null]) {
    const batch = input();
    discover(batch, [raw(), malformed]);
    const out = await hub.handle(batch);
    assert.equal(out.unchanged.length, 1);
    assert.equal(out.candidates, null);
    assert.equal(out.coverage.candidatesChecked, false);
    assert.equal(out.errors.length, 1);
    await assert.rejects(hub.handle(attest));
  }
});

test('computed/system attributes are excluded by type and unknown writability fails closed', async t => {
  const { hub } = fixture(t);
  const batch = input();
  updateSchema(batch, schema => {
    for (const type of ['rollup', 'unique_id', 'created_time', 'created_by', 'last_edited_time', 'last_edited_by', 'button']) schema[`derived-${type}`] = { type };
    schema['标记只读'] = { type: 'text', readOnly: true };
  });
  assert.equal((await hub.handle(batch)).readyToAttest, true);
  assert.deepEqual(hub.inventory[0].properties, properties());
  updateSchema(batch, schema => { schema['新类型'] = { type: 'unverified' }; });
  await assert.rejects(hub.handle(batch), /可写性未核实/);
  await assert.rejects(hub.handle(attest));
});

test('creation patches require a writable date property; invalid schema never leaves a dispatchable plan', async t => {
  const { hub } = fixture(t);
  for (const spec of [null, { type: 'text' }, { type: 'date', readOnly: true }]) {
    const batch = input();
    discover(batch, [raw(), raw(fresh)]);
    details(batch, [raw(), raw(fresh, { dueDate: '2026-12-12' })]);
    updateSchema(batch, schema => { if (spec) schema['截止时间'] = spec; else delete schema['截止时间']; });
    const out = await hub.handle(batch);
    assert.equal(out.unchanged.length, 1);
    assert.equal(out.changes.length, 0);
    assert.equal(out.errors.length, 1);
    assert.match(out.errors[0].error, /目标可写 schema/);
    assert.equal(hub.plans.size, 0);
    await assert.rejects(hub.handle(attest));
  }
  const batch = input();
  discover(batch, [raw(), raw(fresh)]);
  details(batch, [raw(), raw(fresh, { dueDate: '2026-12-12' })]);
  const out = await hub.handle(batch);
  assert.equal(out.changes[0].properties['date:截止时间:start'], '2026-12-12');
});

test('tracked-parent decisions, unknown dates and unresolved iterations cannot attest', async t => {
  const { hub } = fixture(t);
  const batch = input();
  for (const discovered of [[raw(), raw(fresh, { parentTaskId: id })], [raw(), raw(fresh, { created: undefined })]]) {
    discover(batch, discovered);
    const out = await hub.handle(batch);
    assert.equal(out.readyToAttest, false);
    assert.ok(out.candidates.decisionGroups.length || out.candidates.unknownDates.length);
    await assert.rejects(hub.handle(attest));
  }
  discover(batch, [raw()]);
  details(batch, [raw(id, { sprintId: 'unresolved' })]);
  const out = await hub.handle(batch);
  assert.equal(out.warnings.length, 1);
  assert.equal(out.readyToAttest, false);
  assert.equal(hub.inventory[0].properties['迭代'], null);
  await assert.rejects(hub.handle(attest));
});

test('schema columns disambiguate custom url/id, preserve dates and decode sync fields once', async t => {
  const { hub } = fixture(t);
  const batch = input();
  const state = { url: config.notionDataSourceId, schema: { '任务': { type: 'title' }, '个人状态': { type: 'status' }, '来源标识': { type: 'text' }, '来源状态': { type: 'text' }, '来源链接': { type: 'url' }, url: { type: 'url' }, id: { type: 'text' } } };
  batch.notion.schema = envelope({ id: config.notionDataSourceId, text: `<data-source-state>${JSON.stringify(state)}</data-source-state>` });
  batch.notion.rows = envelope({ results: [{ ...properties(), url: `https://www.notion.so/${pageId}`, 'userDefined:url': 'https://example.com/manual', 'userDefined:id': 'manual-id', '来源状态': '进行中 · 示例甲 (Demo\\_-12)' }], has_more: false });
  batch.projects = [{ response: rows([{ id: 'demo-project', uniqueIdPrefix: 'Demo_' }]) }];
  details(batch, [raw(id, { sprintId: undefined })]);
  const out = await hub.handle(batch);
  assert.equal(out.unchanged.length, 1);
  assert.equal(out.warnings.length, 0);
  assert.equal(hub.inventory[0].properties.url, 'https://example.com/manual');
  assert.equal(hub.inventory[0].properties.id, 'manual-id');
  assert.equal(hub.inventory[0].properties['来源状态'], '进行中 · 示例甲 (Demo_-12)');
});

test('sync-plan consumes an MCP file through real IPC and stops verified with its isolated lock released', t => {
  const { root } = fixture(t);
  const cli = fileURLToPath(new URL('../scripts/hub.mjs', import.meta.url));
  const run = args => JSON.parse(execFileSync(process.execPath, [cli, ...args], { env: { ...process.env, YJX_TASK_HUB_HOME: root }, encoding: 'utf8', windowsHide: true, timeout: 20000 }));
  const { session } = run(['start', '--sync']);
  let stopped;
  try {
    const file = path.join(root, 'batch.json');
    fs.writeFileSync(file, JSON.stringify(input()));
    const out = run(['request', '--session', session, '--file', file]);
    fs.unlinkSync(file);
    assert.equal(out.readyToAttest, true);
    fs.writeFileSync(file, JSON.stringify(attest));
    assert.equal(run(['request', '--session', session, '--file', file]).attested, true);
    fs.unlinkSync(file);
  } finally { stopped = run(['stop', '--session', session]); }
  assert.equal(stopped.syncStatus, 'verified');
  const status = run(['status']);
  assert.equal(status.lock, null);
  assert.equal(status.lastSync.status, 'verified');
});

test('TB CLI --json bodies are accepted, and blank detail fields from task.query mean absent', async t => {
  const { hub } = fixture(t);
  const batch = input();
  // CLI search and mapping queries print bare bodies; detail, project and member queries omit code and nextPageToken.
  const cliRows = result => ({ code: 200, errorCode: '', errorMessage: '', result, nextPageToken: '' });
  const top = raw(id, { executorId: me, parentTaskId: '', dueDate: '', sprintId: null });
  batch.discovery.pages = [{ pageToken: null, response: cliRows([raw()]) }];
  batch.statuses = [{ projectId: 'demo-project', response: cliRows([{ id: 'active', name: '进行中' }]) }];
  batch.projects = [{ response: { requestId: 'r', result: [{ id: 'demo-project', uniqueIdPrefix: 'Demo' }] } }];
  batch.details = [{ taskIds: [id], response: { result: [top] } }];
  const out = await hub.handle(batch);
  assert.deepEqual(out.errors, []);
  assert.equal(out.readyToAttest, true);

  const [adapted] = adaptTasks({ tasks: [raw(id, { executorId: '', parentTaskId: '', dueDate: '', sprintId: '' })], statuses: [{ projectId: 'demo-project', id: 'active', name: '进行中' }], sprints: [], projects: [{ id: 'demo-project', uniqueIdPrefix: 'Demo' }], members: [], tbUserId: me, tbUserName: '示例甲' });
  assert.equal(adapted.task.executorId, null);
  assert.equal(adapted.task.parentId, null);
  assert.equal(adapted.task.dueDate, null);
  assert.equal(adapted.task.iteration, null);

  for (const failure of [{ businessCode: 'INVALID_ARGUMENT', message: 'x' }, { category: 'provider_rejection', providerErrorCode: '10002', message: 'x', retryable: false, result: [] }, { code: 200, errorCode: 'Forbidden', result: [] }]) assert.throws(() => mcpJson(failure));
  const noId = input();
  const schemaBody = mcpJson(noId.notion.schema);
  noId.notion.schema = { metadata: { type: 'data_source' }, text: schemaBody.text };
  assert.equal(prepareSyncInput(noId, config, {}).inventory.pages.length, 1);
  noId.notion.schema = { text: schemaBody.text.replace(config.notionDataSourceId, 'collection://other') };
  assert.throws(() => prepareSyncInput(noId, config, {}), /绑定不符/);
  const partial = input();
  partial.projects = [{ response: { result: [{ id: 'demo-project', uniqueIdPrefix: 'Demo' }], nextPageToken: 'more' } }];
  assert.ok((await hub.handle(partial)).errors.length > 0);
});
