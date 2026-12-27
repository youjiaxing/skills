// Opt-in diagnostics. Never put command bodies, output text or native IDs in reports.
import { createHash } from "node:crypto";
import path from "node:path";

function content(value) {
  if (typeof value === "string") return value;
  return Array.isArray(value) ? value.map(x => typeof x === "string" ? x : x?.text || "").join("\n") : "";
}

function counters() {
  return {
    hostCalls: 0, hostRuns: 0, runsWithUsage: 0, commands: 0, failed: 0,
    rgNoMatchCandidates: 0, pathErrors: 0, partialPathErrors: 0, rgPathErrors: 0, partialRgPathErrors: 0,
    repeatedSuccess: 0, repeatedFailure: 0, repeatedSuccessChars: 0,
    modelResults: 0, modelTextChars: 0, requests: 0, input: 0, cached: 0, output: 0,
  };
}

const rgPathError = /^rg:[ \t]+.+(?:\(os error [23]\)|No such file or directory|The system cannot find the (?:file|path))/im;
const pathError = /^(?:Get-Content|Get-Item|Get-ChildItem|Set-Location):[ \t]*(?:[^\n]*\n){0,5}[^\n]*(?:Cannot find path|找不到路径)|FileNotFoundError: \[Errno 2\]|ENOENT: no such file or directory/im;

function possibleNoMatch(cmd) {
  // Only a standalone search or the common PowerShell output limiter.
  const search = cmd.replace(/"[^"\r\n]*"|'[^'\r\n]*'/g, "arg")
    .replace(/\|\s*Select-Object\s+-First\s+\d+\s*$/i, "");
  return /^rg(?:\.exe)?\s+[^;&|\r\n<>]+$/i.test(search);
}

export function commandStats(unwrap) {
  const counts = counters(), examples = {}, seen = new Map(), runs = new Set(), turns = new Map();
  function hit(key, at, previous) {
    counts[key]++;
    examples[key] ??= { at: new Date(at).toISOString(), ...(previous && { previous: new Date(previous).toISOString() }) };
  }
  return {
    data: { counts, examples, turns },
    reset() { seen.clear(); },
    host(item, payload, native) {
      counts.hostCalls++;
      if (!item.run_id) return;
      runs.add(item.run_id);
      counts.hostRuns = runs.size;
      const turn = typeof payload.providerTurnId === "string" && payload.providerTurnId.split(":native-turn:")[1];
      if (native && turn) {
        if (!turns.has(native)) turns.set(native, new Map());
        turns.get(native).set(turn, item.run_id);
      }
    },
    command(input, stdout, stderr, exit, failed, done, run, at) {
      const raw = typeof input === "string" ? input : input?.CommandLine ?? input?.cmd ?? input?.command;
      const cmd = typeof raw === "string" ? unwrap(raw) : "";
      const out = content(stdout), err = content(stderr);
      counts.commands++;
      if (failed) counts.failed++;
      const rgPath = rgPathError.test(out) || rgPathError.test(err);
      if (rgPath || pathError.test(out) || pathError.test(err)) {
        hit("pathErrors", at);
        if (done && !failed) hit("partialPathErrors", at);
        if (rgPath) {
          counts.rgPathErrors++;
          if (done && !failed) counts.partialRgPathErrors++;
        }
      }
      if (exit === 1 && !out.trim() && !err.trim() && possibleNoMatch(cmd)) {
        hit("rgNoMatchCandidates", at);
      }
      if (!run || !cmd || !(out || err) || (!done && !failed)) return;
      // Descriptions and display budgets may vary between identical executions.
      const context = [input?.workdir ?? input?.cwd, input?.shell, input?.env];
      const key = createHash("sha256").update(JSON.stringify([run, raw, context, out, err, failed, exit])).digest("hex");
      if (seen.has(key)) {
        hit(failed ? "repeatedFailure" : "repeatedSuccess", at, seen.get(key));
        if (!failed) counts.repeatedSuccessChars += out.length + err.length;
      }
      seen.set(key, at);
    },
  };
}

function tokenCount(x) {
  return Number.isSafeInteger(x) && x >= 0;
}

// Codex input already includes cached tokens. Claude reports the components separately.
function countUsage(row, requests, id, usage, claude = false) {
  if (!id || !usage || requests.has(id)) return false;
  const cache = claude ? usage.cache_read_input_tokens ?? 0 : usage.cached_input_tokens ?? 0;
  const write = claude ? usage.cache_creation_input_tokens ?? 0 : 0;
  if (![usage.input_tokens, usage.output_tokens, cache, write].every(tokenCount)) return false;
  const input = usage.input_tokens + (claude ? cache + write : 0);
  if (cache > input) return false;
  requests.add(id);
  row.counts.requests++;
  row.counts.input += input;
  row.counts.cached += cache;
  row.counts.output += usage.output_tokens;
  return true;
}

function visibleResult(row, text) {
  row.counts.modelResults++;
  row.counts.modelTextChars += content(text).length;
}

function scanCodex(file, { readJsonl, sinceMs, untilMs, unwrapCommand }, shared, session, linked) {
  const stats = session ? commandStats(unwrapCommand) : null;
  const calls = new Map();
  let turn;
  for (const event of readJsonl(file)) {
    const p = event.payload;
    if (!p) continue;
    if (event.type === "session_meta") {
      if (p.id !== (session?.sessionId ?? linked.native) || p.source?.subagent || p.parent_thread_id) return;
    }
    if (event.type === "turn_context" || p.type === "task_started") turn = p.turn_id;
    if (event.type === "compacted" || p.type === "context_compacted") stats?.reset();
    const ms = Date.parse(event.timestamp);
    const active = ms >= sinceMs && ms <= untilMs;
    const target = session || linked.turns.get(p.turn_id || turn);
    if (!target) continue;
    const row = session ? stats.data : target.row;
    if (event.type === "token_usage_record" && active && (!linked || p.turn_id)) {
      if (countUsage(row, shared.requests, p.response_id, p.usage) && linked) {
        target.covered.add(target.run);
        row.counts.runsWithUsage = target.covered.size;
      }
    }
    if (event.type !== "response_item") continue;
    if (stats && p.type === "function_call" && p.call_id && /^(exec_command|shell|shell_command)$/.test(p.name)) {
      try {
        const args = typeof p.arguments === "string" ? JSON.parse(p.arguments) : p.arguments;
        calls.set(p.call_id, args);
      } catch { /* Incomplete arguments cannot identify a command. */ }
    }
    if (!active || !["function_call_output", "custom_tool_call_output"].includes(p.type)) continue;
    const key = p.call_id && JSON.stringify([session?.sessionId ?? linked.native, p.call_id]);
    if (key && shared.results.has(key)) continue;
    if (key) shared.results.add(key);
    visibleResult(row, p.output);
    // Linked rollouts supply model observations only. T3 already counted the commands.
    if (!stats || !calls.has(p.call_id)) continue;
    const text = content(p.output);
    const match = text.match(/^(?:Chunk ID:[^\r\n]*\r?\n)?(?:Wall time:[^\r\n]*\r?\n)?(?:Exit code:|Process exited with code)\s*(-?\d+)[ \t]*(?:\r?\n|$)/i);
    if (match) {
      const output = text.slice(match[0].length).replace(
        /^(?:Wall time:[^\r\n]*\r?\n)?(?:Original token count:[ \t]*\d+\r?\n)?Output:[ \t]*(?:\r?\n|$)/i, "");
      stats.command(calls.get(p.call_id), output, "", +match[1], +match[1] !== 0, true, turn, event.timestamp);
    }
    calls.delete(p.call_id);
  }
  return stats?.data;
}

function scanClaude(file, { readJsonl, sinceMs, untilMs, unwrapCommand }, shared) {
  const stats = commandStats(unwrapCommand), calls = new Map(), usage = new Map();
  let turn;
  for (const event of readJsonl(file)) {
    if (event.isSidechain) continue;
    const ms = Date.parse(event.timestamp), active = ms >= sinceMs && ms <= untilMs;
    const blocks = event.message?.content;
    if (event.isCompactSummary || event.subtype === "compact_boundary") {
      stats.reset();
      turn = null;
    }
    if (event.type === "assistant") {
      const { id, usage: u } = event.message || {};
      // Streaming fragments may repeat a message ID. Use its last observed usage.
      if (active && id && u) usage.set(id, u);
      if (Array.isArray(blocks)) for (const b of blocks) {
        if (b?.type === "tool_use" && b.name === "Bash" && b.id) calls.set(b.id, b.input);
      }
    } else if (event.type === "user" && !event.isCompactSummary) {
      if (typeof blocks === "string" || (Array.isArray(blocks) && blocks.some(b => b?.type === "text"))) {
        turn = event.uuid || event.timestamp;
      }
      if (active && Array.isArray(blocks)) for (const b of blocks) {
        if (b?.type !== "tool_result") continue;
        visibleResult(stats.data, b.content);
        if (!calls.has(b.tool_use_id)) continue;
        stats.command(calls.get(b.tool_use_id), b.content, "", null, Boolean(b.is_error), true, turn, event.timestamp);
        calls.delete(b.tool_use_id);
      }
    }
  }
  for (const [id, u] of usage) countUsage(stats.data, shared.requests, "claude:" + id, u, true);
  return stats.data;
}

export function collectDiagnostics(sessions, options) {
  const { codexDir, walkJsonlFiles, requested, top } = options;
  const shared = { requests: new Set(), results: new Set() };
  const nativeTurns = new Map(), rows = [];
  for (const s of sessions) {
    let data = s.diagnostic;
    if (s.source === "codex") data = scanCodex(s.filePath, options, shared, s);
    if (s.source === "claude") data = scanClaude(s.filePath, options, shared);
    if (!data) continue;
    const row = { source: s.source, sessionId: s.sessionId, counts: data.counts, examples: data.examples };
    rows.push(row);
    const covered = new Set();
    for (const [native, turns] of data.turns) {
      if (!nativeTurns.has(native)) nativeTurns.set(native, new Map());
      const targets = nativeTurns.get(native);
      for (const [id, run] of turns) targets.set(id, { row, run, covered });
    }
  }

  // Use the local rollout ID and exact native turn, never a timestamp-only join.
  if (nativeTurns.size && codexDir) {
    const dirs = [codexDir];
    if (options.archiveDir) dirs.push(options.archiveDir);
    for (const dir of dirs) for (const file of walkJsonlFiles(dir)) {
      const name = path.basename(file, ".jsonl");
      const native = nativeTurns.has(name) ? name : name.match(/-([\da-f-]{36})$/i)?.[1];
      if (!nativeTurns.has(native)) continue;
      scanCodex(file, options, shared, null, { native, turns: nativeTurns.get(native) });
    }
  }
  const totals = counters();
  for (const row of rows) for (const k of Object.keys(totals)) totals[k] += row.counts[k];
  return {
    sessions: rows.length, unmatched: [...requested].filter(id => !rows.some(r => r.sessionId === id)).length,
    sessionsWithUsage: rows.filter(r => r.counts.requests).length,
    sessionsWithModelResults: rows.filter(r => r.counts.modelResults).length,
    totals,
    samples: rows.sort((a, b) => b.counts.partialPathErrors - a.counts.partialPathErrors ||
      b.counts.repeatedSuccess - a.counts.repeatedSuccess || b.counts.failed - a.counts.failed).slice(0, top),
  };
}

export function diagnosticLines(d) {
  const c = d.totals;
  const lines = [
    "", "## Command diagnostics (signals only, independent of ranking)",
    "- Sessions: " + d.sessions + ", unmatched IDs: " + d.unmatched,
    "- Commands: " + c.commands + ", failed: " + c.failed + " (possible rg no-match: " + c.rgNoMatchCandidates + ")",
    "- Path errors: " + c.pathErrors + " (" + c.rgPathErrors + " rg), including " + c.partialPathErrors + " in successful commands (" + c.partialRgPathErrors + " rg)",
    "- Same command and nonempty output: " + c.repeatedSuccess + " successful (" + c.repeatedSuccessChars + " output chars), " + c.repeatedFailure + " failed",
    "- T3 host calls: " + c.hostCalls + ". Model tool results: " + c.modelResults + " (" + c.modelTextChars + " text chars in " + d.sessionsWithModelResults + " sessions)",
    "- Recorded usage: " + d.sessionsWithUsage + "/" + d.sessions + " sessions, T3 tool runs with usage: " + c.runsWithUsage + "/" + c.hostRuns,
    c.requests ? "- Requests: " + c.requests + ", input: " + c.input + " (cached: " + c.cached + "), output: " + c.output : "- Token usage unavailable",
  ];
  for (const s of d.samples) {
    const hints = Object.entries(s.examples).map(([k, v]) => k + "=" + s.counts[k] + "@" + v.at);
    if (hints.length) lines.push("- [" + s.source + "] " + s.sessionId + " " + hints.join(" "));
  }
  return lines;
}
