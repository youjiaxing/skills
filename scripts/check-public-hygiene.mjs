#!/usr/bin/env node
/**
 * Cross-platform public repository hygiene check (pure Node.js, no rg/grep dependency).
 * Flags hardcoded local user home paths, common secret/private-key patterns, and optional
 * gitignored local denylist terms (.hygiene-deny.local). Exits non-zero on findings.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.bmp', '.tiff',
  '.pdf', '.zip', '.gz', '.tar', '.tgz', '.7z', '.rar',
  '.mp3', '.mp4', '.wav', '.m4a', '.mov', '.avi',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.sqlite', '.sqlite3', '.db', '.exe', '.dll', '.dylib', '.so', '.bin',
]);

const SKIP_WALK_DIRS = new Set(['.git', 'node_modules', 'tmp', '.verify', '__pycache__']);

export const PLACEHOLDER_USERS = new Set([
  'user', 'username', 'yourname', 'your-name', 'your_name', 'name', 'me',
  'alice', 'bob', 'demo', 'test', 'example', 'sample', 'placeholder',
  'admin', 'administrator', 'runner', 'ubuntu', 'vscode', 'coder', 'dev',
  'guest', 'foo', 'bar', 'xxx',
]);

const HOME_PATH_RE = /(?:(?<![A-Za-z0-9._~:/-])(?:file:\/\/)?(?:\/Users\/|\/home\/)|(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/))([^\s"'`<>|)\\/[\]{},;:!?]+)/g;

const SECRET_RULES = [
  {
    name: 'sk_token',
    re: /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/g,
    allow: (match) => /^sk-(?:proj-|ant-)?(?:test|fake|dummy|example|placeholder|sample|1234567890)/i.test(match),
  },
  {
    name: 'github_token',
    re: /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9]{20,}/g,
    allow: (match) => /^gh[pousr]_(?:test|fake|dummy|example|0{10,}|1234567890)/i.test(match),
  },
  {
    name: 'slack_token',
    re: /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{16,}/g,
    allow: (match) => /^xox[baprs]-(?:test|fake|dummy|example|0{8,}|12345678)/i.test(match),
  },
  {
    name: 'aws_access_key',
    re: /(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
    allow: (match) => match === 'AKIAIOSFODNN7EXAMPLE',
  },
  {
    name: 'private_key_block',
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    allow: () => false,
  },
];

function isPlaceholderUser(segment) {
  if (!segment) return true;
  if (/^[<{$%[(*.~^]/.test(segment)) return true;
  if (/[<>{}$%*]/.test(segment)) return true;
  return PLACEHOLDER_USERS.has(segment.toLowerCase());
}

function redactSecret(value) {
  if (value.startsWith('-----BEGIN')) return `${value.slice(0, 20)}...`;
  const prefix = value.slice(0, Math.min(8, value.length));
  return `${prefix}... (len=${value.length})`;
}

export function loadDenyTerms(denyFilePath) {
  if (!denyFilePath || !fs.existsSync(denyFilePath)) return [];
  const raw = fs.readFileSync(denyFilePath, 'utf8');
  const terms = [];
  raw.split(/\r?\n/).forEach((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    if (trimmed.length < 2) return;
    terms.push({ index: idx + 1, term: trimmed, lower: trimmed.toLowerCase() });
  });
  return terms;
}

export function scanText(text, relPath, denyTerms = []) {
  const findings = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.includes('hygiene-ignore')) continue;
    const lineNo = i + 1;

    HOME_PATH_RE.lastIndex = 0;
    let m;
    while ((m = HOME_PATH_RE.exec(line)) !== null) {
      const userSeg = m[1];
      if (isPlaceholderUser(userSeg)) continue;
      findings.push({
        path: relPath,
        line: lineNo,
        type: 'local_home_path',
        detail: `Hardcoded local home path segment: ${m[0]}`,
      });
    }

    for (const rule of SECRET_RULES) {
      rule.re.lastIndex = 0;
      let sm;
      while ((sm = rule.re.exec(line)) !== null) {
        if (rule.allow(sm[0])) continue;
        findings.push({
          path: relPath,
          line: lineNo,
          type: 'secret_token',
          detail: `Potential ${rule.name}: ${redactSecret(sm[0])}`,
        });
      }
    }

    if (denyTerms.length > 0) {
      const lowerLine = line.toLowerCase();
      for (const entry of denyTerms) {
        if (lowerLine.includes(entry.lower)) {
          findings.push({
            path: relPath,
            line: lineNo,
            type: 'local_deny_term',
            detail: `Matched local deny entry at line ${entry.index} (len=${entry.term.length})`,
          });
        }
      }
    }
  }

  return findings;
}

function isLikelyBinary(filePath, buf) {
  const ext = path.extname(filePath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isGitRepo(rootDir) {
  try {
    execFileSync('git', ['-C', rootDir, 'rev-parse', '--is-inside-work-tree'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    });
    return true;
  } catch {
    return false;
  }
}

function collectGitDiffFiles(rootDir) {
  if (!isGitRepo(rootDir)) {
    throw new Error(`--diff requires a git repository: ${rootDir}`);
  }
  const topLevel = fs.realpathSync.native(
    execFileSync('git', ['-C', rootDir, 'rev-parse', '--show-toplevel'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim(),
  );
  const realRoot = fs.realpathSync.native(rootDir);
  const out = execFileSync('git', ['-C', rootDir, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const tokens = out.split('\0');
  const files = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const repoRelPath = entry.slice(3);
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      // In porcelain -z, R/C puts the new path first and the original path in the next NUL token.
      i += 1;
    }
    if (status === ' D' || status === 'D ' || status === 'DD') continue;
    if (!repoRelPath) continue;
    const absPath = path.resolve(topLevel, repoRelPath);
    const relFromRoot = path.relative(realRoot, absPath);
    if (!relFromRoot || relFromRoot === '..' || relFromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relFromRoot)) continue;
    files.add(relFromRoot);
  }
  return [...files].sort();
}

function collectGitAllFiles(rootDir) {
  const tracked = execFileSync('git', ['-C', rootDir, 'ls-files', '-z'], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  }).split('\0').filter(Boolean);
  const untracked = execFileSync('git', ['-C', rootDir, 'ls-files', '--others', '--exclude-standard', '-z'], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  }).split('\0').filter(Boolean);
  return [...new Set([...tracked, ...untracked])].sort();
}

function walkDirectoryFiles(rootDir, relBase = '', out = []) {
  const curDir = relBase ? path.join(rootDir, relBase) : rootDir;
  let entries;
  try {
    entries = fs.readdirSync(curDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (ent.isDirectory()) {
      if (SKIP_WALK_DIRS.has(ent.name)) continue;
      walkDirectoryFiles(rootDir, relBase ? `${relBase}/${ent.name}` : ent.name, out);
    } else if (ent.isFile()) {
      out.push(relBase ? `${relBase}/${ent.name}` : ent.name);
    }
  }
  return out;
}

export function runPublicHygieneCheck({
  rootDir = process.cwd(),
  diffOnly = false,
  denyFile = null,
} = {}) {
  const absRoot = path.resolve(rootDir);
  let resolvedDenyFile;
  if (denyFile) {
    resolvedDenyFile = path.resolve(denyFile);
    let denyStat;
    try {
      denyStat = fs.statSync(resolvedDenyFile);
    } catch {
      throw new Error(`Deny file not found: ${resolvedDenyFile}`);
    }
    if (!denyStat.isFile()) {
      throw new Error(`Deny file is not a regular file: ${resolvedDenyFile}`);
    }
  } else {
    resolvedDenyFile = path.join(absRoot, '.hygiene-deny.local');
  }
  const denyTerms = loadDenyTerms(resolvedDenyFile);
  const resolvedDenyReal = fs.existsSync(resolvedDenyFile) ? fs.realpathSync(resolvedDenyFile) : null;

  let relFiles;
  if (diffOnly) {
    relFiles = collectGitDiffFiles(absRoot);
  } else if (isGitRepo(absRoot)) {
    relFiles = collectGitAllFiles(absRoot);
  } else {
    relFiles = walkDirectoryFiles(absRoot).sort();
  }

  const findings = [];
  let filesScanned = 0;

  for (const rel of relFiles) {
    const abs = path.join(absRoot, rel);
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (resolvedDenyReal && fs.realpathSync(abs) === resolvedDenyReal) continue;
    if (path.basename(abs) === '.hygiene-deny.local') continue;

    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      continue;
    }
    if (isLikelyBinary(abs, buf)) continue;

    filesScanned += 1;
    const normalizedRel = rel.replace(/\\/g, '/');
    findings.push(...scanText(buf.toString('utf8'), normalizedRel, denyTerms));
  }

  return {
    rootDir: absRoot,
    mode: diffOnly ? 'diff' : 'all',
    denyTermsLoaded: denyTerms.length,
    filesScanned,
    findings,
  };
}

function formatMarkdown(res) {
  const lines = [
    '# Public Repository Hygiene Check',
    '',
    `- Root: \`${res.rootDir}\` (mode: \`${res.mode}\`)`,
    `- Files scanned: **${res.filesScanned}** | Local deny rules: **${res.denyTermsLoaded}** | Findings: **${res.findings.length}**`,
    '',
  ];
  if (res.findings.length === 0) {
    lines.push('No hardcoded local paths, secrets, or local denylist matches found.');
  } else {
    for (const f of res.findings) {
      lines.push(`- [ERROR] \`${f.path}:${f.line}\` (${f.type}): ${f.detail}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function parseCliArgs(argv) {
  const opts = { diffOnly: false, format: 'md' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --root');
      opts.rootDir = argv[++i];
    } else if (a === '--diff') {
      opts.diffOnly = true;
    } else if (a === '--deny-file') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --deny-file');
      opts.denyFile = argv[++i];
    } else if (a === '--format') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --format');
      opts.format = argv[++i];
      if (opts.format !== 'md' && opts.format !== 'json') {
        throw new Error(`Unsupported --format value: ${opts.format}`);
      }
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: check-public-hygiene.mjs [--root <dir>] [--diff] [--deny-file <path>] [--format md|json]');
    return;
  }
  const res = runPublicHygieneCheck(opts);
  if (opts.format === 'json') console.log(JSON.stringify(res, null, 2));
  else process.stdout.write(formatMarkdown(res));
  if (res.findings.length > 0) {
    process.exit(1);
  }
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  try {
    main();
  } catch (err) {
    console.error(`check-public-hygiene: ${err.message}`);
    process.exit(2);
  }
}
