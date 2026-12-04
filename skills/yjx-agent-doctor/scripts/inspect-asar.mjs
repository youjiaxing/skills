#!/usr/bin/env node

import { openSync, readSync, closeSync, statSync, existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const DEFAULT_LIST_LIMIT = 200;
const DEFAULT_READ_MAX_BYTES = 64 * 1024;
const DEFAULT_SEARCH_CONTEXT = 200;
const DEFAULT_MAX_MATCHES = 20;
const DEFAULT_SEARCH_MAX_FILE_BYTES = 32 * 1024 * 1024;

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.bmp', '.svgz',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.node', '.dll', '.dylib', '.so', '.exe', '.bin', '.wasm',
  '.zip', '.gz', '.tar', '.br', '.zst', '.pdf', '.mp3', '.mp4', '.wav', '.ogg', '.webm',
  '.sqlite', '.db', '.asar',
]);

export function normalizeAsarPath(relPath) {
  if (typeof relPath !== 'string') return '';
  const cleaned = relPath
    .replaceAll('\\', '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.some((p) => p === '.' || p === '..')) {
    throw new Error(`Invalid ASAR relative path: ${relPath}`);
  }
  return parts.join('/');
}

function matchesPathFilter(entryPath, normFilter) {
  if (!normFilter) return true;
  return entryPath === normFilter || entryPath.startsWith(`${normFilter}/`);
}

function isPathOutsideRoot(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function readExact(fd, length, position) {
  const buf = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, position + total);
    if (n === 0) break;
    total += n;
  }
  if (total !== length) {
    throw new Error(`Unexpected EOF reading ASAR (wanted ${length} bytes at offset ${position}, got ${total})`);
  }
  return buf;
}

export function openAsarMetadata(asarPath) {
  const resolvedPath = path.resolve(asarPath);
  const st = statSync(resolvedPath);
  if (!st.isFile()) {
    throw new Error(`ASAR path is not a regular file: ${resolvedPath}`);
  }
  const fileSize = st.size;
  if (fileSize < 16) {
    throw new Error(`Invalid ASAR archive (file too small: ${fileSize} bytes): ${resolvedPath}`);
  }

  const fd = openSync(resolvedPath, 'r');
  try {
    const prefix = readExact(fd, 16, 0);
    const sizePicklePayload = prefix.readUInt32LE(0);
    const headerSizeValue = prefix.readUInt32LE(4);
    const headerPicklePayload = prefix.readUInt32LE(8);
    const headerJsonByteLen = prefix.readUInt32LE(12);

    if (sizePicklePayload !== 4) {
      throw new Error(`Invalid ASAR archive (unexpected size pickle payload ${sizePicklePayload})`);
    }
    if (headerSizeValue < 8 || headerPicklePayload < 4) {
      throw new Error(`Invalid ASAR archive (invalid header sizes: ${headerSizeValue}, ${headerPicklePayload})`);
    }
    const baseOffset = 8 + headerSizeValue;
    if (baseOffset > fileSize || 16 + headerJsonByteLen > baseOffset || headerJsonByteLen > headerPicklePayload - 4) {
      throw new Error(`Invalid ASAR archive (header length ${headerJsonByteLen} exceeds bounds)`);
    }

    const headerBuf = readExact(fd, headerJsonByteLen, 16);
    let header;
    try {
      header = JSON.parse(headerBuf.toString('utf8'));
    } catch (error) {
      throw new Error(`Invalid ASAR archive (corrupt header JSON): ${error?.message || error}`);
    }
    if (!header || typeof header !== 'object' || !header.files || typeof header.files !== 'object') {
      throw new Error('Invalid ASAR archive (missing root files directory)');
    }

    return {
      asarPath: resolvedPath,
      fileSize,
      baseOffset,
      header,
    };
  } finally {
    closeSync(fd);
  }
}

function collectEntries(node, prefix, out) {
  if (!node || typeof node !== 'object' || !node.files || typeof node.files !== 'object') return;
  for (const [name, child] of Object.entries(node.files)) {
    const entryPath = prefix ? `${prefix}/${name}` : name;
    if (child && typeof child === 'object' && child.files && typeof child.files === 'object') {
      collectEntries(child, entryPath, out);
    } else if (child && typeof child === 'object') {
      const size = typeof child.size === 'number' && Number.isInteger(child.size) && child.size >= 0 ? child.size : 0;
      const offset = child.offset !== undefined && child.offset !== null ? Number(child.offset) : null;
      out.push({
        path: entryPath,
        size,
        offset: Number.isSafeInteger(offset) && offset >= 0 ? offset : null,
        unpacked: Boolean(child.unpacked),
        link: typeof child.link === 'string' ? child.link : null,
        node: child,
      });
    }
  }
}

export function listAsarFiles(asarPath, options = {}) {
  const { prefix = '', limit = DEFAULT_LIST_LIMIT } = options;
  const meta = openAsarMetadata(asarPath);
  const normPrefix = prefix ? normalizeAsarPath(prefix) : '';
  const all = [];
  collectEntries(meta.header, '', all);
  all.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const filtered = all.filter((e) => matchesPathFilter(e.path, normPrefix));

  const effectiveLimit = Number.isInteger(limit) && limit > 0 ? limit : 0;
  const sliced = effectiveLimit > 0 ? filtered.slice(0, effectiveLimit) : filtered;
  const entries = sliced.map(({ path: p, size, offset, unpacked, link }) => ({
    path: p,
    size,
    offset,
    unpacked,
    link,
  }));
  return {
    asarPath: meta.asarPath,
    prefix: normPrefix,
    total: filtered.length,
    truncated: effectiveLimit > 0 && filtered.length > effectiveLimit,
    entries,
  };
}

function lookupEntryNode(header, normPath) {
  const parts = normPath.split('/');
  let current = header;
  for (const part of parts) {
    if (!current || typeof current !== 'object' || !current.files || !Object.hasOwn(current.files, part)) {
      return null;
    }
    current = current.files[part];
  }
  return current;
}

function resolveUnpackedTarget(meta, normPath) {
  const unpackedRoot = path.resolve(`${meta.asarPath}.unpacked`);
  const lexicalTarget = path.resolve(unpackedRoot, normPath);
  if (isPathOutsideRoot(unpackedRoot, lexicalTarget)) {
    throw new Error(`Refusing to read unpacked path outside archive root: ${normPath}`);
  }
  if (!existsSync(unpackedRoot) || !existsSync(lexicalTarget)) {
    throw new Error(`ASAR entry is unpacked and not found on disk: ${lexicalTarget}`);
  }
  const realRoot = realpathSync(unpackedRoot);
  const realTarget = realpathSync(lexicalTarget);
  if (isPathOutsideRoot(realRoot, realTarget)) {
    throw new Error(`Refusing to follow unpacked symlink outside archive root: ${normPath}`);
  }
  const st = statSync(realTarget);
  if (!st.isFile()) {
    throw new Error(`ASAR unpacked entry is not a regular file: ${normPath}`);
  }
  return { realTarget, size: st.size };
}

function readEntryBuffer(
  meta,
  normPath,
  node,
  { offsetBytes = 0, maxBytes = DEFAULT_READ_MAX_BYTES, sharedFd = null, rejectIfLargerThan = null } = {},
) {
  if (!Number.isInteger(offsetBytes) || offsetBytes < 0) {
    throw new Error(`Invalid byte offset: ${offsetBytes}`);
  }
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error(`Invalid maxBytes: ${maxBytes}`);
  }
  if (node.files && typeof node.files === 'object') {
    throw new Error(`ASAR entry is a directory, use --list instead: ${normPath}`);
  }
  if (typeof node.link === 'string') {
    throw new Error(`ASAR entry is a symlink (target: ${node.link}): ${normPath}`);
  }
  if (node.unpacked) {
    const { realTarget, size } = resolveUnpackedTarget(meta, normPath);
    if (rejectIfLargerThan !== null && size > rejectIfLargerThan) {
      return { skippedTooLarge: true, size };
    }
    const start = Math.min(offsetBytes, size);
    const toRead = Math.min(maxBytes, Math.max(0, size - start));
    const fd = openSync(realTarget, 'r');
    try {
      const buf = toRead > 0 ? readExact(fd, toRead, start) : Buffer.alloc(0);
      return {
        buffer: buf,
        size,
        offsetBytes: start,
        bytesRead: toRead,
        truncated: start + toRead < size,
        unpacked: true,
      };
    } finally {
      closeSync(fd);
    }
  }

  const entrySize = typeof node.size === 'number' && Number.isInteger(node.size) && node.size >= 0 ? node.size : null;
  const entryOffset = node.offset !== undefined && node.offset !== null ? Number(node.offset) : null;
  if (entrySize === null || entryOffset === null || !Number.isSafeInteger(entryOffset) || entryOffset < 0) {
    throw new Error(`Invalid ASAR entry metadata for ${normPath}`);
  }
  const absStart = meta.baseOffset + entryOffset;
  if (absStart + entrySize > meta.fileSize) {
    throw new Error(`ASAR entry exceeds archive size: ${normPath}`);
  }
  if (rejectIfLargerThan !== null && entrySize > rejectIfLargerThan) {
    return { skippedTooLarge: true, size: entrySize };
  }

  const start = Math.min(offsetBytes, entrySize);
  const toRead = Math.min(maxBytes, Math.max(0, entrySize - start));
  const ownFd = sharedFd === null;
  const fd = ownFd ? openSync(meta.asarPath, 'r') : sharedFd;
  try {
    const buf = toRead > 0 ? readExact(fd, toRead, absStart + start) : Buffer.alloc(0);
    return {
      buffer: buf,
      size: entrySize,
      offsetBytes: start,
      bytesRead: toRead,
      truncated: start + toRead < entrySize,
      unpacked: false,
    };
  } finally {
    if (ownFd) closeSync(fd);
  }
}

export function readAsarFile(asarPath, relPath, options = {}) {
  const normPath = normalizeAsarPath(relPath);
  if (!normPath) {
    throw new Error('Missing ASAR relative file path');
  }
  const meta = openAsarMetadata(asarPath);
  const node = lookupEntryNode(meta.header, normPath);
  if (!node) {
    throw new Error(`ASAR entry not found: ${normPath}`);
  }
  const res = readEntryBuffer(meta, normPath, node, options);
  return {
    asarPath: meta.asarPath,
    path: normPath,
    size: res.size,
    offsetBytes: res.offsetBytes,
    bytesRead: res.bytesRead,
    truncated: res.truncated,
    unpacked: res.unpacked,
    content: res.buffer.toString('utf8'),
  };
}

function lineNumberAt(text, charIndex) {
  let line = 1;
  let pos = 0;
  while ((pos = text.indexOf('\n', pos)) !== -1 && pos < charIndex) {
    line += 1;
    pos += 1;
  }
  return line;
}

export function searchAsar(asarPath, pattern, options = {}) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new Error('Search pattern must be a non-empty string');
  }
  const {
    fileFilter = '',
    regex = false,
    ignoreCase = false,
    contextChars = DEFAULT_SEARCH_CONTEXT,
    maxMatches = DEFAULT_MAX_MATCHES,
    maxFileBytes = DEFAULT_SEARCH_MAX_FILE_BYTES,
  } = options;

  if (!Number.isInteger(contextChars) || contextChars < 0) {
    throw new Error(`Invalid contextChars: ${contextChars}`);
  }
  if (!Number.isInteger(maxMatches) || maxMatches <= 0) {
    throw new Error(`Invalid maxMatches: ${maxMatches}`);
  }
  if (!Number.isInteger(maxFileBytes) || maxFileBytes <= 0) {
    throw new Error(`Invalid maxFileBytes: ${maxFileBytes}`);
  }

  const ctx = contextChars;
  const limit = maxMatches;
  const normFilter = fileFilter ? normalizeAsarPath(fileFilter) : '';

  const matcher = regex
    ? new RegExp(pattern, ignoreCase ? 'gi' : 'g')
    : null;
  const needle = ignoreCase ? pattern.toLowerCase() : pattern;

  const meta = openAsarMetadata(asarPath);
  const all = [];
  collectEntries(meta.header, '', all);
  all.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const candidates = all.filter((e) => matchesPathFilter(e.path, normFilter));
  const exactSingleFile = Boolean(normFilter && candidates.length === 1 && candidates[0].path === normFilter);
  const matches = [];
  let filesScanned = 0;
  let filesSkipped = 0;
  let truncated = false;

  const asarFd = openSync(meta.asarPath, 'r');
  try {
    for (const entry of candidates) {
      if (entry.link) {
        filesSkipped += 1;
        continue;
      }
      const ext = path.extname(entry.path).toLowerCase();
      if (!exactSingleFile && BINARY_EXTENSIONS.has(ext)) {
        filesSkipped += 1;
        continue;
      }
      if (!exactSingleFile && !entry.unpacked && entry.size > maxFileBytes) {
        filesSkipped += 1;
        continue;
      }

      let readRes;
      try {
        readRes = readEntryBuffer(meta, entry.path, entry.node, {
          offsetBytes: 0,
          maxBytes: exactSingleFile
            ? Number.MAX_SAFE_INTEGER
            : (entry.unpacked ? maxFileBytes : Math.max(1, entry.size)),
          sharedFd: asarFd,
          rejectIfLargerThan: exactSingleFile ? null : maxFileBytes,
        });
      } catch {
        filesSkipped += 1;
        continue;
      }

      if (readRes.skippedTooLarge) {
        filesSkipped += 1;
        continue;
      }

      // Skip files with NUL bytes unless the user explicitly requested that single file.
      if (!exactSingleFile && readRes.buffer.includes(0)) {
        filesSkipped += 1;
        continue;
      }

      filesScanned += 1;
      const text = readRes.buffer.toString('utf8');

      if (matcher) {
        matcher.lastIndex = 0;
        let m;
        while ((m = matcher.exec(text)) !== null) {
          if (matches.length >= limit) {
            truncated = true;
            break;
          }
          const idx = m.index;
          const matchText = m[0];
          const snippetStart = Math.max(0, idx - ctx);
          const snippetEnd = Math.min(text.length, idx + matchText.length + ctx);
          matches.push({
            file: entry.path,
            index: idx,
            line: lineNumberAt(text, idx),
            match: matchText,
            snippet: text.slice(snippetStart, snippetEnd),
          });
          if (matchText.length === 0) {
            matcher.lastIndex += 1;
          }
        }
      } else {
        const haystack = ignoreCase ? text.toLowerCase() : text;
        let pos = 0;
        while ((pos = haystack.indexOf(needle, pos)) !== -1) {
          if (matches.length >= limit) {
            truncated = true;
            break;
          }
          const snippetStart = Math.max(0, pos - ctx);
          const snippetEnd = Math.min(text.length, pos + needle.length + ctx);
          matches.push({
            file: entry.path,
            index: pos,
            line: lineNumberAt(text, pos),
            match: text.slice(pos, pos + needle.length),
            snippet: text.slice(snippetStart, snippetEnd),
          });
          pos += needle.length;
        }
      }

      if (truncated) break;
    }
  } finally {
    closeSync(asarFd);
  }

  return {
    asarPath: meta.asarPath,
    pattern,
    regex,
    ignoreCase,
    fileFilter: normFilter,
    filesScanned,
    filesSkipped,
    truncated,
    matches,
  };
}

function parseIntArg(flag, raw, { min = 0 } = {}) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid integer for ${flag}: ${raw}`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min) {
    throw new Error(`Invalid integer for ${flag} (must be >= ${min}): ${raw}`);
  }
  return n;
}

export function parseCliArgs(argv) {
  const opts = {
    asarPath: '',
    mode: null,
    listPrefix: '',
    limit: DEFAULT_LIST_LIMIT,
    readPath: '',
    offsetBytes: 0,
    maxBytes: DEFAULT_READ_MAX_BYTES,
    searchPattern: '',
    fileFilter: '',
    regex: false,
    ignoreCase: false,
    contextChars: DEFAULT_SEARCH_CONTEXT,
    maxMatches: DEFAULT_MAX_MATCHES,
    json: false,
    help: false,
  };

  function setMode(nextMode, flag) {
    if (opts.mode && opts.mode !== nextMode) {
      throw new Error(`Conflicting command flags: cannot combine --${opts.mode} with ${flag}`);
    }
    opts.mode = nextMode;
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--asar') {
      opts.asarPath = next();
    } else if (arg.startsWith('--asar=')) {
      opts.asarPath = arg.slice('--asar='.length);
    } else if (arg === '--list') {
      setMode('list', arg);
      if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
        opts.listPrefix = argv[++i];
      }
    } else if (arg.startsWith('--list=')) {
      setMode('list', '--list');
      opts.listPrefix = arg.slice('--list='.length);
    } else if (arg === '--limit') {
      opts.limit = parseIntArg(arg, next(), { min: 0 });
    } else if (arg.startsWith('--limit=')) {
      opts.limit = parseIntArg('--limit', arg.slice('--limit='.length), { min: 0 });
    } else if (arg === '--read') {
      setMode('read', arg);
      opts.readPath = next();
    } else if (arg.startsWith('--read=')) {
      setMode('read', '--read');
      opts.readPath = arg.slice('--read='.length);
    } else if (arg === '--offset') {
      opts.offsetBytes = parseIntArg(arg, next(), { min: 0 });
    } else if (arg.startsWith('--offset=')) {
      opts.offsetBytes = parseIntArg('--offset', arg.slice('--offset='.length), { min: 0 });
    } else if (arg === '--max-bytes') {
      opts.maxBytes = parseIntArg(arg, next(), { min: 1 });
    } else if (arg.startsWith('--max-bytes=')) {
      opts.maxBytes = parseIntArg('--max-bytes', arg.slice('--max-bytes='.length), { min: 1 });
    } else if (arg === '--search') {
      setMode('search', arg);
      opts.searchPattern = next();
    } else if (arg.startsWith('--search=')) {
      setMode('search', '--search');
      opts.searchPattern = arg.slice('--search='.length);
    } else if (arg === '--file') {
      opts.fileFilter = next();
    } else if (arg.startsWith('--file=')) {
      opts.fileFilter = arg.slice('--file='.length);
    } else if (arg === '--regex') {
      opts.regex = true;
    } else if (arg === '--ignore-case' || arg === '-i') {
      opts.ignoreCase = true;
    } else if (arg === '--context') {
      opts.contextChars = parseIntArg(arg, next(), { min: 0 });
    } else if (arg.startsWith('--context=')) {
      opts.contextChars = parseIntArg('--context', arg.slice('--context='.length), { min: 0 });
    } else if (arg === '--max-matches') {
      opts.maxMatches = parseIntArg(arg, next(), { min: 1 });
    } else if (arg.startsWith('--max-matches=')) {
      opts.maxMatches = parseIntArg('--max-matches', arg.slice('--max-matches='.length), { min: 1 });
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const USAGE = `Usage: node inspect-asar.mjs --asar <path-to-app.asar> <command> [options]

Commands (pick one):
  --list [prefix]             List entries inside the ASAR archive (default limit: ${DEFAULT_LIST_LIMIT}, 0 = all)
  --read <relPath>            Read UTF-8 slice of a file (default max: ${DEFAULT_READ_MAX_BYTES} bytes)
  --search <pattern>          Search text across archive files (default max-matches: ${DEFAULT_MAX_MATCHES})

Options:
  --limit <n>                 Max entries for --list (0 = unlimited)
  --offset <bytes>            Byte offset for --read
  --max-bytes <bytes>         Max bytes for --read (>= 1)
  --file <pathOrPrefix>       Restrict --search to a file or path prefix
  --regex                     Treat --search pattern as a JavaScript RegExp
  --ignore-case, -i           Case-insensitive search
  --context <chars>           Context characters before/after each match (default: ${DEFAULT_SEARCH_CONTEXT})
  --max-matches <n>           Max matches for --search (>= 1, default: ${DEFAULT_MAX_MATCHES})
  --json                      Output structured JSON
`;

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || !opts.mode) {
    process.stdout.write(USAGE);
    process.exit(opts.help ? 0 : 2);
  }
  if (!opts.asarPath) {
    throw new Error('Missing required --asar <path>');
  }

  if (opts.mode === 'list') {
    const res = listAsarFiles(opts.asarPath, { prefix: opts.listPrefix, limit: opts.limit });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(`ASAR: ${res.asarPath} (showing ${res.entries.length}/${res.total}${res.truncated ? ', truncated' : ''})\n`);
      for (const e of res.entries) {
        const flags = [e.unpacked ? 'unpacked' : null, e.link ? `link->${e.link}` : null].filter(Boolean).join(',');
        process.stdout.write(`${String(e.size).padStart(10)}  ${e.path}${flags ? `  [${flags}]` : ''}\n`);
      }
    }
    return;
  }

  if (opts.mode === 'read') {
    const res = readAsarFile(opts.asarPath, opts.readPath, {
      offsetBytes: opts.offsetBytes,
      maxBytes: opts.maxBytes,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(`# ${res.path} (${res.bytesRead}/${res.size} bytes, offset=${res.offsetBytes}${res.truncated ? ', truncated' : ''}${res.unpacked ? ', unpacked' : ''})\n`);
      process.stdout.write(res.content);
      if (!res.content.endsWith('\n')) process.stdout.write('\n');
    }
    return;
  }

  if (opts.mode === 'search') {
    const res = searchAsar(opts.asarPath, opts.searchPattern, {
      fileFilter: opts.fileFilter,
      regex: opts.regex,
      ignoreCase: opts.ignoreCase,
      contextChars: opts.contextChars,
      maxMatches: opts.maxMatches,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(`Matches: ${res.matches.length}${res.truncated ? ' (truncated)' : ''} | scanned=${res.filesScanned} skipped=${res.filesSkipped}\n`);
      for (const m of res.matches) {
        process.stdout.write(`\n--- ${m.file}:${m.line} @${m.index} ---\n${m.snippet}\n`);
      }
    }
  }
}

function isMainEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync(process.argv[1]);
    const b = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[inspect-asar] ${error?.message || error}\n`);
    process.exit(1);
  }
}
