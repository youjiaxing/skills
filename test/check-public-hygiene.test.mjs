import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  loadDenyTerms,
  runPublicHygieneCheck,
  scanText,
} from '../scripts/check-public-hygiene.mjs';

const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'check-public-hygiene.mjs');
const healthCheckPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'skills',
  'yjx-retro-sessions',
  'scripts',
  'health-check.mjs',
);

function makeTempDir(t, prefix = 'hygiene-test-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('flags hardcoded local home paths (including file:// and Windows forward slashes) while avoiding URL/relative/placeholder false positives', () => {
  const macLeak = '/' + 'Users/' + 'realperson/projects/demo';
  const fileUriLeak = 'file:///' + 'Users/' + 'realperson/notes.md';
  const linuxLeak = '/' + 'home/' + 'realperson/.config';
  const winLeak = 'C:\\' + 'Users\\' + 'realperson\\AppData';
  const winEscapedLeak = 'C:\\\\' + 'Users\\\\' + 'realperson\\\\file.txt';
  const winForwardLeak = 'C:/' + 'Users/' + 'realperson/repo';
  const text = [
    `bad mac: ${macLeak}`,
    `bad file uri: (${fileUriLeak})`,
    `bad linux: ${linuxLeak}`,
    `bad win: ${winLeak}`,
    `bad win json: "${winEscapedLeak}"`,
    `bad win forward: ${winForwardLeak}`,
    'ok url: https://example.com/home/dashboard and https://home/overview',
    'ok relative: src/home/index.ts and ./home/page.tsx',
    'ok placeholder: [/Users/user] and {/Users/test} and /Users/<user>/repo and /Users/demo/skills',
    'ok win placeholder: C:/Users/test/repo and C:\\Users\\Administrator\\AppData and C:\\\\Users\\\\test\\\\.t3',
    `ok ignored: ${macLeak} // hygiene-ignore`,
  ].join('\n');

  const findings = scanText(text, 'doc.md');
  assert.equal(findings.length, 6);
  assert.deepEqual(findings.map((f) => f.line), [1, 2, 3, 4, 5, 6]);
  assert.ok(findings.every((f) => f.type === 'local_home_path'));
});

test('flags real-looking secret tokens with redaction and avoids word-internal or dummy false positives', () => {
  const fakeOpenAi = 'sk-' + 'proj-9f8e7d6c5b4a32109876543210';
  const fakeGh = 'ghp_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz1234';
  const fakeAws = 'AKIA' + '9876543210ABCDEF';
  const fakePem = '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----';

  const text = [
    `token1=${fakeOpenAi}`,
    `token2=${fakeGh}`,
    `token3=${fakeAws}`,
    fakePem,
    'safe substring: yjx-task-hub-project-test-abcdef123456',
    'safe dummy: sk-1234567890abcdef12345 and AKIAIOSFODNN7EXAMPLE',
  ].join('\n');

  const findings = scanText(text, 'config.txt');
  assert.equal(findings.length, 4);
  assert.deepEqual(findings.map((f) => f.line), [1, 2, 3, 4]);
  assert.ok(findings.every((f) => f.type === 'secret_token'));
  // Ensure raw secret values are never echoed verbatim in findings
  assert.ok(!findings[0].detail.includes(fakeOpenAi));
  assert.ok(!findings[1].detail.includes(fakeGh));
  assert.ok(!findings[2].detail.includes(fakeAws));
});

test('loads local .hygiene-deny.local terms, masks term text, and skips scanning the denylist itself', (t) => {
  const dir = makeTempDir(t);
  const denyPath = path.join(dir, '.hygiene-deny.local');
  const secretWord = 'Private' + 'Codename99';
  fs.writeFileSync(denyPath, `# comment line\n\n${secretWord}\nx\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'notes.md'), `Mentions ${secretWord.toLowerCase()} in prose.\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'clean.md'), 'Nothing sensitive here.\n', 'utf8');

  const terms = loadDenyTerms(denyPath);
  assert.equal(terms.length, 1);

  const res = runPublicHygieneCheck({ rootDir: dir });
  assert.equal(res.denyTermsLoaded, 1);
  assert.equal(res.filesScanned, 2);
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].path, 'notes.md');
  assert.equal(res.findings[0].type, 'local_deny_term');
  assert.ok(!res.findings[0].detail.toLowerCase().includes(secretWord.toLowerCase()));
});

test('git --diff mode scans only changed/untracked/renamed files and CLI returns non-zero exit code on findings', (t) => {
  const repo = makeTempDir(t, 'hygiene-git-');
  const git = (args) => execFileSync('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);

  const historicalLeak = '/' + 'Users/' + 'legacyuser/old-path';
  fs.writeFileSync(path.join(repo, 'legacy.md'), `Historical: ${historicalLeak}\n`, 'utf8');
  fs.writeFileSync(path.join(repo, 'keep.md'), 'Clean initial file.\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'to-delete.md'), `Will delete: ${historicalLeak}\n`, 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);

  // Clean working tree -> --diff passes with 0 files scanned, full scan flags legacy.md & to-delete.md
  const diffClean = runPublicHygieneCheck({ rootDir: repo, diffOnly: true });
  assert.equal(diffClean.filesScanned, 0);
  assert.equal(diffClean.findings.length, 0);

  const allFindings = runPublicHygieneCheck({ rootDir: repo, diffOnly: false });
  assert.equal(allFindings.findings.length, 2);

  // Delete one file, rename another cleanly, add an untracked file with a leak
  fs.rmSync(path.join(repo, 'to-delete.md'));
  git(['mv', 'keep.md', 'renamed.md']);
  const newLeak = '/' + 'Users/' + 'realdev/private-repo';
  fs.writeFileSync(path.join(repo, 'new-doc.md'), `Oops: ${newLeak}\n`, 'utf8');

  const diffRes = runPublicHygieneCheck({ rootDir: repo, diffOnly: true });
  assert.equal(diffRes.filesScanned, 2);
  assert.equal(diffRes.findings.length, 1);
  assert.equal(diffRes.findings[0].path, 'new-doc.md');

  // Verify CLI exit code 1 on findings and 0 after fixing
  let exitCode = 0;
  try {
    execFileSync(process.execPath, [scriptPath, '--root', repo, '--diff', '--format', 'json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
  } catch (err) {
    exitCode = err.status;
    const parsed = JSON.parse(err.stdout);
    assert.equal(parsed.findings.length, 1);
  }
  assert.equal(exitCode, 1);

  fs.writeFileSync(path.join(repo, 'new-doc.md'), 'Fixed path: ~/repo\n', 'utf8');
  const cleanOut = execFileSync(process.execPath, [scriptPath, '--root', repo, '--diff', '--format', 'json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(cleanOut).findings.length, 0);
});

test('handles --root <subdir> --diff, staged delete, spaces/non-ASCII paths, binaries, explicit --deny-file errors, and non-git --diff', (t) => {
  const repo = makeTempDir(t, 'hygiene-subdir-');
  const git = (args) => execFileSync('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);

  const subDir = path.join(repo, 'nested', 'pkg');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(repo, 'root.md'), 'root\n', 'utf8');
  fs.writeFileSync(path.join(subDir, 'keep.md'), 'clean\n', 'utf8');
  fs.writeFileSync(path.join(subDir, 'staged-del.md'), 'to be removed\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);

  // Modify root outside subdir, stage delete inside subdir, add spaced non-ASCII file and binary files inside subdir
  const leak = '/' + 'Users/' + 'subdev/secret';
  fs.writeFileSync(path.join(repo, 'root.md'), `Outside leak: ${leak}\n`, 'utf8');
  git(['rm', 'nested/pkg/staged-del.md']);
  fs.writeFileSync(path.join(subDir, '文档 空格.md'), `Inside leak: ${leak}\n`, 'utf8');
  fs.writeFileSync(path.join(subDir, 'blob.dat'), Buffer.from([0x00, 0x01, ...Buffer.from(leak)]));
  fs.writeFileSync(path.join(subDir, 'img.png'), `not really png but ext skipped: ${leak}\n`, 'utf8');

  const subRes = runPublicHygieneCheck({ rootDir: subDir, diffOnly: true });
  assert.equal(subRes.filesScanned, 1);
  assert.equal(subRes.findings.length, 1);
  assert.equal(subRes.findings[0].path, '文档 空格.md');

  // Explicit --deny-file resolved relative to caller cwd, and missing --deny-file exits 2
  const callerCwd = makeTempDir(t, 'hygiene-caller-');
  const customWord = 'TopSecret' + 'ProjectX';
  fs.writeFileSync(path.join(callerCwd, 'custom-deny.local'), `${customWord}\n`, 'utf8');
  fs.writeFileSync(path.join(subDir, '文档 空格.md'), `Clean path but mentions ${customWord}\n`, 'utf8');

  let denyExit = 0;
  try {
    execFileSync(process.execPath, [scriptPath, '--root', subDir, '--diff', '--deny-file', './custom-deny.local', '--format', 'json'], {
      cwd: callerCwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
  } catch (err) {
    denyExit = err.status;
    const parsed = JSON.parse(err.stdout);
    assert.equal(parsed.findings.length, 1);
    assert.equal(parsed.findings[0].type, 'local_deny_term');
  }
  assert.equal(denyExit, 1);

  let missingDenyExit = 0;
  try {
    execFileSync(process.execPath, [scriptPath, '--root', subDir, '--deny-file', './does-not-exist.local'], {
      cwd: callerCwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
  } catch (err) {
    missingDenyExit = err.status;
  }
  assert.equal(missingDenyExit, 2);

  // Non-git directory with --diff exits 2
  const nonGit = makeTempDir(t, 'hygiene-nongit-');
  let nonGitExit = 0;
  try {
    execFileSync(process.execPath, [scriptPath, '--root', nonGit, '--diff'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
  } catch (err) {
    nonGitExit = err.status;
  }
  assert.equal(nonGitExit, 2);
});

test('health-check.mjs --fail-on-error exits 1 on error findings and keeps exit 0 by default', (t) => {
  const dir = makeTempDir(t, 'health-fail-');
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Rules\n\nSee [broken](missing.md).\n', 'utf8');

  // Default (without --fail-on-error) keeps backward-compatible exit 0
  const defaultOut = execFileSync(process.execPath, [healthCheckPath, '--root', dir, '--format', 'json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(defaultOut).findings.length, 1);

  // With --fail-on-error exits 1 on severity=error
  let failExit = 0;
  try {
    execFileSync(process.execPath, [healthCheckPath, '--root', dir, '--format', 'json', '--fail-on-error'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
  } catch (err) {
    failExit = err.status;
    assert.equal(JSON.parse(err.stdout).findings[0].type, 'dead_link');
  }
  assert.equal(failExit, 1);

  // Clean repo exits 0 with --fail-on-error
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Rules\n\nClean content.\n', 'utf8');
  const cleanOut = execFileSync(process.execPath, [healthCheckPath, '--root', dir, '--format', 'json', '--fail-on-error'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(cleanOut).findings.length, 0);
});
