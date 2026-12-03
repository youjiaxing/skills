import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readRecord, reserveRecord, saveRecord, validateRequestId } from './state.mjs';
import { validateThreadId } from './codex.mjs';
import { createT3Reader } from './t3-reader.mjs';

const TERMINAL = new Set(['completed', 'failed', 'interrupted']);
const KNOWN_FAILURE_CLASSES = new Set([
  'usage_limit',
  'provider_error',
  'transport_error',
  'permission_error',
  'validation_error',
]);

const validTime = value => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

// The CLI owns local authentication. Never read, log, or persist its credentials.
export function runT3(command, args, message, { timeoutMs, signal } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(command[0], [...command.slice(1), ...args], {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', T3CODE_DESKTOP_CLI_LAUNCHER: '1' },
    });
    let output = '', failed = false;
    const timer = timeoutMs ? setTimeout(() => { child.kill(); reject(new Error('T3 read timeout')); }, timeoutMs) : undefined;
    const onAbort = () => { child.kill(); reject(new Error('T3 request observation stopped')); };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer?.unref();
    child.on('error', () => { clearTimeout(timer); reject(new Error('T3 CLI unavailable')); });
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stderr.resume(); // Raw CLI errors can include private local state.
    child.stdout.on('data', bytes => {
      output += bytes.toString('utf8');
      if (Buffer.byteLength(output) > 16 * 1024 * 1024) { failed = true; child.kill(); }
    });
    child.on('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (failed) return reject(new Error('T3 CLI response exceeded limit'));
      try { resolve({ code, data: JSON.parse(output) }); }
      catch {
        if (args[0] === 'auth' && args[2] === 'revoke' && code === 0) resolve({ code, data: null });
        else reject(new Error('T3 CLI response unavailable'));
      }
    });
    child.stdin.end(message ?? '');
  });
}

function cliArgs(record, args) {
  return [...args, ...(record.t3BaseDir ? ['--base-dir', record.t3BaseDir] : [])];
}

function isTerminal(status) {
  return TERMINAL.has(status);
}

function isExplicitFinalMessage(message) {
  return message?.phase === 'final_answer' || message?.phase === 'final' ||
    message?.isFinal === true || message?.final === true || message?.finalAnswer === true;
}

export function extractSubagentResultText(result) {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    for (const key of ['error', 'message', 'summary']) {
      if (typeof result[key] === 'string' && result[key].trim()) return result[key];
    }
  }
  return null;
}

export function sanitizeFailureDetail(raw, maxLen = 160) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  const lines = cleaned.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) return null;
  const stackLine = /^at\s+(?:async\s+)?(?:\S+\s*\(|(?:file:\/\/|node:|\/|[A-Za-z]:\\))/;
  let text = lines.find(line => !stackLine.test(line)) ?? lines[0];
  text = text
    .replace(/\s+at\s+(?:async\s+)?\S*\s*\([^)]*:\d+(?::\d+)?\).*$/g, '')
    .replace(/\s+at\s+(?:file:\/\/|node:|\/|[A-Za-z]:\\)\S*:\d+.*$/g, '')
    .replace(/\bfs-[0-9a-f]{16,}\b/gi, '')
    .replace(/\bom_[A-Za-z0-9]+\b/g, '')
    .replace(/\bBearer\s+\S+/gi, '[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[redacted]')
    .replace(/\b(?:api[_-]?key|token|secret)\s*[:=]\s*\S+/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  if (maxLen > 0 && text.length > maxLen) {
    return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }
  return text;
}

// Provider projections can become visible in stages after a run is marked
// completed. Require the same candidate for the same run in two observations;
// cached projections share a batch and must not count as fresh evidence.
function stableFinalAnswer(record, answer, runId = record.turnId, observationBatchId = null) {
  const normalizedRunId = runId ?? null;
  if (record.observedFinalRunId === normalizedRunId && record.observedFinalAnswer === answer) {
    if (observationBatchId == null || record.observedFinalBatchId !== observationBatchId) {
      record.observedFinalAnswerCount = (record.observedFinalAnswerCount ?? 1) + 1;
    }
  } else {
    record.observedFinalRunId = normalizedRunId;
    record.observedFinalAnswer = answer;
    record.observedFinalAnswerCount = 1;
  }
  record.observedFinalBatchId = observationBatchId;
  return record.observedFinalAnswerCount >= 2;
}

function clearObservedFinalAnswer(record) {
  record.observedFinalRunId = null;
  record.observedFinalBatchId = null;
  delete record.observedFinalAnswer;
  delete record.observedFinalAnswerCount;
}

// Callers pass only runs already confirmed completed. Providers that label
// assistant phases (Codex: commentary/final_answer) must supply a final message;
// phased progress alone stays unconfirmed. Providers without phase labels (ACP,
// Claude) persist progress and answer alike, so the last message of the
// completed run is its answer.
export function selectT3FinalAnswer(messages, runId) {
  if (!Array.isArray(messages)) return null;
  const candidates = messages.filter(message =>
    message?.role === 'assistant' && message.runId === runId &&
    (message.streaming === undefined || message.streaming === false) &&
    typeof message.text === 'string' && message.text.trim());
  const order = message => Number.isInteger(message.sequence) ? message.sequence : (Date.parse(message.createdAt) || 0);
  const ordered = [...candidates].sort((a, b) => order(a) - order(b));
  const last = ordered.at(-1);
  // Some ACP projections mark an intermediate message as final_answer and
  // omit phase on the later complete answer. The latest unphased assistant
  // message is the stronger terminal signal in that shape.
  if (last && last.phase == null) return last.text;
  const explicit = ordered.filter(isExplicitFinalMessage);
  if (explicit.length) return explicit.at(-1).text;
  if (ordered.some(message => typeof message.phase === 'string' && message.phase)) return null;
  return ordered.length ? ordered.at(-1).text : null;
}

function harvestFromMessages(record, messages) {
  if (!Array.isArray(messages)) return { matches: 0 };
  const matches = messages.filter(m => m.role === 'user' && m.text === record.wireMessage);
  if (matches.length !== 1 || !matches[0].runId) return { matches: matches.length };
  const runId = matches[0].runId;
  const answer = selectT3FinalAnswer(messages, runId);
  return { matches: 1, runId, answer: typeof answer === 'string' && answer.trim() ? answer : null };
}

function extractRunFailureReason(run, errors, interrupts) {
  const runErrors = errors.filter(entry => entry.runId === run.id);
  const runInterrupts = interrupts.filter(entry => entry.runId === run.id);
  const lastError = runErrors.at(-1) ?? null;
  const lastInterrupt = runInterrupts.at(-1) ?? null;
  if (run.status === 'failed') {
    const category = lastError && KNOWN_FAILURE_CLASSES.has(lastError.failureClass)
      ? lastError.failureClass
      : 'failed';
    const detail = sanitizeFailureDetail(lastError?.message ?? lastError?.title ?? null);
    const resetAt = typeof lastError?.resetAt === 'string' && validTime(lastError.resetAt) !== null
      ? lastError.resetAt
      : null;
    return { category, detail, resetAt };
  }
  const category = run.status === 'cancelled' ? 'cancelled' : 'interrupted';
  const detail = sanitizeFailureDetail(
    lastInterrupt?.message ?? lastError?.message ?? lastInterrupt?.title ?? lastError?.title ?? null,
  );
  return { category, detail, resetAt: null };
}

// Marker identity only. A later run's reply never becomes this request's answer.
export function applyT3Snapshot(record, data) {
  if (!data?.thread || data.thread.threadId !== record.threadId) return record;
  const harvest = harvestFromMessages(record, data.messages);
  if (harvest.matches === 1 && (!record.turnId || record.turnId === harvest.runId)) record.turnId = harvest.runId;
  const hasDelegationGuard =
    (Array.isArray(record.delegationPendingRunIds) && record.delegationPendingRunIds.length > 0) ||
    (Array.isArray(record.trackedRunIds) && record.trackedRunIds.length > 1) ||
    (Array.isArray(record.trackedSubagents) && record.trackedSubagents.length > 0) ||
    (Array.isArray(record.trackedSubagentIds) && record.trackedSubagentIds.length > 0) ||
    data.thread.status === 'waiting' ||
    (Array.isArray(data.pendingBackgroundTasks) && data.pendingBackgroundTasks.length > 0);
  if (hasDelegationGuard) {
    clearObservedFinalAnswer(record);
    if (!['running', 'queued', 'submitted', 'waiting'].includes(record.status)) {
      record.status = 'unconfirmed';
    }
    return record;
  }
  const identityMatches = harvest.matches === 1 && (!record.turnId || record.turnId === harvest.runId);
  const latestIsThisRun = data.thread.latestRunId === record.turnId;
  const runIsIdle = !data.thread.activeRunId;
  const runIsComplete = data.thread.status === 'completed' && latestIsThisRun && runIsIdle;
  if (identityMatches && harvest.answer && runIsComplete) {
    if (!stableFinalAnswer(record, harvest.answer, record.turnId)) return record;
    record.resolvedRunId = record.turnId;
    record.status = 'completed';
    record.answer = harvest.answer;
    record.error = null;
    record.failureReason = null;
    return record;
  }
  clearObservedFinalAnswer(record);
  if (identityMatches && latestIsThisRun && runIsIdle) {
    if (['failed', 'interrupted', 'cancelled'].includes(data.thread.status)) {
      const category = data.thread.status;
      record.resolvedRunId = record.turnId;
      record.status = category === 'cancelled' ? 'interrupted' : category;
      record.error = { code: record.status === 'failed' ? 'TURN_FAILED' : 'TURN_INTERRUPTED' };
      record.failureReason = { category, detail: null, resetAt: null };
      return record;
    }
    // A completed thread without a matching final answer is still ambiguous.
    // Keep it observable and recoverable instead of inventing a failure.
  }
  return record;
}

async function showThread(run, record, { messages = 1000, timeoutMs = 15000 } = {}) {
  const { code, data } = await run(record.t3Command, cliArgs(record, ['thread', 'show', record.threadId, '--messages', String(messages), '--json']), undefined, { timeoutMs });
  if (code !== 0 || data.thread?.threadId !== record.threadId) return null;
  return data;
}

export async function inspectT3Target(options, { run = runT3 } = {}) {
  try {
    const data = await showThread(run, { t3Command: options.t3Command, t3BaseDir: options.t3BaseDir, threadId: validateThreadId(options.threadId) }, { messages: 1, timeoutMs: options.timeoutMs ?? 15000 });
    if (!data || typeof data.thread.archived !== 'boolean') return { state: 'unknown' };
    return { state: data.thread.archived ? 'archived' : 'readable', threadId: options.threadId, transport: 't3', latestRunId: data.thread.latestRunId ?? null };
  } catch { return { state: 'unknown' }; }
}

const readProjection = createT3Reader({ run: runT3 });

function readPersistedSubagents(record) {
  const map = new Map();
  if (Array.isArray(record.trackedSubagents)) {
    for (const entry of record.trackedSubagents) {
      if (typeof entry === 'string' && entry) {
        map.set(entry, { id: entry, runId: null, childThreadId: null, settled: false });
      } else if (entry && typeof entry.id === 'string' && entry.id) {
        map.set(entry.id, {
          id: entry.id,
          runId: entry.runId ?? null,
          childThreadId: entry.childThreadId ?? null,
          settled: entry.settled === true,
        });
      }
    }
  }
  if (Array.isArray(record.trackedSubagentIds)) {
    for (const id of record.trackedSubagentIds) {
      if (typeof id === 'string' && id && !map.has(id)) {
        map.set(id, { id, runId: null, childThreadId: null, settled: false });
      }
    }
  }
  return map;
}

export function applyT3Projection(record, projection) {
  if (projection?.thread?.id !== record.threadId) return record;
  const projectionMessages = Array.isArray(projection.messages) ? projection.messages : [];
  const matches = projectionMessages.filter(m => m.role === 'user' && m.text === record.wireMessage);
  if (!record.turnId && matches.length === 1 && matches[0].runId) record.turnId = matches[0].runId;
  if (!record.turnId) { record.observationState = 'unknown'; return record; }
  if (matches.length && !matches.some(m => m.runId === record.turnId)) {
    record.observationState = 'identity_conflict'; return record;
  }
  const rootRunId = record.turnId;

  const persistedSubagents = readPersistedSubagents(record);
  const runsList = Array.isArray(projection.runs)
    ? projection.runs.filter(run => run && run.threadId === record.threadId)
    : [];
  const runsById = new Map(runsList.map(run => [run.id, run]));
  const subagentsList = Array.isArray(projection.subagents) ? projection.subagents : [];
  const subagentsById = new Map();
  for (const s of subagentsList) {
    if (s && typeof s.id === 'string' && s.id) subagentsById.set(s.id, s);
  }
  const subagentItemsList = Array.isArray(projection.subagentItems) ? projection.subagentItems : [];
  const subagentItemsById = new Map();
  for (const si of subagentItemsList) {
    if (si && typeof si.subagentId === 'string' && si.subagentId) subagentItemsById.set(si.subagentId, si);
  }
  const notificationsList = Array.isArray(projection.notifications) ? projection.notifications : [];
  const wakeMessagesList = Array.isArray(projection.wakeMessages) ? projection.wakeMessages : [];
  const errorsList = Array.isArray(projection.errors) ? projection.errors : [];
  const interruptsList = Array.isArray(projection.interrupts) ? projection.interrupts : [];
  const cancelledTaskCallsList = Array.isArray(projection.cancelledTaskCalls) ? projection.cancelledTaskCalls : [];

  // Fixed-point causal chain discovery starting from rootRunId.
  const chainRunIds = new Set([rootRunId]);
  const runDepth = new Map([[rootRunId, 0]]);
  if (Array.isArray(record.trackedRunIds)) {
    for (const runId of record.trackedRunIds) {
      if (typeof runId === 'string' && runId) chainRunIds.add(runId);
    }
  }
  const chainSubagentIds = new Set(persistedSubagents.keys());
  for (const entry of persistedSubagents.values()) {
    if (entry.runId) chainRunIds.add(entry.runId);
  }

  const addChildRun = (childRunId, parentRunId) => {
    if (!childRunId) return false;
    let changed = false;
    if (!chainRunIds.has(childRunId)) {
      chainRunIds.add(childRunId);
      changed = true;
    }
    if (parentRunId && runDepth.has(parentRunId) && childRunId !== rootRunId) {
      const nextDepth = runDepth.get(parentRunId) + 1;
      if (!runDepth.has(childRunId) || nextDepth < runDepth.get(childRunId)) {
        runDepth.set(childRunId, nextDepth);
        changed = true;
      }
    }
    return changed;
  };

  let changed = true;
  while (changed) {
    changed = false;
    for (const s of subagentsList) {
      if (!s || s.origin !== 'app_owned' || typeof s.id !== 'string' || !s.id) continue;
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
          if (addChildRun(obs, s.runId)) changed = true;
        }
      }
    }
    for (const si of subagentItemsList) {
      if (!si || si.origin !== 'app_owned' || typeof si.subagentId !== 'string' || !si.subagentId) continue;
      if (si.runId && chainRunIds.has(si.runId) && !chainSubagentIds.has(si.subagentId)) {
        chainSubagentIds.add(si.subagentId);
        changed = true;
      }
      if (chainSubagentIds.has(si.subagentId) && si.runId && !chainRunIds.has(si.runId)) {
        chainRunIds.add(si.runId);
        changed = true;
      }
    }
    for (const n of notificationsList) {
      if (!n || n.kind !== 'delegated_task' || !n.runId) continue;
      const matched = (n.taskIds ?? []).filter(id => chainSubagentIds.has(id));
      if (!matched.length) continue;
      if (!chainRunIds.has(n.runId)) {
        chainRunIds.add(n.runId);
        changed = true;
      }
      for (const tid of matched) {
        const sub = subagentsById.get(tid) ?? subagentItemsById.get(tid) ?? persistedSubagents.get(tid);
        if (addChildRun(n.runId, sub?.runId ?? null)) changed = true;
      }
    }
    for (const wm of wakeMessagesList) {
      if (!wm || !wm.runId) continue;
      const matched = (wm.taskIds ?? []).filter(id => chainSubagentIds.has(id));
      const parentMatched = Boolean(wm.parentRunId && chainRunIds.has(wm.parentRunId));
      if (!parentMatched && !matched.length) continue;
      if (!chainRunIds.has(wm.runId)) {
        chainRunIds.add(wm.runId);
        changed = true;
      }
      if (parentMatched && addChildRun(wm.runId, wm.parentRunId)) changed = true;
      for (const tid of matched) {
        const sub = subagentsById.get(tid) ?? subagentItemsById.get(tid) ?? persistedSubagents.get(tid);
        if (addChildRun(wm.runId, sub?.runId ?? wm.parentRunId ?? null)) changed = true;
      }
    }
  }

  const nextTrackedSubagents = new Map();
  for (const id of chainSubagentIds) {
    const prev = persistedSubagents.get(id);
    const cur = subagentsById.get(id);
    const item = subagentItemsById.get(id);
    nextTrackedSubagents.set(id, {
      id,
      runId: cur?.runId ?? item?.runId ?? prev?.runId ?? null,
      childThreadId: cur?.childThreadId ?? item?.childThreadId ?? prev?.childThreadId ?? null,
      settled: prev?.settled === true,
    });
  }

  const isRunEnded = run => Boolean(run && validTime(run.completedAt) !== null);
  const delegationPendingSet = new Set(Array.isArray(record.delegationPendingRunIds) ? record.delegationPendingRunIds : []);
  const threadArchivedOrDeleted = projection.thread?.archivedAt != null || projection.thread?.deletedAt != null;

  const completedChainRuns = [...chainRunIds]
    .map(id => runsById.get(id))
    .filter(run => run && isRunEnded(run) && run.status === 'completed');
  const completedChainRunIds = new Set(completedChainRuns.map(run => run.id));
  const cancelledTaskIdsByCompletedChainRun = new Set();
  for (const call of cancelledTaskCallsList) {
    if (call && completedChainRunIds.has(call.runId) && typeof call.taskId === 'string') {
      cancelledTaskIdsByCompletedChainRun.add(call.taskId);
    }
  }

  const holding = [];
  const aborted = [];

  for (const id of chainSubagentIds) {
    const s = subagentsById.get(id) ?? null;
    const meta = nextTrackedSubagents.get(id);
    const sRunId = s?.runId ?? meta?.runId ?? null;
    const parentRun = sRunId ? runsById.get(sRunId) ?? null : null;

    const sameRunConsumed = Boolean(
      sRunId && (
        s?.completionDelivery?.observedByRunId === sRunId ||
        notificationsList.some(n => n.kind === 'delegated_task' && n.runId === sRunId && n.taskIds?.includes(id))
      ),
    );

    const downstreamWakeRuns = new Set();
    for (const n of notificationsList) {
      if (n.kind === 'delegated_task' && n.runId && n.runId !== sRunId && n.taskIds?.includes(id)) {
        downstreamWakeRuns.add(n.runId);
      }
    }
    for (const wm of wakeMessagesList) {
      if (wm.runId && wm.runId !== sRunId && wm.taskIds?.includes(id)) {
        downstreamWakeRuns.add(wm.runId);
      }
    }
    if (s?.completionDelivery?.observedByRunId && s.completionDelivery.observedByRunId !== sRunId) {
      downstreamWakeRuns.add(s.completionDelivery.observedByRunId);
    }

    const parentDisposition = parentRun?.delegatedCompletion?.disposition ?? null;
    const parentNotStoppedOrDisposed = parentDisposition !== 'stopped' && parentDisposition !== 'disposed';
    const deliveryAllowsCancel = !s || s.completionDelivery == null || s.completionDelivery.state === 'disposed';
    const orphanCancelInsideCompletedRun = Boolean(
      s?.status === 'cancelled' &&
      !parentRun?.inferred &&
      (() => {
        const cancelledAt = validTime(s.completedAt);
        if (cancelledAt === null) return false;
        return completedChainRuns.some(run => {
          if (run.inferred) return false;
          const startedAt = validTime(run.startedAt);
          const completedAt = validTime(run.completedAt);
          return startedAt !== null && completedAt !== null && cancelledAt >= startedAt && cancelledAt <= completedAt;
        });
      })(),
    );
    const activelyCancelledInChain =
      deliveryAllowsCancel &&
      parentNotStoppedOrDisposed &&
      (cancelledTaskIdsByCompletedChainRun.has(id) || orphanCancelInsideCompletedRun);

    const syncCompletedWithoutDelivery = Boolean(
      s &&
      s.status === 'completed' &&
      s.completionDelivery == null &&
      parentRun &&
      !parentRun.inferred &&
      isRunEnded(parentRun) &&
      parentRun.status === 'completed' &&
      validTime(s.completedAt) !== null &&
      validTime(parentRun.completedAt) !== null &&
      validTime(s.completedAt) <= validTime(parentRun.completedAt) &&
      !delegationPendingSet.has(parentRun.id),
    );

    // Branch 1: settled
    if (
      s?.status === 'idle' ||
      sameRunConsumed ||
      downstreamWakeRuns.size > 0 ||
      s?.completionDelivery?.state === 'acknowledged' ||
      activelyCancelledInChain ||
      syncCompletedWithoutDelivery
    ) {
      meta.settled = true;
    }
    // Branch 2: dropped_unknown (exhaustive if/else; never falls through to 3/4)
    else if (!s) {
      if (!threadArchivedOrDeleted && persistedSubagents.get(id)?.settled === true) {
        meta.settled = true;
      } else {
        aborted.push({ id, category: 'delegated_disposed', detail: null });
      }
    }
    // Branch 3: holding
    else if (
      !threadArchivedOrDeleted &&
      (parentRun?.delegatedCompletion?.disposition ?? 'open') === 'open' &&
      s.completionDelivery?.state !== 'disposed' &&
      (['pending', 'starting', 'running', 'waiting'].includes(s.status) ||
        ['pending', 'claimed'].includes(s.completionDelivery?.state))
    ) {
      holding.push(s);
    }
    // Branch 4: aborted_no_wake
    else {
      const category = parentDisposition === 'stopped' ? 'delegated_stopped' : 'delegated_disposed';
      const detail = sanitizeFailureDetail(extractSubagentResultText(s.result));
      aborted.push({ id, category, detail });
    }
  }

  record.trackedRunIds = [...chainRunIds];
  record.trackedSubagents = [...nextTrackedSubagents.values()];
  delete record.trackedSubagentIds;

  // A known wake identity is not evidence that its run has ended. Retain the
  // entire causal chain until each tracked run has an observable state.
  if ([...chainRunIds].some(id => !runsById.has(id))) {
    clearObservedFinalAnswer(record);
    record.status = 'unconfirmed';
    record.observationState = 'awaiting_delegated';
    record.error = null;
    record.failureReason = null;
    return record;
  }

  const chainRuns = [...chainRunIds].map(id => runsById.get(id)).filter(Boolean);
  chainRuns.sort((a, b) => {
    const ordA = Number.isFinite(a.ordinal) ? a.ordinal : null;
    const ordB = Number.isFinite(b.ordinal) ? b.ordinal : null;
    if (ordA !== null && ordB !== null && ordA !== ordB) return ordA - ordB;
    const depA = runDepth.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const depB = runDepth.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    if (depA !== depB) return depA - depB;
    const stA = validTime(a.startedAt) ?? validTime(a.completedAt) ?? 0;
    const stB = validTime(b.startedAt) ?? validTime(b.completedAt) ?? 0;
    if (stA !== stB) return stA - stB;
    const seqA = Number.isFinite(a.firstSequence) ? a.firstSequence : 0;
    const seqB = Number.isFinite(b.firstSequence) ? b.firstSequence : 0;
    return seqA - seqB;
  });
  const latestChainRun = chainRuns.at(-1) ?? null;

  if (!chainRuns.length && !holding.length) {
    record.observationState = 'unknown';
    return record;
  }

  // Level 1: Any unfinished run in the causal chain.
  const unfinishedRuns = chainRuns.filter(run => !isRunEnded(run));
  if (unfinishedRuns.length > 0) {
    clearObservedFinalAnswer(record);
    const activeRun =
      unfinishedRuns.find(run => run.status === 'waiting') ??
      unfinishedRuns.find(run => run.status === 'running') ??
      unfinishedRuns.at(-1);
    record.status = ['queued', 'preparing', 'starting'].includes(activeRun.status)
      ? 'queued'
      : ['running', 'waiting'].includes(activeRun.status)
        ? activeRun.status
        : 'unconfirmed';
    if (record.status !== 'unconfirmed') {
      record.error = record.status === 'waiting' ? { code: 'HOST_INTERACTION_REQUIRED' } : null;
    }
    record.failureReason = null;
    record.observationState = record.status;
    return record;
  }

  // Level 2: Any holding subagent keeps the chain running and marks finished runs as transitional.
  if (holding.length > 0) {
    clearObservedFinalAnswer(record);
    for (const run of chainRuns) {
      if (isRunEnded(run)) delegationPendingSet.add(run.id);
    }
    for (const s of holding) {
      if (s.runId) delegationPendingSet.add(s.runId);
    }
    record.delegationPendingRunIds = [...delegationPendingSet];
    record.status = 'running';
    record.observationState = 'awaiting_delegated';
    record.error = null;
    record.failureReason = null;
    return record;
  }

  // Level 3: Latest chain run ended in a non-completed terminal state.
  if (latestChainRun && ['failed', 'interrupted', 'cancelled', 'rolled_back'].includes(latestChainRun.status)) {
    clearObservedFinalAnswer(record);
    const isFailed = latestChainRun.status === 'failed';
    record.resolvedRunId = latestChainRun.id;
    record.status = isFailed ? 'failed' : 'interrupted';
    record.error = { code: isFailed ? 'TURN_FAILED' : 'TURN_INTERRUPTED' };
    record.failureReason = extractRunFailureReason(latestChainRun, errorsList, interruptsList);
    record.observationState = record.status;
    return record;
  }

  // Level 4: Any subagent aborted without a wake turn.
  if (aborted.length > 0) {
    clearObservedFinalAnswer(record);
    const primary =
      aborted.find(item => item.category === 'delegated_stopped' && item.detail) ??
      aborted.find(item => item.category === 'delegated_stopped') ??
      aborted.find(item => item.detail) ??
      aborted[0];
    const stopped = primary.category === 'delegated_stopped';
    record.resolvedRunId = latestChainRun?.id ?? rootRunId;
    record.status = stopped ? 'interrupted' : 'failed';
    record.error = { code: stopped ? 'DELEGATED_WORK_STOPPED' : 'DELEGATED_WORK_DISPOSED' };
    record.failureReason = { category: primary.category, detail: primary.detail ?? null, resetAt: null };
    record.observationState = record.status;
    return record;
  }

  // Level 5: Latest chain run is completed.
  if (latestChainRun && latestChainRun.status === 'completed') {
    if (delegationPendingSet.has(latestChainRun.id)) {
      clearObservedFinalAnswer(record);
      record.resolvedRunId = latestChainRun.id;
      record.status = 'failed';
      record.error = { code: 'DELEGATED_WORK_DISPOSED' };
      record.failureReason = { category: 'delegated_disposed', detail: null, resetAt: null };
      record.observationState = 'failed';
      return record;
    }
    const answer = selectT3FinalAnswer(
      projectionMessages.filter(m => m.threadId === record.threadId),
      latestChainRun.id,
    );
    if (typeof answer === 'string' && answer.trim()) {
      if (!stableFinalAnswer(record, answer, latestChainRun.id, projection.observationBatchId)) {
        record.status = 'unconfirmed';
        record.observationState = 'awaiting_final';
        return record;
      }
      record.resolvedRunId = latestChainRun.id;
      record.status = 'completed';
      record.answer = answer;
      record.error = null;
      record.failureReason = null;
      record.observationState = 'completed';
      return record;
    }
    clearObservedFinalAnswer(record);
    record.status = 'unconfirmed';
    record.observationState = 'awaiting_final';
    return record;
  }

  clearObservedFinalAnswer(record);
  record.status = 'unconfirmed';
  record.observationState = 'unconfirmed';
  return record;
}

export async function requestT3Status(options, { run = runT3, projectionReader = run === runT3 ? readProjection : null } = {}) {
  const record = await readRecord(options.stateDir, options.requestId);
  if (record.agent !== 't3') throw new Error('Request belongs to another transport');
  const recoverable = record.status === 'failed' && record.error?.code === 'NO_FINAL_REPLY';
  if (!options.refresh || !record.submitted || (isTerminal(record.status) && !recoverable)) return record;
  record.lastObservedAt = new Date().toISOString();
  const deadline = Date.now() + (options.timeoutMs ?? 15000);
  try {
    let projection;
    if (projectionReader) {
      try { projection = await projectionReader(record, { timeoutMs: options.timeoutMs ?? 15000 }); }
      catch { record.lastObservationError = 'RUN_QUERY_UNAVAILABLE'; }
    }
    if (projection) applyT3Projection(record, projection);
    else if (Date.now() < deadline) {
      const data = await showThread(run, record, { timeoutMs: deadline - Date.now() });
      if (data && Array.isArray(data.messages)) applyT3Snapshot(record, data);
    }
    if (projection) delete record.lastObservationError;
  } catch { record.lastObservationError = 'STATUS_QUERY_UNAVAILABLE'; }
  await saveRecord(options.stateDir, record);
  return record;
}

function applySendReceipt(record, data, threadId) {
  if (data.threadId !== threadId || typeof data.runId !== 'string') throw new Error('T3 receipt identity unavailable');
  record.turnId = data.runId;
  record.status = data.delivery === 'queued' ? 'queued' : 'submitted';
  record.delivery = data.delivery;
  record.error = null;
}

export async function sendT3(input, { run = runT3 } = {}) {
  const threadId = validateThreadId(input.agentTarget.threadId), requestId = validateRequestId(input.requestId);
  if (typeof input.message !== 'string' || !input.message.trim()) throw new Error('Empty message');
  const inputHash = createHash('sha256').update(JSON.stringify({ agent: 't3', threadId, message: input.message })).digest('hex');
  const marker = `[yjx-feishu-agent:${randomUUID()}]`;
  const { fresh, record } = await reserveRecord(input.stateDir, {
    version: 1,
    agent: 't3',
    requestId,
    threadId,
    inputHash,
    marker,
    wireMessage: `${marker}\n${input.message}`,
    t3Command: input.t3Command,
    t3BaseDir: input.t3BaseDir,
    status: 'waiting',
    submitted: false,
    route: 't3',
    turnId: null,
    answer: null,
    createdAt: new Date().toISOString(),
  });
  if (!fresh) {
    if (record.inputHash !== inputHash || record.agent !== 't3') throw new Error('Request ID belongs to different input');
    return { ...record, deduplicated: true, releasedPriors: [] };
  }
  const timeoutMs = input.timeoutMs ?? 15000;
  const deadline = Date.now() + timeoutMs;
  try {
    const target = await inspectT3Target({ ...input, threadId, timeoutMs }, { run });
    if (target.state !== 'readable') {
      record.status = 'blocked';
      record.error = { code: target.state === 'archived' ? 'TARGET_ARCHIVED' : 'TARGET_UNKNOWN' };
      await saveRecord(input.stateDir, record);
      return { ...record, releasedPriors: [] };
    }
    input.signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new Error('T3 submission deadline exceeded');
    record.baselineLatestRunId = target.latestRunId ?? null;
    record.submitted = true;
    record.status = 'submitted';
    await saveRecord(input.stateDir, record);
    try {
      const { data } = await run(
        input.t3Command,
        cliArgs(input, ['thread', 'send', threadId, '-', '--json']),
        record.wireMessage,
        { timeoutMs: Math.max(1, deadline - Date.now()), signal: input.signal },
      );
      applySendReceipt(record, data, threadId);
    } catch {
      record.status = 'unconfirmed';
      record.error = { code: 'COMPLETION_UNCONFIRMED' };
    }
    await saveRecord(input.stateDir, record);
    return { ...record, releasedPriors: [] };
  } catch (error) {
    record.status = record.submitted ? 'unconfirmed' : 'blocked';
    record.error = { code: record.submitted ? 'COMPLETION_UNCONFIRMED' : 'NOT_SUBMITTED' };
    await saveRecord(input.stateDir, record);
    return { ...record, releasedPriors: [] };
  }
}
