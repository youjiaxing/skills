import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mcpJson, notionInventory } from './sync-input.mjs';
import { privateRoot, readJson, validateConfig } from './storage.mjs';
import { moduleAnchors } from './project-sync.mjs';

// Tool names and command syntax are internal constants; task text travels on stdin.
export function callTb(tool, args = {}) {
  if (!/^[a-z]+\.[a-z-]+$/.test(tool)) throw new Error('无效 TB 工具名');
  let raw;
  try {
    const options = { encoding: 'utf8', input: JSON.stringify(args), timeout: 120000, maxBuffer: 32 * 1024 * 1024, windowsHide: true };
    raw = process.platform === 'win32'
      ? execFileSync('cmd.exe', ['/d', '/s', '/c', `teambition.cmd tools call teambition.${tool} --arguments-file - --json`], options)
      : execFileSync('teambition', ['tools', 'call', `teambition.${tool}`, '--arguments-file', '-', '--json'], options);
  } catch { throw new Error(`TB 调用失败：${tool}；未生成同步输入`); }
  return mcpJson(JSON.parse(raw));
}

export async function collectTb(input, config, call = callTb, now = Date.now(), projectBindings = {}) {
  const inventory = notionInventory(input.notion, config);
  const me = mcpJson(await call('user.me'));
  const identity = me.result ?? me;
  if (identity.userId !== config.tbUserId || typeof identity.name !== 'string' || !identity.name.trim()) throw new Error('TB 身份不符');
  const result = { action: 'sync-plan', autoCompleteOnTbEnd: input.autoCompleteOnTbEnd, identity: { userId: identity.userId, name: identity.name }, notion: input.notion,
    discovery: { request: { roleTypes: 'executor', tql: 'isDone = false AND isArchived = false' }, pages: [] }, details: [], statuses: [], sprints: [], projects: [], members: [] };
  result.projectInventories = input.projectInventories ?? [];
  result.ancestorDetails = [];
  if (result.autoCompleteOnTbEnd !== (config.autoCompleteOnTbEnd === true)) throw new Error('同步策略不符');
  const rows = async (tool, args) => {
    const response = mcpJson(await call(tool, args));
    if (!Array.isArray(response.result)) throw new Error(`TB 缺少数组：${tool}`);
    if (tool !== 'task.user-search' && response.nextPageToken) throw new Error(`精确查询未到终点：${tool}`);
    return response;
  };
  let token = null; const seen = new Set(), discovered = [];
  do {
    if (seen.has(token)) throw new Error('发现分页重复');
    seen.add(token);
    const response = await rows('task.user-search', { ...result.discovery.request, pageSize: 100, ...(token ? { pageToken: token } : {}) });
    if (typeof response.nextPageToken !== 'string') throw new Error('发现缺少终止标识');
    result.discovery.pages.push({ pageToken: token, response }); discovered.push(...response.result); token = response.nextPageToken;
  } while (token);
  const ids = new Set(inventory.pages.map(p => p.properties['来源标识']?.match(/^TB:([a-f0-9]{24})$/)?.[1]).filter(Boolean));
  for (const project of result.projectInventories) {
    const body = mcpJson(project.rows);
    if (!Array.isArray(body.results) || body.has_more !== false || body.next_cursor || body.truncated) throw new Error('项目工单清单不完整');
    for (const row of body.results) { if (!/^TB:[a-f0-9]{24}$/.test(row['来源标识'])) throw new Error('项目工单ID无效'); ids.add(row['来源标识'].slice(3)); }
  }
  for (const taskId of config.watchedTasks) ids.add(taskId);
  for (const task of discovered) {
    if (task.executorId !== config.tbUserId || task.isDone !== false || task.isArchived !== false) throw new Error('发现结果超出查询范围');
    const dates = [Date.parse(task.created), Date.parse(task.updated)].filter(Number.isFinite);
    if (!config.ignoredTaskIds.includes(task.taskId) && (!dates.length || Math.max(...dates) >= now - config.activeWindowDays * 86400000)) ids.add(task.taskId);
  }
  const tasks = [];
  async function batches(values, consume) { const list = [...new Set(values)]; for (let i = 0; i < list.length; i += 50) await consume(list.slice(i, i + 50)); }
  await batches(ids, async taskIds => {
    if (taskIds.some(id => !/^[a-f0-9]{24}$/.test(id))) throw new Error('无效任务 ID');
    const response = await rows('task.query', { taskId: taskIds.join(',') });
    if (response.result.length !== taskIds.length || taskIds.some(id => response.result.filter(t => t.taskId === id).length !== 1)) throw new Error('详情缺失或重复');
    result.details.push({ taskIds, response }); tasks.push(...response.result);
  });
  if (result.projectInventories.some(p => p.modulePages !== undefined)) {
    const anchors = new Set(moduleAnchors(result.projectInventories, projectBindings, mcpJson).map(a => a.taskId));
    const known = new Set([...inventory.pages.map(p=>p.properties['来源标识']), ...result.projectInventories.flatMap(p=>mcpJson(p.rows).results.map(r=>r['来源标识']))]);
    const graph = new Map(tasks.map(t=>[t.taskId,t]));
    let queue = tasks.filter(t=>!known.has(`TB:${t.taskId}`)).map(t=>t.parentTaskId).filter(Boolean), queried = new Set();
    for(let depth=0; queue.length; depth++) {
      if(depth>=128)throw new Error('父链超过核验范围，需核对');
      const missing=[...new Set(queue)].filter(id=>!anchors.has(id)&&!graph.has(id)&&!queried.has(id));
      await batches(missing,async taskIds=>{
        if(taskIds.some(id=>!/^[a-f0-9]{24}$/.test(id)))throw new Error('无效父任务ID');
        const response=await rows('task.query',{taskId:taskIds.join(',')});
        if(response.result.length!==taskIds.length||taskIds.some(id=>response.result.filter(t=>t.taskId===id).length!==1))throw new Error('父任务详情缺失或重复');
        result.ancestorDetails.push({taskIds,response});for(const t of response.result)graph.set(t.taskId,t);
      });
      const next=[];for(const id of queue){if(anchors.has(id)||queried.has(id))continue;queried.add(id);const t=graph.get(id);if(!t||!Object.hasOwn(t,'parentTaskId'))throw new Error('父链不完整');if(t.parentTaskId)next.push(t.parentTaskId);}queue=next;
    }
  }
  for (const projectId of new Set(tasks.map(t => t.projectId))) {
    const group = tasks.filter(t => t.projectId === projectId);
    for (const [key, field, tool] of [['statuses', 'tfsId', 'project.tfs-query'], ['sprints', 'sprintId', 'project.sprint-query']]) {
      await batches(group.map(t => t[field]).filter(Boolean), async ids => result[key].push({ projectId, response: await rows(tool, { projectId, id: ids.join(',') }) }));
    }
  }
  await batches(tasks.map(t => t.projectId), async ids => result.projects.push({ response: await rows('project.query', { projectId: ids.join(',') }) }));
  await batches(tasks.map(t => t.executorId).filter(id => id && id !== identity.userId), async ids => result.members.push({ response: await rows('member.query', { userId: ids.join(',') }) }));
  return result;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const args = process.argv.slice(2), file = args[args.indexOf('--file') + 1], output = args[args.indexOf('--output') + 1];
    if (!args.includes('--file') || !args.includes('--output') || !file || !output) throw new Error('用法：collect-tb.mjs --file <Notion输入.json> --output <新建私有输出.json>');
    const config = validateConfig(readJson(privateRoot(), 'config.json'));
    const input = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const result = await collectTb(input, config, callTb, Date.now(), readJson(privateRoot(), 'project-state.json', {projects:{}}).projects);
    fs.writeFileSync(output, JSON.stringify(result), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ discoveryPages: result.discovery.pages.length, detailCount: result.details.reduce((n, b) => n + b.taskIds.length, 0) }));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
