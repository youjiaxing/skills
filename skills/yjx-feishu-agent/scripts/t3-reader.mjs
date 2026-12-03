import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_HISTORY_PAGES = 40;
const HISTORY_CLOCK_SLACK_MS = 10 * 60 * 1000;

const itemTime = item => item.completedAt ?? item.updatedAt ?? item.startedAt ?? null;
const ownItemTime = item => item.type === 'subagent'
  ? (item.startedAt ?? null)
  : (item.completedAt ?? item.updatedAt ?? item.startedAt ?? null);
const timeValue = value => { const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : null; };

function codedError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isTargetUserItem(item, record) {
  if (item?.type !== 'user_message') return false;
  return record.turnId ? item.runId === record.turnId : item.text === record.wireMessage;
}

function isTopLevelFailureOrInterruptForRun(item, runId) {
  if (!item || item.runId !== runId) return false;
  if (item.type === 'run_interrupt_result') return true;
  return item.type === 'error' && item.parentItemId == null;
}

function normalizeRun(run) {
  return {
    id: run.id,
    threadId: run.threadId,
    ordinal: run.ordinal ?? null,
    status: run.status,
    userMessageId: run.userMessageId ?? null,
    startedAt: run.startedAt ?? null,
    completedAt: run.completedAt ?? null,
    delegatedCompletion: run.delegatedCompletion ?? null,
    ...(run.requestedAt !== undefined ? { requestedAt: run.requestedAt } : {}),
    ...(run.firstSequence !== undefined ? { firstSequence: run.firstSequence } : {}),
    ...(run.inferred !== undefined ? { inferred: run.inferred } : {}),
  };
}

function normalizeSubagent(subagent) {
  return {
    id: subagent.id,
    runId: subagent.runId ?? null,
    origin: subagent.origin ?? null,
    status: subagent.status ?? null,
    childThreadId: subagent.childThreadId ?? null,
    result: subagent.result ?? null,
    cancelledRunId: subagent.cancelledRunId ?? null,
    completionWake: subagent.completionWake ?? null,
    completionDelivery: subagent.completionDelivery ?? null,
    completedAt: subagent.completedAt ?? null,
  };
}

// Runs older than the bounded window are not listed with a status. The window
// always includes queued and active runs, so an absent run has ended; infer its
// end state from its last top-level item. Nested or recoverable error items
// (parentItemId set, or followed by more work) do not mark the run failed.
function inferOlderRun(record, runId, items, windowRuns) {
  const ownEntries = [];
  items.forEach((item, sequence) => {
    if (item.runId === runId) ownEntries.push({ item, sequence });
  });
  if (!ownEntries.length) return null;
  const lastOwn = Math.max(...ownEntries.map(({ item }) => timeValue(ownItemTime(item)) ?? 0));
  const later = windowRuns.some(run => {
    if (run.id === runId) return false;
    const started = timeValue(run.startedAt ?? run.requestedAt);
    return started !== null && started >= lastOwn;
  });
  if (!later) return null;
  const own = ownEntries.map(entry => entry.item);
  const last = own.filter(item => item.parentItemId == null && item.type !== 'checkpoint').at(-1);
  const interrupted = own.some(item => item.type === 'run_interrupt_result' && item.status === 'interrupted') ||
    (last?.type === 'error' && last.status === 'interrupted');
  const failed = last?.type === 'error' && last.status === 'failed';
  const startTimes = ownEntries
    .map(({ item }) => timeValue(item.startedAt ?? ownItemTime(item)))
    .filter(time => time !== null);
  const startedAt = startTimes.length
    ? new Date(Math.min(...startTimes)).toISOString()
    : new Date(lastOwn).toISOString();
  return {
    id: runId,
    threadId: record.threadId,
    ordinal: null,
    status: interrupted ? 'interrupted' : failed ? 'failed' : 'completed',
    userMessageId: null,
    startedAt,
    completedAt: new Date(lastOwn).toISOString(),
    delegatedCompletion: null,
    firstSequence: ownEntries[0].sequence,
    inferred: true,
  };
}

// T3 hides every item of rolled-back runs and of cancelled queued turns. A
// submitted run absent from the window whose items are missing from all history
// since its lower bound, while a non-ancestor later run has started, was
// cancelled or rolled back.
function inferHiddenRun(record, runId, windowRuns, { eligible, lowerBound, excludeRunIds }) {
  if (!eligible || lowerBound === null) return null;
  const later = windowRuns
    .filter(run => !excludeRunIds.has(run.id))
    .map(run => timeValue(run.startedAt ?? run.requestedAt))
    .filter(time => time !== null && time >= lowerBound);
  if (!later.length) return null;
  return {
    id: runId,
    threadId: record.threadId,
    ordinal: null,
    status: 'cancelled',
    userMessageId: null,
    startedAt: null,
    completedAt: new Date(Math.min(...later)).toISOString(),
    delegatedCompletion: null,
    inferred: true,
  };
}

function collectSeedSubagents(record) {
  const map = new Map();
  if (Array.isArray(record.trackedSubagents)) {
    for (const entry of record.trackedSubagents) {
      if (typeof entry === 'string' && entry) {
        map.set(entry, { id: entry, runId: null });
      } else if (entry && typeof entry.id === 'string' && entry.id) {
        map.set(entry.id, { id: entry.id, runId: entry.runId ?? null });
      }
    }
  }
  if (Array.isArray(record.trackedSubagentIds)) {
    for (const id of record.trackedSubagentIds) {
      if (typeof id === 'string' && id && !map.has(id)) {
        map.set(id, { id, runId: null });
      }
    }
  }
  return map;
}

function discoverChainForInference({ record, rootRunId, subagents, subagentItems, notifications, wakeMessages }) {
  const chainRunIds = new Set();
  if (rootRunId) chainRunIds.add(rootRunId);
  if (Array.isArray(record.trackedRunIds)) {
    for (const runId of record.trackedRunIds) {
      if (typeof runId === 'string' && runId) chainRunIds.add(runId);
    }
  }
  const seedSubagents = collectSeedSubagents(record);
  const chainSubagentIds = new Set(seedSubagents.keys());
  for (const entry of seedSubagents.values()) {
    if (entry.runId) chainRunIds.add(entry.runId);
  }

  const subagentById = new Map(subagents.map(s => [s.id, s]));
  const subagentItemById = new Map();
  for (const si of subagentItems) {
    if (si.subagentId) subagentItemById.set(si.subagentId, si);
  }

  const parentRunEdges = new Map(); // childRunId -> Set<parentRunId>
  const triggerSubagents = new Map(); // childRunId -> Set<subagentId>
  const addParentRun = (childRunId, parentRunId) => {
    if (!childRunId || !parentRunId || childRunId === parentRunId) return;
    let set = parentRunEdges.get(childRunId);
    if (!set) { set = new Set(); parentRunEdges.set(childRunId, set); }
    set.add(parentRunId);
  };
  const addTriggerSubagent = (childRunId, subagentId) => {
    if (!childRunId || !subagentId) return;
    let set = triggerSubagents.get(childRunId);
    if (!set) { set = new Set(); triggerSubagents.set(childRunId, set); }
    set.add(subagentId);
  };

  let changed = true;
  while (changed) {
    changed = false;
    for (const s of subagents) {
      if (s.origin !== 'app_owned') continue;
      if (s.runId && chainRunIds.has(s.runId) && !chainSubagentIds.has(s.id)) {
        chainSubagentIds.add(s.id);
        changed = true;
      }
      if (chainSubagentIds.has(s.id)) {
        if (s.runId && !chainRunIds.has(s.runId)) {
          chainRunIds.add(s.runId);
          changed = true;
        }
        const obs = s.completionDelivery?.observedByRunId;
        if (typeof obs === 'string' && obs && obs !== s.runId) {
          if (!chainRunIds.has(obs)) {
            chainRunIds.add(obs);
            changed = true;
          }
          addParentRun(obs, s.runId);
          addTriggerSubagent(obs, s.id);
        }
      }
    }
    for (const si of subagentItems) {
      if (si.origin !== 'app_owned' || !si.subagentId) continue;
      if (si.runId && chainRunIds.has(si.runId) && !chainSubagentIds.has(si.subagentId)) {
        chainSubagentIds.add(si.subagentId);
        changed = true;
      }
      if (chainSubagentIds.has(si.subagentId) && si.runId && !chainRunIds.has(si.runId)) {
        chainRunIds.add(si.runId);
        changed = true;
      }
    }
    for (const n of notifications) {
      if (!n.runId) continue;
      const matched = n.taskIds.filter(id => chainSubagentIds.has(id));
      if (!matched.length) continue;
      if (!chainRunIds.has(n.runId)) {
        chainRunIds.add(n.runId);
        changed = true;
      }
      for (const tid of matched) {
        const sub = subagentById.get(tid) ?? subagentItemById.get(tid) ?? seedSubagents.get(tid);
        addParentRun(n.runId, sub?.runId ?? null);
        addTriggerSubagent(n.runId, tid);
      }
    }
    for (const wm of wakeMessages) {
      if (!wm.runId) continue;
      const matched = wm.taskIds.filter(id => chainSubagentIds.has(id));
      const parentMatched = Boolean(wm.parentRunId && chainRunIds.has(wm.parentRunId));
      if (!parentMatched && !matched.length) continue;
      if (!chainRunIds.has(wm.runId)) {
        chainRunIds.add(wm.runId);
        changed = true;
      }
      if (wm.parentRunId) addParentRun(wm.runId, wm.parentRunId);
      for (const tid of matched) {
        const sub = subagentById.get(tid) ?? subagentItemById.get(tid) ?? seedSubagents.get(tid);
        addParentRun(wm.runId, sub?.runId ?? wm.parentRunId ?? null);
        addTriggerSubagent(wm.runId, tid);
      }
    }
  }

  const ancestorsOf = runId => {
    const visited = new Set([runId]);
    const queue = [...(parentRunEdges.get(runId) ?? [])];
    while (queue.length) {
      const current = queue.shift();
      if (!current || visited.has(current)) continue;
      visited.add(current);
      for (const parent of parentRunEdges.get(current) ?? []) {
        if (!visited.has(parent)) queue.push(parent);
      }
    }
    return visited;
  };

  const lowerBoundFor = (runId, runsById) => {
    const times = [];
    for (const tid of triggerSubagents.get(runId) ?? []) {
      const sub = subagentById.get(tid) ?? subagentItemById.get(tid);
      const t = timeValue(sub?.completedAt);
      if (t !== null) times.push(t);
    }
    for (const parentId of parentRunEdges.get(runId) ?? []) {
      const parentRun = runsById.get(parentId);
      const t = timeValue(parentRun?.completedAt);
      if (t !== null) times.push(t);
    }
    return times.length ? Math.max(...times) : null;
  };

  return { chainRunIds, ancestorsOf, lowerBoundFor };
}

// Normalize turn items into the run/message shape consumed by applyT3Projection.
// Turn items keep assistant `phase`, which the full snapshot's messages omit.
export function normalizeT3Items(
  record,
  windowRuns,
  items,
  {
    historyExhausted = false,
    coveredToTargetUser = false,
    thread = null,
    subagents = [],
    projectionMessages = [],
    observationBatchId = null,
  } = {},
) {
  const messages = [];
  const subagentItems = [];
  const notifications = [];
  const errors = [];
  const interrupts = [];
  const cancelledTaskCalls = [];

  items.forEach((item, sequence) => {
    if (!item || typeof item !== 'object') return;
    if ((item.type === 'user_message' || item.type === 'assistant_message') && typeof item.text === 'string') {
      messages.push({
        threadId: item.threadId ?? record.threadId,
        runId: item.runId,
        role: item.type === 'user_message' ? 'user' : 'assistant',
        text: item.text,
        streaming: item.streaming === true || item.status === 'running',
        phase: item.phase,
        createdAt: item.startedAt ?? item.completedAt ?? item.updatedAt,
        sequence,
      });
      return;
    }
    if (item.type === 'subagent') {
      subagentItems.push({
        runId: item.runId ?? null,
        subagentId: item.subagentId ?? null,
        origin: item.origin ?? null,
        status: item.status ?? null,
        childThreadId: item.childThreadId ?? null,
        result: item.result ?? null,
        completedAt: item.completedAt ?? null,
      });
      return;
    }
    if (item.type === 'notification' && item.source?.kind === 'delegated_task') {
      const src = item.source;
      const taskIds = Array.isArray(src.taskIds)
        ? src.taskIds.filter(id => typeof id === 'string' && id)
        : Array.isArray(item.taskIds)
          ? item.taskIds.filter(id => typeof id === 'string' && id)
          : typeof src.taskId === 'string' && src.taskId
            ? [src.taskId]
            : typeof item.taskId === 'string' && item.taskId
              ? [item.taskId]
              : [];
      notifications.push({
        runId: item.runId ?? null,
        kind: 'delegated_task',
        taskIds,
        childThreadId: src.childThreadId ?? item.childThreadId ?? null,
        outcome: src.outcome ?? item.outcome ?? null,
        summary: item.summary ?? src.summary ?? item.text ?? null,
      });
      return;
    }
    if (item.type === 'error' && item.parentItemId == null) {
      errors.push({
        runId: item.runId ?? null,
        status: item.status ?? null,
        title: item.title ?? null,
        failureClass: item.failure?.class ?? null,
        message: item.failure?.message ?? item.message ?? null,
        code: item.failure?.code ?? null,
        resetAt: item.failure?.resetAt ?? null,
        createdAt: item.completedAt ?? item.startedAt ?? item.updatedAt ?? item.createdAt ?? null,
        sequence,
      });
      return;
    }
    if (item.type === 'run_interrupt_result') {
      interrupts.push({
        runId: item.runId ?? null,
        status: item.status ?? null,
        title: item.title ?? null,
        message: item.message ?? item.reason ?? null,
        createdAt: item.completedAt ?? item.startedAt ?? item.updatedAt ?? item.createdAt ?? null,
        sequence,
      });
      return;
    }
    if (
      item.type === 'dynamic_tool' &&
      item.status === 'completed' &&
      item.runId != null &&
      item.output?.isError !== true &&
      typeof item.toolName === 'string' &&
      /(?:^|[._])task_cancel$/.test(item.toolName) &&
      typeof item.input?.taskId === 'string' &&
      item.input.taskId.trim()
    ) {
      cancelledTaskCalls.push({ runId: item.runId, taskId: item.input.taskId.trim() });
    }
  });

  const normalizedSubagentsMap = new Map();
  if (Array.isArray(subagents)) {
    for (const s of subagents) {
      if (!s || typeof s.id !== 'string' || !s.id) continue;
      normalizedSubagentsMap.set(s.id, normalizeSubagent(s));
    }
  }
  const normalizedSubagents = [...normalizedSubagentsMap.values()];

  const wakeMessages = [];
  if (Array.isArray(projectionMessages)) {
    for (const msg of projectionMessages) {
      if (!msg || msg.delegatedCompletion == null) continue;
      const dc = msg.delegatedCompletion;
      wakeMessages.push({
        runId: msg.runId ?? dc.runId ?? null,
        parentRunId: dc.parentRunId ?? null,
        generation: dc.generation ?? null,
        taskIds: Array.isArray(dc.taskIds) ? dc.taskIds.filter(id => typeof id === 'string' && id) : [],
      });
    }
  }

  const windowRunsForThread = windowRuns.filter(run => run.threadId === record.threadId).map(normalizeRun);
  const runs = [...windowRunsForThread];
  const runsById = new Map(runs.map(run => [run.id, run]));

  const rootRunId = record.turnId ?? items.find(item => isTargetUserItem(item, record))?.runId ?? null;
  const { chainRunIds, ancestorsOf, lowerBoundFor } = discoverChainForInference({
    record,
    rootRunId,
    subagents: normalizedSubagents,
    subagentItems,
    notifications,
    wakeMessages,
  });

  // First pass: infer absent runs that have at least one item in history.
  for (const runId of chainRunIds) {
    if (runsById.has(runId)) continue;
    const inferred = inferOlderRun(record, runId, items, windowRunsForThread);
    if (inferred) {
      runs.push(inferred);
      runsById.set(runId, inferred);
    }
  }

  // Second pass: infer absent zero-item runs (hidden cancelled / rolled-back runs).
  for (const runId of chainRunIds) {
    if (runsById.has(runId)) continue;
    if (items.some(item => item.runId === runId)) continue;
    let inferred = null;
    if (runId === rootRunId) {
      inferred = inferHiddenRun(record, runId, windowRunsForThread, {
        eligible: Boolean(record.turnId && historyExhausted),
        lowerBound: timeValue(record.createdAt),
        excludeRunIds: new Set([runId]),
      });
    } else {
      const lowerBound = lowerBoundFor(runId, runsById);
      inferred = inferHiddenRun(record, runId, windowRunsForThread, {
        eligible: Boolean(historyExhausted || coveredToTargetUser),
        lowerBound,
        excludeRunIds: ancestorsOf(runId),
      });
    }
    if (inferred) {
      runs.push(inferred);
      runsById.set(runId, inferred);
    }
  }

  return {
    thread: {
      id: record.threadId,
      archivedAt: thread?.archivedAt ?? null,
      deletedAt: thread?.deletedAt ?? null,
    },
    runs,
    messages,
    subagents: normalizedSubagents,
    subagentItems,
    notifications,
    wakeMessages,
    errors,
    interrupts,
    cancelledTaskCalls,
    historyExhausted,
    coveredToTargetUser,
    ...(observationBatchId ? { observationBatchId } : {}),
  };
}

// Use the public read API and a short-lived least-privilege session. Tokens
// stay in memory; compiled application modules and auth databases are not APIs.
// Read only the bounded recent window and page back through history to the
// target run, so the size of the whole thread never limits observation.
export function createT3Reader({
  run,
  fetchImpl = fetch,
  readRuntime = async file => JSON.parse(await readFile(file, 'utf8')),
  now = Date.now,
  maxPages = MAX_HISTORY_PAGES,
  maxTotalBytes = MAX_TOTAL_BYTES,
} = {}) {
  const cache = new Map();
  return async function readProjection(record, { timeoutMs = 15000 } = {}) {
    const baseDir = record.t3BaseDir ?? process.env.T3CODE_HOME ?? path.join(os.homedir(), '.t3');
    const trackedRunKey = Array.isArray(record.trackedRunIds) ? record.trackedRunIds.join(',') : '';
    const trackedSubKey = Array.isArray(record.trackedSubagents)
      ? record.trackedSubagents.map(s => (typeof s === 'string' ? s : s?.id ?? '')).join(',')
      : Array.isArray(record.trackedSubagentIds) ? record.trackedSubagentIds.join(',') : '';
    const key = JSON.stringify([record.t3Command, baseDir, record.threadId, record.turnId ?? record.wireMessage ?? null, trackedRunKey, trackedSubKey]);
    const previous = cache.get(key);
    if (previous && (previous.pending || previous.expires > now())) return previous.promise;
    const observationBatchId = randomUUID();
    const deadline = now() + timeoutMs;
    const remaining = () => Math.max(1, deadline - now());
    const promise = (async () => {
      let session;
      const extra = ['--base-dir', baseDir];
      try {
        const runtime = await readRuntime(path.join(baseDir, 'userdata', 'server-runtime.json'));
        const origin = new URL(runtime.origin);
        if (!['http:', 'https:'].includes(origin.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)) {
          throw new Error('T3 local runtime unavailable');
        }
        const issued = await run(
          record.t3Command,
          ['auth', 'session', 'issue', '--scope', 'orchestration:read', '--ttl', '1m', '--label', 'yjx-feishu-observer', '--json', ...extra],
          undefined,
          { timeoutMs: remaining() },
        );
        session = issued.data;
        if (issued.code !== 0 || !session?.token || !session.sessionId) throw new Error('T3 read session unavailable');
        let totalBytes = 0;
        const getJson = async url => {
          if (now() >= deadline) throw new Error('T3 run query deadline exceeded');
          const response = await fetchImpl(url, {
            headers: { Authorization: `Bearer ${session.token}`, 'x-t3-orchestration-protocol': '2' },
            signal: AbortSignal.timeout(remaining()),
            redirect: 'error',
          });
          if (!response.ok) throw new Error('T3 run query unavailable');
          let bytes = 0;
          const chunks = [];
          for await (const chunk of response.body) {
            bytes += chunk.byteLength;
            if (bytes > MAX_RESPONSE_BYTES) {
              await response.body.cancel?.().catch(() => {});
              throw codedError('T3 run query response exceeded limit', 'T3_RESPONSE_TOO_LARGE');
            }
            if (totalBytes + bytes > maxTotalBytes) {
              await response.body.cancel?.().catch(() => {});
              throw codedError('T3 run query exceeded limit', 'T3_HISTORY_BUDGET_EXCEEDED');
            }
            chunks.push(Buffer.from(chunk));
          }
          totalBytes += bytes;
          return JSON.parse(Buffer.concat(chunks).toString('utf8'));
        };
        const threadPath = `/api/orchestration/threads/${encodeURIComponent(record.threadId)}`;
        const bounded = await getJson(new URL(`${threadPath}/bounded`, origin));
        const projection = bounded?.projection;
        if (projection?.thread?.id !== record.threadId || !Array.isArray(projection.runs) || !Array.isArray(projection.turnItems)) {
          throw new Error('T3 run query identity unavailable');
        }
        const windowRuns = projection.runs;
        const projectionMessages = Array.isArray(projection.messages) ? projection.messages : [];
        const subagentsById = new Map();
        const mergeSubagents = (list, preferExisting) => {
          if (!Array.isArray(list)) return;
          for (const s of list) {
            if (!s || typeof s.id !== 'string' || !s.id) continue;
            if (preferExisting && subagentsById.has(s.id)) continue;
            subagentsById.set(s.id, s);
          }
        };
        mergeSubagents(projection.subagents, false);

        let items = [...projection.turnItems];
        const target = record.turnId
          ? windowRuns.find(item => item.id === record.turnId && item.threadId === record.threadId)
          : null;

        const knownRunIds = new Set();
        if (record.turnId) knownRunIds.add(record.turnId);
        if (Array.isArray(record.trackedRunIds)) {
          for (const runId of record.trackedRunIds) {
            if (typeof runId === 'string' && runId) knownRunIds.add(runId);
          }
        }
        for (const entry of collectSeedSubagents(record).values()) {
          if (entry.runId) knownRunIds.add(entry.runId);
        }

        const hasChainSubagents =
          (Array.isArray(record.trackedSubagents) && record.trackedSubagents.length > 0) ||
          (Array.isArray(record.trackedSubagentIds) && record.trackedSubagentIds.length > 0) ||
          [...subagentsById.values()].some(s => s.origin === 'app_owned' && s.runId && knownRunIds.has(s.runId)) ||
          items.some(item => item.type === 'subagent' && item.origin === 'app_owned' && item.runId && knownRunIds.has(item.runId));
        const multiRunChain = knownRunIds.size > 1 || (Array.isArray(record.trackedRunIds) && record.trackedRunIds.length > 1);
        const targetEnded = target ? Number.isFinite(Date.parse(target.completedAt)) : false;

        let pagingMode = 'none';
        if (!target || hasChainSubagents || multiRunChain) {
          pagingMode = 'required';
        } else if (!targetEnded) {
          pagingMode = 'none';
        } else if (target.status === 'rolled_back' || (target.status === 'cancelled' && target.startedAt == null)) {
          pagingMode = 'none';
        } else if (['failed', 'interrupted', 'cancelled'].includes(target.status)) {
          pagingMode = items.some(item => isTopLevelFailureOrInterruptForRun(item, target.id)) ? 'none' : 'detail';
        } else if (target.status === 'completed') {
          pagingMode = 'required';
        }

        // The request's items cannot predate its submission; stop paging there.
        const submitted = timeValue(record.createdAt);
        const floor = submitted === null ? null : submitted - HISTORY_CLOCK_SLACK_MS;
        let cursor = bounded.hasMoreHistory ? bounded.historyCursor : null;
        let pages = 0;
        let historyExhausted = !cursor;
        const shouldContinue = () => {
          if (!cursor || pagingMode === 'none') return false;
          if (items.some(item => isTargetUserItem(item, record))) return false;
          if (pagingMode === 'detail' && target && items.some(item => isTopLevelFailureOrInterruptForRun(item, target.id))) {
            return false;
          }
          return true;
        };

        while (shouldContinue()) {
          try {
            if (pages >= maxPages) throw codedError('T3 run history budget exhausted', 'T3_HISTORY_BUDGET_EXCEEDED');
            const page = await getJson(new URL(`${threadPath}/history?cursor=${encodeURIComponent(cursor)}`, origin));
            pages++;
            if (!Array.isArray(page?.items)) throw new Error('T3 run history unavailable');
            mergeSubagents(page.subagents, true);
            const seen = new Set(items.map(item => item.id));
            const older = page.items
              .map(entry => entry?.item)
              .filter(item => item && item.threadId === record.threadId && !seen.has(item.id));
            items = [...older, ...items];
            cursor = page.hasMoreHistory ? page.nextCursor : null;
            // Pages prepend the interrupt requests behind their results; those can be far older.
            const oldest = older
              .filter(item => item.type !== 'run_interrupt_request')
              .map(item => timeValue(item.startedAt ?? itemTime(item)))
              .filter(time => time !== null);
            if (!cursor || (floor !== null && oldest.length && Math.min(...oldest) < floor)) {
              historyExhausted = true;
              cursor = null;
            }
          } catch (error) {
            if (
              pagingMode === 'detail' &&
              (error?.code === 'T3_HISTORY_BUDGET_EXCEEDED' || error?.code === 'T3_RESPONSE_TOO_LARGE')
            ) {
              break;
            }
            throw error;
          }
        }
        const coveredToTargetUser = items.some(item => isTargetUserItem(item, record));
        return normalizeT3Items(record, windowRuns, items, {
          historyExhausted,
          coveredToTargetUser,
          thread: projection.thread,
          subagents: [...subagentsById.values()],
          projectionMessages,
          observationBatchId,
        });
      } finally {
        if (session?.sessionId) {
          try {
            await run(record.t3Command, ['auth', 'session', 'revoke', session.sessionId, ...extra], undefined, { timeoutMs: 3000 });
          } catch { /* The read-only token also expires after one minute. */ }
        }
      }
    })();
    const entry = { promise, expires: now() + 2000, pending: true };
    cache.set(key, entry);
    try { return await promise; }
    catch { cache.delete(key); throw new Error('T3 run observation unavailable'); }
    finally {
      entry.pending = false;
      entry.expires = now() + 2000;
      for (const [k, value] of cache) if (value.expires < now()) cache.delete(k);
      while (cache.size > 16) cache.delete(cache.keys().next().value);
    }
  };
}
