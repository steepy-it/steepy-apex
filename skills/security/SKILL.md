---
name: security
description: 'Audit the security of the whole project, or of one path, on demand: a researcher and a verifier per hub area, plus every lockfile through the dependency scan, written to a report you can take into a new brainstorm. It never edits code.'
user-invocable: true
argument-hint: '[path]'
---

# security

Audit the security of the whole project, or of one path, when the user asks for it. Each hub area
gets a researcher and a verifier, every tracked lockfile goes through the dependency scan, and the
result is one report. It only reports: it changes no code. It is not the gear-3 security review of
a branch.

> **Engine root:** this skill's base directory is `<engine-root>/skills/security/`; engine
> scripts live two levels up, at `<engine-root>/scripts/`. Resolve them relative to the base
> directory your harness reports for this skill.

## Standing rules

1. Standalone: no gear, no verdict, no workflow header, no handoff envelope, no autopilot or
   headless mode. It runs on any branch.
2. Report only: never edit source, stage files or commit. The only writes are the run directory
   under `.apex/work/security/` and `.apex/work/.gitignore` when it is missing. Never install a
   tool.
3. It dispatches subagents only because the user ran it (`conventions.md` → Invariant 4). One
   subagent in flight at a time: per area the researcher, then its verifier, then the next area.
   Never dispatch in parallel.
4. Every dispatch sets `model: most-capable` explicitly, translated to a concrete model at
   dispatch time; never omit `model:` and never write a concrete model id. A harness without
   per-dispatch model choice runs on the session model; record that under Degradations. Every
   dispatch also sets the effort as below.
5. If your harness has no task/subagent tool, run each researcher and verifier prompt inline as a
   dedicated pass, one area at a time, with the same inputs and output file; record it under
   Degradations and say so in the chat summary.
6. Work-input boundary: read and write only inside the run directory this invocation created,
   apart from Step 4's `.apex/work/.gitignore` check and write and its run-path probe. Never list
   `.apex/work/security/`, never open an earlier run, never read other `.apex/work/**` artifacts.
7. Only tracked files are audited (`git ls-files`).
8. Subagents return a four-field status; findings stay in their files. Read area files only in
   Step 7. Run state lives only in the conversation: if a compaction drops the run directory path,
   ask the user for it and never list or guess it. Step 6 says where to resume an unfinished audit;
   Step 7 says how to rebuild the rest.

**Set the effort at every launch too.** This skill asks for it explicitly: pass the tier's effort as `effort` (the `Agent` tool in Claude Code) or `reasoning_effort` (`spawn_agent` in Codex). If the tool has no such parameter, launch without it.

| Tier | Effort |
|------|--------|
| cheap | high |
| standard | medium |
| most-capable | high |

The user's choice wins over this table. The first that applies decides:

1. The user named an effort in the request: pass that one.
2. The specialist's own file sets one (`effort`, or `model_reasoning_effort` in Codex): pass none, so the file's value stays.
3. The phase prompt names an effort for the whole run (the runner's `--effort` option): pass that one.

## Procedure

The steps live in co-located files, each read in full at the point named here:

| Steps | File | Read it |
|---|---|---|
| 1–4: hub check, areas, confirmation, run directory | `setup.md` | at the start of every run |
| 5–6: library scan, researcher and verifier per area | `audit.md` | after the run directory exists |
| 7–8: report and chat summary | `finish.md` | after the last area returns |

Only this SKILL.md is meant to stay in context for the whole run; a context compaction can drop
the step files you read earlier. Before you act on a step, its file must be fully in view. If it is
not — after a compaction, on resume, or when only a summary of it remains — re-read it from this
skill's base directory first. Never act on a summary of a step file.
