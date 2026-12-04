import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  listAsarFiles,
  normalizeAsarPath,
  openAsarMetadata,
  parseCliArgs,
  readAsarFile,
  searchAsar,
} from '../scripts/inspect-asar.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(new URL('../scripts/inspect-asar.mjs', import.meta.url));
const tempDirs = [];

async function makeTempDir(prefix = 'inspect-asar-') {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/** Build a valid Electron ASAR binary buffer using Chromium Pickle framing. */
function buildSyntheticAsar(fileEntries, extraNodes = {}) {
  const header = { files: {} };
  const payloadChunks = [];
  let offset = 0;

  function ensureDir(parts) {
    let cur = header;
    for (const part of parts) {
      if (!cur.files[part]) cur.files[part] = { files: {} };
      cur = cur.files[part];
    }
    return cur;
  }

  for (const [relPath, rawContent] of Object.entries(fileEntries)) {
    const buf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(rawContent, 'utf8');
    const parts = relPath.split('/');
    const fileName = parts.pop();
    const dir = ensureDir(parts);
    dir.files[fileName] = { size: buf.length, offset: String(offset) };
    payloadChunks.push(buf);
    offset += buf.length;
  }

  for (const [relPath, nodeMeta] of Object.entries(extraNodes)) {
    const parts = relPath.split('/');
    const fileName = parts.pop();
    const dir = ensureDir(parts);
    dir.files[fileName] = nodeMeta;
  }

  const headerJsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  // Chromium Pickle aligns string payloads to 4-byte boundaries.
  const paddedJsonLen = Math.ceil(headerJsonBuf.length / 4) * 4;
  const headerPicklePayload = 4 + paddedJsonLen;
  const headerSizeValue = 4 + headerPicklePayload;

  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerSizeValue, 4);
  prefix.writeUInt32LE(headerPicklePayload, 8);
  prefix.writeUInt32LE(headerJsonBuf.length, 12);

  const padding = Buffer.alloc(paddedJsonLen - headerJsonBuf.length);
  return Buffer.concat([prefix, headerJsonBuf, padding, ...payloadChunks]);
}

describe('inspect-asar core library and CLI', () => {
  it('lists, reads with offset/truncation, respects path boundaries, and searches safely', async () => {
    const dir = await makeTempDir();
    const asarPath = path.join(dir, 'app.asar');
    const unpackedDir = `${asarPath}.unpacked`;
    await mkdir(path.join(unpackedDir, 'native'), { recursive: true });
    await mkdir(path.join(unpackedDir, 'native', 'subdir'), { recursive: true });
    await writeFile(path.join(unpackedDir, 'native', 'note.txt'), 'unpacked-hello-world\n', 'utf8');
    await writeFile(path.join(unpackedDir, '..dotdot-valid.txt'), 'dotdot-name-ok\n', 'utf8');

    const outsideSecretPath = path.join(dir, 'outside-secret.txt');
    await writeFile(outsideSecretPath, 'TOP_SECRET_OUTSIDE\n', 'utf8');
    await symlink(outsideSecretPath, path.join(unpackedDir, 'native', 'escape-link.txt'));

    const asarBuf = buildSyntheticAsar(
      {
        'package.json': '{"name":"demo-app","version":"1.2.3"}\n',
        'empty.txt': '',
        'apps/server/dist/server.mjs': 'const A = "AGY_ACP_FORCE_FILE_STORAGE";\nconst B = "hello";\nconst C = "agy_acp_force_file_storage";\n',
        'apps/server/dist/server.mjs.map': '{"mappings":"AGY_ACP_FORCE_FILE_STORAGE"}\n',
        'apps/server-old/dist/server.mjs': 'const OLD = "AGY_ACP_FORCE_FILE_STORAGE";\n',
        'assets/logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
        'assets/binary-no-ext': Buffer.from([0x41, 0x00, 0x42, 0x43]),
      },
      {
        'native/note.txt': { unpacked: true }, // header omits size
        'native/escape-link.txt': { size: 19, unpacked: true },
        'native/subdir': { size: 0, unpacked: true },
        '..dotdot-valid.txt': { size: 15, unpacked: true },
        'links/alias': { link: 'package.json' },
      },
    );
    await writeFile(asarPath, asarBuf);

    // Listing with limit and directory-boundary prefix (must NOT match apps/server-old)
    const allList = listAsarFiles(asarPath, { limit: 2 });
    assert.equal(allList.total, 12);
    assert.equal(allList.truncated, true);
    assert.equal(allList.entries.length, 2);

    const distList = listAsarFiles(asarPath, { prefix: './apps/server/' });
    assert.deepEqual(
      distList.entries.map((e) => e.path),
      ['apps/server/dist/server.mjs', 'apps/server/dist/server.mjs.map'],
    );

    // Reading packed file with byte offset & maxBytes, 0-byte file, and offset >= size
    const slice = readAsarFile(asarPath, 'package.json', { offsetBytes: 1, maxBytes: 16 });
    assert.equal(slice.content, '"name":"demo-app');
    assert.equal(slice.truncated, true);
    assert.equal(slice.unpacked, false);

    const emptyRead = readAsarFile(asarPath, 'empty.txt');
    assert.equal(emptyRead.content, '');
    assert.equal(emptyRead.size, 0);
    assert.equal(emptyRead.truncated, false);

    const pastEof = readAsarFile(asarPath, 'package.json', { offsetBytes: 9999 });
    assert.equal(pastEof.content, '');
    assert.equal(pastEof.bytesRead, 0);
    assert.equal(pastEof.truncated, false);

    // Reading valid unpacked files including `..dotdot-valid.txt`
    const unpacked = readAsarFile(asarPath, 'native/note.txt');
    assert.equal(unpacked.content, 'unpacked-hello-world\n');
    assert.equal(unpacked.unpacked, true);

    const dotdotValid = readAsarFile(asarPath, '..dotdot-valid.txt');
    assert.equal(dotdotValid.content, 'dotdot-name-ok\n');

    // Unpacked symlink escape and non-regular-file unpacked target must be rejected
    assert.throws(() => readAsarFile(asarPath, 'native/escape-link.txt'), /symlink outside archive root/i);
    assert.throws(() => readAsarFile(asarPath, 'native/subdir'), /not a regular file/i);

    // Reject directory, symlink, traversal, and missing entry
    assert.throws(() => readAsarFile(asarPath, 'apps/server'), /directory/i);
    assert.throws(() => readAsarFile(asarPath, 'links/alias'), /symlink/i);
    assert.throws(() => normalizeAsarPath('../secret'), /Invalid ASAR relative path/);
    assert.throws(() => readAsarFile(asarPath, 'does/not/exist.txt'), /not found/i);

    // Exact single-file --file filter must NOT match sibling `.mjs.map`
    const singleFileSearch = searchAsar(asarPath, 'AGY_ACP_FORCE_FILE_STORAGE', {
      fileFilter: 'apps/server/dist/server.mjs',
      ignoreCase: true,
      contextChars: 12,
    });
    assert.equal(singleFileSearch.matches.length, 2);
    assert.ok(singleFileSearch.matches.every((m) => m.file === 'apps/server/dist/server.mjs'));
    assert.equal(singleFileSearch.matches[0].line, 1);
    assert.equal(singleFileSearch.matches[1].line, 3);

    // Unpacked file with omitted header size is still searchable in full, while escaped symlink is skipped
    const unpackedSearch = searchAsar(asarPath, 'unpacked-hello-world');
    assert.equal(unpackedSearch.matches.length, 1);
    assert.equal(unpackedSearch.matches[0].file, 'native/note.txt');

    const escapedSearch = searchAsar(asarPath, 'TOP_SECRET_OUTSIDE');
    assert.equal(escapedSearch.matches.length, 0);

    // Regex search handles zero-length matches without infinite loops and honors maxMatches
    const zeroLen = searchAsar(asarPath, '^', {
      fileFilter: 'apps/server/dist/server.mjs',
      regex: true,
      maxMatches: 2,
    });
    assert.equal(zeroLen.matches.length, 1);

    const capped = searchAsar(asarPath, 'const', {
      fileFilter: 'apps/server/dist/server.mjs',
      maxMatches: 2,
    });
    assert.equal(capped.matches.length, 2);
    assert.equal(capped.truncated, true);

    // CLI JSON invocation end-to-end with `=` syntax
    const { stdout } = await execFileAsync(process.execPath, [
      SCRIPT_PATH,
      `--asar=${asarPath}`,
      '--search=demo-app',
      '--file=package.json',
      '--max-matches=5',
      '--context=10',
      '--json',
    ]);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.matches.length, 1);
    assert.equal(parsed.matches[0].file, 'package.json');
  });

  it('rejects corrupt, truncated, out-of-bounds ASAR archives and invalid CLI flags', async () => {
    const dir = await makeTempDir();

    const tinyPath = path.join(dir, 'tiny.asar');
    await writeFile(tinyPath, Buffer.from('short'));
    assert.throws(() => openAsarMetadata(tinyPath), /too small/i);

    const badPicklePath = path.join(dir, 'bad-pickle.asar');
    const badBuf = Buffer.alloc(32);
    badBuf.writeUInt32LE(8, 0);
    await writeFile(badPicklePath, badBuf);
    assert.throws(() => openAsarMetadata(badPicklePath), /unexpected size pickle/i);

    const oobEntryPath = path.join(dir, 'oob.asar');
    const oobBuf = buildSyntheticAsar({}, { 'bad.txt': { size: 99999, offset: '0' } });
    await writeFile(oobEntryPath, oobBuf);
    assert.throws(() => readAsarFile(oobEntryPath, 'bad.txt'), /exceeds archive size/i);

    assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown argument/);
    assert.throws(() => parseCliArgs(['--asar', 'x', '--limit', '-1']), /Invalid integer/);
    assert.throws(() => parseCliArgs(['--asar', 'x', '--limit', '']), /Invalid integer/);
    assert.throws(() => parseCliArgs(['--asar', 'x', '--limit', '  ']), /Invalid integer/);
    assert.throws(() => parseCliArgs(['--asar', 'x', '--max-matches', '0']), /must be >= 1/);
    assert.throws(() => parseCliArgs(['--asar', 'x', '--max-bytes=0']), /must be >= 1/);
    assert.throws(() => parseCliArgs(['--asar', 'x', '--list', '--read', 'a']), /Conflicting command flags/);
    assert.equal(parseCliArgs(['--asar', 'x', '--list', '--limit=5']).limit, 5);
  });
});
