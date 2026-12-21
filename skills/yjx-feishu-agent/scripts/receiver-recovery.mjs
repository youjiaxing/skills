import path from 'node:path';
import { spawn } from 'node:child_process';
import { appendFile, open, rm } from 'node:fs/promises';
import { lockThread } from './state.mjs';
import { readJson, atomicJson, receiverStatus, recoverReceiverLock } from './receiver-runtime.mjs';

export async function withReceiverControl(paths, operation) {
  const release = await lockThread(paths.runtime, 'lifecycle', performance.now() + 10000);
  if (!release) throw new Error('Receiver lifecycle operation is busy; inspect before retrying');
  try { return await operation(); } finally { await release(); }
}

export async function recoveryEnabled(paths, stateDir) {
  const policy = await readJson(path.join(paths.runtime, 'recovery.json'));
  return policy?.enabled === true && policy.stateDir === stateDir;
}

export async function setRecovery(paths, stateDir, enabled) {
  await atomicJson(path.join(paths.runtime, 'recovery.json'), {
    enabled, stateDir, updatedAt: new Date().toISOString(),
  });
}

// Called under the lifecycle lock by explicit start, or by managed serve after
// policy validation. Never touches Codex sender locks or unsettled requests.
export async function recoverManagedReceiver(appId, options = {}) {
  const status = await receiverStatus(appId, options);
  if (status.state !== 'stale_lock') return { recovered: false, state: status.state };
  const recovered = await recoverReceiverLock(appId, options);
  return { recovered, state: (await receiverStatus(appId, options)).state };
}

// Only fixed stages, allowlisted system codes and numeric API/HTTP codes persist.
export function runtimeFailure(error, stage) {
  const systemCodes = new Set(['EACCES', 'EPERM', 'EBUSY', 'ENOENT', 'ENOSPC', 'EIO',
    'EMFILE', 'ENFILE', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN']);
  return { stage, code: 'RUNTIME_FAILURE',
    ...(systemCodes.has(error?.code) ? { systemCode: error.code } : {}),
    ...(Number.isSafeInteger(error?.apiCode) ? { apiCode: error.apiCode } : {}),
    ...(Number.isSafeInteger(error?.httpStatus) ? { httpStatus: error.httpStatus } : {}),
  };
}

export async function recordRuntimeFailure(paths, error, stage) {
  const failure = { pid: process.pid, observedAt: new Date().toISOString(), ...runtimeFailure(error, stage) };
  await atomicJson(path.join(paths.runtime, 'last-failure.json'), failure);
  await appendFile(path.join(paths.runtime, 'failures.ndjson'), `${JSON.stringify(failure)}\n`, { mode: 0o600 });
  return failure;
}

export async function spawnManagedServe({ node = process.execPath, script, stateDir, cwd, logPath }) {
  const log = await open(logPath, 'a', 0o600);
  try {
    const child = spawn(node, [script, 'serve', '--managed', '--state-dir', stateDir], {
      detached: true, stdio: ['ignore', log.fd, log.fd], cwd, shell: false, windowsHide: true,
    });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    return child;
  } finally { await log.close(); }
}

// After a reload request, the dying process must spawn the successor itself.
// Callers wait for the inbound job to finish first; this must not run under stop.
export async function finishReload({ stopReason, paths, stateDir, spawnServe }) {
  if (stopReason !== 'reload') return { respawned: false };
  await rm(path.join(paths.runtime, 'reload.json'), { force: true });
  if (!await recoveryEnabled(paths, stateDir)) return { respawned: false };
  await spawnServe();
  return { respawned: true };
}
