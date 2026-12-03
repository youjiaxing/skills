import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeT3Thread, formatMarkdown, preflightT3Thread } from "../scripts/extract-session-evidence.mjs";
import { queryLedger, recordCandidate, recordDecision } from "../scripts/retro-ledger.mjs";
import { discoverT3Relations, summarizeSessionRelations } from "../scripts/session-relations.mjs";

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts");

// Installed skills are reached through a symlinked directory; the CLI must still run main().
for (const script of ["retro-ledger.mjs"]) {
  test(`${script} runs when invoked through a symlinked skill directory`, (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "retro-entry-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const link = path.join(tmp, "skill-scripts");
    try {
      fs.symlinkSync(scriptsDir, link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      t.skip(`cannot create directory link: ${error.code}`);
      return;
    }
    const output = execFileSync(process.execPath, ["--no-warnings", path.join(link, script), "--help"], { encoding: "utf8" });
    assert.match(output, /Usage:/);
  });
}

test("extract-session-evidence separates agent relay messages from human inputs in T3 preflight, analysis, and markdown", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "retro-relay-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dbPath = path.join(tmp, "statev2.sqlite");
  const threadId = "thread-relay-test";
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT,
      created_at TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      ordinal INTEGER,
      provider TEXT,
      provider_instance_id TEXT,
      provider_thread_id TEXT,
      status TEXT,
      requested_at TEXT,
      completed_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider_instance_id TEXT,
      driver TEXT,
      first_run_ordinal INTEGER,
      last_run_ordinal INTEGER,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      provider_thread_id TEXT,
      ordinal INTEGER,
      type TEXT,
      status TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
  `);
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)"
  ).run(threadId, "Relay Separation Test", "2026-11-24T00:00:00Z", "2026-11-24T00:02:00Z", JSON.stringify({ worktreePath: tmp }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("run-1", threadId, 1, "codex", "codex-1", "pt-1", "completed", "2026-11-24T00:00:00Z", "2026-11-24T00:00:30Z", JSON.stringify({}));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("run-2", threadId, 2, "codex", "codex-1", "pt-1", "completed", "2026-11-24T00:01:00Z", "2026-11-24T00:01:30Z", JSON.stringify({}));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run("pt-1", threadId, "codex-1", "codex", 1, 2, JSON.stringify({}));

  const insertItem = db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  insertItem.run(
    "turn-item:message:human-1",
    threadId,
    "run-1",
    "pt-1",
    1000001,
    "user_message",
    "completed",
    "2026-11-24T00:00:01Z",
    JSON.stringify({
      createdBy: "user",
      creationSource: "mobile",
      startedAt: "2026-11-24T00:00:01Z",
      text: "请帮我修复构建脚本",
    })
  );
  insertItem.run(
    "turn-item:message:relay-1",
    threadId,
    "run-2",
    "pt-1",
    2000001,
    "user_message",
    "completed",
    "2026-11-24T00:01:01Z",
    JSON.stringify({
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: "sender-thread-999",
      startedAt: "2026-11-24T00:01:01Z",
      text: "[T3 Code: agent relay] 同步上游策略 $yjx-retro",
    })
  );
  db.close();

  const preflight = preflightT3Thread(dbPath, threadId);
  assert.equal(preflight.rangeHumanInputCount, 1);
  assert.equal(preflight.rangeRelayMessageCount, 1);
  assert.equal(preflight.retroInvocations.length, 0);

  const report = analyzeT3Thread(dbPath, threadId);
  assert.equal(report.humanInputs.length, 1);
  assert.equal(report.humanInputs[0].text, "请帮我修复构建脚本");
  assert.equal(report.relayMessages.length, 1);
  assert.equal(report.relayMessages[0].senderThreadId, "sender-thread-999");
  assert.equal(report.relayMessages[0].creationSource, "mcp");
  assert.equal(report.runStats.find((r) => r.runId === "run-2")?.triggerKind, "agent_relay");

  const md = formatMarkdown(report);
  assert.match(md, /## Human Inputs \(1\)/);
  assert.match(md, /## Relay Messages \(1\)/);
  assert.match(md, /senderThread=`sender-thread-999`/);
  const humanSection = md.split("## Relay Messages (1)")[0];
  assert.doesNotMatch(humanSection, /sender-thread-999/);
});

test("retro-ledger stores baseRoot for global scope and reports legacy cross-repo relative paths as unverifiedFiles", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "retro-ledger-global-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, "state");
  const skillsRoot = path.join(tmp, "skills-repo");
  const otherRoot = path.join(tmp, "other-repo");
  fs.mkdirSync(path.join(skillsRoot, "skills", "demo"), { recursive: true });
  fs.mkdirSync(otherRoot, { recursive: true });
  fs.writeFileSync(path.join(skillsRoot, "skills", "demo", "SKILL.md"), "# Demo\n", "utf8");

  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "global.json"),
    JSON.stringify({
      version: 1,
      scope: "global",
      project: null,
      updatedAt: "2026-11-24T10:00:00Z",
      candidates: [],
      decisions: [
        {
          patternKey: "legacy-global-without-baseroot",
          decision: "applied",
          summary: "Legacy global entry",
          target: "skills/demo/SKILL.md",
          relatedFiles: ["skills/demo/SKILL.md"],
          sessions: ["s-1"],
          decidedAt: "2026-11-24T10:00:00Z",
          followThrough: null,
        },
      ],
    }),
    "utf8"
  );

  const legacyFromOther = queryLedger({ stateDir, scope: "global", cwd: otherRoot });
  assert.deepEqual(legacyFromOther.followThrough[0].missingFiles, []);
  assert.deepEqual(legacyFromOther.followThrough[0].unverifiedFiles, ["skills/demo/SKILL.md"]);

  const mdOutput = execFileSync(
    process.execPath,
    ["--no-warnings", path.join(scriptsDir, "retro-ledger.mjs"), "query", "--state-dir", stateDir, "--scope", "global", "--cwd", otherRoot],
    { encoding: "utf8" }
  );
  assert.match(mdOutput, /unverifiedFiles=skills\/demo\/SKILL\.md/);
  assert.doesNotMatch(mdOutput, /missingFiles=/);

  const legacyFromSkills = queryLedger({ stateDir, scope: "global", cwd: skillsRoot });
  assert.deepEqual(legacyFromSkills.followThrough[0].missingFiles, []);
  assert.deepEqual(legacyFromSkills.followThrough[0].unverifiedFiles, []);

  recordDecision({
    stateDir,
    scope: "global",
    cwd: skillsRoot,
    patternKey: "new-global-with-baseroot",
    decision: "applied",
    summary: "New global entry",
    target: "skills/demo/SKILL.md",
    relatedFiles: ["skills/demo/SKILL.md"],
    sessionId: "s-2",
    nowIso: "2026-11-24T11:00:00Z",
  });
  recordDecision({
    stateDir,
    scope: "global",
    cwd: skillsRoot,
    patternKey: "missing-global-with-baseroot",
    decision: "applied",
    summary: "Actually missing global entry",
    target: "skills/demo/MISSING.md",
    relatedFiles: ["skills/demo/MISSING.md"],
    sessionId: "s-2",
    nowIso: "2026-11-24T12:00:00Z",
  });
  recordCandidate({
    stateDir,
    scope: "global",
    cwd: skillsRoot,
    patternKey: "global-candidate-with-baseroot",
    summary: "Global candidate",
    sessionId: "s-2",
    relatedFiles: ["skills/demo/SKILL.md"],
    safety: true,
    nowIso: "2026-11-24T12:00:00Z",
  });

  const fromOther = queryLedger({ stateDir, scope: "global", cwd: otherRoot });
  const byKey = new Map(fromOther.followThrough.map((f) => [f.patternKey, f]));
  assert.deepEqual(byKey.get("new-global-with-baseroot").missingFiles, []);
  assert.deepEqual(byKey.get("new-global-with-baseroot").unverifiedFiles, []);
  assert.deepEqual(byKey.get("missing-global-with-baseroot").missingFiles, ["skills/demo/MISSING.md"]);
  assert.deepEqual(byKey.get("missing-global-with-baseroot").unverifiedFiles, []);
  assert.deepEqual(fromOther.readyCandidates[0].staleFiles, []);
  assert.deepEqual(fromOther.readyCandidates[0].unverifiedFiles, []);

  // Cross-repo global decision recorded from otherRoot (where skills/demo/SKILL.md does not exist)
  // must resolve baseRoot against known project roots / fallback roots and split multi-file targets.
  recordDecision({
    stateDir,
    scope: "project",
    cwd: skillsRoot,
    patternKey: "multi-target-without-files",
    decision: "applied",
    summary: "Multi-file target string without relatedFiles",
    target: "skills/demo/SKILL.md, skills/demo/SKILL.md（入口、验收说明）",
    sessionId: "s-3",
    nowIso: "2026-11-24T13:00:00Z",
  });
  recordDecision({
    stateDir,
    scope: "global",
    cwd: otherRoot,
    patternKey: "cross-repo-global-from-other-cwd",
    decision: "applied",
    summary: "Global skill edit recorded while cwd is another project repo",
    target: "skills/demo/SKILL.md",
    relatedFiles: ["skills/demo/SKILL.md"],
    sessionId: "s-3",
    nowIso: "2026-11-24T14:00:00Z",
  });

  const projectFromSkills = queryLedger({ stateDir, scope: "project", cwd: skillsRoot });
  const multiEntry = projectFromSkills.followThrough.find((f) => f.patternKey === "multi-target-without-files");
  assert.ok(multiEntry);
  assert.deepEqual(multiEntry.missingFiles, []);

  const crossFromOther = queryLedger({ stateDir, scope: "global", cwd: otherRoot });
  const crossEntryOther = crossFromOther.followThrough.find((f) => f.patternKey === "cross-repo-global-from-other-cwd");
  assert.ok(crossEntryOther);
  assert.deepEqual(crossEntryOther.missingFiles, []);
});

test("retro-ledger query returns follow-through entries up to --limit", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "retro-ledger-limit-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, "state");
  const root = path.join(tmp, "repo");
  fs.mkdirSync(root, { recursive: true });
  for (let i = 1; i <= 5; i += 1) {
    recordDecision({
      stateDir,
      scope: "global",
      cwd: root,
      patternKey: `applied-${i}`,
      decision: "applied",
      summary: `Applied ${i}`,
      sessionId: "s-limit",
      nowIso: `2026-11-30T0${i}:00:00Z`,
    });
  }
  assert.equal(queryLedger({ stateDir, scope: "global", cwd: root }).followThrough.length, 5);
  const limited = queryLedger({ stateDir, scope: "global", cwd: root, limit: 2 }).followThrough;
  assert.deepEqual(limited.map((f) => f.patternKey), ["applied-5", "applied-4"]);
});

test("extract-session-evidence trusts structured command_execution exitCode and ignores metadata-only skill commands", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "retro-outcome-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dbPath = path.join(tmp, "statev2.sqlite");
  const threadId = "thread-outcome-test";
  const childId = "thread:subagent:child-outcome";
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT,
      created_at TEXT,
      updated_at TEXT,
      deleted_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      ordinal INTEGER,
      provider TEXT,
      provider_instance_id TEXT,
      provider_thread_id TEXT,
      status TEXT,
      requested_at TEXT,
      completed_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider_instance_id TEXT,
      driver TEXT,
      first_run_ordinal INTEGER,
      last_run_ordinal INTEGER,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      provider_thread_id TEXT,
      ordinal INTEGER,
      type TEXT,
      status TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      child_thread_id TEXT,
      origin TEXT,
      started_at TEXT
    );
  `);
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)").run(
    threadId, "Outcome Test", "2026-11-29T00:00:00Z", "2026-11-29T00:05:00Z", null, JSON.stringify({ worktreePath: tmp })
  );
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)").run(
    childId, "Child Outcome", "2026-11-29T00:01:00Z", "2026-11-29T00:03:00Z", null,
    JSON.stringify({ worktreePath: tmp, lineage: { parentThreadId: threadId, relationshipToParent: "subagent" } })
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "run-1", threadId, 1, "codex", "codex-1", "pt-1", "completed", "2026-11-29T00:00:00Z", "2026-11-29T00:04:00Z", JSON.stringify({})
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "c-run-1", childId, 1, "codex", "codex-1", "pt-c1", "completed", "2026-11-29T00:01:00Z", "2026-11-29T00:03:00Z", JSON.stringify({})
  );
  db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "pt-1", threadId, "codex-1", "codex", 1, 1, JSON.stringify({})
  );
  db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "pt-c1", childId, "codex-1", "codex", 1, 1, JSON.stringify({})
  );
  const insertItem = db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  insertItem.run("item-1", threadId, "run-1", "pt-1", 1000001, "user_message", "completed", "2026-11-29T00:00:01Z",
    JSON.stringify({ text: "Check logs and skill size", startedAt: "2026-11-29T00:00:01Z" }));
  // Main command_execution exits 0 while printing historical log text containing "Process exited with code 1"
  insertItem.run("item-2", threadId, "run-1", "pt-1", 1000002, "command_execution", "completed", "2026-11-29T00:00:10Z",
    JSON.stringify({
      input: "python3 inspect.py",
      exitCode: 0,
      output: "Historical snippet: Process exited with code 1\nDone",
      startedAt: "2026-11-29T00:00:05Z",
    }));
  // Metadata-only commands mentioning SKILL.md must not be classified as skill reads
  insertItem.run("item-3", threadId, "run-1", "pt-1", 1000003, "command_execution", "completed", "2026-11-29T00:00:15Z",
    JSON.stringify({
      input: "wc -lc /Users/demo/skills/yjx-comic-video/SKILL.md && ls -la /Users/demo/skills/yjx-retro/SKILL.md",
      exitCode: 0,
      output: "100 5000 /Users/demo/skills/yjx-comic-video/SKILL.md",
      startedAt: "2026-11-29T00:00:12Z",
    }));
  // Actual content read must still be recorded as skill read
  insertItem.run("item-4", threadId, "run-1", "pt-1", 1000004, "command_execution", "completed", "2026-11-29T00:00:20Z",
    JSON.stringify({
      input: "cat /Users/demo/skills/writing-for-agents/SKILL.md",
      exitCode: 0,
      output: "# writing-for-agents",
      startedAt: "2026-11-29T00:00:18Z",
    }));
  // Dynamic tool without structured exitCode still detects nested failure exit_code
  insertItem.run("item-5", threadId, "run-1", "pt-1", 1000005, "dynamic_tool", "completed", "2026-11-29T00:00:25Z",
    JSON.stringify({
      toolName: "exec",
      input: "await tools.exec_command(...)",
      output: JSON.stringify([{ value: { exit_code: 1, output: "boom" } }]),
      startedAt: "2026-11-29T00:00:22Z",
    }));
  insertItem.run("item-6", threadId, "run-1", "pt-1", 1000006, "subagent", "completed", "2026-11-29T00:03:00Z",
    JSON.stringify({
      subagentId: "sub-1",
      childThreadId: childId,
      title: "evidence",
      startedAt: "2026-11-29T00:01:00Z",
    }));
  db.prepare("INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?, ?)").run(
    "sub-1", threadId, "run-1", childId, "spawn_agent", "2026-11-29T00:01:00Z"
  );
  // Child command_execution exits 0 while printing historical "Process exited with code 1"
  insertItem.run("c-item-1", childId, "c-run-1", "pt-c1", 1, "command_execution", "completed", "2026-11-29T00:01:20Z",
    JSON.stringify({
      input: "python3 read_history.py",
      exitCode: 0,
      output: "Log line: Process exited with code 1",
      startedAt: "2026-11-29T00:01:10Z",
    }));
  db.close();

  const analysis = analyzeT3Thread(dbPath, threadId);
  const byId = new Map(analysis.toolCalls.map((c) => [c.itemId, c]));
  assert.equal(byId.get("item-2").failed, false);
  assert.deepEqual(byId.get("item-2").exitCodes, [0]);
  assert.equal(byId.get("item-5").failed, true);
  assert.deepEqual(byId.get("item-5").exitCodes, [1]);

  const readPaths = analysis.skills.fileReads.flatMap((o) => o.paths || []);
  assert.ok(readPaths.some((p) => p.includes("writing-for-agents/SKILL.md")));
  assert.ok(!readPaths.some((p) => p.includes("yjx-comic-video/SKILL.md")));
  assert.ok(!readPaths.some((p) => p.includes("yjx-retro/SKILL.md")));

  const subReport = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--no-warnings",
        path.join(scriptsDir, "extract-session-evidence.mjs"),
        "--session-id",
        threadId,
        "--t3-db",
        dbPath,
        "--subagents-only",
        "--format",
        "json",
      ],
      { encoding: "utf8" }
    )
  );
  const childEntry = subReport.subagentEvidence.children.find((e) => e.id === childId);
  assert.ok(childEntry);
  assert.equal(childEntry.evidence.failures.length, 0);
  assert.equal(childEntry.evidence.toolCalls[0].failed, false);
});

test("session-relations excludes root thread from candidates and suppresses duplicate subagent prompt gaps while preserving ordinary thread-message guards", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "retro-rel-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dbPath = path.join(tmp, "statev2.sqlite");
  const rootId = "thread-root";
  const childId = "thread:subagent:child-1";
  const peerId = "thread-peer-1";
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT,
      created_at TEXT,
      updated_at TEXT,
      deleted_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      ordinal INTEGER,
      status TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      ordinal INTEGER,
      type TEXT,
      status TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      child_thread_id TEXT,
      origin TEXT,
      started_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_context_transfers (
      context_transfer_id TEXT PRIMARY KEY,
      source_thread_id TEXT,
      target_thread_id TEXT,
      target_run_id TEXT,
      type TEXT,
      status TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      created_at TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
  `);
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)").run(
    rootId, "Root", "2026-11-29T00:00:00Z", "2026-11-29T00:10:00Z", null, JSON.stringify({})
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)").run(
    "r-1", rootId, 1, "completed", JSON.stringify({})
  );
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "ti-1", rootId, "r-1", 1000001, "user_message", "completed", "2026-11-29T00:00:05Z",
    JSON.stringify({ startedAt: "2026-11-29T00:00:05Z" })
  );

  // 1. Isolated root thread must report 0 candidates
  const isolatedSummary = summarizeSessionRelations(
    discoverT3Relations(db, rootId, { untilOrdinal: 1000010, untilTime: "2026-11-29T00:10:00Z" })
  );
  assert.equal(isolatedSummary.candidateCount, 0);
  assert.deepEqual(isolatedSummary.candidatePreview, []);

  // 2. Add confirmed subagent edge + its initial :prompt message edge
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)").run(
    childId, "Subagent", "2026-11-29T00:01:00Z", "2026-11-29T00:02:00Z", null,
    JSON.stringify({ lineage: { parentThreadId: rootId, relationshipToParent: "subagent" } })
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)").run(
    "cr-1", childId, 1, "completed", JSON.stringify({})
  );
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "ti-sub", rootId, "r-1", 1000002, "subagent", "completed", "2026-11-29T00:01:00Z",
    JSON.stringify({ subagentId: "sa-1", startedAt: "2026-11-29T00:01:00Z" })
  );
  db.prepare("INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?, ?)").run(
    "sa-1", rootId, "r-1", childId, "spawn_agent", "2026-11-29T00:01:00Z"
  );
  db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)").run(
    "message:provider:codex:native-item:call_1%3Aprompt", childId, "cr-1",
    "2026-11-29T00:01:00Z", "2026-11-29T00:01:00Z",
    JSON.stringify({ senderThreadId: rootId, creationSource: "provider" })
  );

  const withSubagent = discoverT3Relations(db, rootId, { untilOrdinal: 1000010, untilTime: "2026-11-29T00:10:00Z" });
  const subSummary = summarizeSessionRelations(withSubagent);
  assert.equal(subSummary.candidateCount, 1);
  assert.deepEqual(subSummary.candidatePreview.map((c) => c.threadId), [childId]);
  assert.ok(!withSubagent.gaps.some((g) => g.reason === "root-association-run-unresolved" || g.reason === "root-association-item-unresolved"));

  // 3. Ordinary cross-thread message must still retain unresolved sender-side gaps
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)").run(
    peerId, "Peer", "2026-11-29T00:02:00Z", "2026-11-29T00:03:00Z", null, JSON.stringify({})
  );
  db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)").run(
    "pr-1", peerId, 1, "completed", JSON.stringify({})
  );
  db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)").run(
    "msg-peer-send", peerId, "pr-1", "2026-11-29T00:02:30Z", "2026-11-29T00:02:30Z",
    JSON.stringify({ senderThreadId: rootId, creationSource: "thread_send" })
  );

  const withPeer = discoverT3Relations(db, rootId, { untilOrdinal: 1000010, untilTime: "2026-11-29T00:10:00Z" });
  const peerSummary = summarizeSessionRelations(withPeer);
  assert.equal(peerSummary.candidateCount, 2);
  assert.ok(withPeer.gaps.some((g) => g.reason === "root-association-run-unresolved" && g.source.includes("msg-peer-send")));
  assert.ok(withPeer.gaps.some((g) => g.reason === "root-association-item-unresolved" && g.source.includes("msg-peer-send")));
  db.close();
});

test("extract-session-evidence counts T3 file_search calls and detects agy-proxy compactions", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "retro-agy-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dbPath = path.join(tmp, "statev2.sqlite");
  const threadId = "thread-agy-compaction-test";
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT,
      created_at TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      ordinal INTEGER,
      provider TEXT,
      provider_instance_id TEXT,
      provider_thread_id TEXT,
      status TEXT,
      requested_at TEXT,
      completed_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider_instance_id TEXT,
      driver TEXT,
      first_run_ordinal INTEGER,
      last_run_ordinal INTEGER,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      provider_thread_id TEXT,
      ordinal INTEGER,
      type TEXT,
      status TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
  `);
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)"
  ).run(threadId, "Antigravity Test", "2026-11-29T00:00:00Z", "2026-11-29T00:05:00Z", JSON.stringify({ worktreePath: tmp }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run("pt-agy-1", threadId, "antigravity", "antigravity", 1, 2, JSON.stringify({}));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("run-1", threadId, 1, "antigravity", "antigravity", "pt-agy-1", "completed", "2026-11-29T00:00:00Z", "2026-11-29T00:01:00Z", JSON.stringify({ model: "gemini-4-neon" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("run-2", threadId, 2, "antigravity", "antigravity", "pt-agy-1", "completed", "2026-11-29T00:02:00Z", "2026-11-29T00:03:00Z", JSON.stringify({ model: "gemini-4-neon" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-1", threadId, "run-1", "pt-agy-1", 1000001, "user_message", "completed", "2026-11-29T00:00:01Z",
    JSON.stringify({ startedAt: "2026-11-29T00:00:01Z", text: "查一下开封小火车入口" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-2", threadId, "run-1", "pt-agy-1", 1000002, "file_search", "completed", "2026-11-29T00:00:10Z",
    JSON.stringify({ startedAt: "2026-11-29T00:00:05Z", completedAt: "2026-11-29T00:00:10Z", title: "Searched 万岁山 小火车 入口", pattern: "万岁山 小火车 入口", results: [{ title: "万岁山东区", snippet: "入口在东区" }] }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-3", threadId, "run-1", "pt-agy-1", 1000003, "file_search", "completed", "2026-11-29T00:00:15Z",
    JSON.stringify({ startedAt: "2026-11-29T00:00:11Z", completedAt: "2026-11-29T00:00:15Z", pattern: "sed -i skills/yjx-retro/SKILL.md" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-4", threadId, "run-1", "pt-agy-1", 1000004, "assistant_message", "completed", "2026-11-29T00:00:20Z",
    JSON.stringify({ startedAt: "2026-11-29T00:00:20Z", text: "已查到小火车在东区附近。" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-5", threadId, "run-2", "pt-agy-1", 2000001, "user_message", "completed", "2026-11-29T00:02:01Z",
    JSON.stringify({ startedAt: "2026-11-29T00:02:01Z", text: "前门午餐推荐什么" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-6", threadId, "run-2", "pt-agy-1", 2000002, "assistant_message", "completed", "2026-11-29T00:02:05Z",
    JSON.stringify({ startedAt: "2026-11-29T00:02:05Z", text: "[agy-proxy] 上下文已达到阈值并自动压缩，继续执行本轮请求。\n\n推荐东直门顺路快餐。" }));
  db.close();

  const preflight = preflightT3Thread(dbPath, threadId);
  assert.equal(preflight.route, "full");
  assert.equal(preflight.rangeCompactions.length, 1);
  assert.equal(preflight.rangeCompactions[0].driver, "agy-proxy");

  const preflightAtCompaction = preflightT3Thread(dbPath, threadId, { sinceOrdinal: 2000002 });
  assert.equal(preflightAtCompaction.route, "full");
  assert.equal(preflightAtCompaction.rangeCompactions.length, 1);

  const report = analyzeT3Thread(dbPath, threadId);
  assert.equal(report.compactions.length, 1);
  assert.equal(report.compactions[0].driver, "agy-proxy");
  assert.equal(report.contextSegments.length, 2);
  assert.ok(report.contextSegments[1].boundaryReasons.includes("compaction"));
  assert.equal(report.toolCalls.length, 2);
  assert.equal(report.toolCalls[0].toolName, "file_search");
  assert.equal(report.toolCalls[0].commandPreview, "Searched 万岁山 小火车 入口");
  assert.ok(report.toolCalls[0].outputChars > 0);
  assert.equal(report.toolCalls[1].commandPreview, "sed -i skills/yjx-retro/SKILL.md");
  assert.equal(report.skills.fileWrites.length, 0);
  assert.equal(report.skills.fileReads.length, 0);
  assert.equal(report.runStats[0].toolCallCount, 2);
  assert.equal(report.runStats[1].lastAssistantPreview, "推荐东直门顺路快餐。");
  assert.match(formatMarkdown(report), /driver `agy-proxy`/);
});

test("preflightT3Thread ignores child provider_thread_id on subagent items when deciding fast vs full route", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "retro-subagent-pt-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dbPath = path.join(tmp, "statev2.sqlite");
  const threadId = "thread-subagent-pt-test";
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT,
      created_at TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      ordinal INTEGER,
      provider TEXT,
      provider_instance_id TEXT,
      provider_thread_id TEXT,
      status TEXT,
      requested_at TEXT,
      completed_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider_instance_id TEXT,
      driver TEXT,
      first_run_ordinal INTEGER,
      last_run_ordinal INTEGER,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      provider_thread_id TEXT,
      ordinal INTEGER,
      type TEXT,
      status TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
  `);
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)"
  ).run(threadId, "Subagent PT Test", "2026-12-01T00:00:00Z", "2026-12-01T00:05:00Z", JSON.stringify({ worktreePath: tmp }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run("pt-main-1", threadId, "codex", "codex", 1, 1, JSON.stringify({}));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("run-1", threadId, 1, "codex", "codex", "pt-main-1", "completed", "2026-12-01T00:00:00Z", "2026-12-01T00:05:00Z", JSON.stringify({ model: "gpt-6.2-sol" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-u1", threadId, "run-1", "pt-main-1", 1000001, "user_message", "completed", "2026-12-01T00:00:01Z",
    JSON.stringify({ startedAt: "2026-12-01T00:00:01Z", text: "并行查两段历史" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-s1", threadId, "run-1", "pt-child-1", 1000002, "subagent", "completed", "2026-12-01T00:00:05Z",
    JSON.stringify({ startedAt: "2026-12-01T00:00:05Z", childThreadId: "thread:subagent:child-1" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-s2", threadId, "run-1", "pt-child-2", 1000003, "subagent", "completed", "2026-12-01T00:00:06Z",
    JSON.stringify({ startedAt: "2026-12-01T00:00:06Z", childThreadId: "thread:subagent:child-2" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-a1", threadId, "run-1", "pt-main-1", 1000004, "assistant_message", "completed", "2026-12-01T00:01:00Z",
    JSON.stringify({ startedAt: "2026-12-01T00:01:00Z", text: "已完成汇总。" }));
  db.close();

  const preflight = preflightT3Thread(dbPath, threadId);
  assert.equal(preflight.route, "fast");
  assert.equal(preflight.rangeProviderThreadCount, 1);
  assert.equal(preflight.subagentEvidenceRequired, true);
  assert.equal(preflight.subagentCandidates.length, 2);

  // Reverse case: non-subagent items pointing to distinct main provider threads in the same run must still select full
  const db2 = new DatabaseSync(dbPath);
  db2.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-a2", threadId, "run-1", "pt-main-2", 1000005, "assistant_message", "completed", "2026-12-01T00:01:30Z",
    JSON.stringify({ startedAt: "2026-12-01T00:01:30Z", text: "切到新主线程继续输出。" }));
  db2.close();

  const preflightMultiMain = preflightT3Thread(dbPath, threadId);
  assert.equal(preflightMultiMain.route, "full");
  assert.equal(preflightMultiMain.rangeProviderThreadCount, 2);

  // Fallback case: provider change recorded only in run.provider must also trigger full route
  const db3 = new DatabaseSync(dbPath);
  db3.prepare(
    "DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ?"
  ).run("ti-a2");
  db3.prepare(
    "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("run-2", threadId, 2, "claude", null, null, "completed", "2026-12-01T00:02:00Z", "2026-12-01T00:03:00Z", JSON.stringify({}));
  db3.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-u2", threadId, "run-2", null, 2000001, "user_message", "completed", "2026-12-01T00:02:01Z",
    JSON.stringify({ startedAt: "2026-12-01T00:02:01Z", text: "切到 claude 继续" }));
  db3.close();

  const preflightProviderFallback = preflightT3Thread(dbPath, threadId);
  assert.equal(preflightProviderFallback.route, "full");
  assert.deepEqual(preflightProviderFallback.rangeProviders.sort(), ["claude", "codex"]);
});

test("extract-session-evidence detects agy-proxy compaction after leading warning lines without false positives on quoted prose", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "retro-agy-warn-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dbPath = path.join(tmp, "statev2.sqlite");
  const threadId = "thread-agy-warning-compaction-test";
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT,
      created_at TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      ordinal INTEGER,
      provider TEXT,
      provider_instance_id TEXT,
      provider_thread_id TEXT,
      status TEXT,
      requested_at TEXT,
      completed_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider_instance_id TEXT,
      driver TEXT,
      first_run_ordinal INTEGER,
      last_run_ordinal INTEGER,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT,
      run_id TEXT,
      provider_thread_id TEXT,
      ordinal INTEGER,
      type TEXT,
      status TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
  `);
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)"
  ).run(threadId, "Antigravity Warning Compaction Test", "2026-12-02T00:00:00Z", "2026-12-02T00:05:00Z", JSON.stringify({ worktreePath: tmp }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run("pt-agy-w1", threadId, "antigravity", "antigravity", 1, 3, JSON.stringify({}));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("run-1", threadId, 1, "antigravity", "antigravity", "pt-agy-w1", "completed", "2026-12-02T00:00:00Z", "2026-12-02T00:01:00Z", JSON.stringify({ model: "gemini-4-hydrogen-384k" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("run-2", threadId, 2, "antigravity", "antigravity", "pt-agy-w1", "completed", "2026-12-02T00:02:00Z", "2026-12-02T00:03:00Z", JSON.stringify({ model: "gemini-4-hydrogen-384k" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("run-3", threadId, 3, "antigravity", "antigravity", "pt-agy-w1", "completed", "2026-12-02T00:04:00Z", "2026-12-02T00:05:00Z", JSON.stringify({ model: "gemini-4-hydrogen-384k" }));

  // Run 1: prose quoting the banner must NOT be misclassified as compaction
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-w-1", threadId, "run-1", "pt-agy-w1", 1000001, "user_message", "completed", "2026-12-02T00:00:01Z",
    JSON.stringify({ startedAt: "2026-12-02T00:00:01Z", text: "说明一下压缩提示格式" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-w-2", threadId, "run-1", "pt-agy-w1", 1000002, "assistant_message", "completed", "2026-12-02T00:00:10Z",
    JSON.stringify({ startedAt: "2026-12-02T00:00:10Z", text: "复盘说明：\n[agy-proxy] 上下文已达到阈值并自动压缩，继续执行本轮请求。" }));

  // Run 2: real agy-proxy compaction preceded by upstream ⚠ warning line with no reply remainder
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-w-3", threadId, "run-2", "pt-agy-w1", 2000001, "user_message", "completed", "2026-12-02T00:02:01Z",
    JSON.stringify({ startedAt: "2026-12-02T00:02:01Z", text: "提交并推送" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-w-4", threadId, "run-2", "pt-agy-w1", 2000002, "assistant_message", "completed", "2026-12-02T00:02:10Z",
    JSON.stringify({ startedAt: "2026-12-02T00:02:10Z", text: "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n[agy-proxy] 上下文已达到阈值并自动压缩，继续执行本轮请求。\n\n" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-w-5", threadId, "run-2", "pt-agy-w1", 2000003, "assistant_message", "completed", "2026-12-02T00:02:20Z",
    JSON.stringify({ startedAt: "2026-12-02T00:02:20Z", text: "已提交并推送完成。" }));

  // Run 3: leading warning + compaction banner + inline remainder in same assistant_message (CRLF)
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-w-6", threadId, "run-3", "pt-agy-w1", 3000001, "user_message", "completed", "2026-12-02T00:04:01Z",
    JSON.stringify({ startedAt: "2026-12-02T00:04:01Z", text: "继续收尾" }));
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ti-w-7", threadId, "run-3", "pt-agy-w1", 3000002, "assistant_message", "completed", "2026-12-02T00:04:10Z",
    JSON.stringify({ startedAt: "2026-12-02T00:04:10Z", text: "⚠ RATE_LIMIT: retrying\r\n\r\n[agy-proxy] 上下文已达到阈值并自动压缩，继续执行本轮请求。\r\n\r\n收尾全部完成。" }));
  db.close();

  const preflightRun1Only = preflightT3Thread(dbPath, threadId, { untilOrdinal: 1000002 });
  assert.equal(preflightRun1Only.route, "fast");
  assert.equal(preflightRun1Only.rangeCompactions.length, 0);

  const preflight = preflightT3Thread(dbPath, threadId);
  assert.equal(preflight.route, "full");
  assert.equal(preflight.rangeCompactions.length, 2);
  assert.deepEqual(
    preflight.rangeCompactions.map((c) => c.ordinal),
    [2000002, 3000002]
  );

  const report = analyzeT3Thread(dbPath, threadId);
  assert.equal(report.compactions.length, 2);
  assert.equal(report.compactions[0].driver, "agy-proxy");
  assert.equal(report.compactions[1].driver, "agy-proxy");
  assert.equal(report.runStats[1].assistantMessageCount, 1);
  assert.equal(report.runStats[1].lastAssistantPreview, "已提交并推送完成。");
  assert.equal(report.runStats[2].assistantMessageCount, 1);
  assert.equal(report.runStats[2].lastAssistantPreview, "收尾全部完成。");
});

test("extract-session-evidence reports checked T3 db and active env thread IDs when --session-id misses", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "retro-miss-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dbPath = path.join(tmp, "statev2.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY);");
  db.close();

  const scriptPath = path.join(scriptsDir, "extract-session-evidence.mjs");
  let stderr = "";
  let status = 0;
  try {
    execFileSync(
      process.execPath,
      ["--no-warnings", scriptPath, "--t3-db", dbPath, "--codex-home", tmp, "--session-id", "typo-thread-id", "--preflight"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          T3CODE_THREAD_ID: "real-t3-thread-id",
          CODEX_THREAD_ID: "real-codex-thread-id",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
  } catch (err) {
    status = err.status;
    stderr = String(err.stderr || "");
  }
  assert.equal(status, 2);
  assert.match(stderr, /No T3 thread \(in .*statev2\.sqlite\) or rollout JSONL files found for session ID: typo-thread-id/);
  assert.match(stderr, /current env: T3CODE_THREAD_ID=real-t3-thread-id, CODEX_THREAD_ID=real-codex-thread-id; omit --session-id/);
});
