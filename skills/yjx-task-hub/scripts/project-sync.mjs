import { adaptTasks } from './adapt.mjs';

const uuid = value => String(value).replaceAll('-', '').replace(/^.*\//, '').toLowerCase();
export function moduleAnchors(inventories, projects, parse) {
  const anchors = [];
  for (const batch of inventories) {
    const project = Object.entries(projects).find(([id]) => uuid(id) === uuid(batch.projectId))?.[1];
    if (!project) throw new Error('模块项目未绑定');
    const modules = Object.values(project.resources).filter(r => r.key.startsWith('module:'));
    if (batch.modulePages === undefined) continue;
    if (!Array.isArray(batch.modulePages) || batch.modulePages.length !== modules.length) throw new Error('模块页面读取不完整');
    const seen = new Set();
    for (const response of batch.modulePages) {
      const body = parse(response), page = body.text?.match(/<page url="https:\/\/app\.notion\.com\/p\/([a-f0-9-]+)"/i)?.[1];
      const parent = body.text?.match(/<parent-data-source url="([^"]+)"/)?.[1];
      const source = Object.values(project.resources).find(r => r.key === 'modules-source')?.id;
      if (body.truncated || body.unknown_block_count > 0 || body.unknown_block_ids?.length || !page || seen.has(uuid(page)) || !modules.some(m => uuid(m.id) === uuid(page)) || parent !== source) throw new Error('模块身份、父链或读取完整性不符');
      seen.add(uuid(page));
      const content = body.text.match(/<content>\n([\s\S]*?)\n<\/content>/)?.[1] ?? '';
      const links = [...content.matchAll(/\[TB父需求[^\]]*\]\(https:\/\/www\.teambition\.com\/task\/([a-f0-9]{24})\)/g)];
      if (links.length !== 1) throw new Error('模块需一个明确的TB父需求链接');
      anchors.push({ taskId: links[0][1], projectId: batch.projectId, moduleId: page, sourceId: Object.values(project.resources).find(r => r.key === 'tb-tasks-source')?.id });
    }
  }
  return anchors;
}

function newModuleTasks(input, projects, parse, existing, details, adapt, options) {
  const anchors = moduleAnchors(input.projectInventories ?? [], projects, parse), intakes = [], decisions = [];
  const known = new Set([...existing, ...(parse(input.notion.rows).results ?? []).map(r => r['来源标识'])]);
  const graph = new Map();
  for (const batch of input.ancestorDetails ?? []) {
    const b = parse(batch.response);
    if (!Array.isArray(batch.taskIds) || !Array.isArray(b.result) || b.nextPageToken || b.result.some(t => !batch.taskIds.includes(t.taskId))) throw new Error('父链查询范围不符');
    for (const t of b.result) { if (graph.has(t.taskId)) throw new Error('父链详情重复'); graph.set(t.taskId,t); }
  }
  for (const t of details) graph.set(t.taskId,t);
  const discovered = new Map((input.discovery?.pages ?? []).flatMap(p => parse(p.response).result ?? []).map(t => [t.taskId,t]));
  for (const [id, discovery] of discovered) {
    if (known.has(`TB:${id}`) || options.ignoredTaskIds?.includes(id)) continue;
    const discoveredTime = Math.max(Date.parse(discovery.created),Date.parse(discovery.updated || discovery.created));
    if (Number.isFinite(discoveredTime) && discoveredTime < (options.now ?? Date.now()) - (options.activeWindowDays ?? 90)*86400000) continue;
    const task = details.filter(t => t.taskId === id);
    if (task.length !== 1) { decisions.push({taskId:id,error:'新任务详情缺失或重复'}); continue; }
    const t = task[0];
    if (t.executorId !== input.identity.userId || t.isDone !== false || t.isArchived !== false) continue;
    const time = Math.max(Date.parse(t.created),Date.parse(t.updated || t.created));
    if (!Number.isFinite(time)) { decisions.push({taskId:id,error:'新任务日期未知'}); continue; }
    if (time < (options.now ?? Date.now()) - (options.activeWindowDays ?? 90)*86400000) continue;
    let parent=t.parentTaskId, found=[], seen=new Set(), unknown=false;
    while (parent) {
      if (seen.has(parent)) {unknown=true;break;} seen.add(parent);
      found=anchors.filter(a=>a.taskId===parent); if(found.length)break;
      const ancestor=graph.get(parent); if(!ancestor || !Object.hasOwn(ancestor,'parentTaskId')){unknown=true;break;} parent=ancestor.parentTaskId;
    }
    if (unknown || found.length>1 || (!anchors.length && Object.keys(projects).length)) { decisions.push({taskId:id,error:'模块父链不完整或归属不唯一'}); continue; }
    if (!found.length) continue;
    if (options.watchedTasks?.includes(id)) { decisions.push({taskId:id,error:'显式个人跟进与模块归属冲突，保留原配置待核对'}); continue; }
    const a=found[0], adapted=adapt([t])[0];
    if(!adapted?.task || adapted.warnings.length){decisions.push({taskId:id,error:'新工单映射未核实'});continue;}
    const actual=adapted.task;
    intakes.push({projectId:a.projectId,moduleId:a.moduleId,sourceId:a.sourceId,key:`TB:${id}`,properties:{'工单':actual.title,'来源标识':`TB:${id}`,'来源链接':`https://www.teambition.com/task/${id}`,'TB状态':actual.statusName,'负责人':actual.executorName,'已完成':'__NO__','已归档':'__NO__','所属模块':[`https://app.notion.com/p/${uuid(a.moduleId)}`]}});
  }
  return {intakes,decisions};
}
// Bindings contain only resource identities; current business facts come from Notion.
export function projectTaskPlans(input, projects, parse, options = {}) {
  const supplied = input.projectInventories ?? [];
  if (!Array.isArray(supplied)) throw new Error('projectInventories 必须是数组');
  const required = Object.entries(projects).filter(([, p]) => Object.values(p.resources).some(r => r.key === 'tb-tasks-source'));
  if (supplied.length !== required.length) throw new Error('缺少完整项目工单清单');
  if (!required.length) return { keys: [], changes: [], intakes: [], decisions: [] };
  const ids = new Set(), changes = [], seen = new Set();
  const details = (input.details ?? []).flatMap(b => {
    const body = parse(b.response);
    if (!Array.isArray(b.taskIds) || !Array.isArray(body.result) || body.nextPageToken || body.result.some(t => !b.taskIds.includes(t.taskId))) throw new Error('项目详情范围或分页不符');
    return body.result;
  });
  const mapped = key => (input[key] ?? []).flatMap(b => (parse(b.response).result ?? []).map(r => ({ ...r, ...(b.projectId ? { projectId: b.projectId } : {}) })));
  for (const [projectId, project] of required) {
    const batches = supplied.filter(b => uuid(b.projectId) === uuid(projectId));
    if (batches.length !== 1) throw new Error('项目清单缺失或重复');
    const batch = batches[0], source = Object.values(project.resources).find(r => r.key === 'tb-tasks-source');
    if (batch.request?.mode !== 'rows' || batch.request.data_source_url !== source.id || batch.request.filter || batch.request.filter_properties) throw new Error('项目工单需无过滤全字段读取');
    const schema = JSON.parse(parse(batch.schema).text.match(/<data-source-state>\s*([\s\S]*?)\s*<\/data-source-state>/)?.[1] ?? 'null');
    const modules = Object.values(project.resources).filter(r => r.key.startsWith('module:'));
    const moduleSource = Object.values(project.resources).find(r => r.key === 'modules-source');
    if (schema?.url !== source.id || schema.schema?.['所属模块']?.dataSourceUrl !== moduleSource?.id) throw new Error('项目工单来源或模块关联不符');
    for (const [name, type] of Object.entries({ '工单': 'title', '来源标识': 'text', '来源链接': 'url', 'TB状态': 'text', '负责人': 'text', '已完成': 'checkbox', '已归档': 'checkbox', '所属模块': 'relation' })) {
      if (schema.schema[name]?.type !== type || schema.schema[name]?.readOnly) throw new Error('项目工单字段不可写或类型不符');
    }
    const body = parse(batch.rows);
    if (!Array.isArray(body.results) || body.has_more !== false || body.next_cursor || body.truncated) throw new Error('项目工单分页不完整');
    const bound = Object.values(project.resources).filter(r => /^tb:[a-f0-9]{24}$/.test(r.key));
    if (body.results.length !== bound.length) throw new Error('已绑定项目工单缺失或出现未绑定记录，先核对来源，不重复收录');
    for (const row of body.results) {
      const key = row['来源标识'];
      if (!/^TB:[a-f0-9]{24}$/.test(key) || ids.has(key)) throw new Error('项目工单来源无效或重复');
      let related = row['所属模块']; if (typeof related === 'string') related = JSON.parse(related);
      if (!Array.isArray(related) || related.length !== 1 || !modules.some(m => uuid(m.id) === uuid(related[0]))) throw new Error('项目工单模块关系无效');
      const taskId = key.slice(3), matches = details.filter(t => t.taskId === taskId);
      if (matches.length !== 1) throw new Error('项目工单详情缺失或重复');
      const adapted = adaptTasks({ tasks: matches, statuses: mapped('statuses'), sprints: mapped('sprints'), projects: mapped('projects'), members: mapped('members'), tbUserId: input.identity.userId, tbUserName: input.identity.name })[0];
      if (!adapted?.task || adapted.warnings.length) throw new Error('项目工单状态或负责人映射未核实');
      const task = adapted.task;
      const desired = { 'TB状态': task.statusName, '负责人': task.executorName ?? '', '已完成': task.isDone ? '__YES__' : '__NO__', '已归档': task.isArchived ? '__YES__' : '__NO__', '来源链接': `https://www.teambition.com/task/${taskId}` };
      const patch = Object.fromEntries(Object.entries(desired).filter(([k, v]) => row[k] !== v));
      const pageId = uuid(row.url);
      if (!bound.some(r => r.key === `tb:${taskId}` && uuid(r.id) === pageId)) throw new Error('项目工单页面与稳定来源绑定不符');
      if (!/^[a-f0-9]{32}$/.test(pageId) || seen.has(pageId)) throw new Error('项目工单页面身份无效或重复');
      seen.add(pageId); ids.add(key);
      if (Object.keys(patch).length) changes.push({ projectId, pageId, key, patch });
    }
  }
  const adapt = tasks => adaptTasks({tasks,statuses:mapped('statuses'),sprints:mapped('sprints'),projects:mapped('projects'),members:mapped('members'),tbUserId:input.identity.userId,tbUserName:input.identity.name});
  return { keys: [...ids], changes, ...newModuleTasks(input, projects, parse, ids, details, adapt, options) };
}
