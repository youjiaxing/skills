#!/usr/bin/env node
/**
 * Zero-token static health precheck for agent rule files and skills.
 * Flags dead relative markdown links, dead heading anchors across SKILL.md and
 * references/*.md, frontmatter mismatches, and size/line budget warnings.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_RULE_BYTES_WARN = 20_000;
const DEFAULT_RULE_BYTES_CAP = 24_000;
const DEFAULT_SKILL_LINES_WARN = 500;
const DEFAULT_SKILL_CHARS_WARN = 6_000;
const DEFAULT_REF_CHARS_WARN = 8_000;
const DEFAULT_SKILL_REFS_TOTAL_WARN = 24_000;
const DEFAULT_LINE_CHARS_WARN = 280;
const DEFAULT_AUTO_DESC_CHARS_WARN = 130;
const DEFAULT_MANUAL_DESC_CHARS_WARN = 140;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function countChars(text) {
  return [...text].length;
}

function collectReferenceFiles(refRoot, out) {
  if (!fs.existsSync(refRoot)) return;
  let entries;
  try {
    entries = fs.readdirSync(refRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(refRoot, ent.name);
    if (ent.isDirectory()) {
      collectReferenceFiles(full, out);
    } else if ((ent.isFile() || ent.isSymbolicLink()) && ent.name.endsWith(".md")) {
      out.push({ filePath: full, kind: "reference" });
    }
  }
}

function collectRuleAndSkillFiles(rootDir) {
  const files = [];
  const topCandidates = ["AGENTS.md", "CLAUDE.md", path.join("prompts", "AGENTS.md")];
  for (const rel of topCandidates) {
    const full = path.join(rootDir, rel);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      files.push({ filePath: full, kind: "rule" });
    }
  }

  for (const skillBase of [path.join(rootDir, "skills"), path.join(rootDir, ".agents", "skills"), path.join(rootDir, ".claude", "skills")]) {
    if (!fs.existsSync(skillBase)) continue;
    let entries;
    try {
      entries = fs.readdirSync(skillBase, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const skillDir = path.join(skillBase, ent.name);
      const skillFile = path.join(skillDir, "SKILL.md");
      if (fs.existsSync(skillFile)) {
        files.push({ filePath: skillFile, kind: "skill", dirName: ent.name });
      }
      collectReferenceFiles(path.join(skillDir, "references"), files);
    }
  }
  return files;
}

function stripScalarComment(line) {
  return line.replace(/(?:^|[ \t]+)#.*$/, "").trimEnd();
}

function foldScalar(text) {
  // YAML folds one line break to a space and a run of blank lines to line breaks.
  return text.replace(/\n(\n*)/g, (_, blanks) => blanks || " ");
}

function inlineScalar(parts) {
  const raw = parts.map((line) => line.trim()).join("\n").trim();
  const single = raw.match(/^'((?:''|[^'])*)'[ \t]*(?:#.*)?$/);
  if (single) return foldScalar(single[1]).replace(/''/g, "'");
  const double = raw.match(/^"((?:\\[\s\S]|[^"\\])*)"[ \t]*(?:#.*)?$/);
  if (double) {
    const value = foldScalar(double[1].replace(/\\\n/g, ""));
    try {
      return JSON.parse(`"${value.replaceAll("\n", "\\n")}"`);
    } catch {
      // Quoted YAML also permits escapes outside JSON; this is a budget estimate.
      return value;
    }
  }
  return plainScalar(parts);
}

function plainScalar(parts) {
  return foldScalar(parts.map((line) => stripScalarComment(line.trim())).join("\n").trim());
}

function parseFrontmatter(text) {
  const m = text.match(FRONTMATTER);
  if (!m) return null;
  const meta = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const [, key, val] = kv;
    if (!["name", "description", "disable-model-invocation"].includes(key)) continue;

    // Read only these top-level scalars; keep the standalone checker dependency-free.
    const block = stripScalarComment(val).match(/^([>|])(?:(?:[1-9][+-]?)|(?:[+-][1-9]?))?$/);
    const parts = block ? [] : [val];
    const explicitIndent = block?.[0].match(/[1-9]/)?.[0];
    let indent = explicitIndent ? Number(explicitIndent) : undefined;
    while (i + 1 < lines.length) {
      const next = lines[i + 1];
      if (!next.trim()) {
        parts.push("");
        i++;
        continue;
      }
      const spaces = next.match(/^ */)[0].length;
      if (spaces === 0 || (indent !== undefined && spaces < indent)) break;
      if (block) indent ??= spaces;
      parts.push(lines[++i].slice(indent ?? 0));
    }
    if (key === "disable-model-invocation") {
      meta[key] = !block && /^(?:true|True|TRUE)$/.test(plainScalar(parts));
      continue;
    }
    if (!block) {
      meta[key] = inlineScalar(parts).trim();
      continue;
    }
    const content = parts.join("\n").trimEnd();
    // Keep line breaks around indented content; fold only adjacent ordinary lines.
    meta[key] = block[1] === ">"
      ? content.replace(/^([^ \t\n][^\n]*)\n(\n*)(?=[^ \t\n])/gm, (_, line, blanks) => line + (blanks || " ")).trim()
      : content.trimStart();
  }
  return meta;
}

function tableCells(line) {
  const cells = [];
  let start = 0;
  for (const match of line.matchAll(/\\.|\|/g)) {
    if (match[0] !== "|") continue;
    cells.push(line.slice(start, match.index).trim());
    start = match.index + 1;
  }
  if (cells.length === 0) return null;
  cells.push(line.slice(start).trim());
  if (line.startsWith("|")) cells.shift();
  if (line.endsWith("|") && start === line.length) cells.pop();
  return cells;
}

const preserveLines = (match) => "\n".repeat(match.split(/\r?\n/).length - 1);

function stripCodeBlocksAndComments(text) {
  let fence;
  return text.replace(/<!--[\s\S]*?-->/g, preserveLines).split(/\r?\n/).map(line => {
    const content = line.replace(/^(?: {0,3}>[ \t]?)+/, "");
    const quoted = content !== line;
    if (fence?.quoted && !quoted) fence = undefined;
    const marker = content.trim().match(/^(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && quoted === fence.quoted && marker[1].startsWith(fence.opener) && !marker[2].trim()) fence = undefined;
      return "";
    }
    // Backtick info strings cannot contain backticks (e.g. an inline code span).
    if (!marker || (marker[1][0] === "`" && marker[2].includes("`"))) return line;
    fence = { opener: marker[1], quoted };
    return "";
  }).join("\n");
}

function denseProseStats(text) {
  const lines = stripCodeBlocksAndComments(text.replace(FRONTMATTER, preserveLines)).split("\n");
  const separator = /^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/;
  const blockStart = /^(?:#{1,6}(?:\s|$)|>|(?:[-+*]|\d{1,9}[.)])(?:\s|$)|(?:(?:-\s*){3,}|(?:_\s*){3,}|(?:\*\s*){3,})$|<\/?(?:div|p|table|pre|section|ul|ol|blockquote)\b)/i;
  let inTable = false;
  let count = 0;
  let max = 0;
  let line = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    // Keep visible text in tables; delimiter rows are formatting only.
    if (!trimmed || blockStart.test(trimmed)) inTable = false;
    if (!trimmed || separator.test(trimmed)) {
      continue;
    }
    // Link destinations count toward file size, not the density of the visible paragraph.
    const displayed = trimmed.replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1");
    const cells = tableCells(displayed);
    const next = lines[i + 1]?.trim() ?? "";
    const tableHeader = !inTable && cells && !blockStart.test(trimmed) && separator.test(next)
      && (tableCells(next)?.length ?? 1) === cells.length;
    if (tableHeader) inTable = true;
    // A body row without pipes still occupies the first cell of an open table.
    const visible = inTable ? (cells ?? [displayed]).join(" ").replace(/\\([\\|])/g, "$1") : displayed;
    const chars = countChars(visible);
    if (chars > DEFAULT_LINE_CHARS_WARN) {
      count++;
      if (chars > max) {
        max = chars;
        line = i + 1;
      }
    }
    if (tableHeader) i++; // Delimiter row just matched, including a single-column delimiter.
  }
  return { count, max, line };
}

function toGfmBaseSlug(rawHeading) {
  // Match GitHub-slugger behavior: preserve intraword '_' (e.g. snake_case/filenames in code spans)
  // and preserve 1:1 spaces as '-' after stripping punctuation (e.g. "a / b" -> "a--b").
  return rawHeading
    .replace(/\s+#+\s*$/, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/[*~]/g, "")
    .replace(/(^|[^\p{L}\p{N}])_+|_+([^\p{L}\p{N}]|$)/gu, "$1$2")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/ /g, "-");
}

function getMarkdownAnchors(filePath, cache) {
  if (cache.has(filePath)) return cache.get(filePath);
  const raw = fs.readFileSync(filePath, "utf8");
  const cleaned = stripCodeBlocksAndComments(raw);
  const counts = new Map();
  const anchors = new Set();
  for (const line of cleaned.split(/\r?\n/)) {
    // Explicit HTML anchors do not affect GFM's duplicate heading suffixes.
    const prose = /^(?: {4}|\t)/.test(line) ? "" : line.replace(/(`+).*?\1/g, "");
    for (const [tag] of prose.matchAll(/<a\s+[^>]*>/gi)) {
      for (const [, value] of tag.matchAll(/\s(?:id|name)\s*=\s*["']([^"']+)["']/gi)) {
        anchors.add(value.toLowerCase());
      }
    }
    const m = line.match(/^#{1,6}\s+(.+?)\s*$/);
    if (!m) continue;
    const base = toGfmBaseSlug(m[1]);
    if (!base) continue;
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  cache.set(filePath, anchors);
  return anchors;
}

function decodeHash(hash) {
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

function checkRelativeLinks(text, filePath, rootDir, anchorCache) {
  const issues = [];
  const cleaned = stripCodeBlocksAndComments(text);
  const baseDir = path.dirname(filePath);
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
  let m;
  while ((m = linkRe.exec(cleaned)) !== null) {
    const rawTarget = m[1].trim();
    let target = rawTarget;
    if (!target || /^(https?:|mailto:|t3-citation:|file:\/\/)/i.test(target)) continue;
    if (/^(?:link|url|<[^>]+>)$/i.test(target)) continue;
    if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);

    const hashIdx = target.indexOf("#");
    const rawHash = hashIdx >= 0 ? target.slice(hashIdx + 1).trim() : "";
    const filePart = (hashIdx >= 0 ? target.slice(0, hashIdx) : target).replace(/:\d+(?::\d+)?$/, "").trim();

    let resolvedTarget = null;
    if (!filePart) {
      if (!rawHash) continue;
      resolvedTarget = filePath;
    } else {
      const resolvedFromFile = path.resolve(baseDir, filePart);
      const resolvedFromRoot = path.resolve(rootDir, filePart);
      if (fs.existsSync(resolvedFromFile)) resolvedTarget = resolvedFromFile;
      else if (fs.existsSync(resolvedFromRoot)) resolvedTarget = resolvedFromRoot;
      else {
        issues.push({ type: "dead_link", detail: `Missing target: ${rawTarget}` });
        continue;
      }
    }

    if (rawHash && resolvedTarget.toLowerCase().endsWith(".md") && !/^L\d+(?:-L?\d+)?$/i.test(rawHash)) {
      const expectedAnchor = decodeHash(rawHash).toLowerCase();
      const anchors = getMarkdownAnchors(resolvedTarget, anchorCache);
      if (!anchors.has(expectedAnchor)) {
        issues.push({ type: "dead_anchor", detail: `Missing anchor '#${rawHash}' in '${path.relative(rootDir, resolvedTarget).replace(/\\/g, "/")}'` });
      }
    }
  }
  return issues;
}

export function runHealthCheck({ rootDir = process.cwd(), extraFiles = [] } = {}) {
  const absRoot = path.resolve(rootDir);
  const targets = collectRuleAndSkillFiles(absRoot);
  for (const f of extraFiles) {
    const abs = path.resolve(absRoot, f);
    if (fs.existsSync(abs)) targets.push({ filePath: abs, kind: "rule" });
  }

  const findings = [];
  if (targets.length === 0) {
    findings.push({ path: ".", severity: "error", type: "no_targets", detail: "No supported files found. Check --root or pass --extra for a rule file." });
  }
  const inspected = [];
  const anchorCache = new Map();
  const skillRefTotals = new Map();

  for (const item of targets) {
    const raw = fs.readFileSync(item.filePath, "utf8");
    const bytes = Buffer.byteLength(raw, "utf8");
    const chars = countChars(raw);
    const lines = raw.split(/\r?\n/).length;
    const relPath = path.relative(absRoot, item.filePath).replace(/\\/g, "/");
    inspected.push({ path: relPath, kind: item.kind, bytes, chars, lines });

    const linkIssues = checkRelativeLinks(raw, item.filePath, absRoot, anchorCache);
    for (const issue of linkIssues) {
      findings.push({ path: relPath, severity: "error", type: issue.type, detail: issue.detail });
    }

    const density = denseProseStats(raw);
    if (density.count > 0) {
      findings.push({
        path: relPath,
        severity: "warn",
        type: "dense_line",
        detail: `${density.count} prose line(s) > ${DEFAULT_LINE_CHARS_WARN} chars (max ${density.max} chars at L${density.line})`,
      });
    }

    if (item.kind === "reference") {
      if (chars > DEFAULT_REF_CHARS_WARN) {
        findings.push({
          path: relPath,
          severity: "warn",
          type: "ref_long",
          detail: `${chars} chars (> ${DEFAULT_REF_CHARS_WARN} chars reference guideline; split or trim)`,
        });
      }
      const refIdx = relPath.indexOf("/references/");
      if (refIdx > 0) {
        const skillKey = relPath.slice(0, refIdx);
        skillRefTotals.set(skillKey, (skillRefTotals.get(skillKey) ?? 0) + chars);
      }
      continue;
    }

    if (item.kind === "skill") {
      const fm = parseFrontmatter(raw);
      const manualOnly = fm?.["disable-model-invocation"] === true;
      if (!fm || !fm.name || !fm.description) {
        findings.push({ path: relPath, severity: "error", type: "frontmatter_missing", detail: "Missing YAML frontmatter name or description" });
      } else {
        if (item.dirName && fm.name !== item.dirName) {
          findings.push({ path: relPath, severity: "warn", type: "name_mismatch", detail: `Frontmatter name '${fm.name}' != directory '${item.dirName}'` });
        }
        const descCap = manualOnly ? DEFAULT_MANUAL_DESC_CHARS_WARN : DEFAULT_AUTO_DESC_CHARS_WARN;
        const descChars = countChars(fm.description);
        if (descChars > descCap) {
          findings.push({
            path: relPath,
            severity: "warn",
            type: "desc_long",
            detail: `description ${descChars} chars (> ${descCap} chars frontmatter ${manualOnly ? "manual-only" : "default"} guideline)`,
          });
        }
      }
      if (lines > DEFAULT_SKILL_LINES_WARN) {
        findings.push({ path: relPath, severity: "warn", type: "skill_long", detail: `${lines} lines (> ${DEFAULT_SKILL_LINES_WARN} line progressive-disclosure guideline)` });
      }
      if (chars > DEFAULT_SKILL_CHARS_WARN) {
        findings.push({
          path: relPath,
          severity: "warn",
          type: "skill_chars_warn",
          detail: `${chars} chars (> ${DEFAULT_SKILL_CHARS_WARN} chars SKILL.md budget; move branch details to references/)`,
        });
      }
      if (bytes > DEFAULT_RULE_BYTES_CAP) {
        findings.push({
          path: relPath,
          severity: manualOnly ? "info" : "warn",
          type: "size_over_24kb",
          detail: `${bytes} bytes (> ${DEFAULT_RULE_BYTES_CAP}B; ${manualOnly ? "manual-only skill" : "consider splitting to references/"})`,
        });
      }
    } else if (bytes > DEFAULT_RULE_BYTES_CAP) {
      findings.push({ path: relPath, severity: "error", type: "rule_over_cap", detail: `${bytes} bytes (> ${DEFAULT_RULE_BYTES_CAP}B Antigravity rule cap, risks truncation)` });
    } else if (bytes > DEFAULT_RULE_BYTES_WARN) {
      findings.push({ path: relPath, severity: "warn", type: "rule_near_cap", detail: `${bytes} bytes (approaching ${DEFAULT_RULE_BYTES_CAP}B rule cap)` });
    }
  }

  for (const [skillKey, totalChars] of skillRefTotals.entries()) {
    if (totalChars > DEFAULT_SKILL_REFS_TOTAL_WARN) {
      findings.push({
        path: `${skillKey}/references`,
        severity: "warn",
        type: "skill_refs_bloat",
        detail: `total references ${totalChars} chars (> ${DEFAULT_SKILL_REFS_TOTAL_WARN} chars guideline)`,
      });
    }
  }

  return {
    rootDir: absRoot,
    filesChecked: inspected.length,
    inspected,
    findings,
  };
}

function formatMarkdown(res) {
  const lines = [
    "# Rule & Skill Static Health Check",
    "",
    `- Root: \`${res.rootDir}\``,
    `- Files checked: **${res.filesChecked}** | Findings: **${res.findings.length}**`,
    "",
  ];
  if (res.findings.length === 0) {
    lines.push("No dead links, frontmatter errors, or budget warnings found.");
  } else {
    for (const f of res.findings) {
      lines.push(`- [${f.severity.toUpperCase()}] \`${f.path}\` (${f.type}): ${f.detail}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function parseCliArgs(argv) {
  const opts = { extraFiles: [], failOnError: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") opts.rootDir = argv[++i];
    else if (a === "--extra") opts.extraFiles.push(argv[++i]);
    else if (a === "--format") opts.format = argv[++i];
    else if (a === "--fail-on-error") opts.failOnError = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log("Usage: health-check.mjs [--root <repo>] [--extra <file> ...] [--format md|json] [--fail-on-error]");
    return;
  }
  const res = runHealthCheck(opts);
  if (opts.format === "json") console.log(JSON.stringify(res, null, 2));
  else process.stdout.write(formatMarkdown(res));
  if (res.filesChecked === 0 || (opts.failOnError && res.findings.some((f) => f.severity === "error"))) {
    process.exit(1);
  }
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
    console.error(`health-check: ${err.message}`);
    process.exit(1);
  }
}
