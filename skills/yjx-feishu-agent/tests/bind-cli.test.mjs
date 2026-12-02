import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { saveCredentials } from '../scripts/feishu-credentials.mjs';
import { receiverPaths } from '../scripts/receiver-runtime.mjs';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/feishu.mjs', import.meta.url));
const target = '22222222-2222-4222-8222-222222222222';
const source = '11111111-1111-4111-8111-111111111111';
const appId = 'cli_fixture';

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'yjx-feishu-bind-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const stateDir = path.join(home, 'state');
  const baseDir = path.join(home, 't3 state');
  const feishu = path.join(stateDir, 'feishu');
  const file = path.join(feishu, 'bindings.json');
  const t3 = path.join(home, 't3-fixture.mjs');
  await mkdir(feishu, { recursive: true });
  await saveCredentials({ appId, appSecret: 'fixture' }, stateDir);
  await writeFile(t3, `
    import assert from 'node:assert/strict';
    assert.deepEqual(process.argv.slice(2), ['thread', 'show', ${JSON.stringify(target)}, '--messages', '1', '--json', '--base-dir', ${JSON.stringify(baseDir)}]);
    const archived = process.env.YJX_BIND_FIXTURE_TARGET === 'archived';
    const threadId = process.env.YJX_BIND_FIXTURE_TARGET === 'mismatch' ? 'other' : process.argv[4];
    console.log(JSON.stringify({ thread: { threadId, archived } }));
  `);
  const previous = { version: 1, t3Command: [process.execPath, t3], t3BaseDir: baseDir,
    bindings: [{ chatId: 'oc_existing', users: ['ou_other'], requireMention: true }] };
  const original = JSON.stringify(previous);
  await writeFile(file, original);
  function bind(chat, flags = [], targetState = 'active') {
    return execute(process.execPath, [script, 'bind', '--state-dir', stateDir, '--chat', chat, '--user', 'ou_owner', ...flags], {
      env: { ...process.env, HOME: home, USERPROFILE: home, YJX_BIND_FIXTURE_TARGET: targetState },
      timeout: 20000,
    });
  }
  return { home, file, feishu, previous, original, bind };
}

test('T3 bind saves a distinct source and the new group only, with a recovery snapshot', async t => {
  const { bind, file, previous } = await fixture(t);
  const { stdout } = await bind('oc_new', ['--t3-thread', target, '--require-mention', 'false']);
  const receipt = JSON.parse(stdout);
  assert.notEqual(receipt.threadId, target);
  const expected = { ...previous, bindings: [...previous.bindings, {
    chatId: 'oc_new', users: ['ou_owner'], threadId: receipt.threadId, requireMention: false,
    threadTargets: { [receipt.threadId]: { kind: 't3', threadId: target } },
  }] };
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), expected);
  const history = JSON.parse(await readFile(receipt.history, 'utf8'));
  assert.deepEqual(history.previous, previous);
  assert.deepEqual(history.next, expected);
});

test('T3 bind leaves the file untouched on invalid, occupied, or unreadable destinations', async t => {
  const { bind, file, feishu, home, original } = await fixture(t);
  const flags = ['--t3-thread', target];
  await assert.rejects(bind('oc_existing', flags), /Group already bound/);
  await assert.rejects(bind('oc_new', [...flags, '--thread', target]), /source UUID must differ/);
  await assert.rejects(bind('oc_new', [...flags, '--require-mention', 'no']), /must be true or false/);
  await assert.rejects(bind('oc_new', flags, 'archived'), /not readable and active \(archived\)/);
  await assert.rejects(bind('oc_new', flags, 'mismatch'), /not readable and active \(unknown\)/);
  await mkdir(receiverPaths(appId, home).lock, { recursive: true });
  await assert.rejects(bind('oc_new', flags), /Stop receiver/);
  assert.equal(await readFile(file, 'utf8'), original);
  assert.deepEqual(await readdir(feishu), ['bindings.json']);
});

test('bind accepts an existing T3 source key and preserves legacy Codex and quote-only routes', async t => {
  const { bind, file } = await fixture(t);
  await bind('oc_t3', ['--t3-thread', target, '--thread', source]);
  await bind('oc_codex', ['--thread', source]);
  await bind('oc_quotes');
  const { bindings } = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(bindings.slice(1), [
    { chatId: 'oc_t3', users: ['ou_owner'], threadId: source, threadTargets: { [source]: { kind: 't3', threadId: target } } },
    { chatId: 'oc_codex', users: ['ou_owner'], threadId: source },
    { chatId: 'oc_quotes', users: ['ou_owner'] },
  ]);
});
