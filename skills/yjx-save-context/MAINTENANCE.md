# yjx-save-context Maintenance Notes

## Purpose

The skill creates a temporary, independently usable continuation for unfinished work. It preserves enough semantics to resume safely while keeping phase and authorization unchanged.

Its optimization target is **minimum sufficient continuation**:

- **Minimum** keeps one semantic home, references stable sources, and excludes context that cannot affect resumption.
- **Sufficient** preserves implementation-critical decisions, closed branches, corrections, evidence, and authorization that a fresh agent cannot safely infer.

This differs from a general conversation summary. Sufficiency comes before pruning: a shorter file that loses a decision boundary or reopens settled alternatives has failed. Remove repetition and dead metadata without weakening a fresh agent's ability to continue correctly.

## Design decisions

- **Single control point:** phase, authorization, active work, and next permitted action appear together at the top. Saving neither grants nor revokes permission; potentially confusing old control information is explicitly historical or superseded, without changing the substantive agreement or original artifacts. Bare invocation covers both in-session compaction and new-session recovery; optional arguments are routed by their actual meaning so task focus and new constraints are preserved while save-trigger remarks (such as preparing to compact or switch sessions) do not become the task phase or next action unless the task itself is about compaction or handoff. Sending the recovery prompt clears a pure pause waiting for the user to say continue, without substituting for an unanswered decision, formal contract approval, or missing implementation authorization (if waiting on those, the next permitted action re-presents the pending item and waits).
- **Evidence-backed sufficiency:** goal, scope, constraints, acceptance, progress, and action boundaries are coverage checks, not mandatory sections. Decisions, completed work, verified results, and unknown outcomes remain distinct; saving does not run task verification.
- **Authority plus delta:** use the current authoritative artifact or consolidated content once, then carry only subsequent changes and missing continuation facts.
- **Decision closure:** compact ledgers preserve the names and closure conditions of rejected branches without reproducing full question cards.
- **Source-agnostic continuation:** the skill recognizes useful contracts, plans, and issue records semantically. It has no fixed dependency on an upstream alignment skill or downstream implementation workflow.
- **Triggered references:** a path earns space by naming why and when it must be read. Established later-stage dependencies, including skills, remain available without immediate loading or implied execution permission. Existing version cues may signal changes; agents resolve routine discrepancies from known sources without a new verification workflow or delegating checks to the user.
- **Decision-bearing evidence:** evidence travels when it supports a decision, unresolved item, acceptance condition, or expensive-to-recover fact. Stable evidence stays at its authoritative location.
- **Ephemeral runtime state:** observations carry time and recheck expectations. Dead handles carry no continuation value. Cancel obsolete running background subagents before saving (or mark them obsolete with an explicit ignore rule if the host cannot cancel them), and record task ID, purpose, and late-callback handling for any live background subagent intentionally kept across handoff.
- **Operating-system temporary storage:** continuation artifacts stay in a cross-run persistent operating-system temporary directory outside the workspace, avoiding host-injected per-run or per-process ephemeral directories (such as `.t3/userdata/*-tmp/.../run-*`) that override process `TEMP`/`TMP` and `GetTempPath()`/`os.tmpdir()`. When process temp variables point to a run-scoped directory, resolve the persistent user or system OS temp directory (`[Environment]::GetEnvironmentVariable('TEMP', 'User')` or `$env:LOCALAPPDATA\Temp` on Windows, or a non-run-scoped system temp directory on POSIX), and report failure rather than falling back to the run-scoped directory or workspace if unresolvable or unwritable. Record the original working directory and save time, and identify the temporary lifetime. The returned copyable recovery prompt stays concise: it carries the resolved absolute path of the continuation file and the concrete recovery action aligned with the control block (retaining any explicit `$<skill-name>` mention needed by that next action, while excluding finished save skills and unapproved downstream implementation skills), without repeating the original working directory or internal governance rules already inside the file.
- **Progress after saving:** A continuation captures the save time. When later progress is evident, verify it through known sources and update the next action within current authority. Reuse results or await accessible work. Inaccessible tasks may still be running. Repeat work only when necessary, safe, authorized, and no result can be reused. Never retry a side effect with unknown execution status.
- **Compaction and new-session baseline:** for task history up to the save time, the continuation file and its referenced authoritative sources take precedence over a host's lossy automatic compaction summary so settled decisions and closed alternatives are not reopened by summary compression alone, while post-save explicit user instructions, authorization changes, current workspace governance, and rechecked mutable states remain active.
- **Natural body structure:** only the control block is fixed. The preserved contract, diagram, table, or prose keeps the organization that carries its meaning.
- **Low-overhead saving by default:** every invocation organizes and checks the minimum sufficient continuation before writing, without a separate emergency mode or a hard length cap that could discard critical content. Saving uses existing context; it does not actively compact, revisit long history, rerun task verification, expand referenced sources in full, or dispatch extra semantic review. Only safety-critical gaps justify a narrow lookup in known sources; unresolved gaps travel with the known state rather than an unsupported completeness claim. Necessary temporary-path resolution and existing background-task disposal still apply.
- **Shared persistence:** Discover yjx-context-guard through the host. Its continuity rules and script own inheritance, exact edits and independent export. A successful save needs no redundant disk check. Only resolve ambiguous results narrowly without echoing the body.
- **Compaction boundary:** the skill minimizes avoidable context consumption but cannot guarantee that a host will not compact automatically. Known losses during saving are disclosed rather than reconstructed as confirmed decisions or authorization; changing host compaction settings is outside this flow.
- **Semantic boundary:** The agent checks meaning before writing. Mechanical inheritance and version checks do not establish semantic completeness. No watcher or second full readback.
- **Invocation and latency boundary (`disable-model-invocation: true`):** this flag intentionally prevents automatic triggering so saving only runs when requested. In T3 Code Antigravity ACP, manual `$yjx-save-context` or non-leading `/yjx-save-context` mentions arrive as plain text without automatic skill-path injection, and high-context sessions (e.g., ~340k tokens) incur substantial per-turn latency (~35–49s/turn) that dominates total save duration over continuation body generation (~28s). Do not remove `disable-model-invocation: true` just to save a path lookup or truncate minimum sufficient continuation content to chase speed; keep context lean and avoid unnecessary turns instead.

## Static Review Examples

Use these examples to inspect the instructions and available continuation artifacts under the repository [Skill verification policy](../../AGENTS.md#skill-verification). They are not inputs for simulated saving/resumption runs, runtime headings, or a questionnaire.

| Situation | Expected result |
| --- | --- |
| A proposal is awaiting final approval | The control block says approval and implementation authorization are still pending; the successor resumes that confirmation. |
| Implementation was authorized with a prohibition on committing | The successor retains implementation permission and the prohibition, without asking for the same authorization again. |
| A design was selected, an edit was made, and its verification has not run | The continuation distinguishes the decision, completed edit, and unverified result; saving neither invents a pass nor runs task verification. |
| A user selected one option from several consequential alternatives | The selected decision remains complete; closed alternatives, decisive closure reason, and applicable reopening condition appear in compact form. |
| A full user-confirmed contract exists only in the conversation | The contract is carried once as the authoritative content, with later corrections added as deltas. |
| A current stable plan or issue already owns the full contract | The continuation references it with purpose and loading trigger, and carries only missing continuation state. |
| Context is nearly exhausted when saving is invoked | The default flow checks existing content before writing and promptly returns the path and recovery prompt, without a full-body tool response, long-history lookup, task revalidation, or extra semantic reviewer; critical continuation facts remain intact. |
| A local script reads the saved file to compare it with the intended content | It returns only status, path, and concise errors. The model does not receive the body, and a successful comparison is not presented as a semantic review. |
| A required reference has no known access result | Only a safety-critical gap triggers a narrow lookup; unavailable or unverified necessary sources are disclosed without expanding every source in full. |
| The write tool reports a failure | Only the specific write error receives a minimal repair; an unresolved failure is reported without claiming a successful save. |
| The latest assistant response conflicts with a later user correction | The correction is active and the superseded statement is excluded or identified only when needed to explain closure. |
| A carried contract contains old authorization or next-action text | Confusable old control information is explicitly historical or superseded by the control block; the substantive agreement and original artifact stay unchanged. |
| The current step is confirmation and a later implementation skill was already selected | The skill reference survives with its loading trigger; only confirmation inputs are immediate requirements, and listing the skill grants no execution permission. |
| A critical reference has a known version cue and a later change | The cue is a lightweight signal; the agent resolves the discrepancy from known sources and corrects only the continuation, without changing confirmed decisions or sending routine checks to the user. |
| A reference has no version cue, or a discrepancy cannot be resolved | No mandatory version field, fingerprinting, or snapshot workflow is introduced; unsupported conclusions stay unknown. |
| Quantitative evidence determines a decision or acceptance condition | The relevant result travels with enough source or counting detail to review it. |
| A review may change the next action after saving | Only in such cases, name the pending work and its impact in one sentence and advise saving again before clearing if the original session acts on the result. |
| The original session already incorporated the review | Use the updated proposal and skip completed work. Check known artifacts if the original task is inaccessible. |
| An external write has no visible completion notice | Verify its execution status before any retry. Loss of access alone cannot establish failure. |
| A cancelled subagent produced no result | The file states that no result is available and what remains undone; expired identifiers are omitted. |
| A live background task can still be inspected independently | The file preserves its observed status, task ID, purpose, inspection method, and late-callback handling so a successor distinguishes it from new user input. |
| An obsolete background subagent is still running when saving | Cancel it before saving so late callbacks do not wake a later run; if cancellation is unsupported, record it explicitly as obsolete and to be ignored. |
| Mutable repository or service state was checked | The file records the observation time and requires a fresh check before action. |
| The working directory already contains `tmp/` | The continuation still goes to the operating system temporary directory. |
| The operating system temporary directory cannot be resolved or written | The operation reports failure without claiming a saved file or using the workspace as fallback. |
| Host runtime overrides process `TEMP`/`TMP` and `GetTempPath()` to a per-run directory (e.g. `.t3/userdata/antigravity-tmp/.../run-*`) while user `TEMP` points to `AppData\Local\Temp` | The continuation skips the run-scoped directory, resolves and writes to the persistent user OS temp directory, or fails without falling back to the run dir or workspace. |
| The user invokes the skill with a remark explaining they plan to compact or switch sessions | The control block records the actual task phase and next permitted task action rather than treating save/compaction mechanics as task state (unless the task itself is about compaction or handoff). |
| The continuation file is read in the same session after host compaction | The continuation file and its authoritative references govern pre-save task history over the host's automatic compaction summary, while post-save explicit instructions, authorization changes, current workspace rules, and rechecked mutable states still apply; the recovery prompt carries the resolved absolute path of the continuation file and the concrete recovery action (including any active `$<skill-name>` needed by that action) without repeating the workspace path. |
| Current workspace rules or repository state contradict a recorded decision | The successor reports the conflict before changing settled choices and follows current workspace governance. |
| The host loses context before saving finishes | The file states the recovery gap and avoids claiming complete preservation. |

## Review method

During skill maintenance, review the runtime instructions and, when available, continuation artifacts from actual user interactions against their authoritative sources. Inspect whether decisions, corrections, authorization, references, evidence, and background work remain explicit and consistent. Do not generate simulated conversations or run saving/successor agents as behavioral tests.

Review sufficiency first, then economy:

1. The instructions and available artifact preserve the task, evidence-backed progress, remaining gaps, closed decisions, and action boundaries explicitly or through accessible references, without depending on the old session.
2. Repetition and irrelevant material are removed without losing continuation-critical meaning; sentence-by-sentence irreducibility is not an acceptance condition.

Repository discovery checks can verify skill placement and frontmatter. Static review can identify omissions and inconsistencies, but neither establishes reliable agent behavior.
