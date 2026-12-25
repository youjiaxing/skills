#!/usr/bin/env node
/**
 * Shared atomic dual-ledger CLI for `yjx-retro` and `yjx-retro-sessions`.
 * Manages weak-signal candidates (promotion threshold) and decision memory
 * (applied/rejected/deferred) with lock-protected atomic writes, idempotent
 * session counting, scope isolation, and piggybacked TTL/LRU compaction.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LIMITS = {
  maxCandidatesPerScope: 50,
  candidateTtlDays: 60,
  maxRejectedPerScope: 200,
  rejectedTtlDays: 180,
  deferredResurfaceDays: 30,
  maxAppliedPerScope: 100,
  maxDeferredPerScope: 100,
  maxStoredSessions: 10,
  maxDedupIds: 60,
  maxRelatedFiles: 50,
  summaryMaxChars: 200,
  reasonMaxChars: 240,
  lockStaleMs: 30_000,
  lockTimeoutMs: 5_000,
  defaultMinSessionsToPromote: 2,
};

const VALID_DECISIONS = new Set(["applied", "rejected", "deferred"]);
const VALID_FOLLOWTHROUGH = new Set(["verified", "ineffective", "missing"]);
const SKILLS_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export function getStateDir(explicitDir) {
  return path.resolve(explicitDir || process.env.YJX_RETRO_STATE_DIR || path.join(os.homedir(), ".yjx-retro"));
}

function sha12(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex").slice(0, 12);
}

function normalizeGitUrl(raw) {
  return String(raw || "").trim().replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();
}

function gitOutput(cwd, args) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
  } catch {
    return "";
  }
}

export function resolveProjectIdentity(cwd = process.cwd()) {
  const absCwd = path.resolve(cwd || process.cwd());
  const top = gitOutput(absCwd, ["rev-parse", "--show-toplevel"]);
  const root = top ? path.resolve(top) : absCwd;
  const remote = normalizeGitUrl(gitOutput(root, ["remote", "get-url", "origin"]));
  const basis = remote || root.toLowerCase();
  const projectKey = sha12(basis);
  const name = path.basename(root) || projectKey;
  return { projectKey, name, root, remote: remote || null };
}

function compactText(text, maxChars) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function compactTextWithMeta(text, maxChars) {
  const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
  const value = normalized.slice(0, maxChars);
  return { value, truncated: normalized.length > maxChars, originalLength: normalized.length };
}

function uniqueShortList(items, maxItems) {
  return uniqueShortListWithOverflow(items, maxItems).items;
}

function uniqueShortListWithOverflow(items, maxItems) {
  const out = [];
  const truncated = [];
  const seen = new Set();
  for (const raw of items || []) {
    const val = String(raw || "").trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    if (out.length < maxItems) out.push(val);
    else truncated.push(val);
  }
  return { items: out, truncated };
}

function normalizeMatchPath(rawPath) {
  const slashNorm = String(rawPath || "").trim().replace(/\\/g, "/");
  const isUnc = /^\/\/[^/]/.test(slashNorm);
  let norm = slashNorm
    .replace(/\/+/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (isUnc) norm = `/${norm}`;
  if (/^[A-Za-z]:\//.test(norm)) {
    norm = `${norm[0].toLowerCase()}${norm.slice(1)}`;
  }
  return norm;
}

function isWinAbsolutePath(rawPath) {
  const s = String(rawPath || "").trim();
  return /^[A-Za-z]:[\\/]/.test(s) || /^(?:\\\\|\/\/)[^\\/]/.test(s);
}

function isAnyAbsolutePath(rawPath) {
  return path.isAbsolute(String(rawPath || "").trim()) || isWinAbsolutePath(rawPath);
}

function realpathWithFallback(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const tail = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync.native(cur), ...tail);
      } catch {}
    }
  }
}

function normalizeComparableAbs(absPath) {
  const norm = normalizeMatchPath(absPath);
  if (!norm) return null;
  const isWinStyle = /^[a-z]:\//.test(norm) || /^\/\/[^/]/.test(norm);
  if (isWinStyle || process.platform === "win32") return norm.toLowerCase();
  return norm;
}

function resolveRelativeUnderRoot(rootPath, relPath) {
  const rootNorm = normalizeMatchPath(rootPath);
  const relNorm = normalizeMatchPath(relPath);
  if (!rootNorm || !relNorm) return null;
  if (/^[a-z]:\//.test(rootNorm) || /^\/\/[^/]/.test(rootNorm)) {
    const joined = path.win32.resolve(rootNorm.replace(/\//g, "\\"), relNorm.replace(/\//g, "\\"));
    return normalizeComparableAbs(process.platform === "win32" ? realpathWithFallback(joined) : joined);
  }
  return normalizeComparableAbs(realpathWithFallback(path.resolve(rootNorm, relNorm)));
}

function canonicalizeMatchPath(rawPath, baseRoot) {
  const trimmed = String(rawPath || "").trim();
  const norm = normalizeMatchPath(trimmed);
  if (!norm) return { abs: null, rel: null, unverified: false };
  if (isAnyAbsolutePath(trimmed)) {
    const resolved = isWinAbsolutePath(trimmed)
      ? process.platform === "win32"
        ? realpathWithFallback(trimmed)
        : path.win32.resolve(trimmed.replace(/\//g, "\\"))
      : realpathWithFallback(trimmed);
    const abs = normalizeComparableAbs(resolved);
    return { abs, rel: null, unverified: false };
  }
  if (baseRoot) {
    return {
      abs: resolveRelativeUnderRoot(baseRoot, norm),
      rel: norm,
      unverified: false,
    };
  }
  return { abs: null, rel: norm, unverified: true };
}

function pathMatchesOrContains(a, b) {
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function normalizeCommitHash(raw) {
  const s = compactText(raw, 64).toLowerCase();
  return s || null;
}

function resolveGitCommitFull(cwd, sha) {
  if (!cwd || !sha || !/^[0-9a-f]{4,40}$/i.test(sha)) return null;
  const full = gitOutput(cwd, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
  return full && /^[0-9a-f]{40}$/i.test(full) ? full.toLowerCase() : null;
}

function commitMatches(entryCommit, queryCommit, resolveFull = null) {
  if (!queryCommit) return true;
  const ec = normalizeCommitHash(entryCommit);
  const qc = normalizeCommitHash(queryCommit);
  if (!ec || !qc) return false;
  if (ec === qc) return true;
  const ecFull = resolveFull ? resolveFull(ec) : null;
  const qcFull = resolveFull ? resolveFull(qc) : null;
  if (ecFull && qcFull) return ecFull === qcFull;
  if (ecFull && qc.length >= 4 && ecFull.startsWith(qc)) return true;
  if (qcFull && ec.length >= 4 && qcFull === ec) return true;
  return qc.length >= 4 && ec.startsWith(qc);
}

function matchTouchedFiles(entryFiles, touchedFiles, entryBaseRoot, queryBaseRoot) {
  if (!touchedFiles?.length || !entryFiles?.length) return [];
  const touchedCanonical = touchedFiles.map((t) => canonicalizeMatchPath(t, queryBaseRoot));
  const matched = [];
  for (const file of entryFiles) {
    const entryForm = canonicalizeMatchPath(file, entryBaseRoot);
    if (!entryForm.abs) continue;
    const isHit = touchedCanonical.some((touchedForm) => {
      if (!touchedForm.abs) return false;
      return pathMatchesOrContains(entryForm.abs, touchedForm.abs);
    });
    if (isHit) matched.push(file);
  }
  return uniqueShortList(matched, LIMITS.maxRelatedFiles);
}

function effectiveVerificationSignature(files, target, baseRoot, cleared) {
  if (cleared) return ["<cleared>"];
  const source = files?.length ? files : parseTargetFileCandidates(target);
  const sig = source.map((f) => {
    const form = canonicalizeMatchPath(f, baseRoot);
    return form.abs ? `abs:${form.abs}` : `rel:${form.rel || normalizeMatchPath(f)}`;
  });
  return uniqueShortList(sig, LIMITS.maxRelatedFiles).sort();
}

function sameStringArray(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function parseTargetFileCandidates(target) {
  if (!target) return [];
  const out = [];
  const stripped = String(target).replace(/\s*(?:（[^）]*）|\([^)]*\))/gu, "");
  for (const part of stripped.split(/[,、]/)) {
    const cleaned = part.trim();
    if (!cleaned || cleaned === "n/a" || cleaned.includes("{") || cleaned.includes("}")) continue;
    if (
      cleaned.includes("/") ||
      cleaned.includes("\\") ||
      /\.[a-z0-9]+$/i.test(cleaned) ||
      /^[A-Za-z0-9._-]+$/.test(cleaned)
    ) {
      out.push(cleaned);
    }
  }
  return uniqueShortList(out, LIMITS.maxRelatedFiles);
}

function readKnownProjectRoots(stateDir) {
  if (!stateDir) return [];
  const idxPath = path.join(stateDir, "projects.json");
  if (!fs.existsSync(idxPath)) return [];
  try {
    const idx = JSON.parse(fs.readFileSync(idxPath, "utf8"));
    return Object.values(idx || {})
      .map((entry) => entry?.root)
      .filter((root) => typeof root === "string" && root.trim().length > 0);
  } catch {
    return [];
  }
}

function resolveGlobalBaseRoot({ relPaths, resolvedBaseRoot, prevBaseRoot, stateDir }) {
  const cleanRel = (relPaths || []).filter((f) => f && !isAnyAbsolutePath(f));
  if (cleanRel.length === 0) {
    return prevBaseRoot || resolvedBaseRoot || null;
  }
  const candidates = uniqueShortList(
    [prevBaseRoot, resolvedBaseRoot, SKILLS_REPO_ROOT, ...readKnownProjectRoots(stateDir)],
    200
  );
  for (const root of candidates) {
    if (cleanRel.some((f) => fs.existsSync(path.resolve(root, f)))) {
      return root;
    }
  }
  return prevBaseRoot || resolvedBaseRoot || null;
}

function qualifyRelPathsForCrossRootMerge(prevFiles, prevBaseRoot, nextBaseRoot) {
  if (!prevFiles?.length || !prevBaseRoot) return prevFiles || [];
  if (nextBaseRoot && normalizeComparableAbs(prevBaseRoot) === normalizeComparableAbs(nextBaseRoot)) {
    return prevFiles;
  }
  return prevFiles.map((f) => {
    if (isAnyAbsolutePath(f) || (typeof f === "string" && (f === "~" || f.startsWith("~/") || f.startsWith("~\\")))) {
      return f;
    }
    return path.resolve(prevBaseRoot, f);
  });
}

function daysBetween(isoA, isoB) {
  const msA = Date.parse(isoA);
  const msB = Date.parse(isoB);
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return 0;
  return Math.max(0, (msB - msA) / 86_400_000);
}

function emptyLedger(scope, project = null) {
  return {
    version: 1,
    scope,
    project,
    updatedAt: new Date().toISOString(),
    candidates: [],
    decisions: [],
  };
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, Math.max(1, ms));
}

function acquireLock(lockPath) {
  const deadline = Date.now() + LIMITS.lockTimeoutMs;
  let backoff = 15;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LIMITS.lockStaleMs) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for retro ledger lock: ${lockPath}`);
      }
      sleepSync(backoff + Math.floor(Math.random() * 15));
      backoff = Math.min(120, backoff * 2);
    }
  }
}

function writeAtomicJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      const transient = err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES");
      if (!transient || attempt >= 5) throw err;
      sleepSync(15 * (attempt + 1));
    }
  }
}

function readLedgerFile(filePath, scope, project = null) {
  if (!fs.existsSync(filePath)) return emptyLedger(scope, project);
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  return {
    version: 1,
    scope: parsed.scope || scope,
    project: parsed.project ?? project,
    updatedAt: parsed.updatedAt || new Date().toISOString(),
    candidates: Array.isArray(parsed.candidates) ? parsed.candidates : [],
    decisions: Array.isArray(parsed.decisions) ? parsed.decisions : [],
  };
}

function withLockedLedger({ stateDir, scope, project, mutate }) {
  const filePath =
    scope === "global"
      ? path.join(stateDir, "global.json")
      : path.join(stateDir, "projects", `${project.projectKey}.json`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  acquireLock(lockPath);
  try {
    const ledger = readLedgerFile(filePath, scope, project);
    const result = mutate(ledger);
    compactLedgerInPlace(ledger);
    ledger.updatedAt = new Date().toISOString();
    writeAtomicJson(filePath, ledger);
    if (scope === "project" && project) {
      updateProjectIndex(stateDir, project);
    }
    return { ledger, filePath, result };
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
}

function updateProjectIndex(stateDir, project) {
  const idxPath = path.join(stateDir, "projects.json");
  const lockPath = `${idxPath}.lock`;
  acquireLock(lockPath);
  try {
    let idx = {};
    if (fs.existsSync(idxPath)) {
      try {
        idx = JSON.parse(fs.readFileSync(idxPath, "utf8"));
      } catch {
        idx = {};
      }
    }
    idx[project.projectKey] = {
      name: project.name,
      root: project.root,
      remote: project.remote,
      updatedAt: new Date().toISOString(),
    };
    writeAtomicJson(idxPath, idx);
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
}

const observationStates = ["issue", "pending", "waiting", "verified"];

// Separate from decisions: older clients rewrite their ledgers using only known fields.
function validateObservation(row, scope) {
  const fields = ["mechanism", "revision", "scene", "status", "at", "summary", "next"];
  if (scope === "project") fields.push("evidence");
  if (!row || typeof row !== "object" || Object.keys(row).some(k => !fields.includes(k))) {
    throw Error("Unexpected observation fields");
  }
  for (const k of ["mechanism", "revision", "scene"]) {
    if (typeof row[k] !== "string" || !/^[\p{L}\d_.:-]{1,96}$/u.test(row[k])) throw Error("Invalid " + k);
  }
  if (!observationStates.includes(row.status) || typeof row.at !== "string" ||
      !Number.isFinite(Date.parse(row.at)) || new Date(row.at).toISOString() !== row.at) {
    throw Error("Invalid observation state or evidence timestamp");
  }
  for (const k of ["summary", "next"]) {
    if (typeof row[k] !== "string" || !row[k].trim() || row[k].length > 200 ||
        /[\\/\r\n]|@|(?:token|password|secret)\s*[:=]/i.test(row[k])) throw Error("Use short, sanitized " + k);
  }
  if (row.evidence !== undefined && (typeof row.evidence !== "string" ||
      !/^[\w.:#-]{1,180}$/.test(row.evidence))) throw Error("Invalid local evidence locator");
}

export function observations({ stateDir, scope, cwd, pendingOnly, patternKey }, input) {
  if (!["project", "global"].includes(scope)) throw Error("Specify global or project scope");
  if (scope === "project" && (!cwd || !path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory())) {
    throw Error("Specify confirmed evidence project --cwd");
  }
  const owner = scope === "global" ? "global" : resolveProjectIdentity(cwd).projectKey;
  const dir = path.join(getStateDir(stateDir), "observations");
  const file = path.join(dir, owner + ".json");
  const lock = file + ".lock";
  const writing = input !== undefined;
  if (writing) {
    validateObservation(input, scope);
    fs.mkdirSync(dir, { recursive: true });
    acquireLock(lock);
  }
  try {
    const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { owner, version: 1, rows: [] };
    if (data.version !== 1 || data.owner !== owner || !Array.isArray(data.rows)) throw Error("Invalid observation store");
    const keys = new Map();
    for (const row of data.rows) {
      validateObservation(row, scope);
      const key = JSON.stringify([row.mechanism, row.scene]);
      if (keys.has(key)) throw Error("Duplicate observation");
      keys.set(key, row);
    }
    if (!writing) {
      return data.rows.filter(r => (!pendingOnly || r.status !== "verified") &&
        (!patternKey || r.mechanism === patternKey)).sort((a,b) =>
        observationStates.indexOf(a.status) - observationStates.indexOf(b.status) || b.at.localeCompare(a.at));
    }
    const old = keys.get(JSON.stringify([input.mechanism, input.scene]));
    if (old) {
      if (input.at < old.at) return { result: "older" };
      if (input.at === old.at) {
        return { result: Object.keys({...old, ...input}).every(k => old[k] === input[k]) ? "duplicate" : "conflict" };
      }
      if (input.revision === old.revision && input.status === "waiting") return { result: "unchanged" };
      data.rows[data.rows.indexOf(old)] = input;
    } else {
      data.rows.push(input);
    }
    writeAtomicJson(file, data);
    return { result: "saved" };
  } finally {
    if (writing) fs.rmSync(lock, { force: true });
  }
}

/**
 * Enforce TTL expiry and per-scope hard LRU caps so ledgers stay bounded
 * without any background cron daemon.
 */
export function compactLedgerInPlace(ledger, nowIso = new Date().toISOString()) {
  const filteredCandidates = [];
  for (const c of ledger.candidates || []) {
    if (!c?.patternKey) continue;
    const distinct = Number(c.distinctSessions ?? (c.sessions?.length || 1));
    const age = daysBetween(c.lastSeen || c.firstSeen || nowIso, nowIso);
    if (!c.safety && distinct < 2 && age > LIMITS.candidateTtlDays) {
      continue;
    }
    filteredCandidates.push(c);
  }
  filteredCandidates.sort((a, b) => {
    const safeDiff = Number(Boolean(b.safety)) - Number(Boolean(a.safety));
    if (safeDiff !== 0) return safeDiff;
    const countDiff = Number(b.distinctSessions || 1) - Number(a.distinctSessions || 1);
    if (countDiff !== 0) return countDiff;
    return String(b.lastSeen || "").localeCompare(String(a.lastSeen || ""));
  });
  ledger.candidates = filteredCandidates.slice(0, LIMITS.maxCandidatesPerScope);

  const byDecision = { applied: [], rejected: [], deferred: [] };
  for (const d of ledger.decisions || []) {
    if (!d?.patternKey || !VALID_DECISIONS.has(d.decision)) continue;
    const age = daysBetween(d.decidedAt || nowIso, nowIso);
    if (d.decision === "rejected" && age > LIMITS.rejectedTtlDays) continue;
    byDecision[d.decision].push(d);
  }
  const sortNewest = (arr) =>
    arr.sort((a, b) => String(b.decidedAt || "").localeCompare(String(a.decidedAt || "")));
  ledger.decisions = [
    ...sortNewest(byDecision.applied).slice(0, LIMITS.maxAppliedPerScope),
    ...sortNewest(byDecision.rejected).slice(0, LIMITS.maxRejectedPerScope),
    ...sortNewest(byDecision.deferred).slice(0, LIMITS.maxDeferredPerScope),
  ];
  return ledger;
}

export function recordCandidate({
  stateDir,
  scope = "project",
  cwd = process.cwd(),
  patternKey,
  summary,
  sessionId,
  relatedFiles = [],
  replaceFiles = false,
  safety = false,
  nowIso = new Date().toISOString(),
}) {
  if (!patternKey) throw new Error("--pattern-key is required");
  if (!summary) throw new Error("--summary is required");
  if (!sessionId) throw new Error("--session-id is required");
  const resolvedDir = getStateDir(stateDir);
  const project = scope === "project" ? resolveProjectIdentity(cwd) : null;
  const resolvedBaseRoot = scope === "global" ? resolveProjectIdentity(cwd).root : null;
  const cleanKey = compactText(patternKey, 120);
  const summaryMeta = compactTextWithMeta(summary, LIMITS.summaryMaxChars);
  const cleanSummary = summaryMeta.value;
  const initialFiles = uniqueShortListWithOverflow(relatedFiles, LIMITS.maxRelatedFiles);
  const cleanFiles = initialFiles.items;
  const buildWarnings = (droppedFiles) => {
    const warnings = [];
    if (summaryMeta.truncated) {
      warnings.push(`summary truncated from ${summaryMeta.originalLength} to ${LIMITS.summaryMaxChars} chars`);
    }
    if (droppedFiles.length) {
      warnings.push(`relatedFiles exceeded maxRelatedFiles=${LIMITS.maxRelatedFiles}; dropped ${droppedFiles.length} path(s)`);
    }
    return warnings;
  };

  return withLockedLedger({
    stateDir: resolvedDir,
    scope,
    project,
    mutate(ledger) {
      const existing = ledger.candidates.find((c) => c.patternKey === cleanKey);
      if (!existing) {
        const entryBaseRoot =
          scope === "global"
            ? resolveGlobalBaseRoot({
                relPaths: cleanFiles,
                resolvedBaseRoot,
                prevBaseRoot: null,
                stateDir: resolvedDir,
              })
            : null;
        const entry = {
          patternKey: cleanKey,
          summary: cleanSummary,
          safety: Boolean(safety),
          distinctSessions: 1,
          seenSessionIds: [sessionId],
          sessions: [sessionId],
          relatedFiles: cleanFiles,
          ...(entryBaseRoot ? { baseRoot: entryBaseRoot } : {}),
          firstSeen: nowIso,
          lastSeen: nowIso,
        };
        ledger.candidates.push(entry);
        const warnings = buildWarnings(initialFiles.truncated);
        return {
          action: "created",
          entry,
          ...(initialFiles.truncated.length ? { truncatedFiles: initialFiles.truncated } : {}),
          ...(warnings.length ? { warnings } : {}),
        };
      }

      const seen = new Set(existing.seenSessionIds || existing.sessions || []);
      const isNewSession = !seen.has(sessionId);
      if (isNewSession) {
        existing.distinctSessions = Number(existing.distinctSessions || seen.size || 1) + 1;
        const nextSeen = [...(existing.seenSessionIds || existing.sessions || []), sessionId];
        existing.seenSessionIds = nextSeen.slice(-LIMITS.maxDedupIds);
        existing.sessions = [...(existing.sessions || []), sessionId].slice(-LIMITS.maxStoredSessions);
      }
      existing.summary = cleanSummary;
      existing.safety = Boolean(existing.safety || safety);
      const prevFiles = existing.relatedFiles || [];
      const existingBaseRoot = existing.baseRoot || null;
      const hasLegacyUnrootedFiles = !existingBaseRoot && prevFiles.some((f) => !isAnyAbsolutePath(f));
      const incomingForMerge =
        scope === "global" &&
        !replaceFiles &&
        resolvedBaseRoot &&
        ((existingBaseRoot && normalizeComparableAbs(existingBaseRoot) !== normalizeComparableAbs(resolvedBaseRoot)) ||
          hasLegacyUnrootedFiles)
          ? qualifyRelPathsForCrossRootMerge(relatedFiles, resolvedBaseRoot, existingBaseRoot)
          : relatedFiles;
      const merged = uniqueShortListWithOverflow(
        replaceFiles ? relatedFiles : [...prevFiles, ...incomingForMerge],
        LIMITS.maxRelatedFiles
      );
      existing.relatedFiles = merged.items;
      if (scope === "global") {
        let nextBaseRoot;
        if (replaceFiles) {
          nextBaseRoot = resolvedBaseRoot;
        } else if (existingBaseRoot) {
          nextBaseRoot = existingBaseRoot;
        } else if (hasLegacyUnrootedFiles) {
          nextBaseRoot = null;
        } else {
          nextBaseRoot = resolveGlobalBaseRoot({
            relPaths: existing.relatedFiles,
            resolvedBaseRoot,
            prevBaseRoot: null,
            stateDir: resolvedDir,
          });
        }
        if (nextBaseRoot) existing.baseRoot = nextBaseRoot;
      }
      existing.lastSeen = nowIso;
      const warnings = buildWarnings(merged.truncated);
      return {
        action: isNewSession ? "incremented" : "idempotent",
        entry: existing,
        ...(merged.truncated.length ? { truncatedFiles: merged.truncated } : {}),
        ...(warnings.length ? { warnings } : {}),
      };
    },
  });
}

export function recordDecision({
  stateDir,
  scope = "project",
  cwd = process.cwd(),
  patternKey,
  decision,
  summary,
  target = null,
  reason = null,
  sessionId = null,
  relatedFiles = [],
  replaceFiles = false,
  commit = null,
  nowIso = new Date().toISOString(),
}) {
  if (!patternKey) throw new Error("--pattern-key is required");
  if (!VALID_DECISIONS.has(decision)) {
    throw new Error(`--decision must be one of applied|rejected|deferred, got: ${decision}`);
  }
  if (!summary) throw new Error("--summary is required");
  const resolvedDir = getStateDir(stateDir);
  const project = scope === "project" ? resolveProjectIdentity(cwd) : null;
  const resolvedBaseRoot = scope === "global" ? resolveProjectIdentity(cwd).root : null;
  const cleanKey = compactText(patternKey, 120);
  const summaryMeta = compactTextWithMeta(summary, LIMITS.summaryMaxChars);
  const reasonMeta = reason ? compactTextWithMeta(reason, LIMITS.reasonMaxChars) : null;
  const rawCommit = commit ? compactText(commit, 64) : null;
  const commitResolveRoot = scope === "project" ? project?.root : resolvedBaseRoot;
  const cleanCommit = rawCommit
    ? resolveGitCommitFull(commitResolveRoot, rawCommit) || rawCommit
    : null;

  return withLockedLedger({
    stateDir: resolvedDir,
    scope,
    project,
    mutate(ledger) {
      const idx = ledger.decisions.findIndex((d) => d.patternKey === cleanKey);
      const prev = idx >= 0 ? ledger.decisions[idx] : null;
      const sessions = uniqueShortList(
        [...(prev?.sessions || []), ...(sessionId ? [sessionId] : [])],
        LIMITS.maxStoredSessions
      );
      const prevBaseRoot = prev?.baseRoot || null;
      const prevEffectiveFiles = prev?.relatedFilesCleared
        ? []
        : prev?.relatedFiles?.length
          ? prev.relatedFiles
          : parseTargetFileCandidates(prev?.target);
      const hasLegacyUnrootedFiles =
        !prevBaseRoot && prevEffectiveFiles.some((f) => !isAnyAbsolutePath(f));
      const incomingFiles =
        scope === "global" &&
        !replaceFiles &&
        resolvedBaseRoot &&
        ((prevBaseRoot && normalizeComparableAbs(prevBaseRoot) !== normalizeComparableAbs(resolvedBaseRoot)) ||
          hasLegacyUnrootedFiles)
          ? qualifyRelPathsForCrossRootMerge(relatedFiles, resolvedBaseRoot, prevBaseRoot)
          : relatedFiles;
      const mergedFilesResult = uniqueShortListWithOverflow(
        replaceFiles ? relatedFiles : [...(prev?.relatedFiles || []), ...incomingFiles],
        LIMITS.maxRelatedFiles
      );
      const mergedRelatedFiles = mergedFilesResult.items;
      const relPaths = uniqueShortList(
        [...mergedRelatedFiles, ...parseTargetFileCandidates(target)],
        LIMITS.maxRelatedFiles
      ).filter((f) => !isAnyAbsolutePath(f));
      let entryBaseRoot = prevBaseRoot;
      if (scope === "global") {
        if (replaceFiles) {
          entryBaseRoot = resolvedBaseRoot;
        } else if (prevBaseRoot) {
          entryBaseRoot = prevBaseRoot;
        } else if (hasLegacyUnrootedFiles) {
          entryBaseRoot = null;
        } else {
          entryBaseRoot = resolveGlobalBaseRoot({
              relPaths,
              resolvedBaseRoot,
              prevBaseRoot: null,
              stateDir: resolvedDir,
            });
        }
      }
      const nextCommit = cleanCommit || prev?.commit || null;
      const prevCommitComparable = prev?.commit
        ? resolveGitCommitFull(commitResolveRoot, prev.commit) || normalizeCommitHash(prev.commit)
        : null;
      const nextTarget = target ? compactText(target, 200) : prev?.target || null;
      const relatedFilesCleared =
        mergedRelatedFiles.length > 0 ? false : Boolean(replaceFiles || prev?.relatedFilesCleared);
      const prevEffectiveSig = prev
        ? effectiveVerificationSignature(
            prev.relatedFiles || [],
            prev.target || null,
            scope === "global" ? prevBaseRoot : project?.root || null,
            Boolean(prev.relatedFilesCleared)
          )
        : [];
      const nextEffectiveSig = effectiveVerificationSignature(
        mergedRelatedFiles,
        nextTarget,
        scope === "global" ? entryBaseRoot : project?.root || null,
        relatedFilesCleared
      );
      const verificationTargetChanged = Boolean(
        prev &&
          decision === "applied" &&
          ((cleanCommit && normalizeCommitHash(cleanCommit) !== prevCommitComparable) ||
            !sameStringArray(prevEffectiveSig, nextEffectiveSig) ||
            Boolean(relatedFilesCleared) !== Boolean(prev.relatedFilesCleared) ||
            (scope === "global" &&
              normalizeComparableAbs(prevBaseRoot || "") !== normalizeComparableAbs(entryBaseRoot || "")) ||
            (target && nextTarget !== (prev.target || null)) ||
            (prev.decision && prev.decision !== "applied"))
      );
      const entry = {
        patternKey: cleanKey,
        decision,
        summary: summaryMeta.value,
        target: nextTarget,
        reason: reasonMeta ? reasonMeta.value : prev?.reason || null,
        relatedFiles: mergedRelatedFiles,
        ...(relatedFilesCleared ? { relatedFilesCleared: true } : {}),
        ...(nextCommit ? { commit: nextCommit } : {}),
        ...(entryBaseRoot ? { baseRoot: entryBaseRoot } : {}),
        sessions,
        decidedAt: nowIso,
        followThrough:
          decision === "applied"
            ? verificationTargetChanged
              ? null
              : prev?.followThrough || null
            : undefined,
      };
      if (idx >= 0) ledger.decisions[idx] = entry;
      else ledger.decisions.push(entry);

      // Remove active candidate once resolved as applied or rejected.
      if (decision === "applied" || decision === "rejected") {
        ledger.candidates = ledger.candidates.filter((c) => c.patternKey !== cleanKey);
      }
      const warnings = [];
      if (summaryMeta.truncated) {
        warnings.push(`summary truncated from ${summaryMeta.originalLength} to ${LIMITS.summaryMaxChars} chars`);
      }
      if (reasonMeta?.truncated) {
        warnings.push(`reason truncated from ${reasonMeta.originalLength} to ${LIMITS.reasonMaxChars} chars`);
      }
      if (mergedFilesResult.truncated.length) {
        warnings.push(
          `relatedFiles exceeded maxRelatedFiles=${LIMITS.maxRelatedFiles}; dropped ${mergedFilesResult.truncated.length} path(s)`
        );
      }
      return {
        action: idx >= 0 ? "updated" : "recorded",
        entry,
        ...(mergedFilesResult.truncated.length ? { truncatedFiles: mergedFilesResult.truncated } : {}),
        ...(warnings.length ? { warnings } : {}),
      };
    },
  });
}

export function markFollowThrough({
  stateDir,
  scope = "project",
  cwd = process.cwd(),
  patternKey,
  status,
  note = null,
  nowIso = new Date().toISOString(),
}) {
  if (!patternKey) throw new Error("--pattern-key is required");
  if (!VALID_FOLLOWTHROUGH.has(status)) {
    throw new Error(`--status must be one of verified|ineffective|missing, got: ${status}`);
  }
  const resolvedDir = getStateDir(stateDir);
  const project = scope === "project" ? resolveProjectIdentity(cwd) : null;
  const cleanKey = compactText(patternKey, 120);

  return withLockedLedger({
    stateDir: resolvedDir,
    scope,
    project,
    mutate(ledger) {
      const item = ledger.decisions.find((d) => d.patternKey === cleanKey && d.decision === "applied");
      if (!item) {
        throw new Error(`No applied decision found for patternKey=${cleanKey} in scope=${scope}`);
      }
      item.followThrough = {
        status,
        checkedAt: nowIso,
        note: note ? compactText(note, LIMITS.reasonMaxChars) : null,
      };
      return { action: "followthrough_updated", entry: item };
    },
  });
}

function expandHomePath(raw) {
  if (typeof raw !== "string") return raw;
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

function checkEntryFiles(files, scope, entryBaseRoot, fallbackCwd, extraGlobalRoots = []) {
  const missing = [];
  const unverified = [];
  for (const rel of files || []) {
    const expanded = expandHomePath(rel);
    if (path.isAbsolute(expanded)) {
      if (!fs.existsSync(expanded)) missing.push(rel);
      continue;
    }
    if (scope === "global") {
      if (entryBaseRoot) {
        const fallbackRoots = uniqueShortList(
          [entryBaseRoot, fallbackCwd, SKILLS_REPO_ROOT, ...extraGlobalRoots],
          200
        );
        if (!fallbackRoots.some((root) => fs.existsSync(path.resolve(root, expanded)))) {
          missing.push(rel);
        }
      } else {
        const candidate = path.resolve(fallbackCwd || process.cwd(), expanded);
        if (!fs.existsSync(candidate)) unverified.push(rel);
      }
      continue;
    }
    const candidate = path.resolve(entryBaseRoot || fallbackCwd || process.cwd(), expanded);
    if (!fs.existsSync(candidate)) missing.push(rel);
  }
  return { missing, unverified };
}

export function queryLedger({
  stateDir,
  scope = "all",
  cwd = process.cwd(),
  limit = 10,
  minSessions = LIMITS.defaultMinSessionsToPromote,
  touchedFiles = [],
  pendingOnly = false,
  commit = null,
  commits = [],
  nowIso = new Date().toISOString(),
}) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`--limit must be a positive integer, got: ${limit}`);
  }
  if (!Number.isInteger(minSessions) || minSessions < 1) {
    throw new Error(`--min-sessions must be a positive integer, got: ${minSessions}`);
  }
  const resolvedDir = getStateDir(stateDir);
  const workspaceIdentity = resolveProjectIdentity(cwd);
  const project = scope === "global" ? null : workspaceIdentity;
  const queryBaseRoot = workspaceIdentity.root;
  const cleanTouched = uniqueShortList(touchedFiles, 200);
  const commitFilterList = uniqueShortList(
    [...(Array.isArray(commits) ? commits : []), ...(commit ? [commit] : [])]
      .map((c) => normalizeCommitHash(c))
      .filter(Boolean),
    50
  );
  const commitResolveCache = new Map();
  const resolveCommitInRoot = (root, sha) => {
    if (!root || !sha) return null;
    const key = `${root}|${sha}`;
    if (!commitResolveCache.has(key)) {
      commitResolveCache.set(key, resolveGitCommitFull(root, sha));
    }
    return commitResolveCache.get(key);
  };
  const scopesToLoad = [];
  if (scope === "project" || scope === "all") {
    scopesToLoad.push({
      scope: "project",
      filePath: path.join(resolvedDir, "projects", `${project.projectKey}.json`),
      baseRoot: project.root,
    });
  }
  if (scope === "global" || scope === "all") {
    scopesToLoad.push({
      scope: "global",
      filePath: path.join(resolvedDir, "global.json"),
      baseRoot: cwd,
    });
  }

  const readyCandidates = [];
  const activeCandidates = [];
  const rejectedKeys = [];
  const deferredItems = [];
  const followThrough = [];
  const knownGlobalRoots = readKnownProjectRoots(resolvedDir);

  for (const target of scopesToLoad) {
    const ledger = compactLedgerInPlace(readLedgerFile(target.filePath, target.scope, project), nowIso);
    for (const c of ledger.candidates) {
      const entryBase = target.scope === "global" ? c.baseRoot || null : target.baseRoot;
      const { missing: staleFiles, unverified: unverifiedFiles } = checkEntryFiles(
        c.relatedFiles,
        target.scope,
        entryBase,
        cwd,
        knownGlobalRoots
      );
      const item = {
        scope: target.scope,
        patternKey: c.patternKey,
        summary: c.summary,
        distinctSessions: Number(c.distinctSessions || c.sessions?.length || 1),
        safety: Boolean(c.safety),
        sessions: c.sessions || [],
        relatedFiles: c.relatedFiles || [],
        staleFiles,
        unverifiedFiles,
        lastSeen: c.lastSeen,
      };
      if (item.distinctSessions >= minSessions || item.safety) {
        readyCandidates.push(item);
      } else {
        activeCandidates.push(item);
      }
    }

    for (const d of ledger.decisions) {
      if (d.decision === "rejected") {
        rejectedKeys.push({
          scope: target.scope,
          patternKey: d.patternKey,
          summary: d.summary,
          decidedAt: d.decidedAt,
        });
      } else if (d.decision === "deferred") {
        const ageDays = Math.floor(daysBetween(d.decidedAt, nowIso));
        deferredItems.push({
          scope: target.scope,
          patternKey: d.patternKey,
          summary: d.summary,
          decidedAt: d.decidedAt,
          resurfaceReady: ageDays >= LIMITS.deferredResurfaceDays,
        });
      } else if (d.decision === "applied") {
        const filesToCheck = d.relatedFilesCleared
          ? []
          : d.relatedFiles?.length
            ? d.relatedFiles
            : parseTargetFileCandidates(d.target);
        const entryBase = target.scope === "global" ? d.baseRoot || null : target.baseRoot;
        const { missing: missingFiles, unverified: unverifiedFiles } = checkEntryFiles(
          filesToCheck,
          target.scope,
          entryBase,
          cwd,
          knownGlobalRoots
        );
        const matchedTouchedFiles = matchTouchedFiles(filesToCheck, cleanTouched, entryBase, queryBaseRoot);
        const matchedCommit =
          !commitFilterList.length ||
          commitFilterList.some((qc) =>
            commitMatches(d.commit, qc, (sha) => resolveCommitInRoot(queryBaseRoot, sha))
          );
        if (!matchedCommit) continue;
        followThrough.push({
          scope: target.scope,
          patternKey: d.patternKey,
          summary: d.summary,
          target: d.target,
          commit: d.commit || null,
          relatedFiles: d.relatedFiles || [],
          ...(cleanTouched.length ? { matchedTouchedFiles } : {}),
          decidedAt: d.decidedAt,
          missingFiles,
          unverifiedFiles,
          followThrough: d.followThrough || null,
        });
      }
    }
  }

  followThrough.sort((a, b) => String(b.decidedAt || "").localeCompare(String(a.decidedAt || "")));
  let filteredFollowThrough = followThrough;
  if (pendingOnly) {
    filteredFollowThrough = filteredFollowThrough.filter((f) => !f.followThrough);
  }
  if (cleanTouched.length) {
    filteredFollowThrough = filteredFollowThrough.filter((f) => (f.matchedTouchedFiles || []).length > 0);
  }
  return {
    stateDir: resolvedDir,
    project,
    ...(pendingOnly || cleanTouched.length || commitFilterList.length
      ? {
          filters: {
            pendingOnly: Boolean(pendingOnly),
            touchedFiles: cleanTouched,
            ...(commitFilterList.length === 1 ? { commit: commitFilterList[0] } : {}),
            ...(commitFilterList.length ? { commits: commitFilterList } : {}),
          },
        }
      : {}),
    limits: {
      minSessionsToPromote: minSessions,
      candidateTtlDays: LIMITS.candidateTtlDays,
      rejectedTtlDays: LIMITS.rejectedTtlDays,
      maxCandidatesPerScope: LIMITS.maxCandidatesPerScope,
      maxRelatedFiles: LIMITS.maxRelatedFiles,
    },
    followThrough: filteredFollowThrough.slice(0, limit),
    readyCandidates: readyCandidates.slice(0, limit),
    activeCandidates: activeCandidates.slice(0, limit),
    deferredItems: deferredItems.slice(0, limit),
    rejectedKeys,
  };
}

function formatQueryMarkdown(res) {
  const lines = ["# Retro Ledger Context", ""];
  if (res.project) {
    lines.push(`- Project: \`${res.project.name}\` (\`${res.project.projectKey}\`, root: \`${res.project.root}\`)`);
  }
  lines.push(`- State dir: \`${res.stateDir}\``);
  if (res.filters?.pendingOnly || res.filters?.touchedFiles?.length || res.filters?.commits?.length || res.filters?.commit) {
    const parts = [];
    if (res.filters.pendingOnly) parts.push("pendingOnly=true");
    const commitDisplay = res.filters.commits?.length
      ? res.filters.commits.join(", ")
      : res.filters.commit || "";
    if (commitDisplay) parts.push(`commit=${commitDisplay}`);
    if (res.filters.touchedFiles?.length) parts.push(`touch=${res.filters.touchedFiles.join(", ")}`);
    lines.push(`- Filters: ${parts.join(" | ")}`);
  }
  lines.push("");

  lines.push("## Follow-through (Recent Applied)");
  if (res.followThrough.length === 0) {
    lines.push("- None recorded in this scope.");
  } else {
    for (const f of res.followThrough) {
      const miss = f.missingFiles.length ? ` | missingFiles=${f.missingFiles.join(", ")}` : "";
      const unv = f.unverifiedFiles?.length ? ` | unverifiedFiles=${f.unverifiedFiles.join(", ")}` : "";
      const commitNote = f.commit ? ` | commit=${f.commit}` : "";
      const touchNote = f.matchedTouchedFiles?.length ? ` | matchedTouch=${f.matchedTouchedFiles.join(", ")}` : "";
      const prev = f.followThrough ? ` | prevCheck=${f.followThrough.status}` : "";
      lines.push(`- [${f.scope}] \`${f.patternKey}\`: ${f.summary} (target: \`${f.target || "n/a"}\`, at ${f.decidedAt}${commitNote}${touchNote}${miss}${unv}${prev})`);
    }
  }
  lines.push("");

  lines.push("## Candidates Ready to Promote");
  if (res.readyCandidates.length === 0) {
    lines.push("- None.");
  } else {
    for (const c of res.readyCandidates) {
      const stale = c.staleFiles.length ? ` | staleFiles=${c.staleFiles.join(", ")}` : "";
      const unv = c.unverifiedFiles?.length ? ` | unverifiedFiles=${c.unverifiedFiles.join(", ")}` : "";
      lines.push(`- [${c.scope}] \`${c.patternKey}\` (${c.distinctSessions} sessions${c.safety ? ", safety" : ""}): ${c.summary}${stale}${unv}`);
    }
  }
  lines.push("");

  lines.push("## Active Weak Candidates");
  if (res.activeCandidates.length === 0) {
    lines.push("- None.");
  } else {
    for (const c of res.activeCandidates) {
      lines.push(`- [${c.scope}] \`${c.patternKey}\` (${c.distinctSessions} sessions): ${c.summary}`);
    }
  }
  lines.push("");

  lines.push(`## Rejected Fingerprints (${res.rejectedKeys.length})`);
  for (const r of res.rejectedKeys.slice(0, 20)) {
    lines.push(`- [${r.scope}] \`${r.patternKey}\`: ${r.summary} (${r.decidedAt})`);
  }
  return `${lines.join("\n")}\n`;
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { files: [], touchedFiles: [], commits: [] };
  const knownFlags = new Set([
    "--safety",
    "--json",
    "--replace-files",
    "--pending-only",
    "--file",
    "--touch",
    "--commit",
    "--state-dir",
    "--scope",
    "--cwd",
    "--pattern-key",
    "--summary",
    "--session-id",
    "--decision",
    "--target",
    "--reason",
    "--status",
    "--note",
    "--limit",
    "--min-sessions",
    "--format",
    "--help",
    "-h",
  ]);
  const needVal = (flag, idx) => {
    const val = rest[idx];
    if (val === undefined || knownFlags.has(val)) throw new Error(`${flag} requires a value`);
    return val;
  };
  const needPositiveInt = (flag, idx) => {
    const raw = needVal(flag, idx);
    const num = Number(raw);
    if (!Number.isInteger(num) || num < 1) {
      throw new Error(`${flag} must be a positive integer, got: ${raw}`);
    }
    return num;
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--safety") opts.safety = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--replace-files") opts.replaceFiles = true;
    else if (arg === "--pending-only") opts.pendingOnly = true;
    else if (arg === "--file") opts.files.push(needVal(arg, ++i));
    else if (arg === "--touch") opts.touchedFiles.push(needVal(arg, ++i));
    else if (arg === "--commit") opts.commits.push(needVal(arg, ++i));
    else if (arg === "--state-dir") opts.stateDir = needVal(arg, ++i);
    else if (arg === "--scope") opts.scope = needVal(arg, ++i);
    else if (arg === "--cwd") opts.cwd = needVal(arg, ++i);
    else if (arg === "--pattern-key") opts.patternKey = needVal(arg, ++i);
    else if (arg === "--summary") opts.summary = needVal(arg, ++i);
    else if (arg === "--session-id") opts.sessionId = needVal(arg, ++i);
    else if (arg === "--decision") opts.decision = needVal(arg, ++i);
    else if (arg === "--target") opts.target = needVal(arg, ++i);
    else if (arg === "--reason") opts.reason = needVal(arg, ++i);
    else if (arg === "--status") opts.status = needVal(arg, ++i);
    else if (arg === "--note") opts.note = needVal(arg, ++i);
    else if (arg === "--limit") opts.limit = needPositiveInt(arg, ++i);
    else if (arg === "--min-sessions") opts.minSessions = needPositiveInt(arg, ++i);
    else if (arg === "--format") opts.format = needVal(arg, ++i);
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { command, opts };
}

const COMMAND_HELP = {
  "project-id": `Usage: retro-ledger.mjs project-id [--cwd <dir>]

Resolve projectKey, root, and remote for a workspace directory.

Options:
  --cwd <dir>        Working directory for project identity (default: cwd)`,
  query: `Usage: retro-ledger.mjs query [options]

Query recent applied decisions (follow-through), ready/active candidates, and rejected keys.

Options:
  --scope <scope>        project | global | all (default: all)
  --cwd <dir>            Working directory for project identity
  --state-dir <dir>      Override state dir (default: $YJX_RETRO_STATE_DIR or ~/.yjx-retro)
  --format <md|json>     Output format (default: md; --json also outputs JSON)
  --limit <n>            Max items per section (default: 10)
  --min-sessions <n>     Distinct-session promotion threshold (default: 2)
  --pending-only         Only return applied decisions whose followThrough is still null
  --commit <sha>         Filter followThrough by commit SHA or short prefix (repeatable)
  --touch <path>         Filter followThrough to decisions touching this file or directory (repeatable)

Example:
  node retro-ledger.mjs query --cwd /path/to/repo --pending-only --touch src/app.js --format json`,
  "record-candidate": `Usage: retro-ledger.mjs record-candidate --pattern-key <slug> --summary <text> --session-id <id> [options]

Idempotently record or increment a weak-signal candidate.

Required:
  --pattern-key <slug>   Stable slug identifying the recurring pattern
  --summary <text>       Concise summary (<= 200 chars recommended)
  --session-id <id>      Current session/thread ID for distinct-session counting

Options:
  --scope <scope>        project | global (default: project)
  --cwd <dir>            Working directory for project identity
  --file <path>          Related file path (repeatable)
  --replace-files        Replace stored relatedFiles instead of appending to existing ones
  --safety               Mark as high-risk safety item (promotes immediately)
  --state-dir <dir>      Override state dir

Example:
  node retro-ledger.mjs record-candidate --scope project --cwd /path/to/repo --pattern-key my-slug --session-id <id> --summary "短述"`,
  "record-decision": `Usage: retro-ledger.mjs record-decision --pattern-key <slug> --decision <applied|deferred|rejected> --summary <text> [options]

Record a user-confirmed decision (applied and rejected remove matching active candidate).

Required:
  --pattern-key <slug>   Stable slug for the decision
  --decision <value>     applied | deferred | rejected
  --summary <text>       Concise summary of the decision

Options:
  --target <text>        Target file(s) or artifact modified/considered
  --reason <text>        Rationale (especially for deferred/rejected)
  --session-id <id>      Session/thread ID
  --commit <sha>         Git commit SHA or short hash where this decision landed
  --file <path>          Related file path for staleness/follow-through checks (repeatable)
  --replace-files        Replace stored relatedFiles instead of appending to existing ones
  --scope <scope>        project | global (default: project)
  --cwd <dir>            Working directory for project identity
  --state-dir <dir>      Override state dir

Example:
  node retro-ledger.mjs record-decision --scope project --cwd /path/to/repo --pattern-key my-slug --decision applied --session-id <id> --summary "短述" --target "a.js" --file a.js`,
  "mark-followthrough": `Usage: retro-ledger.mjs mark-followthrough --pattern-key <slug> --status <verified|ineffective|missing> [options]

Update verification status on an existing applied decision.

Required:
  --pattern-key <slug>   Slug of an existing applied decision
  --status <value>       verified | ineffective | missing

Options:
  --note <text>          Verification note or evidence summary
  --scope <scope>        project | global (default: project)
  --cwd <dir>            Working directory for project identity
  --state-dir <dir>      Override state dir

Example:
  node retro-ledger.mjs mark-followthrough --scope project --cwd /path/to/repo --pattern-key my-slug --status verified --note "已生效"`,
};

function printHelp(command = null) {
  if (command && COMMAND_HELP[command]) {
    console.log(COMMAND_HELP[command]);
    return;
  }
  console.log(`Usage: retro-ledger.mjs <command> [options]

Commands:
  observations       List tracking summaries (--scope global|project, --pending-only, --pattern-key)
  observe            Upsert one sanitized JSON observation from stdin; project requires --cwd
  project-id         Resolve projectKey/root/remote for --cwd
  query              Query followThrough, ready/active candidates, and rejected fingerprints
  record-candidate   Idempotently record/increment a weak-signal candidate
  record-decision    Record applied|rejected|deferred decision (removes active candidate on applied/rejected)
  mark-followthrough Update verification status (verified|ineffective|missing) on an applied decision

Common options:
  --state-dir <dir>  Override state dir (default: $YJX_RETRO_STATE_DIR or ~/.yjx-retro)
  --scope <scope>    project | global | all (query defaults to all; writes default to project)
  --cwd <dir>        Working directory for project identity
  --format <md|json> Output format (query defaults to md)
  --limit <n>        query: max follow-through, candidate and deferred entries per list (default 10)
  --pending-only     query: only return unverified (null) followThrough entries
  --commit <sha>     Commit hash (record-decision: store; query: filter followThrough by SHA/prefix)
  --touch <path>     query: filter followThrough by touched file/directory (repeatable)
  --pattern-key <k>  Pattern slug (record-candidate / record-decision / mark-followthrough)
  --summary <text>   Summary text (record-candidate / record-decision)
  --session-id <id>  Session/thread ID (record-candidate / record-decision)
  --decision <val>   applied | deferred | rejected (record-decision)
  --status <val>     verified | ineffective | missing (mark-followthrough)
  --target <text>    Target file(s) (record-decision)
  --file <path>      Related file path, repeatable (record-candidate / record-decision)
  --replace-files    Replace existing relatedFiles instead of merging (record-candidate / record-decision)
  --note <text>      Verification note (mark-followthrough)
  --reason <text>    Decision reason (record-decision)
  --safety           High-risk safety flag (record-candidate)

Run "retro-ledger.mjs <command> --help" for command-specific details.`);
}

function main() {
  const { command, opts } = parseCliArgs(process.argv.slice(2));
  if (!command || opts.help || command === "--help" || command === "-h") {
    printHelp(command && !command.startsWith("-") ? command : null);
    return;
  }

  if (command === "observations" || command === "observe") {
    const row = command === "observe" ? JSON.parse(fs.readFileSync(0, "utf8").replace(/^\uFEFF/, "")) : undefined;
    console.log(JSON.stringify(observations(opts, row)));
    return;
  }
  let output;
  if (command === "project-id") {
    output = resolveProjectIdentity(opts.cwd || process.cwd());
    console.log(JSON.stringify(output, null, 2));
    return;
  }
  if (command === "query") {
    const res = queryLedger({
      stateDir: opts.stateDir,
      scope: opts.scope || "all",
      cwd: opts.cwd || process.cwd(),
      limit: Number.isFinite(opts.limit) ? opts.limit : 10,
      minSessions: Number.isFinite(opts.minSessions) ? opts.minSessions : LIMITS.defaultMinSessionsToPromote,
      touchedFiles: opts.touchedFiles,
      pendingOnly: Boolean(opts.pendingOnly),
      commits: opts.commits,
    });
    if (opts.json || opts.format === "json") console.log(JSON.stringify(res, null, 2));
    else process.stdout.write(formatQueryMarkdown(res));
    return;
  }
  if (command === "record-candidate") {
    const res = recordCandidate({
      stateDir: opts.stateDir,
      scope: opts.scope || "project",
      cwd: opts.cwd || process.cwd(),
      patternKey: opts.patternKey,
      summary: opts.summary,
      sessionId: opts.sessionId,
      relatedFiles: opts.files,
      replaceFiles: Boolean(opts.replaceFiles),
      safety: Boolean(opts.safety),
    });
    console.log(JSON.stringify({ ok: true, filePath: res.filePath, ...res.result }, null, 2));
    return;
  }
  if (command === "record-decision") {
    if (opts.commits.length > 1) {
      throw new Error("record-decision accepts at most one --commit value");
    }
    const res = recordDecision({
      stateDir: opts.stateDir,
      scope: opts.scope || "project",
      cwd: opts.cwd || process.cwd(),
      patternKey: opts.patternKey,
      decision: opts.decision,
      summary: opts.summary,
      target: opts.target,
      reason: opts.reason,
      sessionId: opts.sessionId,
      relatedFiles: opts.files,
      replaceFiles: Boolean(opts.replaceFiles),
      commit: opts.commits[0] || null,
    });
    console.log(JSON.stringify({ ok: true, filePath: res.filePath, ...res.result }, null, 2));
    return;
  }
  if (command === "mark-followthrough") {
    const res = markFollowThrough({
      stateDir: opts.stateDir,
      scope: opts.scope || "project",
      cwd: opts.cwd || process.cwd(),
      patternKey: opts.patternKey,
      status: opts.status,
      note: opts.note,
    });
    console.log(JSON.stringify({ ok: true, filePath: res.filePath, ...res.result }, null, 2));
    return;
  }
  throw new Error(`Unknown command: ${command}`);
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
    console.error(`retro-ledger: ${err.message}`);
    process.exit(1);
  }
}
