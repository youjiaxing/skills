import { adaptTasks, blankToNull } from './adapt.mjs';
import { candidateDisposition, candidateTasks, indexPages, normalizeExternalPage, normalizePageId, taskKey, validateTask } from './engine.mjs';
import { projectTaskPlans } from './project-sync.mjs';

const writableTypes = new Set(['title', 'text', 'rich_text', 'number', 'checkbox', 'select', 'multi_select', 'status', 'date', 'url', 'email', 'phone_number', 'people', 'relation', 'files']);
const computedTypes = new Set(['formula', 'rollup', 'unique_id', 'created_time', 'last_edited_time', 'created_by', 'last_edited_by', 'button']);

export function validateSyncPatch(properties, schema) {
  for (const field of Object.keys(properties)) {
    const date = /^date:(.*):(start|end|is_datetime)$/.exec(field);
    const spec = schema[date ? date[1] : field];
    if (!spec || (date && spec.type !== 'date')) throw new Error(`计划字段不属于目标可写 schema：${date ? date[1] : field}`);
  }
}

// Consume MCP results as data. Never return upstream bodies or authentication fields.
// Accepts an MCP envelope or the bare body printed by `teambition tools call ... --json`.
export function mcpJson(response) {
  if (!response || typeof response !== 'object' || Array.isArray(response) || response.isError) throw new Error('MCP 返回错误或响应缺失');
  let body = response.structuredContent;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    if (response.content === undefined) body = response;
    else {
      const text = response.content?.find(item => item.type === 'text')?.text;
      try { body = JSON.parse(text); } catch { throw new Error('MCP 响应不是有效 JSON'); }
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      (body.code !== undefined && body.code !== 200) || body.error || body.error_code || body.businessCode || body.providerErrorCode || body.retryable !== undefined ||
      (body.errorCode !== undefined && body.errorCode !== '')) {
    throw new Error('MCP 业务响应失败或形状无效');
  }
  return body;
}

function tbRows(response) {
  const body = mcpJson(response);
  // CLI detail/project/member responses omit code; mcpJson already rejects any non-200 code.
  if (!Array.isArray(body.result)) throw new Error('TB 响应缺少 result 数组');
  return body;
}

function terminalPages(pages) {
  if (!Array.isArray(pages) || !pages.length) throw new Error('缺少 TB 发现分页');
  let expected = null;
  const tokens = new Set();
  const tasks = [];
  for (const [i, page] of pages.entries()) {
    if (page.pageToken !== expected || tokens.has(expected)) throw new Error('TB 发现分页链断裂或重复');
    tokens.add(expected);
    const body = tbRows(page.response);
    if (typeof body.nextPageToken !== 'string') throw new Error('TB 发现分页缺少终止标识');
    tasks.push(...body.result);
    expected = body.nextPageToken;
    if (expected === '' && i !== pages.length - 1) throw new Error('TB 终止页后仍有额外分页');
  }
  if (expected !== '') throw new Error('TB 发现分页尚未到终点');
  return tasks;
}

export function notionInventory(notion, config) {
  const source = mcpJson(notion?.schema);
  let state;
  try { state = JSON.parse(source.text?.match(/<data-source-state>\s*([\s\S]*?)\s*<\/data-source-state>/)?.[1]); }
  catch { throw new Error('Notion schema 缺少可解析的 data-source-state'); }
  // Some Notion MCP hosts omit the top-level id; the data-source-state url is the binding evidence.
  if ((source.id !== undefined && source.id !== config.notionDataSourceId) || state?.url !== config.notionDataSourceId) throw new Error('Notion 数据源绑定不符');
  const schema = state.schema;
  for (const [name, type] of Object.entries({ '任务': 'title', '个人状态': 'status', '来源标识': 'text', '来源状态': 'text', '来源链接': 'url' })) {
    if (schema?.[name]?.type !== type || schema[name].readOnly) throw new Error(`Notion 字段类型不符：${name}`);
  }
  if (schema['迭代'] && (schema['迭代'].type !== 'text' || schema['迭代'].readOnly)) throw new Error('Notion 字段类型不符：迭代');
  const writableSchema = {};
  for (const [name, spec] of Object.entries(schema)) {
    if (spec?.readOnly || computedTypes.has(spec?.type)) continue;
    if (!writableTypes.has(spec?.type)) throw new Error(`Notion 属性可写性未核实：${name}`);
    writableSchema[name] = spec;
  }
  const request = notion.request;
  if (request?.mode !== 'rows' || request.data_source_url !== config.notionDataSourceId || request.filter != null || request.filter_properties != null) {
    throw new Error('批量入口需要无过滤、未裁剪字段的 Notion rows 请求');
  }
  const body = mcpJson(notion.rows);
  if (!Array.isArray(body.results) || body.has_more !== false || body.truncated === true || body.next_cursor) throw new Error('Notion rows 尚未完整读取');
  const pages = body.results.map(row => {
    let id;
    try {
      const url = new URL(row.url);
      if (!['app.notion.com', 'www.notion.so', 'notion.so'].includes(url.hostname)) throw new Error();
      id = url.pathname.match(/([a-f0-9]{32}|[a-f0-9-]{36})\/?$/i)?.[1];
      normalizePageId(id);
    } catch { throw new Error('Notion 页面 URL 无法提取页面 ID'); }
    const properties = {};
    for (const [name, spec] of Object.entries(writableSchema)) {
      const fields = spec.type === 'date' ? [`date:${name}:start`, `date:${name}:end`, `date:${name}:is_datetime`] : [name];
      for (const field of fields) properties[field] = row[field === 'url' || field === 'id' ? `userDefined:${field}` : field] ?? null;
    }
    return { pageId: id, properties };
  });
  // Validate all pages before changing the coordinator's current inventory.
  indexPages(pages.map(normalizeExternalPage));
  return { pages, hasIteration: Boolean(schema['迭代']), writableSchema };
}

function mappedRows(batches, label, errors, projectScoped = false) {
  if (!Array.isArray(batches)) throw new Error(`${label} 必须是响应批次数组`);
  const rows = [];
  for (const batch of batches) {
    try {
      const body = tbRows(batch.response);
      // CLI omits nextPageToken on the last page; a non-empty token means more pages remain.
      if (body.nextPageToken !== undefined && body.nextPageToken !== '') throw new Error('映射查询尚未完整读取；请使用精确 ID 查询');
      if (projectScoped && (typeof batch.projectId !== 'string' || !batch.projectId)) throw new Error('映射缺少项目 ID');
      for (const row of body.result) {
        if (projectScoped && row.projectId != null && row.projectId !== batch.projectId) throw new Error('映射项目 ID 不符');
      }
      rows.push(...body.result.map(row => projectScoped ? { ...row, projectId: batch.projectId } : row));
    } catch { errors.push({ source: label, projectId: batch.projectId ?? null, error: '映射响应失败、未到终点或项目不符' }); }
  }
  return rows;
}

// 身份只核对 userId 与姓名；user.me 等原始响应含其他个人或认证字段，不应进入批量输入文件。
function identityInput(identity) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) throw new Error('identity 须为 {userId, name}');
  const extra = Object.keys(identity).filter(key => key !== 'userId' && key !== 'name');
  if (extra.length) throw new Error('identity 只接受 {userId, name}，不要传入身份接口的原始响应或其他字段');
  return identity;
}

export function prepareSyncInput(input, config, entries, projectBindings = {}) {
  const identity = identityInput(input.identity);
  if (identity.userId !== config.tbUserId || typeof identity.name !== 'string' || !identity.name.trim()) throw new Error('TB 身份与绑定不符或姓名未核实');
  if (typeof input.autoCompleteOnTbEnd !== 'boolean' || input.autoCompleteOnTbEnd !== (config.autoCompleteOnTbEnd === true)) throw new Error('同步策略与配置不符');
  const inventory = notionInventory(input.notion, config);
  const index = indexPages(inventory.pages.map(normalizeExternalPage));
  const projectTasks = projectTaskPlans(input, projectBindings, mcpJson, config);
  if (projectTasks.intakes.length || projectTasks.decisions.length) throw new Error('项目新工单尚未完成收录或有归属待决，先处理项目计划');
  if (projectTasks.changes.length) throw new Error('项目工单有变化，先按项目写入协议刷新并回读，再提交完整同步');
  if (projectTasks.keys.some(key => index.has(key) || config.watchedTasks.includes(key.slice(3)))) throw new Error('项目工单与个人清单重复跟踪，先核对归属');
  if (input.discovery?.request?.roleTypes !== 'executor' || input.discovery.request.tql !== 'isDone = false AND isArchived = false') throw new Error('TB 发现查询范围不符');
  const discovered = terminalPages(input.discovery.pages).map(blankToNull);
  const readErrors = [];
  const statuses = mappedRows(input.statuses, 'statuses', readErrors, true);
  const sprints = mappedRows(input.sprints, 'sprints', readErrors, true);
  const projects = mappedRows(input.projects, 'projects', readErrors);
  const members = mappedRows(input.members, 'members', readErrors);
  const candidateErrors = [];
  const candidates = [];
  const seen = new Set();
  for (const [discoveryIndex, raw] of discovered.entries()) {
    if (projectTasks.keys.includes(`TB:${raw?.taskId}`)) continue;
    try {
      const task = { id: raw?.taskId, title: raw?.content, executorId: raw?.executorId, isDone: raw?.isDone, isArchived: raw?.isArchived, createdAt: raw?.created, updatedAt: raw?.updated };
      if (raw?.parentTaskId != null) task.parentId = raw.parentTaskId;
      const disposition = candidateDisposition(task, config, index, entries);
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      if (['candidate', 'unknown'].includes(disposition)) {
        const matches = statuses.filter(s => s.projectId === raw.projectId && s.id === raw.tfsId);
        if (matches.length !== 1 || typeof matches[0].name !== 'string' || !matches[0].name.trim()) throw new Error('候选状态名称未唯一匹配');
        task.statusName = matches[0].name;
        validateTask(task);
      }
      candidates.push(task);
    } catch (error) {
      candidateErrors.push({ key: typeof raw?.taskId === 'string' && /^[a-f0-9]{24}$/.test(raw.taskId) ? taskKey(raw.taskId) : null, discoveryIndex, error: error.message });
    }
  }
  // A partial candidate list must never declare candidatesChecked.
  const candidateResult = candidateErrors.length ? null : candidateTasks(candidates, config, index, entries);
  const required = new Set([...index.keys(), ...config.watchedTasks.map(taskKey), ...(candidateResult?.autoIntakeIds ?? []).map(taskKey)]);
  if (!Array.isArray(input.details)) throw new Error('details 必须是响应批次数组');
  const details = [];
  for (const batch of input.details) {
    try {
      if (!Array.isArray(batch.taskIds) || !batch.taskIds.length) throw new Error();
      batch.taskIds.forEach(taskKey);
      const body = tbRows(batch.response);
      if (body.result.some(row => !batch.taskIds.includes(row.taskId))) throw new Error();
      details.push(...body.result);
    } catch { readErrors.push({ source: 'details', error: '详情响应失败或返回了请求范围外任务' }); }
  }
  const results = adaptTasks({ tasks: details.filter(t => required.has(`TB:${t.taskId}`)), statuses, sprints, members, projects, tbUserId: config.tbUserId, tbUserName: identity.name });
  const resultIds = new Set(results.map(r => r.id));
  for (const key of required) if (!resultIds.has(key.slice(3))) results.push({ id: key.slice(3), error: '缺少本轮唯一匹配的任务详情' });
  for (const result of results) {
    if (!result.task) continue;
    if (!inventory.hasIteration) {
      delete result.task.iteration;
      result.warnings = result.warnings.filter(w => !w.startsWith('迭代：'));
    }
    if (candidateResult?.autoIntakeIds.includes(result.id)) {
      try {
        const latest = candidateDisposition(result.task, config, index, entries);
        const discoveredTask = candidates.find(t => t.id === result.id);
        if (latest !== 'candidate' || (result.task.parentId ?? null) !== (discoveredTask.parentId ?? null)) throw new Error();
      } catch { delete result.task; result.error = '新候选详情已不在自动收录范围或父任务已变化'; }
    }
  }
  // A missing or regrouped detail leaves the automatic intake partition unproven.
  // Keep tracked refreshes independent; refresh discovery before creating any new item.
  const automaticIds = new Set(candidateResult?.autoIntakeIds ?? []);
  if (results.some(result => automaticIds.has(result.id) && result.error)) {
    for (const result of results) {
      if (!automaticIds.has(result.id) || !result.task) continue;
      delete result.task;
      result.error = '本轮新候选详情不完整或分组已变化，重读发现列表后重算';
    }
  }
  return { identity: { userId: identity.userId, name: identity.name }, inventory, candidates, candidateResult, candidateErrors, readErrors, results };
}
