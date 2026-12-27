import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  compactLedgerInPlace,
  markFollowThrough,
  observations,
  queryLedger,
  recordCandidate,
  recordDecision,
} from "../skills/yjx-retro/scripts/retro-ledger.mjs";
import { mineSessions, selectReviewSamples } from "../skills/yjx-retro-sessions/scripts/mine-sessions.mjs";
import { runHealthCheck } from "../skills/yjx-retro-sessions/scripts/health-check.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ledgerCliPath = path.resolve(__dirname, "../skills/yjx-retro/scripts/retro-ledger.mjs");

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ledgerCliPath, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`CLI exited ${code}: ${stderr || stdout}`));
    });
  });
}

test("retro-ledger 支持同 session 幂等计数、并发进程安全写入及僵死锁回收", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "yjx-ledger-"));
  const stateDir = path.join(root, "state");
  const repoDir = path.join(root, "repo");
  await mkdir(repoDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const first = recordCandidate({
    stateDir,
    scope: "project",
    cwd: repoDir,
    patternKey: "check-before-edit",
    summary: "Read file before editing",
    sessionId: "s1",
    relatedFiles: ["src/app.js"],
  });
  assert.equal(first.result.action, "created");

  const dup = recordCandidate({
    stateDir,
    scope: "project",
    cwd: repoDir,
    patternKey: "check-before-edit",
    summary: "Read file before editing",
    sessionId: "s1",
  });
  assert.equal(dup.result.action, "idempotent");
  assert.equal(dup.result.entry.distinctSessions, 1);

  // Spawn 6 concurrent processes writing distinct sessions to the same ledger
  await Promise.all(
    ["s2", "s3", "s4", "s5", "s6", "s7"].map((sid) =>
      runCli([
        "record-candidate",
        "--state-dir",
        stateDir,
        "--scope",
        "project",
        "--cwd",
        repoDir,
        "--pattern-key",
        "check-before-edit",
        "--summary",
        "Read file before editing",
        "--session-id",
        sid,
      ])
    )
  );

  // Simulate a stale lock file left by a crashed process
  const queriedBefore = queryLedger({ stateDir, scope: "project", cwd: repoDir });
  const ledgerFile = path.join(stateDir, "projects", `${queriedBefore.project.projectKey}.json`);
  const staleLock = `${ledgerFile}.lock`;
  await writeFile(staleLock, "{}");
  const old = new Date(Date.now() - 120_000);
  await utimes(staleLock, old, old);

  const afterStale = recordCandidate({
    stateDir,
    scope: "project",
    cwd: repoDir,
    patternKey: "check-before-edit",
    summary: "Read file before editing",
    sessionId: "s8",
  });
  assert.equal(afterStale.result.entry.distinctSessions, 8);
});

test("retro-ledger 强制执行 TTL 过期（保留安全红线）、硬上限裁剪及 Follow-through/拒绝过滤", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "yjx-ledger-gc-"));
  const stateDir = path.join(root, "state");
  const repoDir = path.join(root, "repo");
  await mkdir(repoDir, { recursive: true });
  await writeFile(path.join(repoDir, "keep.md"), "# keep\n");
  t.after(() => rm(root, { recursive: true, force: true }));

  const now = "2026-11-20T00:00:00.000Z";
  const stale90d = "2026-08-01T00:00:00.000Z";
  const stale200d = "2026-04-01T00:00:00.000Z";
  const ledger = {
    version: 1,
    scope: "global",
    candidates: [
      { patternKey: "expired-weak", summary: "old 1x", safety: false, distinctSessions: 1, lastSeen: stale90d },
      { patternKey: "kept-safety", summary: "safety guardrail", safety: true, distinctSessions: 1, lastSeen: stale90d },
      { patternKey: "kept-multi", summary: "2x pattern", safety: false, distinctSessions: 2, lastSeen: stale90d },
      ...Array.from({ length: 55 }, (_, i) => ({
        patternKey: `cap-${i}`,
        summary: `cap ${i}`,
        safety: false,
        distinctSessions: 1,
        lastSeen: now,
      })),
    ],
    decisions: [
      { patternKey: "old-reject", decision: "rejected", summary: "old rej", decidedAt: stale200d },
      { patternKey: "fresh-reject", decision: "rejected", summary: "fresh rej", decidedAt: now },
    ],
  };

  compactLedgerInPlace(ledger, now);
  const candKeys = new Set(ledger.candidates.map((c) => c.patternKey));
  assert.equal(candKeys.has("expired-weak"), false);
  assert.equal(candKeys.has("kept-safety"), true);
  assert.equal(candKeys.has("kept-multi"), true);
  assert.equal(ledger.candidates.length, 50);
  assert.deepEqual(
    ledger.decisions.map((d) => d.patternKey),
    ["fresh-reject"]
  );

  // Applied + follow-through + missing file detection
  recordCandidate({
    stateDir,
    scope: "project",
    cwd: repoDir,
    patternKey: "use-check-script",
    summary: "Run check script before finish",
    sessionId: "s1",
  });
  recordDecision({
    stateDir,
    scope: "project",
    cwd: repoDir,
    patternKey: "use-check-script",
    decision: "applied",
    summary: "Run check script before finish",
    target: "missing-script.mjs",
    sessionId: "s1",
  });
  markFollowThrough({
    stateDir,
    scope: "project",
    cwd: repoDir,
    patternKey: "use-check-script",
    status: "ineffective",
    note: "Agent still skipped it",
  });
  const q = queryLedger({ stateDir, scope: "project", cwd: repoDir });
  assert.equal(q.readyCandidates.length, 0);
  assert.equal(q.activeCandidates.length, 0);
  assert.equal(q.followThrough.length, 1);
  assert.deepEqual(q.followThrough[0].missingFiles, ["missing-script.mjs"]);
  assert.equal(q.followThrough[0].followThrough.status, "ineffective");
});

test("retro-ledger 支持 50 文件上限、--replace-files、--commit 筛选、核销失效重置及跨仓/子目录 --touch 隔离", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "yjx-ledger-filter-"));
  const stateDir = path.join(root, "state");
  const repoDir = path.join(root, "repo");
  const repoB = path.join(root, "repo-b");
  await mkdir(path.join(repoDir, "tools", "a"), { recursive: true });
  await mkdir(path.join(repoDir, "tools", "b"), { recursive: true });
  await mkdir(path.join(repoB, "tools", "a"), { recursive: true });
  await writeFile(path.join(repoDir, "tools", "a", "one.js"), "// one\n");
  await writeFile(path.join(repoDir, "tools", "b", "two.js"), "// two\n");
  await writeFile(path.join(repoB, "tools", "a", "one.js"), "// other repo\n");
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Over-cap relatedFiles (>50) surfaces truncatedFiles & warnings instead of silent drop
  const manyFiles = Array.from({ length: 53 }, (_, i) => `tools/a/f${i}.js`);
  const overCap = recordDecision({
    stateDir,
    scope: "project",
    cwd: repoDir,
    patternKey: "many-files-key",
    decision: "applied",
    summary: "Over cap test",
    commit: "abc1234",
    relatedFiles: manyFiles,
    sessionId: "s1",
    nowIso: "2026-12-17T01:00:00.000Z",
  });
  assert.equal(overCap.result.entry.relatedFiles.length, 50);
  assert.equal(overCap.result.entry.commit, "abc1234");
  assert.deepEqual(overCap.result.truncatedFiles, ["tools/a/f50.js", "tools/a/f51.js", "tools/a/f52.js"]);
  assert.equal(overCap.result.warnings.length, 1);

  // 2. --replace-files replaces stored relatedFiles cleanly instead of appending behind old entries
  const replaced = recordDecision({
    stateDir,
    scope: "project",
    cwd: repoDir,
    patternKey: "many-files-key",
    decision: "applied",
    summary: "Replaced files test",
    relatedFiles: ["tools/a/one.js"],
    replaceFiles: true,
    sessionId: "s1",
    nowIso: "2026-12-17T02:00:00.000Z",
  });
  assert.deepEqual(replaced.result.entry.relatedFiles, ["tools/a/one.js"]);
  assert.equal(replaced.result.entry.commit, "abc1234");
  assert.equal(replaced.result.truncatedFiles, undefined);

  // 3. Second verified decision touching tools/b/two.js
  recordDecision({
    stateDir,
    scope: "project",
    cwd: repoDir,
    patternKey: "verified-b-key",
    decision: "applied",
    summary: "Already verified on tools/b",
    commit: "def5678",
    relatedFiles: ["tools/b/two.js"],
    sessionId: "s1",
    nowIso: "2026-12-17T03:00:00.000Z",
  });
  markFollowThrough({
    stateDir,
    scope: "project",
    cwd: repoDir,
    patternKey: "verified-b-key",
    status: "verified",
    note: "passed",
    nowIso: "2026-12-17T03:05:00.000Z",
  });

  // 4. --pending-only hides verified entries; --touch matches file or parent directory
  const pending = queryLedger({ stateDir, scope: "project", cwd: repoDir, pendingOnly: true });
  assert.deepEqual(pending.followThrough.map((f) => f.patternKey), ["many-files-key"]);

  const touchDir = queryLedger({ stateDir, scope: "project", cwd: repoDir, touchedFiles: ["tools/a"] });
  assert.deepEqual(touchDir.followThrough.map((f) => f.patternKey), ["many-files-key"]);
  assert.deepEqual(touchDir.followThrough[0].matchedTouchedFiles, ["tools/a/one.js"]);

  const touchAbs = queryLedger({
    stateDir,
    scope: "project",
    cwd: repoDir,
    touchedFiles: [path.join(repoDir, "tools", "b", "two.js")],
  });
  assert.deepEqual(touchAbs.followThrough.map((f) => f.patternKey), ["verified-b-key"]);

  // 5. CLI flags round-trip (--commit, --replace-files, --pending-only, --touch)
  const cliWrite = JSON.parse(
    await runCli([
      "record-decision",
      "--state-dir",
      stateDir,
      "--scope",
      "project",
      "--cwd",
      repoDir,
      "--pattern-key",
      "verified-b-key",
      "--decision",
      "applied",
      "--summary",
      "Re-applied with new commit",
      "--commit",
      "fed987654321",
      "--file",
      "tools/b/two.js",
      "--replace-files",
      "--session-id",
      "s2",
    ])
  );
  assert.equal(cliWrite.ok, true);
  assert.equal(cliWrite.entry.commit, "fed987654321");
  // Changing commit on an applied entry must clear stale followThrough verification
  assert.equal(cliWrite.entry.followThrough, null);

  // query --commit filters by short prefix or full SHA, and --pending-only now surfaces the re-applied entry
  const cliJson = JSON.parse(
    await runCli([
      "query",
      "--state-dir",
      stateDir,
      "--scope",
      "project",
      "--cwd",
      repoDir,
      "--pending-only",
      "--commit",
      "fed9876",
      "--commit",
      "0000000",
      "--touch",
      "tools/b/two.js",
      "--format",
      "json",
    ])
  );
  assert.deepEqual(cliJson.followThrough.map((f) => f.patternKey), ["verified-b-key"]);
  assert.equal(cliJson.followThrough[0].commit, "fed987654321");
  // Short stored commit must NOT reverse-match an unverified longer query SHA
  const noReverseMatch = queryLedger({
    stateDir,
    scope: "project",
    cwd: repoDir,
    commit: "abc1234ffffffff",
  });
  assert.deepEqual(noReverseMatch.followThrough, []);

  // 6. Cross-repo isolation for legacy global entries without baseRoot, and subdirectory query parity
  recordDecision({
    stateDir,
    scope: "global",
    cwd: repoDir,
    patternKey: "global-repo-a",
    decision: "applied",
    summary: "Global entry anchored in repoA",
    relatedFiles: ["tools/a/one.js"],
    sessionId: "s1",
    nowIso: "2026-12-17T04:00:00.000Z",
  });
  // Subdirectory query with --scope global must resolve relative touch against git repo root just like --scope all
  const subDirGlobal = queryLedger({
    stateDir,
    scope: "global",
    cwd: path.join(repoDir, "tools", "a"),
    touchedFiles: ["tools/a/one.js"],
  });
  assert.deepEqual(subDirGlobal.followThrough.map((f) => f.patternKey), ["global-repo-a"]);
  // Query from repoB with identical relative path must NOT match repoA's global entry
  const fromRepoB = queryLedger({
    stateDir,
    scope: "global",
    cwd: repoB,
    touchedFiles: ["tools/a/one.js"],
  });
  assert.deepEqual(fromRepoB.followThrough, []);

  // Legacy global entry without baseRoot must NOT false-match repoB by bare relative path
  const globalPath = path.join(stateDir, "global.json");
  const globalData = JSON.parse(await readFile(globalPath, "utf8"));
  globalData.decisions.push({
    patternKey: "legacy-no-baseroot",
    decision: "applied",
    summary: "Legacy entry missing baseRoot",
    target: "tools/a/one.js",
    relatedFiles: ["tools/a/one.js"],
    sessions: ["s0"],
    decidedAt: "2026-12-17T00:00:00.000Z",
    followThrough: null,
  });
  globalData.decisions.push({
    patternKey: "legacy-target-only-no-baseroot",
    decision: "applied",
    summary: "Legacy target-only entry",
    target: "tools/a/one.js",
    relatedFiles: [],
    sessions: ["s0"],
    decidedAt: "2026-12-17T00:01:00.000Z",
    followThrough: null,
  });
  await writeFile(globalPath, JSON.stringify(globalData, null, 2), "utf8");
  const updatedLegacyTargetOnly = recordDecision({
    stateDir,
    scope: "global",
    cwd: repoB,
    patternKey: "legacy-target-only-no-baseroot",
    decision: "applied",
    summary: "Summary updated from repoB",
    sessionId: "s1",
    nowIso: "2026-12-17T00:02:00.000Z",
  });
  assert.equal(updatedLegacyTargetOnly.result.entry.baseRoot, undefined);
  const legacyFromB = queryLedger({
    stateDir,
    scope: "global",
    cwd: repoB,
    touchedFiles: ["tools/a/one.js"],
  });
  assert.deepEqual(legacyFromB.followThrough, []);

  // Windows-style drive-letter / case-insensitive absolute path matching
  globalData.decisions.push({
    patternKey: "win-path-entry",
    decision: "applied",
    summary: "Windows path entry",
    relatedFiles: ["C:\\Repo\\Tools\\App.js", "\\\\Server\\Share\\Docs\\Rule.md"],
    sessions: ["s0"],
    decidedAt: "2026-12-17T04:05:00.000Z",
    followThrough: null,
  });
  await writeFile(globalPath, JSON.stringify(globalData, null, 2), "utf8");
  const winMatch = queryLedger({
    stateDir,
    scope: "global",
    cwd: repoB,
    touchedFiles: ["c:/repo/tools"],
  });
  assert.deepEqual(winMatch.followThrough.map((f) => f.patternKey), ["win-path-entry"]);
  const uncMatch = queryLedger({
    stateDir,
    scope: "global",
    cwd: repoB,
    touchedFiles: ["\\\\server\\share\\docs\\rule.md"],
  });
  assert.deepEqual(uncMatch.followThrough.map((f) => f.patternKey), ["win-path-entry"]);

  // Cross-repo merge after A-repo file is deleted must preserve original baseRoot and qualify B-repo file
  await rm(path.join(repoDir, "tools", "a", "one.js"), { force: true });
  markFollowThrough({
    stateDir,
    scope: "global",
    cwd: repoDir,
    patternKey: "global-repo-a",
    status: "verified",
    note: "verified in repoA",
    nowIso: "2026-12-17T04:06:00.000Z",
  });
  const mergedCrossRepo = recordDecision({
    stateDir,
    scope: "global",
    cwd: repoB,
    patternKey: "global-repo-a",
    decision: "applied",
    summary: "Merged another file from repoB",
    relatedFiles: ["tools/a/one.js"],
    sessionId: "s2",
    nowIso: "2026-12-17T04:07:00.000Z",
  });
  assert.equal(mergedCrossRepo.result.entry.followThrough, null);
  // Original relative path stays anchored to repoA; only repoB's qualified absolute path matches repoB
  const repoBHit = queryLedger({
    stateDir,
    scope: "global",
    cwd: repoB,
    touchedFiles: ["tools/a/one.js"],
  });
  assert.deepEqual(repoBHit.followThrough.map((f) => f.patternKey), ["global-repo-a"]);
  assert.equal(repoBHit.followThrough[0].matchedTouchedFiles.length, 1);
  assert.equal(path.isAbsolute(repoBHit.followThrough[0].matchedTouchedFiles[0]), true);

  // Cross-repo --replace-files with identical relative path must invalidate previous verified status
  markFollowThrough({
    stateDir,
    scope: "global",
    cwd: repoDir,
    patternKey: "global-repo-a",
    status: "verified",
    note: "re-verified",
    nowIso: "2026-12-17T04:08:00.000Z",
  });
  // Even when the target relative file does not exist in repoB, explicit --replace-files anchors to repoB
  const replacedCrossRepo = recordDecision({
    stateDir,
    scope: "global",
    cwd: repoB,
    patternKey: "global-repo-a",
    decision: "applied",
    summary: "Replaced with repoB relative path",
    relatedFiles: ["tools/b/two.js"],
    replaceFiles: true,
    sessionId: "s3",
    nowIso: "2026-12-17T04:09:00.000Z",
  });
  assert.equal(replacedCrossRepo.result.entry.followThrough, null);
  assert.equal(replacedCrossRepo.result.entry.baseRoot, repoB);

  // Real git commit short SHA expands to full SHA at write time so cross-repo/full-SHA queries match reliably
  execFileSync("git", ["init"], { cwd: repoB, stdio: "ignore" });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "add", "."], { cwd: repoB, stdio: "ignore" });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { cwd: repoB, stdio: "ignore" });
  const repoBFullSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoB, encoding: "utf8" }).trim();
  const repoBShortSha = repoBFullSha.slice(0, 7);
  const storedGitCommit = recordDecision({
    stateDir,
    scope: "global",
    cwd: repoB,
    patternKey: "global-repo-a",
    decision: "applied",
    summary: "Recorded with short git SHA in repoB",
    commit: repoBShortSha,
    sessionId: "s4",
    nowIso: "2026-12-17T04:09:30.000Z",
  });
  assert.equal(storedGitCommit.result.entry.commit, repoBFullSha);
  const hitByFullSha = queryLedger({
    stateDir,
    scope: "global",
    cwd: repoB,
    commit: repoBFullSha,
  });
  assert.deepEqual(hitByFullSha.followThrough.map((f) => f.patternKey), ["global-repo-a"]);

  // 7. Explicit --replace-files with empty list stays cleared even after a summary-only follow-up update
  recordDecision({
    stateDir,
    scope: "project",
    cwd: repoDir,
    patternKey: "cleared-files-key",
    decision: "applied",
    summary: "Initial with target",
    target: "tools/a/one.js",
    relatedFiles: ["tools/a/one.js"],
    sessionId: "s1",
    nowIso: "2026-12-17T04:10:00.000Z",
  });
  recordDecision({
    stateDir,
    scope: "project",
    cwd: repoDir,
    patternKey: "cleared-files-key",
    decision: "applied",
    summary: "Cleared related files",
    relatedFiles: [],
    replaceFiles: true,
    sessionId: "s2",
    nowIso: "2026-12-17T04:11:00.000Z",
  });
  recordDecision({
    stateDir,
    scope: "project",
    cwd: repoDir,
    patternKey: "cleared-files-key",
    decision: "applied",
    summary: "Summary-only follow-up update",
    sessionId: "s3",
    nowIso: "2026-12-17T04:12:00.000Z",
  });
  const afterClear = queryLedger({
    stateDir,
    scope: "project",
    cwd: repoDir,
    touchedFiles: ["tools/a/one.js"],
  });
  assert.equal(afterClear.followThrough.some((f) => f.patternKey === "cleared-files-key"), false);

  // 8. CLI rejects missing flag values and invalid numeric flags
  await assert.rejects(() => runCli(["query", "--touch", "--pending-only"]), /--touch requires a value/);
  await assert.rejects(() => runCli(["query", "--limit", "-3"]), /--limit must be a positive integer/);
  await assert.rejects(() => runCli(["query", "--min-sessions", "0"]), /--min-sessions must be a positive integer/);
});

test("mine-sessions 基于 T3 nativeThreadRef 对 Codex/Claude 去重，过滤噪声与窄窗口，并聚合故障/短语", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "yjx-mine-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dbPath = path.join(root, "statev2.sqlite");
  const codexDir = path.join(root, "codex");
  const claudeDir = path.join(root, "claude");
  await mkdir(path.join(codexDir, "2026", "11"), { recursive: true });
  await mkdir(path.join(claudeDir, "proj-a", "subagents"), { recursive: true });

  const nowIso = "2026-11-20T10:00:00.000Z";
  const before = "2026-11-01T00:00:00.000Z";
  const after = "2026-11-21T00:00:00.000Z";
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, child_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
      default_provider TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      deleted_at TEXT, payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, ordinal INTEGER,
      type TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO projection_projects VALUES (?, ?)").run("p1", "/repo/app");
  db.prepare("INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?)").run("sub1", "t-sub");
  db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?)").run(
    "provider-thread:provider:codex:native-thread:codex-in-t3",
    JSON.stringify({ nativeThreadRef: { driver: "codex", nativeId: "codex-in-t3" } })
  );
  db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?)").run(
    "provider-thread:provider:claudeAgent:native-thread:claude-in-t3",
    JSON.stringify({ nativeThreadRef: { driver: "claudeAgent", nativeId: "claude-in-t3" } })
  );

  // Kept T3 thread (with a mixed scheduled run whose failures must NOT inflate human friction score)
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?,?,NULL,?)").run(
    "t-main", "p1", "Fix build issue", "codex", before, after, "{}"
  );
  const addItem = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?,?)");
  addItem.run("old", "t-main", "r0", -1, "user_message", "completed", before, JSON.stringify({ text: "$old-skill" }));
  addItem.run("old-fail", "t-main", "r0", 0, "command_execution", "failed", before, "{}");
  addItem.run("i1", "t-main", "r1", 1, "user_message", "completed", nowIso, JSON.stringify({ text: "重新检查 Please always verify tests before commit" }));
  addItem.run("i1b", "t-main", "r2", 2, "user_message", "completed", nowIso, JSON.stringify({ text: "Use token sk-1234567890abcdef12345" }));
  addItem.run("i2", "t-main", "r2", 3, "command_execution", "failed", nowIso, JSON.stringify({ command: "npm run check-all", exitCode: 1 }));
  addItem.run("i3", "t-main", "r3", 4, "user_message", "completed", nowIso, JSON.stringify({ text: "不对，你漏了边界测试" }));
  addItem.run("s1", "t-main", "r-sched", 5, "user_message", "completed", before, JSON.stringify({ scheduledTaskId: "sched-1", text: "cron ping" }));
  addItem.run("s2", "t-main", "r-sched", 6, "command_execution", "failed", nowIso, JSON.stringify({ command: "cron-noise", exitCode: 1 }));
  addItem.run("s3", "t-main", "r-sched", 7, "run_interrupt_request", "completed", nowIso, JSON.stringify({}));

  addItem.run("recovery", "t-main", "r3", 8, "error", "completed", nowIso, '{"title":"Provider recovered"}');
  addItem.run("err", "t-main", "r3", 9, "error", "failed", nowIso, '{"title":"Provider error"}');
  addItem.run("stop", "t-main", "r3", 10, "run_interrupt_request", "completed", nowIso, "{}");
  addItem.run("late", "t-main", "r4", 11, "command_execution", "failed", after, "{}");

  // Subagent T3 thread (must be dropped)
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?,?,NULL,?)").run(
    "t-sub", "p1", "Child task", "codex", nowIso, nowIso, "{}"
  );
  addItem.run("i4", "t-sub", "r1", 1, "user_message", "completed", nowIso, JSON.stringify({ text: "重新检查 Please always verify tests before commit" }));

  // Self-retro T3 thread (must be dropped)
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?,?,NULL,?)").run(
    "t-retro", "p1", "Retro", "codex", nowIso, nowIso, "{}"
  );
  addItem.run("i5", "t-retro", "r1", 1, "user_message", "completed", nowIso, JSON.stringify({ text: "$yjx-retro" }));
  addItem.run("read", "t-main", "r3", 11, "dynamic_tool", "completed", nowIso,
    JSON.stringify({toolName: "Read", input: {file_path: "example.mjs"}}));
  db.close();

  // Duplicate Codex JSONL already in T3 -> deduped
  await writeFile(
    path.join(codexDir, "2026", "11", "dup.jsonl"),
    [
      JSON.stringify({ type: "session_meta", timestamp: nowIso, payload: { id: "codex-in-t3", cwd: "/repo/app" } }),
      JSON.stringify({ type: "response_item", timestamp: nowIso, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "dup session" }] } }),
    ].join("\n")
  );
  // Standalone Codex JSONL -> kept
  await writeFile(
    path.join(codexDir, "2026", "11", "solo.jsonl"),
    [
      JSON.stringify({ type: "session_meta", timestamp: before, payload: { id: "codex-solo", cwd: "/repo/app" } }),
      JSON.stringify({ type: "response_item", timestamp: nowIso, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "重新检查 Please always verify tests before commit" }] } }),
    ].join("\n")
  );

  // Duplicate Claude JSONL already in T3 -> deduped
  await writeFile(
    path.join(claudeDir, "proj-a", "claude-in-t3.jsonl"),
    [
      JSON.stringify({ type: "user", sessionId: "claude-in-t3", isSidechain: false, cwd: "/repo/app", timestamp: nowIso, message: { role: "user", content: "dup claude" } }),
    ].join("\n")
  );
  // Standalone Claude JSONL -> kept, plus subagent file ignored
  await writeFile(
    path.join(claudeDir, "proj-a", "claude-solo.jsonl"),
    [
      JSON.stringify({ type: "user", sessionId: "claude-solo", isSidechain: false, cwd: "/repo/app", timestamp: nowIso, message: { role: "user", content: "Fix failing lint" } }),
      JSON.stringify({ type: "assistant", sessionId: "claude-solo", isSidechain: false, timestamp: nowIso, message: { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "npm run check-all" } }] } }),
      JSON.stringify({ type: "user", sessionId: "claude-solo", isSidechain: false, timestamp: nowIso, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", is_error: true, content: "fail" }] } }),
    ].join("\n")
  );
  await writeFile(
    path.join(claudeDir, "proj-a", "subagents", "agent-1.jsonl"),
    JSON.stringify({ type: "user", sessionId: "claude-sub", isSidechain: true, timestamp: nowIso, message: { role: "user", content: "subagent" } })
  );

  const byTool = mineSessions({
    days: 14, t3DbPath: dbPath, codexDir, claudeDir, signals: ["example.mjs"],
    nowMs: Date.parse("2026-11-20T12:00:00.000Z"),
  });
  assert.equal(byTool.reviewSamples.find(s => s.sessionId === "t-main").hints.call, "read");
  const res = mineSessions({
    days: 14,
    t3DbPath: dbPath,
    scenes: ["verify tests"], signals: ["npm run check-all"],
    codexDir,
    claudeDir,
    nowMs: Date.parse("2026-11-20T12:00:00.000Z"),
  });

  const picks = Object.fromEntries(res.reviewSamples.map(r => [r.sessionId, r]));
  assert.equal(picks["codex-solo"].group, "scene-only");
  assert.deepEqual(picks["t-main"].hints, {scene: "i1", call: "i2", result: nowIso});
  assert.deepEqual(picks["claude-solo"].hints, {call: "tu1", result: nowIso});
  assert.equal(res.counts.totalKept, 3);
  assert.equal(res.counts.t3Kept, 1);
  assert.equal(res.counts.codexKept, 1);
  assert.equal(res.counts.claudeKept, 1);
  assert.equal(res.counts.dedupedByT3, 2);
  assert.equal(res.disuseEvidence.sufficient, false);
  assert.equal(res.repeatedFailures[0].command, "npm run check-all");
  assert.equal(res.repeatedFailures[0].count, 2);
  assert.equal(res.repeatedPhrases.length, 1);
  assert.equal(res.repeatedPhrases[0].sample, "重新检查 Please always verify tests before commit");
  assert.equal(res.topFrictionSessions[0].sessionId, "t-main");
  assert.equal(res.topFrictionSessions[0].failedTools, 1);
  assert.equal(res.topFrictionSessions[0].interrupts, 1);
  assert.equal(res.topFrictionSessions[0].errors, 1);
  assert.equal(res.topFrictionSessions[0].frictionScore, 14);
  assert.equal(res.topFrictionSessions[0].corrections, 2);
  assert.equal(res.topFrictionSessions[0].humanTurns, 3);
  assert.equal(res.topFrictionSessions[0].updatedAt, nowIso);
  assert.deepEqual(res.skillUsage, []);
  const mainSessionPrompts = JSON.stringify(res);
  assert.equal(mainSessionPrompts.includes("sk-1234567890abcdef12345"), false);
  assert.equal(res.repeatedFailures[0].errorType, "unknown");

  // Replay actual shell/result shapes. Only the diagnostic class may leave the output.
  const extra = new DatabaseSync(dbPath);
  const addFailure = extra.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?,?)");
  const commands = [
    ["/bin/zsh -lc \"source '/a path/env.sh' && python3 - <<'PY'\\npass\\nPY\"", "SyntaxError: private-detail"],
    ["/bin/zsh -lc 'python3 -c ...'", "requests.exceptions.ReadTimeout: private-detail"],
    ["python3 /private-detail.py", "SyntaxError: private-detail\nrequests.exceptions.ReadTimeout: private-detail"],
    ["python3 -", "private-detail"],
    ["python3 -", null],
  ];
  for (const [i, [input, output]] of commands.entries()) {
    addFailure.run("failure-" + i, "t-main", "r4", 20 + i, "command_execution", "failed", nowIso,
      JSON.stringify({ input, output, exitCode: 1 }));
  }
  extra.close();
  const codex = (timestamp, payload) => JSON.stringify({type: "response_item", timestamp, payload});
  await writeFile(path.join(codexDir, "cross-window.jsonl"), [
    JSON.stringify({ type: "session_meta", timestamp: before, payload: { id: "cross-window", cwd: "/repo/app" } }),
    codex(before, {type: "function_call", name: "exec_command", call_id: "c", arguments: JSON.stringify({cmd: "bash -lc 'python3 -'"})}),
    codex(nowIso, {type: "message", role: "user", content: "Build"}),
    codex(nowIso, {type: "function_call_output", call_id: "c", output: "Chunk ID: abc\r\nWall time: 1 seconds\r\nProcess exited with code 1\r\nOutput:\r\nSyntaxError: private-detail"}),
    codex(nowIso, {type: "function_call_output", call_id: "ok", output: "Exit code: 0\nOutput:\nExit code: 1\nTypeError: private-detail"}),
    codex(nowIso, {type: "function_call_output", call_id: "ok2", output: "Chunk ID: def\nWall time: 2 seconds\nProcess exited with code 0\nOutput:\nProcess exited with code 1\nTypeError: private-detail"}),
  ].join("\n"));
  const claude = content => ({ sessionId: "claude-errors", isSidechain: false, cwd: "/repo/app", timestamp: nowIso, message: { content } });
  await writeFile(path.join(claudeDir, "errors.jsonl"), [
    {type: "user", ...claude("Build")},
    {type: "assistant", ...claude([{type: "tool_use", id: "cmd", name: "Bash", input: {command: '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "python3 -"' }}])},
    {type: "user", ...claude([{type: "tool_result", tool_use_id: "cmd", is_error: true, content: [{type:"text", text:"SyntaxError: private-detail"}]}])},
  ].map(o => JSON.stringify(o)).join("\n"));
  const replay = mineSessions({ t3DbPath: dbPath, codexDir, claudeDir, since: "2026-11-19", until: "2026-11-21T00:00:00Z" });
  assert.equal(replay.topFrictionSessions.find(s => s.sessionId === "cross-window").failedTools, 1);
  const python = replay.repeatedFailures.filter(f => f.command === "python3");
  assert.deepEqual(python.map(f => [f.errorType, f.count, f.sessionCount]), [
    ["SyntaxError", 3, 3], ["ReadTimeout", 2, 1], ["unknown", 2, 1],
  ]);
  assert.ok(!JSON.stringify(replay).includes("private-detail"));

  // Thread creators and individual senders can differ in both directions.
  const mixed = new DatabaseSync(dbPath);
  const thread = mixed.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?,?,?,NULL,?)");
  const item = mixed.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?,?)");
  const add = (id, createdBy) => thread.run(id, "p1", id, "codex", before, after, JSON.stringify({createdBy}));
  const prompt = (id, n, data) => item.run(id + n, id, id + n, n, "user_message", "completed", nowIso, JSON.stringify(data));
  const automated = "重新检查 automated workflow detail";
  const manual = "重新检查 manual verification";
  for (let i = 0; i < 20; i++) {
    const id = "batch-" + i;
    add(id, "system");
    prompt(id, 1, {text: automated});
    prompt(id, 2, {text: automated});
    item.run(id + "-fail", id, id + 2, 3, "command_execution", "failed", nowIso, '{"command":"npm test","exitCode":1}');
  }
  add("handoff", "agent");
  prompt("handoff", 1, {text: automated, creationSource: "mcp"});
  prompt("handoff", 2, {text: manual, creationSource: "mobile"});
  add("interactive", "user");
  prompt("interactive", 1, {text: manual, createdBy: "user"});
  prompt("interactive", 2, {text: automated, senderThreadId: "handoff"});
  mixed.close();
  const grouped = mineSessions({t3DbPath: dbPath, sources: ["t3"], scenes: ["automated"], since: before, until: after});
  assert.equal(grouped.disuseEvidence.sufficient, false);
  assert.deepEqual(grouped.repeatedPhrases.map(p => [p.sample, p.sessionCount]), [[manual, 2]]);
  assert.deepEqual(grouped.counts.origins.workflow, {sessions:20, humanTurns:0, corrections:0, failedTools:20});
  assert.equal(grouped.reviewSamples.find(s => s.sessionId === "interactive").group, "quiet");
  assert.ok(grouped.reviewSamples.every(s => !s.sessionId.startsWith("batch-") && s.sessionId !== "handoff"));
  assert.deepEqual(grouped.agentSamples.map(s => s.sessionId), ["handoff"]);
  assert.equal(grouped.counts.origins.agent.corrections, 1);
  assert.equal(grouped.counts.origins.agent.humanTurns, 1);
  assert.equal(grouped.workflowSamples.length, 10);
  assert.ok(grouped.repeatedFailures.some(f => f.command === "npm test" && f.count === 20));
  const batch = grouped.topFrictionSessions.find(s => s.origin === "workflow");
  assert.equal(batch.frictionScore, 5);
  assert.equal(batch.corrections, 0);

  // Join T3 to its own Codex turn only. The same command in a scheduled run,
  // after compaction, or in a different run must not become a duplicate.
  const data = new DatabaseSync(dbPath);
  const insert = data.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?,?,?,?,?)");
  const providerThreadId = "provider-thread:provider:codex:native-thread:codex-in-t3";
  const cmd = (n, run, input, output, exitCode = 0) => insert.run(
    "dx" + n, "t-main", run, n, "command_execution", exitCode ? "failed" : "completed", nowIso,
    JSON.stringify({providerThreadId, providerTurnId: "provider-turn:provider:codex:native-turn:" + run, input, output, exitCode})
  );
  const missing = "rg: private-detail: 系统找不到指定的文件。 (os error 2)";
  cmd(101, "x", "rg x a; git status", missing);
  cmd(102, "x", "rg x a", missing, 2);
  cmd(103, "x", "rg 'x|y' a | Select-Object -First 5", "", 1);
  cmd(104, "x", "rg x; npm test", "", 1);
  cmd(105, "x", "git status", "private-detail");
  cmd(106, "x", "git status", "private-detail");
  insert.run("cut", "t-main", "x", 107, "compaction", "completed", nowIso, "{}");
  cmd(108, "x", "git status", "private-detail");
  cmd(109, "y", "git status", "private-detail");
  cmd(110, "r-sched", "rg x a", missing, 2);
  cmd(111, "y", "rg x a", missing, 2);
  cmd(112, "y", "rg x a", missing, 2);
  cmd(113, "y", "git diff", "");
  cmd(114, "y", "git diff", "");
  data.close();
  const usage = (turn_id, response_id, timestamp = nowIso) => ({
    type: "token_usage_record", timestamp, payload: {turn_id, response_id,
      usage: {input_tokens: 200, cached_input_tokens: 80, output_tokens: 25}},
  });
  const visible = (call_id) => ({type:"response_item", timestamp:nowIso,
    payload:{type:"custom_tool_call_output", call_id, output:[{type:"text", text:"abc"}]}});
  const turn = turn_id => ({type:"turn_context", timestamp:nowIso, payload:{turn_id}});
  await writeFile(path.join(codexDir, "codex-in-t3.jsonl"), [
    {type:"session_meta",payload:{id:"codex-in-t3", cwd:"/repo/app"}},
    turn("x"), visible("c"), usage("x","a"), usage("x","a"), usage("y","b",before),
    turn("r-sched"), visible("d"), usage("r-sched","b"), usage("unknown","c"),
  ].map(x=>JSON.stringify(x)).join("\n"));
  const opts = {t3DbPath:dbPath, codexDir, claudeDir, since:"2026-11-19", until:after, sources:["t3"]};
  const {diagnostics, ...unchanged} = mineSessions({...opts, diagnosticSessions:["t-main","absent"]});
  assert.deepEqual(unchanged, mineSessions(opts));
  assert.equal(diagnostics.unmatched, 1);
  assert.equal(diagnostics.sessions, 1);
  const d = diagnostics.totals;
  assert.equal(d.rgPathErrors, 4);
  assert.equal(d.partialPathErrors, 1);
  assert.equal(d.rgNoMatchCandidates, 1);
  assert.equal(d.repeatedSuccess, 1);
  assert.equal(d.repeatedFailure, 1);
  assert.equal(d.modelResults, 1);
  assert.equal(d.modelTextChars, 3);
  assert.deepEqual([d.requests,d.input,d.cached,d.output,d.runsWithUsage], [1,200,80,25,1]);
  assert.ok(!JSON.stringify(diagnostics).includes("private-detail"));
  for (const source of ["codex", "claude"]) {
    const cli = {...opts, sources:[source]};
    const {diagnostics: details, ...normal} = mineSessions({...cli, diagnostics:true});
    assert.deepEqual(normal, mineSessions(cli));
    assert.ok(normal.counts.dedupedByT3 > 0);
    assert.equal(details.sessions, normal.counts.totalKept);
    assert.equal(details.totals.hostCalls, 0);
  }
});

test("standalone diagnostics separate model receipts, command results and streaming usage", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "retro-诊断 "));
  t.after(() => rm(root, {recursive:true, force:true}));
  const codexDir = path.join(root, "cx"), claudeDir = path.join(root, "cl");
  await mkdir(codexDir);
  await mkdir(claudeDir);
  const timestamp = "2026-11-20T10:00:00Z";
  const save = (dir, entries) => writeFile(path.join(dir,"session.jsonl"),
    entries.map(x=>JSON.stringify({timestamp,...x})).join("\n"));
  const item = payload => ({type:"response_item",payload});
  const shell = (id, cmd, output, extra = {}) => [
    item({type:"function_call",name:"exec_command",call_id:id,arguments:JSON.stringify({cmd,...extra})}),
    item({type:"function_call_output",call_id:id,output}),
  ];
  const empty = "Chunk ID: abc\nWall time: 1 second\nProcess exited with code 0\nOriginal token count: 0\nOutput:\n";
  await save(codexDir, [
    {type:"session_meta",payload:{id:"cx",cwd:root}},
    {type:"turn_context",payload:{turn_id:"turn"}},
    item({type:"message",role:"user",content:"scan"}),
    ...shell("c","rg x",empty.replace("code 0","code 1")),
    ...shell("e1","git diff",empty),
    ...shell("e2","git diff",empty),
    ...shell("a","cat sample","Exit code: 0\nWall time: 1 seconds\nOutput:\n  a"),
    ...shell("b","cat sample","Exit code: 0\nWall time: 1 seconds\nOutput:\na"),
    ...shell("b2","cat sample","Exit code: 0\nOutput:\na",{max_output_tokens:500}),
    ...shell("b3","cat sample","Exit code: 0\nOutput:\na",{workdir:"different"}),
    {type:"token_usage_record",payload:{response_id:"r",usage:{input_tokens:15,output_tokens:5,cached_input_tokens:3}}},
    {type:"token_usage_record",payload:{response_id:"bad",usage:{input_tokens:-1,output_tokens:2}}},
  ]);
  const message = (type, content, usage) => ({type,sessionId:"cl",cwd:root,isSidechain:false,
    message:{id:"m",content,usage}});
  await save(claudeDir, [
    message("user","scan"),
    message("assistant",[{type:"tool_use",id:"bash",name:"Bash",input:{command:"cat missing"}}],
      {input_tokens:10,output_tokens:1}),
    message("assistant",[],{input_tokens:10,cache_read_input_tokens:4,cache_creation_input_tokens:3,output_tokens:6}),
    message("user",[{type:"tool_result",tool_use_id:"bash",content:"rg: file: No such file or directory",is_error:true}]),
  ]);
  const result = mineSessions({since:"2026-11-19",until:"2026-11-21",codexDir,claudeDir,t3DbPath:null,diagnostics:true});
  const d = result.diagnostics.totals;
  assert.deepEqual([d.commands,d.failed,d.rgNoMatchCandidates,d.pathErrors,d.modelResults], [8,2,1,1,8]);
  assert.equal(d.repeatedSuccess, 1);
  assert.deepEqual([d.requests,d.input,d.cached,d.output], [2,32,7,11]);
});

test("mine-sessions 按事件截取跨窗口的 CLI 日志，完整统计会话数并限制样本", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "yjx-window-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const codexDir = path.join(root, "codex");
  const claudeDir = path.join(root, "claude");
  await mkdir(codexDir);
  await mkdir(claudeDir);
  const before = "2025-01-01T00:00:00Z";
  const since = "2025-01-02T00:00:00Z";
  const until = "2025-01-03T00:00:00Z";
  const after = "2025-01-04T00:00:00Z";
  const records = (items) => items.map(item => JSON.stringify(item)).join("\r\n");
  const message = (timestamp, content) => ({ timestamp, type: "response_item", payload: { type: "message", role: "user", content } });
  const failure = (timestamp) => ({ timestamp, type: "response_item", payload: { type: "function_call_output", output: "Exit code: 1" } });
  await writeFile(path.join(codexDir, "large.jsonl"), records([
    { type: "session_meta", timestamp: before, payload: { id: "solo", cwd: "/repo" } },
    message(before, "$old-skill"), failure(before),
    {timestamp: since, type: "response_item", payload: {type: "custom_tool_call", name: "apply_patch", call_id: "patch"}},
    {timestamp: until, type: "response_item", payload: {type: "custom_tool_call_output", call_id: "patch"}},
    message(since, "重新检查跨块".repeat(30000)), failure(until),
    message(after, "$future-skill"), failure(after),
  ]));
  for (let i = 0; i < 9; i++) {
    const event = (timestamp, type, content) => ({
      timestamp, type, sessionId: "session-" + i, cwd: "/repo", isSidechain: false, message: { content },
    });
    const error = (timestamp) => event(timestamp, "user", [{ type: "tool_result", tool_use_id: "tool", is_error: true }]);
    await writeFile(path.join(claudeDir, i + ".jsonl"), records([
      event(before, "user", "$old-skill"),
      event(before, "assistant", [{ type: "tool_use", id: "tool", name: "Bash", input: { command: "npm test" } }]),
      event(since, "user", [{ type: "text", text: "重新检查结果" }]), error(until), error(after),
    ]));
  }
  await writeFile(path.join(claudeDir, "summary.jsonl"), records([
    { type: "user", timestamp: before, message: { content: "old request" } },
    { type: "user", timestamp: since, isCompactSummary: true, message: { content: "summary" } },
  ]));
  const result = mineSessions({ since, until, codexDir, claudeDir, t3DbPath: null, signals: ["apply_patch"] });
  assert.deepEqual(result.reviewSamples.find(s => s.sessionId === "solo").hints, {call: "patch", result: until});
  assert.equal(result.counts.totalKept, 10);
  assert.equal(result.topFrictionSessions.length, 10);
  for (const session of result.topFrictionSessions) assert.equal(session.corrections, 1);
  assert.deepEqual(result.skillUsage, []);
  const codex = result.topFrictionSessions.find(s => s.sessionId === "solo");
  assert.equal(codex.humanTurns, 1);
  assert.equal(codex.failedTools, 1);
  assert.equal(codex.title, "重新检查跨块".repeat(15));
  const [cluster] = result.repeatedFailures;
  assert.equal(cluster.command, "npm test");
  assert.equal(cluster.count, 9);
  assert.equal(cluster.sessionCount, 9);
  assert.equal(cluster.sessions.length, 8);
});

test("health-check 检出断链与超体积规则文件", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "yjx-health-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "skills", "demo-skill"), { recursive: true });
  await writeFile(path.join(root, "AGENTS.md"), `${"x".repeat(25_000)}\nSee [missing](docs/nope.md)\n`);
  await writeFile(
    path.join(root, "skills", "demo-skill", "SKILL.md"),
    "---\nname: wrong-name\ndescription: demo\n---\n\n[ref](references/missing.md)\n"
  );

  const res = runHealthCheck({ rootDir: root });
  const types = new Set(res.findings.map((f) => f.type));
  assert.equal(types.has("rule_over_cap"), true);
  assert.equal(types.has("dead_link"), true);
  assert.equal(types.has("name_mismatch"), true);
});

test("health-check 覆盖 references/*.md 断链、同/跨文件 GFM 标题锚点且不误报斜杠标题与参考文件", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "yjx-health-ref-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "skills", "demo-skill", "references"), { recursive: true });
  await writeFile(
    path.join(root, "skills", "demo-skill", "SKILL.md"),
    "---\nname: demo-skill\ndescription: demo\n---\n\n[ok](references/guide.md#无浏览器--非-macos-降级路线)\n[snake](references/guide.md#全局-mcp_configjson-配置)\n[self](#内部节)\n\n## 内部节\n"
  );
  await writeFile(
    path.join(root, "skills", "demo-skill", "references", "guide.md"),
    [
      "# Guide",
      "",
      "## 无浏览器 / 非 macOS 降级路线",
      "",
      "## 全局 `mcp_config.json` 配置",
      "",
      "[ok-self](#无浏览器--非-macos-降级路线)",
      "[line-ref](../SKILL.md#L1-L3)",
      "[bad-anchor](#不存在的锚点)",
      "[bad-ref](missing-sibling.md)",
      "",
    ].join("\n")
  );

  const res = runHealthCheck({ rootDir: root });
  assert.equal(res.filesChecked, 2);
  assert.equal(res.findings.length, 2);
  assert.deepEqual(
    res.findings.map((f) => `${f.path}:${f.type}`).sort(),
    [
      "skills/demo-skill/references/guide.md:dead_anchor",
      "skills/demo-skill/references/guide.md:dead_link",
    ]
  );
});

test("health-check 识别显式锚点，排除示例、注释和同名非锚点属性", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "yjx-health-html-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ids = ["animatic", "中文", "missing", "inline", "comment", "fenced", "tilde", "attr", "indent", "quote", "span"];
  await writeFile(path.join(root, "AGENTS.md"),
    ['```inline```', ...ids.map(id => `[link](guide.md#${encodeURIComponent(id)})`)].join("\n"));
  await writeFile(path.join(root, "guide.md"), [
    '<a id="animatic"></a>',
    "<a class='link' name='中文'></a>",
    '`<a id="inline"></a>`',
    '<!-- <a id="comment"></a> -->',
    "```html", '<a id="fenced"></a>', "```",
    "~~~html", '<a id="tilde"></a>', "~~~",
    '<a data-id="attr"></a>',
    "",
    '    <a id="indent"></a>',
    "> ```html", '> <a id="quote"></a>', "> ```",
    '```<a id="span"></a>```',
  ].join("\n"));

  const { findings } = runHealthCheck({ rootDir: root });
  assert.deepEqual(findings.filter(f => f.type === "dead_anchor").map(f => f.detail),
    ids.slice(2).map(id => `Missing anchor '#${id}' in 'guide.md'`));
});

test("mixed selection includes low-friction contrasts before cutoff without doubling the budget", () => {
  const row = (sessionId, frictionScore, hints = {}) => ({
    sessionId, source: "t3", frictionScore, hints, humanTurns: 1, updatedAt: "2026-01-01",
  });
  const busy = Array.from({length: 16}, (_, i) => row(String(i), 100 - i));
  const sample = selectReviewSamples([...busy, busy[0], row("short", 0),
    row("scene", 0, {scene: "s"}), row("used", 0, {call: "c", result: "r"})], 10);
  assert.equal(new Set(sample.map(s => s.sessionId)).size, 10);
  assert.deepEqual(sample.slice(0,4).map(s => s.sessionId), ["0","scene","used","short"]);
  assert.deepEqual(selectReviewSamples([], 10), []);
});

test("observations isolate projects, survive old ledger writes and reject stale evidence", async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "retro-observe-"));
  t.after(() => rm(stateDir, {recursive: true, force: true}));
  const global = {stateDir, scope: "global"};
  const a = {stateDir, scope: "project", cwd: path.join(stateDir, "a")};
  const b = {...a, cwd: path.join(stateDir, "b")};
  await mkdir(a.cwd);
  await mkdir(b.cwd);
  const row = {mechanism: "skill:example", scene: "cli", revision: "v1",
    at: "2026-01-01T00:00:00.000Z", status: "waiting", summary: "暂无机会", next: "复查"};
  const write = patch => observations(global, {...row, ...patch}).result;
  assert.equal(write({}), "saved");
  assert.equal(write({}), "duplicate");
  assert.equal(write({status: "issue"}), "conflict");
  const at = "2026-02-01T00:00:00.000Z";
  assert.equal(write({at, status: "verified", summary: "已核实"}), "saved");
  assert.equal(write({}), "older");
  const later = "2026-03-01T00:00:00.000Z";
  assert.equal(write({at: later}), "unchanged");
  assert.deepEqual(observations({...global, pendingOnly: true}), []);
  assert.equal(write({at: later, revision: "v2"}), "saved");
  const local = {...row, evidence: "t3:id:item"};
  assert.throws(() => observations(global, local));
  assert.throws(() => observations({...a, cwd: undefined}, local));
  assert.throws(() => write({summary: "https://secret"}));
  observations(a, local);
  assert.deepEqual(observations(b), []);
  assert.deepEqual(observations(a), [local]);
  assert.equal(observations(global).length, 1);
  const cli = ["--scope", "global", "--state-dir", stateDir];
  const run = (cmd, input) => JSON.parse(execFileSync(process.execPath, [ledgerCliPath, cmd, ...cli],
    {encoding: "utf8", input: JSON.stringify(input)}));
  const updated = {...row, scene: "other"};
  assert.equal(run("observe", updated).result, "saved");
  recordDecision({...global, decision: "deferred", patternKey: "old", summary: "legacy", target: "test"});
  assert.equal(run("observations").length, 2);
  assert.equal(queryLedger(global).deferredItems.length, 1);
});
