# Repository Maintenance

## Project-Local Skills

Repository-only maintenance skills live in `.agents/skills/`; `.claude/skills/`
may link to the same sources. They are separate from the public `skills/` tree.
For a manually requested upstream change review, use the installed
`yjx-upstream-review` entrypoint through the host's skill discovery mechanism.
This pointer does not schedule or automatically invoke the review.

## Skill Verification

Do not create, retain, or run simulated-conversation behavioral tests for skill
prompts. This includes synthetic user/assistant dialogues, scripted role-play,
and model- or mock-driven evaluations of how an agent responds to those dialogues.
Remove existing tests and requirements of this kind when encountered.

Write functional tests only for critical core code: code with irreversible or
externally visible effects, or logic whose failure is easy to miss by hand.
Credentials and secrets, external protocols, persistence and state migration,
deletion or overwrite, outbound sends, and concurrency or retry semantics qualify.
Do not add tests for prompts, copy, YAML/JSON field presence, path joining,
directory layout, one-glance helpers, or display-only output, and remove existing
tests that cover only those cases.

Use static document review, consistency checks, and packaging/link validation for
skill maintenance; retrospectives of actual user interactions remain allowed.
These checks do not establish that a prompt reliably produces the intended agent
behavior.
When changes touch only Markdown, prompt, or maintenance documents without
modifying executable scripts or link/mount logic, run only static checks on the
changed documents (`npm run check` for links/anchors/frontmatter/budget and
public-repo hygiene, plus `git diff --check`; use `npm run check:all` for a
full-repo hygiene scan) rather than the full `npm test` suite; when script
changes require tests, run `node --test <target-test-file>` for the affected
module first.

## Reviewing yjx-* skills

All current and future `yjx-*` skills, including the review tools themselves,
are eligible for user-initiated review under the
[shared effectiveness criteria](skills/yjx-retro/references/effectiveness.md).
When adding or substantially changing one, identify the expected benefit,
plausible harm and evidence from real work that would distinguish them.
Keep general criteria shared. Add or update `references/retro.md` only for
skill-specific evidence or counterexamples. Keep it out of routine execution.
Review may recommend narrowing, merging, disabling or removing a skill.
Applying such changes requires separate authorization.

## Subagent Context Isolation in Skills

For ordinary delegation, include this instruction at the dispatch site:
`Start every subagent with a fresh context window (do not fork the current conversation).`
Keep independent reviews, blind tests and other bias-sensitive tasks isolated.

For read-only recovery of the current task’s history, allow the investigator
to inherit the conversation when authorized and supported. Keep this exception
separate from independent review. Refer to `yjx-context-guard` for retrieval
and provider selection rather than duplicating its routing rules.

## Cross-Skill Invocation

Refer to another skill by its registered name and locate its installed entrypoint
through the host's skill discovery mechanism. Resolve that skill's scripts and
references from the returned installation location; do not assume sibling skill
directories or machine-specific paths. Relative references within the same skill
package remain valid. If a required skill is unavailable, report the missing
dependency rather than guessing its path or copying its workflow.

## Model Media Inputs

Allow only lightweight, one-off image checks directly through the host. Use
`yjx-media-reading` before opening a large or high-resolution image or when
size or count is unknown. Judge the whole
task before opening files. For sustained screenshots, batches, long-image
tiles, animation, audio or video, default to isolated observation through
the installed `yjx-media-reading` skill. Declare that dependency at the read
site. Reuse its preparation, tiling, clipping and read-only dispatch rules.
Only bring back selected stills for necessary primary judgement when permitted.
If isolation is required but unavailable, report the gap.

Keep source acquisition, authority, evidence requirements, delivery and
post-action checks with the caller. For dense text and long images, load
ordered tiles together at original resolution (use `detail: "original"` when
supported). Do not print raw media payloads. Distinguish verified local files,
observed frames, continuous playback and audible intervals. Static checks do
not establish runtime isolation or savings.

## Temporary Research

Treat exploratory reports, comparisons, and raw research notes as task-temporary
artifacts. Use `tmp/research/`, not `docs/research/`, for new material; do not build
a permanent research archive in this repository.

Promote durable, verified conclusions and necessary sources or applicability
limits into the relevant skill references or maintained documentation. Once the
owning task no longer needs its temporary research, clean up that task's files.
Preserve other tasks' artifacts; age alone is not authorization to delete them.
