import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicJson } from '../scripts/atomic-json.mjs';
import { writeJournal } from '../scripts/feishu-core.mjs';
import { reserveRecord, saveRecord } from '../scripts/state.mjs';

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'feishu-atomic-json-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, file: path.join(directory, 'record.json') };
}

test('concurrent replacements expose only complete snapshots and clean their temporary files', async t => {
  const { directory, file } = await fixture(t);
  const values = Array.from({ length: 12 }, (_, sequence) => ({ sequence, text: '完整'.repeat(10000) }));
  await atomicJson(file, values[0]);
  const writing = Promise.allSettled(values.map(value => atomicJson(file, value)));
  // Finite reads exercise visibility while allowing Windows rename to acquire
  // the target after readers close it, even under a fully parallel test run.
  for (let i = 0; i < values.length; i++) {
    const observed = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(observed, values[observed.sequence]);
  }
  for (const result of await writing) {
    if (result.status === 'rejected') throw result.reason;
  }
  const observed = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(observed, values[observed.sequence]);
  assert.deepEqual(await readdir(directory), ['record.json']);
});

test('transient replacement errors retry without exposing the new snapshot before success', async t => {
  const { directory, file } = await fixture(t);
  const previous = { submitted: true, answerMessageId: 'fixture-confirmed' };
  const next = { ...previous, registered: true };
  await atomicJson(file, previous);
  const codes = ['EPERM', 'EACCES', 'EBUSY'];
  const waits = [];
  let attempts = 0;
  await atomicJson(file, next, {
    replace: async (source, target) => {
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), previous);
      if (attempts < codes.length) throw Object.assign(new Error('temporary contention'), { code: codes[attempts++] });
      attempts++;
      await rename(source, target);
    },
    wait: async ms => { waits.push(ms); },
  });
  assert.equal(attempts, 4);
  assert.deepEqual(waits, [50, 100, 150]);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), next);
  assert.deepEqual(await readdir(directory), ['record.json']);
});

test('permanent or exhausted replacement failure preserves the old journal and removes temporary data', async t => {
  const { directory, file } = await fixture(t);
  await writeFile(file, '{"submitted":true}');
  for (const [code, expectedAttempts] of [['EIO', 1], ['EBUSY', 5]]) {
    let attempts = 0;
    await assert.rejects(atomicJson(file, { submitted: false }, {
      replace: async () => { attempts++; throw Object.assign(new Error('replacement failed'), { code }); },
      wait: async () => {},
    }), { code });
    assert.equal(attempts, expectedAttempts);
    assert.equal(await readFile(file, 'utf8'), '{"submitted":true}');
    assert.deepEqual(await readdir(directory), ['record.json']);
  }
});

test('a failed replacement releases its destination queue while other destinations stay independent', { timeout: 10000 }, async t => {
  const { directory, file } = await fixture(t);
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const first = atomicJson(file, { sequence: 1 }, {
    replace: async () => { entered(); await gate; throw Object.assign(new Error('disk error'), { code: 'EIO' }); },
  });
  const failed = assert.rejects(first, { code: 'EIO' });
  await started;
  const second = atomicJson(file, { sequence: 2 });
  try {
    await atomicJson(path.join(directory, 'independent.json'), { done: true });
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, 'independent.json'), 'utf8')), { done: true });
  } finally { release(); }
  await failed;
  await second;
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { sequence: 2 });
  assert.deepEqual((await readdir(directory)).sort(), ['independent.json', 'record.json']);
});

test('journal wrappers retain existing bytes and refuse to recreate a missing reserved request directory', async t => {
  const { directory, file } = await fixture(t);
  await writeJournal(file, { submitted: true });
  assert.equal(await readFile(file, 'utf8'), '{\n  "submitted": true\n}');
  const { record } = await reserveRecord(directory, { requestId: 'fixture', submitted: true });
  record.answerMessageId = 'fixture-answer';
  await saveRecord(directory, record);
  const requestDirectory = path.join(directory, 'requests', 'fixture');
  const saved = await readFile(path.join(requestDirectory, 'record.json'), 'utf8');
  assert.equal(saved, `${JSON.stringify(record, null, 2)}\n`);
  await rm(requestDirectory, { recursive: true });
  await assert.rejects(saveRecord(directory, record), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(requestDirectory, 'record.json')), { code: 'ENOENT' });
});
