#!/usr/bin/env node
import * as Lark from '@larksuiteoapi/node-sdk';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, mkdir, appendFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { loadCredentials } from './feishu-credentials.mjs';
import { defaultStateDir, validateThreadId } from './codex.mjs';
import { inspectAgentTarget } from './agent-targets.mjs';
import { lockThread } from './state.mjs';
import { applyBindingsSnapshot, createReceiver, digest, resultText, validateBindings, writeJournal } from './feishu-core.mjs';
import { receiverPaths, readJson, atomicJson } from './receiver-runtime.mjs';
import { readTransport, resolveContext } from './feishu-context.mjs';
import { createMessageRouter } from './message-routes.mjs';
import { configurationDigest } from './push-contract.mjs';
import { createOutboundFollowUps } from './outbound-followup.mjs';
import { createProcessingFeedback } from './processing-feedback.mjs';
import { reactionTransport } from './reaction-transport.mjs';
import { createFeishuRateLimiter, parseRetryAfterHeaders } from './feishu-rate-limit.mjs';
import { safeFailure } from './message-diagnostics.mjs';
import { renderReply } from './reply-renderer.mjs';
import { withReceiverControl, recoveryEnabled, recordRuntimeFailure, runtimeFailure, recoverManagedReceiver, spawnManagedServe, finishReload } from './receiver-recovery.mjs';

let runtimeFailurePaths;
let recordedRuntimeError;

const logger = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };
const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

function args(argv) {
  const command = argv.shift();
  if (!command || command === '--help') return { help: true };
  if (!['diagnose', 'discover', 'bind', 'serve', 'explain-request'].includes(command)) throw new Error('Unknown command');
  const result = { command };
  const keys = { '--state-dir': 'stateDir', '--chat': 'chatId', '--user': 'user', '--thread': 'threadId', '--codex': 'codex', '--cwd': 'cwd', '--request-id': 'requestId',
    '--t3-thread': 't3ThreadId', '--require-mention': 'requireMention' };
  while (argv.length) {
    const flag = argv.shift();
    if (flag === '--managed' && command === 'serve' && !result.managed) { result.managed = true; continue; }
    const key = keys[flag];
    const value = argv.shift();
    if (!key || !value || result[key]) throw new Error('Invalid command arguments');
    result[key] = value;
  }
  if (result.t3ThreadId !== undefined || result.requireMention !== undefined) {
    if (command !== 'bind') throw bindingError('--t3-thread and --require-mention are for bind');
    if (result.requireMention !== undefined && !['true', 'false'].includes(result.requireMention)) {
      throw bindingError('--require-mention must be true or false');
    }
    if (result.t3ThreadId !== undefined) {
      if (result.codex || result.cwd) throw bindingError('T3 binding uses the existing receiver configuration');
      try {
        result.t3ThreadId = validateThreadId(result.t3ThreadId);
        result.threadId = result.threadId === undefined ? randomUUID() : validateThreadId(result.threadId);
      } catch { throw bindingError('--t3-thread and optional --thread must be UUIDs'); }
      if (result.threadId === result.t3ThreadId) throw bindingError('The source UUID must differ from the T3 target UUID');
    }
  }
  return result;
}

function bindingError(message) {
  return Object.assign(new Error(message), { safe: true });
}

async function bindGroup(options, stateDir, configFile) {
  const { appId } = await loadCredentials(stateDir);
  const releaseReceiver = await lockThread(path.join(os.homedir(), '.yjx-feishu-agent-receivers'), digest(appId), performance.now());
  if (!releaseReceiver) throw bindingError('Stop receiver before changing bindings');
  try {
    const releaseBindings = await lockThread(stateDir, 'bindings', performance.now() + 8000);
    if (!releaseBindings) throw bindingError('Bindings file is busy');
    try {
      let previous;
      try { previous = JSON.parse(await readFile(configFile, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw bindingError('Cannot read group bindings'); }
      const config = previous === undefined ? { version: 1, bindings: [] } : structuredClone(previous);
      if (config.bindings.some(binding => binding.chatId === options.chatId)) throw bindingError('Group already bound');
      const binding = { chatId: options.chatId, users: [options.user], threadId: options.threadId };
      if (options.requireMention !== undefined) binding.requireMention = options.requireMention === 'true';
      const target = options.t3ThreadId ? { kind: 't3', threadId: options.t3ThreadId } : undefined;
      if (target) {
        if (!config.t3Command) throw bindingError('Configure the receiver t3Command before binding a T3 target');
        binding.threadTargets = { [options.threadId]: target };
      }
      config.bindings.push(binding);
      if (options.codex) config.codex = options.codex === 'desktop' ? 'desktop' : path.resolve(options.codex);
      if (options.cwd) config.cwd = path.resolve(options.cwd);
      validateBindings(config);

      const receipt = { status: 'bound', chatId: options.chatId, threadId: options.threadId };
      if (options.requireMention !== undefined) receipt.requireMention = binding.requireMention;
      if (target) {
        const inspected = await inspectAgentTarget({ agentTarget: target, t3Command: config.t3Command, t3BaseDir: config.t3BaseDir });
        if (inspected.state !== 'readable') throw bindingError(`T3 target is not readable and active (${inspected.state})`);
        const history = path.join(path.dirname(configFile), 'binding-history', `${Date.now()}-${randomUUID()}.json`);
        await atomicJson(history, { previous, next: config, createdAt: new Date().toISOString() });
        Object.assign(receipt, { t3ThreadId: target.threadId, history });
      }
      await mkdir(path.dirname(configFile), { recursive: true, mode: 0o700 });
      await writeJournal(configFile, config);
      print(receipt);
    } finally { await releaseBindings(); }
  } finally { await releaseReceiver(); }
}

async function api(operation) {
  try {
    const response = await operation();
    if (response?.code !== 0) {
      const code = Number.isSafeInteger(response?.code) ? response.code : 'missing';
      const failure = new Error(`Feishu API rejected request (code ${code})`);
      failure.safe = true;
      failure.apiCode = code;
      failure.notSent = true;
      throw failure;
    }
    return response;
  } catch (error) {
    if (error.safe) throw error;
    const status = Number.isSafeInteger(error.response?.status) ? error.response.status : 'unavailable';
    // TokenManager converts HTTP-200 token failures into a message. Extract
    // only its numeric code, never the raw message or request configuration.
    const tokenCode = /^failed to get \w+, code: (\d+),/.exec(error.message ?? '')?.[1];
    const code = Number.isSafeInteger(error.response?.data?.code) ? error.response.data.code : (tokenCode ?? 'unavailable');
    const failure = new Error(`Feishu API failed (HTTP ${status}, code ${code})`);
    failure.safe = true;
    failure.apiCode = Number(code);
    if (typeof status === 'number') failure.httpStatus = status;
    const retryAfterMs = parseRetryAfterHeaders(error.response?.headers);
    if (retryAfterMs !== null) failure.retryAfterMs = retryAfterMs;
    throw failure;
  }
}

async function pages(operation) {
  const items = [];
  let token;
  const seen = new Set();
  do {
    const response = await api(() => operation(token));
    items.push(...(response.data?.items ?? []));
    if (!response.data?.has_more) return items;
    token = response.data.page_token;
    if (!token || seen.has(token)) throw new Error('Feishu pagination did not advance');
    seen.add(token);
  } while (seen.size < 100);
  throw new Error('Feishu pagination limit');
}

export async function main(argv) {
  const options = args([...argv]);
  if (options.help) {
    process.stdout.write('Usage: node feishu.mjs diagnose|explain-request|discover|bind|serve [--state-dir PATH]\nExplain: --request-id ID prints the stored result and safe reply without sending.\nBind Codex or quote-only: --chat oc_... --user ou_... [--thread DEFAULT_UUID] [--codex PATH] [--cwd PATH]\nBind T3: --chat oc_... --user ou_... --t3-thread TARGET_UUID [--thread SOURCE_UUID]\nEither bind mode accepts --require-mention true|false (default true). T3 generates a source UUID if omitted.\nQuote routing is on by default. Omit both thread options to authorize quote-only access.\n');
    return;
  }
  const stateDir = path.resolve(options.stateDir ?? defaultStateDir());
  const configFile = path.join(stateDir, 'feishu', 'bindings.json');
  if (options.command === 'explain-request') {
    if (!/^fs-[a-f0-9]{64}$/.test(options.requestId ?? '')) throw new Error('Invalid request ID');
    let record;
    try { record = JSON.parse(await readFile(path.join(stateDir, 'requests', options.requestId, 'record.json'), 'utf8')); }
    catch (error) { throw new Error(error.code==='ENOENT' ? 'Request record not found' : 'Request record is unreadable'); }
    print({requestId: options.requestId,status:record.status,submitted:record.submitted,
      code:record.error?.code,blockedByRequestId:record.blockedByRequestId,
      replyText:resultText(record, options.requestId),readOnly:true});
    return;
  }
  if (options.command === 'bind') {
    await bindGroup(options, stateDir, configFile);
    return;
  }
  const credentials = await loadCredentials(stateDir);
  if (options.command === 'serve') runtimeFailurePaths = receiverPaths(credentials.appId);
  if (options.command === 'diagnose') {
    let response;
    let body;
    try {
      response = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: credentials.appId, app_secret: credentials.appSecret }),
        signal: AbortSignal.timeout(15000),
      });
      body = await response.json();
    } catch { throw new Error('Token diagnostic request failed'); }
    const available = body.code === 0 && typeof body.tenant_access_token === 'string';
    print({ type: 'diagnosis', httpStatus: response.status, code: Number.isSafeInteger(body.code) ? body.code : null,
      tokenAvailable: available, logId: response.headers.get('x-tt-logid'),
      category: body.code === 21001 ? 'access_control_denied' : (available ? 'ok' : 'token_unavailable') });
    if (!available) process.exitCode = 2;
    return;
  }
  // The SDK's exported default transport otherwise has no request deadline.
  Lark.defaultHttpInstance.defaults.timeout = 15000;
  const client = new Lark.Client({ ...credentials, logger });
  const identity = await api(() => client.request({ url: '/open-apis/bot/v3/info', method: 'GET' }));
  const botId = identity.bot?.open_id;
  if (!botId) throw new Error('Bot identity is unavailable');
  if (options.command === 'discover') {
    const groups = await pages((page_token) => client.im.v1.chat.list({ params: { page_size: 100, page_token, user_id_type: 'open_id' } }));
    const result = [];
    for (const group of groups) {
      const item = { chatId: group.chat_id, name: group.name, ownerId: group.owner_id,
        ownerIdType: group.owner_id_type, members: [] };
      try {
        const members = await pages((page_token) => client.im.v1.chatMembers.get({
          path: { chat_id: group.chat_id }, params: { member_id_type: 'open_id', page_size: 100, page_token },
        }));
        item.members = members.map((member) => ({ id: member.member_id, name: member.name, type: member.member_id_type }));
      } catch (error) {
        if (error.apiCode !== 99991672) throw error;
        item.memberQuery = 'permission_required';
      }
      result.push(item);
    }
    print({ botId, groups: result });
    return;
  }
  // Stable per-account/app lock, regardless of custom journal directories.
  const lockHome = path.join(os.homedir(), '.yjx-feishu-agent-receivers');
  const runtimePaths = receiverPaths(credentials.appId);
  const acquire = async () => {
    if (options.managed && !await recoveryEnabled(runtimePaths, stateDir)) return null;
    if (options.managed) {
      const recovery = await recoverManagedReceiver(credentials.appId);
      if (recovery.recovered) print({ type: 'receiver-lock-recovered', reason: 'owner_process_absent' });
    }
    const unlock = await lockThread(lockHome, digest(credentials.appId), performance.now());
    if (!unlock) throw new Error('Another receiver or leftover receiver lock exists; inspect before recovery');
    try {
      const startingOwner = await readJson(path.join(runtimePaths.lock, 'owner.json'));
      await atomicJson(path.join(runtimePaths.runtime, 'status.json'), {
        ...startingOwner, stateDir, connection: 'starting', updatedAt: new Date().toISOString(),
      });
      return unlock;
    } catch (error) { await unlock(); throw error; }
  };
  const release = options.managed ? await withReceiverControl(runtimePaths, acquire) : await acquire();
  if (!release && options.managed) return;
  if (!release) throw new Error('Another receiver or leftover receiver lock exists; inspect before recovery');
  const readBindings = async () => validateBindings(JSON.parse(await readFile(configFile, 'utf8')));
  let config;
  try { config = await readBindings(); }
  catch { await release(); throw new Error('Missing or invalid bindings.json; bind a group first'); }
  const owner = await readJson(path.join(runtimePaths.lock, 'owner.json'));
  let lastPublishedConnection;
  let stopReason;
  let lastFailure;
  let runtimeStage = 'initialization';
  const publish = async (connection) => {
    const updatedAt = new Date().toISOString();
    await atomicJson(path.join(runtimePaths.runtime, 'status.json'), {
      pid: process.pid, token: owner.token, stateDir, configDigest:configurationDigest(config), connection, updatedAt,
      ...(stopReason ? {stopReason} : {}),
      ...(lastFailure ? { failure: lastFailure } : {}),
    });
    if (connection !== lastPublishedConnection) {
      await appendFile(path.join(runtimePaths.runtime, 'connection-events.ndjson'),
        `${JSON.stringify({ pid: process.pid, connection, updatedAt, ...(stopReason ? {stopReason} : {}) })}\n`, { mode: 0o600 });
      lastPublishedConnection = connection;
    }
  };
  const ws = new Lark.WSClient({ ...credentials, logger });
  const contextTransport = readTransport(credentials);
  const contextOptions = {transport:contextTransport,
    imageDirectory:path.join(stateDir,'feishu',digest(credentials.appId),'images'),
    contextStateDir:path.resolve(stateDir)===defaultStateDir({}) ? undefined : stateDir,
  };
  const rateLimiter = createFeishuRateLimiter({ gateDir: stateDir, appId: credentials.appId });
  const router = createMessageRouter({stateDir,appId:credentials.appId});
  const outboundFollowUps = createOutboundFollowUps({stateDir,appId:credentials.appId,log:print,
    async reply(messageId,text,uuid,{deadlineMs=Infinity}={}) {
      const response=await rateLimiter.execute(()=>api(()=>client.im.v1.message.reply({path:{message_id:messageId},
        data:{msg_type:'text',content:JSON.stringify({text}),uuid}})),{deadlineMs:Math.min(Date.now()+25000,deadlineMs),attemptHeadroomMs:15000});
      return response.data;
    }});
  const feedback = createProcessingFeedback({stateDir, appId:credentials.appId,
    transport:reactionTransport(credentials, { rateLimiter }), log:print});
  const receiver = createReceiver({ appId: credentials.appId, botId, config, stateDir, loadConfig: readBindings, log: print,
    feedback,
    prepareReply: renderReply,
    context:item => resolveContext(item,contextOptions), admitRoute:router.admit, confirmReply:router.rememberReply,
    async reply(messageId, answer, requestId, prepared, {deadlineMs=Infinity}={}) {
      // One bounded text response; keep UUID stable for Feishu deduplication.
      const rendered = prepared ?? renderReply(answer.length > 12000 ? `${answer.slice(0, 12000)}\n\n（回答过长，完整内容请在 Codex 查看。）` : answer);
      const response = await rateLimiter.execute(() => api(() => client.im.v1.message.reply({ path: { message_id: messageId },
        data: { msg_type: rendered.msgType, content: JSON.stringify(rendered.content), uuid: digest(requestId).slice(0, 32) } })), {deadlineMs:Math.min(Date.now()+25000,deadlineMs),attemptHeadroomMs:15000});
      return {message_id:response.data?.message_id,msg_type:rendered.msgType,body:{content:JSON.stringify(rendered.content)},renderMode:rendered.mode};
    },
  });
  let stopping = false;
  const stop = reason => { stopReason=reason;stopping = true; ws.close({ force: true }); };
  const onInterrupt=()=>stop('sigint'),onTerminate=()=>stop('sigterm');
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  try {
    await publish('starting');
    runtimeStage = 'feedback_recovery';
    await feedback.recover();
    await receiver.recover();
    const unsettled = await receiver.unsettled();
    if (unsettled.length) print({ type: 'unsettled', requests: unsettled });
    runtimeStage = 'connection_start';
    await ws.start({ eventDispatcher: new Lark.EventDispatcher({ logger }).register({
      'im.message.receive_v1': (data) => receiver.handle(data),
    }) });
    let previous;
    const deadline = Date.now() + 30000;
    let connected = false;
    let heartbeatAt = 0;
    while (!stopping) {
      runtimeStage = 'connection_status';
      const state = ws.getConnectionStatus().state;
      if (state === 'connected') { receiver.tick();outboundFollowUps.tick(); }
      if (state !== previous) { print({ type: 'connection', state }); previous = state; }
      runtimeStage = 'heartbeat';
      if (Date.now() - heartbeatAt > 1000) {
        try { applyBindingsSnapshot(config, await readBindings()); } catch { /* Keep serving the last valid snapshot. */ }
        await publish(state); heartbeatAt = Date.now();
      }
      runtimeStage = 'stop_control';
      const control = await readJson(path.join(runtimePaths.runtime, 'stop.json'));
      if (control?.pid === process.pid && control?.token === owner.token) { stop('control'); break; }
      const reload = await readJson(path.join(runtimePaths.runtime, 'reload.json'));
      if (reload?.pid === process.pid && reload?.token === owner.token) { stop('reload'); break; }
      if (state === 'connected') connected = true;
      if (state === 'failed' || (!connected && Date.now() > deadline)) {
        stopReason=state==='failed' ? 'connection_failed' : 'startup_timeout';
        throw new Error('Feishu long connection could not be established');
      }
      await delay(500);
    }
  } catch(error) {
    stopReason ??= 'runtime_failed';
    lastFailure = runtimeFailure(error, runtimeStage);
    try { await recordRuntimeFailure(runtimePaths, error, runtimeStage); recordedRuntimeError = error; } catch { /* Preserve the original error if storage is unavailable. */ }
    print({type:'receiver-failure',reason:stopReason,failure:safeFailure(error,'receiver')});
    throw error;
  } finally {
    ws.close({ force: true });
    try { await receiver.stop(); await feedback.stop();await outboundFollowUps.stop(); }
    finally {
      try { await publish('stopped'); }
      finally {
        await release();
        process.removeListener('SIGINT', onInterrupt);
        process.removeListener('SIGTERM', onTerminate);
        try {
          await finishReload({
            stopReason, paths: runtimePaths, stateDir,
            spawnServe: () => spawnManagedServe({
              script: fileURLToPath(import.meta.url), stateDir,
              cwd: path.dirname(fileURLToPath(import.meta.url)),
              logPath: path.join(runtimePaths.runtime, 'receiver.log'),
            }),
          });
        } catch (error) { print({type:'reload-spawn-failed',failure:safeFailure(error,'reload')}); }
      }
    }
  }
}

try {
  if (realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    main(process.argv.slice(2)).catch(async (error) => {
      if (runtimeFailurePaths && recordedRuntimeError !== error) await recordRuntimeFailure(runtimeFailurePaths, error, 'serve_exit').catch(() => {});
      // Never serialize SDK/Axios errors: they can contain credentials and tokens.
      process.stderr.write(error.safe ? `${error.message}\n` : 'Feishu command failed. Check permissions, network, local bindings and receiver locks.\n');
      process.exitCode = 1;
    });
  }
} catch { /* Import only. */ }
