import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const replacements = new Map();

// Windows can reject simultaneous replacements of one destination. Serialize
// that final step within this process; business read/modify/write locks remain
// with callers, and independent writes may still prepare/finish out of order.
async function replaceFile(temporary, file, replace, wait) {
  const absolute = path.resolve(file);
  const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  const previous = replacements.get(key);
  let release;
  const current = new Promise(resolve => { release = resolve; });
  replacements.set(key, current);
  try {
    await previous;
    for (let attempt = 0; ; attempt += 1) {
      try { await replace(temporary, file); return; }
      catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 4) throw error;
        await wait(50 * (attempt + 1));
      }
    }
  } finally {
    if (replacements.get(key) === current) replacements.delete(key);
    release();
  }
}

// Atomic replacement protects readers from partial JSON, not lost updates
// between read/modify/write operations or ordering across separate processes.
export async function atomicJson(file, value, {
  space = 0, trailingNewline = false, createDirectory = true,
  replace = rename, wait = delay,
} = {}) {
  const serialized = JSON.stringify(value, null, space);
  if (serialized === undefined) throw new TypeError('Value is not JSON serializable');
  const content = serialized + (trailingNewline ? '\n' : '');
  if (createDirectory) await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let created = false;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    created = true;
    try { await handle.writeFile(content); await handle.sync(); }
    finally { await handle.close(); }
    await replaceFile(temporary, file, replace, wait);
  } finally {
    if (created) await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}
