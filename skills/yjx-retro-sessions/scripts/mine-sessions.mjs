#!/usr/bin/env node
/**
 * Zero-token multi-session pre-scanner for `yjx-retro-sessions`.
 * Reads T3 Code SQLite + Codex CLI JSONL + Claude Code CLI JSONL, deduplicates
 * CLI sessions already imported/hosted inside T3 via nativeThreadRef IDs, filters
 * noise/subagents/self-retro runs, and ranks high-friction sessions plus
 * deterministic failure, phrase, and skill-usage clusters.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { commandStats, collectDiagnostics, diagnosticLines } from "./diagnostics.mjs";

const RETRO_SELF_NAMES = new Set(["yjx-retro", "yjx-retro-skill", "yjx-retro-sessions"]);
const SECRET_RE = /\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/gi;

const CORRECTION_PATTERNS = [
  /不对|错了|不是这样|不要|别这样|停止|重来|重新|为什么这么|误解|漏了|没按/,
  /\b(wrong|no,|stop doing|don't|do not|revert|undo|retry|instead of|missed|ignored)\b/i,
];

function redact(text) {
  return String(text ?? "").replace(SECRET_RE, "[REDACTED]");
}

function oneLine(text, max = 180) {
  return redact(String(text ?? "").replace(/\s+/g, " ").trim()).slice(0, max);
}

function safeJson(raw, fallback = null) {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizePathKey(p) {
  if (!p) return "";
  const resolved = path.resolve(String(p));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function pathMatchesCwd(candidatePath, filterCwdKey) {
  if (!filterCwdKey) return true;
  if (!candidatePath) return false;
  const candKey = normalizePathKey(candidatePath);
  return (
    candKey === filterCwdKey ||
    candKey.startsWith(`${filterCwdKey}${path.sep}`) ||
    filterCwdKey.startsWith(`${candKey}${path.sep}`)
  );
}

function stripSystemWrappers(text) {
  return String(text ?? "")
    .replace(/<(?:t3_code_instructions|runtime_info|environment_context|instructions|permissions instructions|user_action|collaboration_mode|turn_started|SYSTEM_MESSAGE|CONTEXT_SUMMARY)>[\s\S]*?<\/(?:t3_code_instructions|runtime_info|environment_context|instructions|permissions instructions|user_action|collaboration_mode|turn_started|SYSTEM_MESSAGE|CONTEXT_SUMMARY)>/gi, "")
    .replace(/<\/?(?:user_request|ADDITIONAL_METADATA)>/gi, "")
    .trim();
}

function extractSkillTagsAndTokens(text) {
  const skills = new Set();
  const tagRe = /<skill>\s*<name>([^<\s]+)<\/name>/gi;
  let m;
  while ((m = tagRe.exec(text)) !== null) skills.add(m[1].trim());
  const tokRe = /(?:^|[^\w$])\$([a-z][a-z0-9]*(?:[-_][a-z0-9]+)*)(?![\w-])/g;
  while ((m = tokRe.exec(text)) !== null) {
    if (!/^(?:env|home|path|pwd|tmp|temp)$/i.test(m[1])) skills.add(m[1]);
  }
  return [...skills];
}

function normalizePhrase(text) {
  const clean = oneLine(stripSystemWrappers(text), 200)
    .replace(/^(\$[a-z0-9_-]+\s*)+/i, "")
    .trim();
  if (clean.length < 12) return null;
  if (/^(ok|yes|no|1|2|3|继续|好的|谢谢|收到)$/i.test(clean)) return null;
  return clean.toLowerCase().replace(/[0-9a-f]{7,}/g, "<id>").replace(/\s+/g, " ");
}

function unwrapCommand(cmd) {
  // Same launchers as extract-session-evidence. Only skip simple setup lines;
  // arbitrary pipelines and shell expressions are not parsed or executed.
  let stripped = cmd.trim();
  for (let i = 0; i < 2; i++) {
    const inner = stripped.replace(
      /^\s*(?:"(?:[^"]*[\\/])?(?:pwsh|powershell|bash|sh|zsh|cmd)(?:\.exe)?"|(?:[^"\s]*[\\/])?(?:pwsh|powershell|bash|sh|zsh|cmd)(?:\.exe)?)\s+(?:-NoProfile\s+)?(?:-Command|-lc|-c|\/c)\s+/i,
      ""
    );
    if (inner === stripped) break;
    stripped = inner.replace(/^['"]|['"]$/g, "").trim();
  }
  return stripped;
}

function commandLabel(input, toolName) {
  const cmd = typeof input === "string" ? input : input?.CommandLine ?? input?.command ?? input?.cmd;
  if (typeof cmd !== "string" || !cmd.trim()) return oneLine(toolName || "unknown", 80);
  const stripped = unwrapCommand(cmd).replace(/^(?:(?:source|\.|cd|set)\s+[^;&|\r\n]+(?:&&|;|\r?\n)\s*)+/, "");
  if (stripped.startsWith("@'")) return "pwsh-heredoc";
  // Keep npm script identities, but never include arbitrary arguments, source paths or payloads.
  const npm = stripped.match(/^npm\s+(run\s+[\w:.-]+|test|ci|install)(?=\s|$)/);
  if (npm) return oneLine("npm " + npm[1], 80);
  const exe = stripped.match(/^(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/);
  const name = (exe?.[1] || exe?.[2] || exe?.[3] || "").split(/[\\/]/).pop().replace(/\.exe$/i, "");
  return oneLine(/^[\w.-]+$/.test(name) ? name : toolName || "unknown", 80);
}

function failureType(output) {
  // Never surface arbitrary error lines, module names or exception messages.
  if (Array.isArray(output)) output = output.map(b => typeof b === "string" ? b : b?.text).join("\n");
  if (typeof output !== "string") return "unknown";
  const tail = output.slice(-8192);
  const exception = /^(?:[\w$.]+\.)?(SyntaxError|IndentationError|NameError|ReferenceError|TypeError|ValueError|KeyError|IndexError|AttributeError|RuntimeError|JSONDecodeError|FileNotFoundError|PermissionError|ModuleNotFoundError|ImportError|AssertionError|TimeoutError|ReadTimeout|ConnectTimeout|ConnectionError|HTTPError|CalledProcessError)\s*:/gm;
  let kind;
  for (const m of tail.matchAll(exception)) kind = m[1];
  if (kind) return kind;
  if (/\b(?:ENOENT|No such file or directory)\b/i.test(tail)) return "FileNotFoundError";
  if (/\b(?:EACCES|Permission denied)\b/i.test(tail)) return "PermissionError";
  if (/\bcommand not found\b/i.test(tail)) return "CommandNotFound";
  return "unknown";
}

function failure(command, output) {
  return { command: command || "unknown", errorType: failureType(output) };
}

function isCorrectionPrompt(text) {
  const clean = stripSystemWrappers(text);
  if (!clean) return false;
  return CORRECTION_PATTERNS.some((re) => re.test(clean));
}

function isPureRetroSession(userPrompts, skillsUsed) {
  if (skillsUsed.some((s) => RETRO_SELF_NAMES.has(s)) && userPrompts.length <= 3) {
    return true;
  }
  if (userPrompts.length > 0 && userPrompts.every((p) => /^\s*\$(?:yjx-retro|yjx-retro-skill|yjx-retro-sessions)\b/i.test(p))) {
    return true;
  }
  return false;
}

function walkJsonlFiles(rootDir) {
  const results = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;
  const stack = [rootDir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "subagents") continue;
        stack.push(full);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        results.push(full);
      }
    }
  }
  return results;
}

// Keep the synchronous API and close the file even on an early T3 deduplication return.
function* readJsonl(filePath) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new StringDecoder("utf8");
  const fd = fs.openSync(filePath, "r");
  let pending = "";
  try {
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!n) break;
      const lines = decoder.write(buffer.subarray(0, n)).split("\n");
      lines[0] = pending + lines[0];
      pending = lines.pop();
      for (const line of lines) {
        const record = safeJson(line);
        if (record) yield record;
      }
    }
    const last = safeJson(pending + decoder.end());
    if (last) yield last;
  } finally {
    fs.closeSync(fd);
  }
}

// Remember only whether there was a prior prompt, never its out-of-window text.
function promptHistory() {
  let hasPriorPrompt = false;
  const userPrompts = [];
  let corrections = 0;
  return {
    userPrompts,
    get corrections() { return corrections; },
    add(text, active) {
      if (!active && hasPriorPrompt) return;
      const clean = oneLine(stripSystemWrappers(text), 200);
      if (!clean) return;
      if (active) {
        userPrompts.push(clean);
        if (hasPriorPrompt && isCorrectionPrompt(clean)) corrections++;
      }
      hasPriorPrompt = true;
    },
  };
}

function extractNativeIdFromProviderThread(providerThreadId, payload) {
  const ids = [];
  if (payload?.nativeThreadRef?.nativeId) {
    ids.push(String(payload.nativeThreadRef.nativeId));
  }
  if (typeof providerThreadId === "string" && !providerThreadId.includes("pending%")) {
    const marker = ":native-thread:";
    const idx = providerThreadId.indexOf(marker);
    if (idx >= 0) ids.push(providerThreadId.slice(idx + marker.length));
  }
  if (typeof payload?.appThreadId === "string" && payload.appThreadId.startsWith("import:")) {
    const parts = payload.appThreadId.split(":");
    if (parts.length >= 3) ids.push(parts.slice(2).join(":"));
  }
  return ids.filter(Boolean);
}

// Keep only locators, never command bodies. Matches suggest where to look, not use or success.
function sampleHints({ signals = [], scenes = [] } = {}) {
  const hints = {};
  const matches = (value, words) => {
    if (!words.length) return false;
    const text = String(value || "").toLowerCase();
    return words.some(word => text.includes(word.toLowerCase()));
  };
  return {
    hints,
    scene(text, id) {
      if (scenes.length && !hints.scene) {
        const task = stripSystemWrappers(text).replace(/<skill>[\s\S]*?<\/skill>/gi, "");
        if (matches(task, scenes)) hints.scene = id;
      }
    },
    call(text, id) {
      if (!hints.call && id && matches(text, signals)) hints.call = id;
    },
    result(id, at) {
      if (id && id === hints.call) hints.result = at;
    },
  };
}

/**
 * Scan T3 SQLite and also collect native provider session IDs so Codex/Claude CLI
 * duplicates of T3 sessions are skipped deterministically.
 */
export function scanT3Database(dbPath, { sinceMs, untilMs, filterCwdKey, focus }) {
  const t3NativeIds = new Set();
  const sessions = [];
  let droppedNoise = 0;

  if (!dbPath || !fs.existsSync(dbPath)) {
    return { t3NativeIds, sessions, droppedNoise, available: false };
  }

  const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
  try {
    const ptRows = db
      .prepare("SELECT provider_thread_id, payload_json FROM orchestration_v2_projection_provider_threads")
      .all();
    const nativeByProvider = new Map();
    for (const r of ptRows) {
      const p = safeJson(r.payload_json, {});
      if (focus?.diagnose) nativeByProvider.set(r.provider_thread_id, p.nativeThreadRef?.nativeId);
      for (const nid of extractNativeIdFromProviderThread(r.provider_thread_id, p)) {
        t3NativeIds.add(nid);
      }
    }

    const subRows = db
      .prepare("SELECT DISTINCT child_thread_id FROM orchestration_v2_projection_subagents WHERE child_thread_id IS NOT NULL")
      .all();
    const subagentThreadIds = new Set(subRows.map((r) => r.child_thread_id));

    const projRows = db
      .prepare("SELECT project_id, workspace_root FROM projection_projects")
      .all();
    const projectRootById = new Map(projRows.map((r) => [r.project_id, r.workspace_root]));

    const threads = db
      .prepare(
        `SELECT thread_id, project_id, title, default_provider, created_at, updated_at, deleted_at, payload_json
         FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL`
      )
      .all();

    const itemsStmt = db.prepare(
      `SELECT turn_item_id, run_id, type, status, updated_at, payload_json
       FROM orchestration_v2_projection_turn_items
       WHERE thread_id = ?
       ORDER BY ordinal`
    );

    for (const th of threads) {
      if (subagentThreadIds.has(th.thread_id)) {
        droppedNoise++;
        continue;
      }
      const updatedMs = Date.parse(th.updated_at || th.created_at || "");
      if (Number.isFinite(sinceMs) && Number.isFinite(updatedMs) && updatedMs < sinceMs) continue;
      if (Date.parse(th.created_at) > untilMs) continue;

      const tPayload = safeJson(th.payload_json, {});
      const cwd = tPayload.worktreePath || projectRootById.get(th.project_id) || null;
      if (!pathMatchesCwd(cwd, filterCwdKey)) continue;

      const items = itemsStmt.all(th.thread_id);
      const origin = t3Origin(tPayload, th.thread_id) ?? "user";
      const stats = focus?.diagnose?.(th.thread_id) ? commandStats(unwrapCommand) : null;
      const summary = summarizeT3Thread(th, cwd, items, sinceMs, untilMs, focus, origin, stats, nativeByProvider);
      if (!summary) {
        droppedNoise++;
        continue;
      }
      if (stats) summary.diagnostic = stats.data;
      sessions.push(summary);
    }
  } finally {
    db.close();
  }
  return { t3NativeIds, sessions, droppedNoise, available: true };
}

function t3Origin(payload, id = "") {
  if (payload.createdBy === "system" || id.startsWith("workflow:")) return "workflow";
  if (payload.createdBy === "agent" || payload.creationSource === "mcp" || payload.senderThreadId) return "agent";
  if (payload.createdBy === "user") return "user";
  if (id.startsWith("mcp:launch:")) return "agent";
  if (payload.creationSource === "web" || payload.creationSource === "mobile") return "user";
  return null;
}

function summarizeT3Thread(th, cwd, items, sinceMs, untilMs, focus, origin, stats, nativeByProvider) {
  // Preserve the original all-prompt score for comparison across scans.
  const history = promptHistory();
  const human = promptHistory();
  const { userPrompts } = history;
  const sample = sampleHints(focus);
  const skillsSet = new Set();
  const failedCmds = [];
  const scheduledRunIds = new Set();
  let interrupts = 0;
  let errors = 0;
  let lastTsMs = -Infinity;
  let failedTools = 0;
  let totalTools = 0;

  // A scheduled run can start before the window and finish inside it.
  for (const item of items) {
    if (item.type !== "user_message") continue;
    const p = safeJson(item.payload_json, {});
    const isSched = Boolean(p.scheduledTaskId || String(item.turn_item_id || "").includes("scheduled"));
    if (isSched && item.run_id) scheduledRunIds.add(item.run_id);
  }

  for (const item of items) {
    if (item.type === "compaction") stats?.reset();
    if (item.run_id && scheduledRunIds.has(item.run_id)) continue;
    const ms = Date.parse(item.updated_at);
    if (!Number.isFinite(ms) || ms > untilMs) continue;
    const active = ms >= sinceMs;
    if (active) lastTsMs = Math.max(lastTsMs, ms);
    if (!active && item.type !== "user_message") continue;
    const p = safeJson(item.payload_json, {});
    if (item.type === "user_message") {
      if (p.scheduledTaskId || String(item.turn_item_id || "").includes("scheduled")) {
        continue;
      }
      const text = typeof p.text === "string" ? p.text : "";
      if (active) for (const s of extractSkillTagsAndTokens(text)) skillsSet.add(s);
      const author = t3Origin(p) ?? origin;
      // The first human reply can correct an earlier relay, even across the window boundary.
      human.add(text, active && author === "user");
      if (active && author === origin) sample.scene(text, item.turn_item_id);
      history.add(text, active);
    } else if (item.type === "command_execution" || item.type === "dynamic_tool") {
      if (String(item.turn_item_id || "").includes("workspace-preparation")) continue;
      totalTools++;
      if (focus?.signals?.length) {
        const input = typeof p.input === "string" ? p.input : JSON.stringify(p.input ?? {});
        sample.call([p.toolName, p.command, input].join(" "), item.turn_item_id);
      }
      if (["completed", "failed", "error", "succeeded"].includes(item.status) || p.exitCode != null || p.exit_code != null) {
        sample.result(item.turn_item_id, item.updated_at);
      }
      const exitCode = p.exitCode ?? p.exit_code;
      const isErr =
        item.status === "failed" ||
        item.status === "error" ||
        (typeof exitCode === "number" && exitCode !== 0);
      if (stats) {
        stats.host(item, p, nativeByProvider.get(p.providerThreadId));
        if (item.type === "command_execution") {
          const done = ["completed", "succeeded"].includes(item.status) || exitCode === 0;
          stats.command(p.command || p.input, p.output, p.stderr, exitCode, isErr, done, item.run_id, item.updated_at);
        }
      }
      if (isErr) {
        failedTools++;
        const input = p.command || (item.type === "dynamic_tool" && typeof p.input === "string" ? null : p.input);
        failedCmds.push(failure(commandLabel(input, p.toolName), p.output ?? p.stderr));
      }
    } else if (item.type === "run_interrupt_request") {
      interrupts++;
    } else if (item.type === "error" && p.title !== "Provider recovered") {
      errors++;
    }
  }

  if (userPrompts.length === 0) return null;
  const { corrections } = history;
  const skillsUsed = [...skillsSet];
  if (isPureRetroSession(userPrompts, skillsUsed)) return null;

  const toolScore = (interrupts + errors) * 3 + failedTools * 2;
  return {
    source: "t3",
    origin,
    sessionId: th.thread_id,
    title: oneLine(th.title || userPrompts[0] || th.thread_id, 90),
    cwd,
    provider: th.default_provider || "t3",
    updatedAt: new Date(lastTsMs).toISOString(),
    hints: sample.hints,
    humanTurns: human.userPrompts.length,
    promptCount: userPrompts.length,
    totalTools,
    failedTools,
    corrections: human.corrections,
    promptCorrections: corrections,
    interrupts,
    errors,
    frictionScore: toolScore + corrections * 3,
    reviewScore: toolScore + human.corrections * 3,
    skillsUsed,
    failedCmds,
    userPrompts: human.userPrompts,
  };
}

function parseCodexSessionFile(filePath, { sinceMs, untilMs, filterCwdKey, t3NativeIds, focus }) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { status: "skip" };
  }
  if (Number.isFinite(sinceMs) && stat.mtimeMs < sinceMs) return { status: "skip" };

  let meta = null;
  const history = promptHistory();
  const { userPrompts } = history;
  const sample = sampleHints(focus);
  const skillsSet = new Set();
  const failedCmds = [];
  const toolCmdById = new Map();
  let totalTools = 0;
  let failedTools = 0;
  let lastTsMs = -Infinity;

  for (const obj of readJsonl(filePath)) {
    if (obj.type === "session_meta" && obj.payload) {
      meta = obj.payload;
      if (meta.id && t3NativeIds.has(String(meta.id))) {
        return { status: "deduped_t3" };
      }
      if (meta.source?.subagent || meta.parent_thread_id) {
        return { status: "noise" };
      }
      if (!pathMatchesCwd(meta.cwd, filterCwdKey)) {
        return { status: "skip" };
      }
      continue;
    }
    const ms = Date.parse(obj.timestamp);
    if (!Number.isFinite(ms) || ms > untilMs) continue;
    const active = ms >= sinceMs;
    if (active) lastTsMs = Math.max(lastTsMs, ms);
    if (obj.type === "response_item" && obj.payload?.type === "message" && obj.payload.role === "user") {
      const content = obj.payload.content;
      const text = Array.isArray(content)
        ? content.map((c) => c?.text || "").join("\n")
        : String(content || "");
      if (active) for (const s of extractSkillTagsAndTokens(text)) skillsSet.add(s);
      if (text.includes("<skill>") && !stripSystemWrappers(text).replace(/<skill>[\s\S]*?<\/skill>/gi, "").trim()) {
        continue;
      }
      if (active) sample.scene(text, obj.timestamp);
      history.add(text, active);
    } else if (active && obj.type === "response_item" && obj.payload?.type === "custom_tool_call") {
      sample.call(obj.payload.name + " " + obj.payload.input, obj.payload.call_id);
    } else if (active && obj.type === "response_item" && obj.payload?.type === "custom_tool_call_output") {
      sample.result(obj.payload.call_id, obj.timestamp);
    } else if (obj.type === "response_item" && obj.payload?.type === "function_call") {
      const { name, arguments: args, call_id: id } = obj.payload;
      if (id) toolCmdById.set(id, commandLabel(typeof args === "string" ? safeJson(args, {}) : args, name));
      if (active) {
        totalTools++;
        sample.call(name + " " + args, id);
      }
    } else if (obj.type === "response_item" && obj.payload?.type === "function_call_output") {
      const command = toolCmdById.get(obj.payload.call_id);
      toolCmdById.delete(obj.payload.call_id);
      if (!active) continue;
      sample.result(obj.payload.call_id, obj.timestamp);
      const out = String(obj.payload.output || "");
      // Parse the host status at the start only. Command output can itself contain logs.
      const exit = out.match(/^(?:Chunk ID:[^\r\n]*\r?\n)?(?:Wall time:[^\r\n]*\r?\n)?(?:Exit code:|Process exited with code)[ \t]*(-?\d+)[ \t]*(?:\r?\n|$)/i);
      if (exit && Number(exit[1]) !== 0) {
        failedTools++;
        failedCmds.push(failure(command, out));
      }
    }
  }

  if (!Number.isFinite(lastTsMs)) return { status: "skip" };
  if (!meta?.id || userPrompts.length === 0) return { status: "noise" };
  if (t3NativeIds.has(String(meta.id))) return { status: "deduped_t3" };

  const { corrections } = history;
  const skillsUsed = [...skillsSet];
  if (isPureRetroSession(userPrompts, skillsUsed)) return { status: "noise" };

  return {
    status: "kept",
    session: {
      source: "codex",
      sessionId: meta.id,
      filePath,
      title: oneLine(userPrompts[0], 90),
      cwd: meta.cwd || null,
      provider: "codex-cli",
      updatedAt: new Date(lastTsMs).toISOString(),
      hints: sample.hints,
      humanTurns: userPrompts.length,
      totalTools,
      failedTools,
      corrections,
      interrupts: 0,
      frictionScore: failedTools * 2 + corrections * 3,
      skillsUsed,
      failedCmds,
      userPrompts,
    },
  };
}

function parseClaudeSessionFile(filePath, { sinceMs, untilMs, filterCwdKey, t3NativeIds, focus }) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { status: "skip" };
  }
  if (Number.isFinite(sinceMs) && stat.mtimeMs < sinceMs) return { status: "skip" };

  let sessionId = path.basename(filePath, ".jsonl");
  let cwd = null;
  let hasMainRecord = false;
  let lastTsMs = -Infinity;
  const history = promptHistory();
  const { userPrompts } = history;
  const sample = sampleHints(focus);
  const skillsSet = new Set();
  const failedCmds = [];
  const toolCmdById = new Map();
  let totalTools = 0;
  let failedTools = 0;

  for (const obj of readJsonl(filePath)) {
    if (obj.sessionId) sessionId = String(obj.sessionId);
    if (t3NativeIds.has(sessionId)) return { status: "deduped_t3" };
    if (obj.cwd && !cwd) cwd = obj.cwd;
    if (obj.isSidechain === false) hasMainRecord = true;

    // Keep command identity across the lower bound. Attribute failure to the result time.
    const ms = Date.parse(obj.timestamp);
    if (!Number.isFinite(ms) || ms > untilMs) continue;
    const active = ms >= sinceMs;
    if (active) lastTsMs = Math.max(lastTsMs, ms);
    if (obj.type === "user" && !obj.isSidechain && obj.message) {
      const content = obj.message.content;
      if (typeof content === "string" && !obj.isCompactSummary) {
        if (active) for (const s of extractSkillTagsAndTokens(content)) skillsSet.add(s);
        if (active) sample.scene(content, obj.timestamp);
        history.add(content, active);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === "tool_result") {
            if (active) sample.result(block.tool_use_id, obj.timestamp);
            if (active && block.is_error) {
              failedTools++;
              failedCmds.push(failure(toolCmdById.get(block.tool_use_id), block.content));
            }
            toolCmdById.delete(block.tool_use_id);
          } else if (!obj.isCompactSummary && block?.type === "text" && block.text) {
            if (active) sample.scene(block.text, obj.timestamp);
            history.add(block.text, active);
          }
        }
      }
    } else if (obj.type === "assistant" && !obj.isSidechain && Array.isArray(obj.message?.content)) {
      for (const block of obj.message.content) {
        if (block?.type === "tool_use") {
          if (active) {
            totalTools++;
            sample.call([block.name, block.input?.command, block.input?.skill, block.input?.file_path].join(" "), block.id);
          }
          if (active && block.name === "Skill" && block.input?.skill) {
            skillsSet.add(String(block.input.skill));
          }
          if (block.id) toolCmdById.set(block.id, commandLabel(block.input, block.name));
        }
      }
    }
  }

  if (!hasMainRecord && userPrompts.length === 0) return { status: "noise" };
  if (!pathMatchesCwd(cwd, filterCwdKey)) return { status: "skip" };
  if (!Number.isFinite(lastTsMs)) return { status: "skip" };
  if (t3NativeIds.has(sessionId)) return { status: "deduped_t3" };
  if (userPrompts.length === 0) return { status: "noise" };

  const { corrections } = history;
  const skillsUsed = [...skillsSet];
  if (isPureRetroSession(userPrompts, skillsUsed)) return { status: "noise" };

  return {
    status: "kept",
    session: {
      source: "claude",
      sessionId,
      filePath,
      title: oneLine(userPrompts[0], 90),
      cwd,
      provider: "claude-cli",
      updatedAt: new Date(lastTsMs).toISOString(),
      hints: sample.hints,
      humanTurns: userPrompts.length,
      totalTools,
      failedTools,
      corrections,
      interrupts: 0,
      frictionScore: failedTools * 2 + corrections * 3,
      skillsUsed,
      failedCmds,
      userPrompts,
    },
  };
}

export function selectReviewSamples(sessions, top) {
  // Assign each session to one pool before applying the shared depth budget.
  const pools = new Map();
  for (const s of sessions) {
    const { scene, call } = s.hints;
    const group = scene && !call ? "scene-only" : call ? "call" : s.frictionScore === 0 ? "quiet" : "friction";
    if (!pools.has(group)) pools.set(group, []);
    pools.get(group).push(s);
  }
  for (const [name, pool] of pools) {
    pool.sort((a, b) => name === "friction"
      ? b.frictionScore - a.frictionScore || b.humanTurns - a.humanTurns
      : Number(Boolean(b.hints.scene)) - Number(Boolean(a.hints.scene)) ||
        Number(Boolean(b.hints.result)) - Number(Boolean(a.hints.result)) || b.updatedAt.localeCompare(a.updatedAt));
  }
  const selected = new Map();
  for (let i = 0; selected.size < top && i < sessions.length; i++) {
    let found = false;
    for (const group of ["friction", "scene-only", "call", "quiet"]) {
      const s = pools.get(group)?.[i];
      if (!s) continue;
      found = true;
      const key = JSON.stringify([s.source, s.sessionId]);
      if (!selected.has(key)) selected.set(key, {
        source: s.source, sessionId: s.sessionId, group, hints: s.hints, updatedAt: s.updatedAt,
      });
      if (selected.size >= top) break;
    }
    if (!found) break;
  }
  return [...selected.values()];
}

export function mineSessions({
  days = 14,
  since = null,
  until = null,
  cwd = null,
  sources = ["t3", "codex", "claude"],
  top = 10,
  signals = [], scenes = [],
  diagnostics = false, diagnosticSessions = [],
  t3DbPath = path.join(os.homedir(), ".t3", "userdata", "statev2.sqlite"),
  codexDir = path.join(os.homedir(), ".codex", "sessions"),
  archiveDir = codexDir === path.join(os.homedir(), ".codex", "sessions")
    ? path.join(os.homedir(), ".codex", "archived_sessions") : null,
  claudeDir = path.join(os.homedir(), ".claude", "projects"),
  nowMs = Date.now(),
} = {}) {
  const untilMs = until ? Date.parse(until) : nowMs;
  const sinceMs = since ? Date.parse(since) : untilMs - days * 86_400_000;
  const windowDays = Math.max(0, Math.round(((untilMs - sinceMs) / 86_400_000) * 10) / 10);
  const filterCwdKey = cwd ? normalizePathKey(cwd) : "";
  const sourceSet = new Set(sources.map((s) => s.trim().toLowerCase()).filter(Boolean));

  // Always collect T3 native IDs when t3DbPath exists so CLI sources can dedupe against T3.
  if (!Number.isSafeInteger(top) || top < 1) throw Error("Invalid --top");
  const requested = new Set(diagnosticSessions);
  const diagnose = diagnostics || requested.size ? id => !requested.size || requested.has(id) : null;
  const focus = { signals, scenes, diagnose: sourceSet.has("t3") ? diagnose : null };
  const t3Res = scanT3Database(t3DbPath, { sinceMs, untilMs, filterCwdKey, focus });
  const t3NativeIds = t3Res.t3NativeIds;

  const stats = {
    t3Kept: 0,
    codexKept: 0,
    claudeKept: 0,
    dedupedByT3: 0,
    droppedNoise: t3Res.droppedNoise,
  };
  let allSessions = [];

  if (sourceSet.has("t3")) {
    allSessions.push(...t3Res.sessions);
    stats.t3Kept = t3Res.sessions.length;
  }
  if (sourceSet.has("codex")) {
    for (const file of walkJsonlFiles(codexDir)) {
      const r = parseCodexSessionFile(file, { sinceMs, untilMs, filterCwdKey, t3NativeIds, focus });
      if (r.status === "deduped_t3") stats.dedupedByT3++;
      else if (r.status === "noise") stats.droppedNoise++;
      else if (r.status === "kept") {
        allSessions.push(r.session);
        stats.codexKept++;
      }
    }
  }
  if (sourceSet.has("claude")) {
    for (const file of walkJsonlFiles(claudeDir)) {
      const r = parseClaudeSessionFile(file, { sinceMs, untilMs, filterCwdKey, t3NativeIds, focus });
      if (r.status === "deduped_t3") stats.dedupedByT3++;
      else if (r.status === "noise") stats.droppedNoise++;
      else if (r.status === "kept") {
        allSessions.push(r.session);
        stats.claudeKept++;
      }
    }
  }

  const skillCounts = new Map();
  const cmdFailClusters = new Map();
  const phraseMap = new Map();

  for (const s of allSessions) {
    for (const sk of s.skillsUsed) {
      skillCounts.set(sk, (skillCounts.get(sk) || 0) + 1);
    }
    for (const { command, errorType } of s.failedCmds) {
      const key = JSON.stringify([command, errorType]);
      const cur = cmdFailClusters.get(key) || { command, errorType, count: 0, sessions: new Set() };
      cur.count++;
      cur.sessions.add(s.sessionId);
      cmdFailClusters.set(key, cur);
    }
    const seenInSession = new Set();
    for (const p of s.userPrompts) {
      const norm = normalizePhrase(p);
      if (!norm || seenInSession.has(norm)) continue;
      seenInSession.add(norm);
      const cur = phraseMap.get(norm) || { sample: p, sessions: new Set() };
      cur.sessions.add(s.sessionId);
      phraseMap.set(norm, cur);
    }
  }

  const repeatedPhrases = [...phraseMap.values()]
    .filter((v) => v.sessions.size >= 2)
    .sort((a, b) => b.sessions.size - a.sessions.size)
    .slice(0, 15)
    .map((v) => ({ sample: v.sample, sessionCount: v.sessions.size, sessions: [...v.sessions].slice(0, 8) }));

  const repeatedFailures = [...cmdFailClusters.values()]
    .filter((v) => v.count >= 2)
    .sort((a, b) => b.count - a.count)
    .slice(0, 15)
    .map((v) => ({ command: v.command, errorType: v.errorType, count: v.count, sessionCount: v.sessions.size, sessions: [...v.sessions].slice(0, 8) }));

  const byOrigin = { user: [], agent: [], workflow: [] };
  for (const s of allSessions) byOrigin[s.origin ?? "user"].push(s);
  const origins = Object.fromEntries(Object.entries(byOrigin).map(([name, rows]) => [name, {
    sessions: rows.length,
    humanTurns: rows.reduce((n, s) => n + s.humanTurns, 0),
    corrections: rows.reduce((n, s) => n + s.corrections, 0),
    failedTools: rows.reduce((n, s) => n + s.failedTools, 0),
  }]));
  const userSessions = byOrigin.user.filter(s => s.humanTurns > 0);
  const reviewSamples = selectReviewSamples(userSessions.map(s => ({
    ...s, frictionScore: s.reviewScore ?? s.frictionScore,
  })), top);
  const agentSamples = selectReviewSamples(byOrigin.agent, top);
  const workflowSamples = selectReviewSamples(byOrigin.workflow, top);
  const topFrictionSessions = [...allSessions]
    .filter((s) => s.frictionScore > 0 || (s.promptCount ?? s.humanTurns) >= 4)
    .sort((a, b) => b.frictionScore - a.frictionScore ||
      (b.promptCount ?? b.humanTurns) - (a.promptCount ?? a.humanTurns))
    .slice(0, top)
    .map((s) => ({
      source: s.source,
      origin: s.origin ?? "user",
      promptCount: s.promptCount ?? s.humanTurns,
      promptCorrections: s.promptCorrections ?? s.corrections,
      sessionId: s.sessionId,
      filePath: s.filePath || null,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      frictionScore: s.frictionScore,
      humanTurns: s.humanTurns,
      failedTools: s.failedTools,
      corrections: s.corrections,
      interrupts: s.interrupts,
      errors: s.errors ?? 0,
      skillsUsed: s.skillsUsed,
    }));

  const windowSufficientForDisuse = userSessions.length >= 20 && windowDays >= 7 && !filterCwdKey;
  const disuseReason = windowSufficientForDisuse
    ? null
    : `Window too narrow to propose skill retirement (user sessions=${userSessions.length}, days=${windowDays}${filterCwdKey ? ", scoped to cwd" : ""})`;

  return {
    window: {
      since: new Date(sinceMs).toISOString(),
      until: new Date(untilMs).toISOString(),
      days: windowDays,
      cwd: cwd || null,
      sources: [...sourceSet],
    },
    counts: {
      totalKept: allSessions.length,
      origins,
      ...stats,
    },
    disuseEvidence: {
      sufficient: windowSufficientForDisuse,
      reason: disuseReason,
    },
    skillUsage: [...skillCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name, sessions]) => ({ name, sessions })),
    repeatedFailures,
    repeatedPhrases,
    reviewSamples,
    agentSamples,
    workflowSamples,
    topFrictionSessions,
    ...(diagnose && { diagnostics: collectDiagnostics(allSessions.filter(s => diagnose(s.sessionId)), {
      sinceMs, untilMs, codexDir, archiveDir, readJsonl, walkJsonlFiles, unwrapCommand, requested, top,
    }) }),
  };
}

function formatMarkdown(res) {
  const lines = [
    "# Multi-Session Pre-Scan Summary",
    "",
    `- Window: \`${res.window.since}\` .. \`${res.window.until}\` (${res.window.days}d, sources: ${res.window.sources.join(", ")})`,
    `- Scope CWD: ${res.window.cwd ? `\`${res.window.cwd}\`` : "all projects"}`,
    `- Kept sessions: **${res.counts.totalKept}** (T3: ${res.counts.t3Kept}, Codex: ${res.counts.codexKept}, Claude: ${res.counts.claudeKept}) | Deduped by T3: ${res.counts.dedupedByT3} | Filtered noise: ${res.counts.droppedNoise}`,
    `- Disuse retirement allowed: \`${res.disuseEvidence.sufficient}\`${res.disuseEvidence.reason ? ` (${res.disuseEvidence.reason})` : ""}`,
    ...Object.entries(res.counts.origins).map(([name, o]) =>
      `- ${name}: ${o.sessions} sessions, ${o.humanTurns} human turns, ${o.corrections} human correction signals, ${o.failedTools} failed tools`),
    "",
    `## Top High-Friction Sessions (${res.topFrictionSessions.length})`,
  ];
  for (const s of res.topFrictionSessions) {
    lines.push(
      `- [${s.source}/${s.origin}] \`${s.sessionId}\` (score=${s.frictionScore}, prompts=${s.promptCount}, fails=${s.failedTools}, all corr=${s.promptCorrections}, human corr=${s.corrections}, int=${s.interrupts}, errors=${s.errors}) — ${s.title}${s.cwd ? ` (\`${s.cwd}\`)` : ""}`
    );
  }
  lines.push("", "## Review candidates (shared budget, verify against source)");
  for (const [origin, rows] of [["user", res.reviewSamples], ["agent", res.agentSamples], ["workflow", res.workflowSamples]]) {
    for (const s of rows) {
      lines.push("- [" + s.source + "/" + origin + "] " + s.sessionId + " " + s.group + " " + JSON.stringify(s.hints));
    }
  }
  lines.push("", `## Repeated Command Failures (${res.repeatedFailures.length})`);
  for (const f of res.repeatedFailures) {
    lines.push(`- \`${f.command}\` (${f.errorType}): ${f.count} hits across ${f.sessionCount} session(s)`);
  }
  lines.push("", `## Repeated Human Phrases (${res.repeatedPhrases.length})`);
  for (const p of res.repeatedPhrases) {
    lines.push(`- (${p.sessionCount} sessions) "${p.sample}"`);
  }
  lines.push("", `## Observed Skill Usage (${res.skillUsage.length})`);
  for (const sk of res.skillUsage.slice(0, 20)) {
    lines.push(`- \`${sk.name}\`: ${sk.sessions} session(s)`);
  }
  if (res.diagnostics) lines.push(...diagnosticLines(res.diagnostics));
  return `${lines.join("\n")}\n`;
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--days") opts.days = Number(argv[++i]);
    else if (a === "--since") opts.since = argv[++i];
    else if (a === "--until") opts.until = argv[++i];
    else if (a === "--cwd") opts.cwd = argv[++i];
    else if (a === "--sources") opts.sources = argv[++i].split(",");
    else if (a === "--diagnostics") opts.diagnostics = true;
    else if (a === "--diagnostic-session") {
      const id = argv[++i]?.trim();
      if (!id || id.startsWith("--")) throw Error("Missing --diagnostic-session ID");
      (opts.diagnosticSessions ??= []).push(id);
    }
    else if (a === "--signal" || a === "--scene") {
      const term = argv[++i]?.trim();
      if (!term || term.startsWith("--")) throw Error("Missing " + a + " term");
      (opts[a === "--signal" ? "signals" : "scenes"] ??= []).push(term);
    } else if (a === "--top") opts.top = Number(argv[++i]);
    else if (a === "--t3-db") opts.t3DbPath = argv[++i];
    else if (a === "--codex-dir") opts.codexDir = argv[++i];
    else if (a === "--claude-dir") opts.claudeDir = argv[++i];
    else if (a === "--format") opts.format = argv[++i];
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log("Usage: mine-sessions.mjs [--days 14] [--cwd <dir>] [--sources t3,codex,claude] [--top 10] [--signal tool-fragment] [--scene task-fragment] [--diagnostics | --diagnostic-session ID ...] [--format md|json]");
    return;
  }
  const res = mineSessions(opts);
  if (opts.format === "json") console.log(JSON.stringify(res, null, 2));
  else process.stdout.write(formatMarkdown(res));
}

// Installed skills are symlinks; compare real paths or the script silently skips main().
function isEntrypoint() {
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
    console.error(`mine-sessions: ${err.message}`);
    process.exit(1);
  }
}
