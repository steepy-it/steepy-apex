# Changelog

## v1.6.1 (2026-12-23)

- Autopilot and Gear-4 runs on Claude Code and Codex now keep the permission checks on. Before,
  they started both with the checks off, and Codex also without its sandbox. An automatic reviewer
  of the harness approves or refuses each command, so nobody is asked during a run. OpenCode has no
  such reviewer and starts as before. See
  [permissions in unattended runs](docs/workflow.md#permissions-in-unattended-runs).
- Every agent these runs start is told what to do when a command is refused: do not work around it,
  and never change code because the sandbox stopped a test.
- When a run stops, the reason names the tools that Claude Code refused, if any.
- These runs now need Claude Code's auto mode, and a Codex whose `codex exec` has
  `--approve-for-me`. An older Codex is refused before the first phase.
- Autopilot now checks the spec's success criteria before it starts, and refuses a spec where one
  criterion cites another's ID, like `SC3` inside `SC4`. Before, it found out only at the review,
  with the implementation already done. `brainstorm` now writes specs without such citations.
- Every script now also works when it is started through a symbolic link. Before, it did nothing and
  exited 0, so `validate-hub.mjs` looked like it had passed.
- In Antigravity, the plugin suggests three prompts to start with.
- Checked on 2026-12-23 on macOS with Claude Code 2.1.355 and Codex 0.180.0: on each, a full
  autopilot run up to `READY_FOR_PR`, with an npm install, tests on a local server and commits, and
  one Gear-4 loop up to `GOAL_REACHED`. No run stopped for a permission.

## v1.6.0 (2026-12-23)

- steepy-apex now runs on OpenCode 2, and needs it. OpenCode 1 cannot load this version: there,
  stay on v1.5.1. OpenCode users change a few lines of `opencode.json` once; see
  [the upgrade steps](docs/installation.md#to-v160-opencode-2). Nothing changes in the hub, or for
  the other agents.
- In OpenCode, the `steepy-cheap`, `steepy-standard` and `steepy-most-capable` subagents now follow
  the provider of the session that launches them. Two sessions on different providers in the same
  folder each get their own models.
- The autopilot and Gear-4 runners start every OpenCode run on its own temporary server, so they do
  not touch the OpenCode you have open, and they wait for the subagents that OpenCode 2 runs in the
  background.
- `check` reads the OpenCode model list without leaving the OpenCode service running.
- In every agent, an autopilot run no longer stops when a reviewer or an implementer separates its
  signals with a comma and no space, as in `review:clean,tests:green`. A Gear-4 loop accepts the
  same in the list of changed files. Before, that ended the loop for good.
- Checked on 2026-12-23 with OpenCode 2.6.7 on macOS and the model
  `opencode/deepseek-v4.1-flash-free`: `check` and a background specialist, also in the interactive
  window; a full autopilot run, resumed twice, up to `READY_FOR_PR`; four Gear-4 loops up to
  `GOAL_REACHED`. The three tier subagents were checked on OpenCode 2.6.7 with a simulated model,
  not with a real Anthropic or OpenAI one. Resuming an interrupted Gear-4 loop on OpenCode 2 was
  not tried.

## v1.5.1 (2026-12-23)

- The autopilot and Gear-4 runners now use the newest Sol and Luna that Codex lists, without a
  steepy-apex update: Luna for cheap tasks, Sol for standard and most-capable ones. So a new Sol
  can run before steepy-apex has checked it. If the list cannot be read, or has no model of a
  family, the runner uses the id shipped with steepy-apex and records why: on the `MODEL_ROUTED`
  line of the autopilot status file, or on stderr when a Gear-4 run starts. Claude Code keeps
  its `haiku`, `sonnet` and `opus` names, and the OpenCode tables are unchanged.
- In Claude Code and Codex, a launch now has an effort set by its tier:

  | Tier | Effort |
  |---|---|
  | cheap | high |
  | standard | medium |
  | most-capable | high |

  The runners pass it to each child, and the skills ask for it at every subagent launch. A host
  tool with no effort parameter launches without it.
- You can choose another effort. Name it in your request, or set it in the specialist's own file
  (`effort`, or `model_reasoning_effort` in Codex), or start `autopilot.mjs` or
  `loop-engineer.mjs` with `--effort <level>` (`low`, `medium`, `high`, `xhigh`, `max`). The
  option works for Claude Code and Codex only, and you pass it again when you resume a run. See
  [model selection](docs/workflow.md#model-selection).
- A Codex older than 0.180.0 runs without the effort, also one you chose with `--effort`: the
  runner checks before it starts a child, records the reason and goes on.
- Checked on 2026-12-23 with Claude Code 2.1.355 (`claude-sonnet-5-6` at `medium`) and Codex
  0.180.0 (`gpt-6.2-sol`, chosen from its own list, at `medium`): one short run each at the
  standard tier.

## v1.5.0 (2026-12-23)

- steepy-apex now installs natively in Antigravity CLI (`agy`), the sixth supported agent. It loads
  the eleven skills and the end-of-turn hub check, for one project or for every project. `plan` is
  `/steepy-plan` there, because `/plan` is built into Antigravity. Checked with `agy` 1.5.32 and
  1.6.3 on macOS; the Antigravity app and IDE and Windows are not verified. There is no autopilot
  and no Gear-4 runner for it. See the
  [installation guide](docs/installation.md#antigravity-cli).
- You can finish one phase in one agent and start the next in another. The handoff block now says
  `next: steepy-apex/<phase>`, so you can paste only the block and the new agent knows which skill
  to load. Each phase that hands over tells you what to paste. Blocks from v1.4.2 and earlier still
  work; those versions may refuse the new form, so use the same version in every agent.
- `validate-hub`, `init` and `new-surface` now skip `.agents/plugins/`, where Antigravity project
  plugins live. Before, a copy of steepy-apex there was reported as broken hub files. If one person
  adds the plugin to a repository this way, everyone who uses steepy-apex in it needs v1.5.0
  or later.
- Codex: this release changes the end-of-turn hook script, so Codex skips the hook until you trust it
  again. Open `/hooks` in an interactive session after the update.
- With the Anthropic provider in OpenCode, the standard tier moves to `claude-sonnet-5-6` and the
  most-capable tier to `claude-opus-5-6`, at the same prices. The cheap tier stays on
  `claude-haiku-5-5`, still the current Haiku. Claude Code keeps its `haiku`, `sonnet` and `opus`
  aliases: on the Anthropic API, with Claude Code v2.1.354 or later, they point to these models.
- Opus 5.6 needs 30-day data retention. An organization with a zero data retention agreement gets
  an error on most-capable tasks, unless it turns retention on for a workspace or Anthropic
  confirms it is eligible. To stay on Opus 5.5 in OpenCode, define your own `steepy-most-capable`
  subagent with `anthropic/claude-opus-5-5` in your OpenCode config: the plugin never overwrites
  it. Do the same for any project specialist whose agent file says `model: opus`.
- `security`: the researcher now reports every candidate it finds, also one it thinks a rule covers
  or rates below 8, and names the rule it thinks applies. The verifier still decides, so
  the report keeps the same bar, and each drop with its reason stays in the area's verified file.
  Before, the researcher dropped those candidates itself, without a trace.
- `inception`: the start example now says to pass your own agent's name to `--harness`. A copied
  example could record the run as `codex`.
- For maintainers: `bump-version.mjs` keeps four manifests in step, and the Claude directory build
  leaves out the Antigravity manifest and its hook file.

## v1.4.2 (2026-12-14)

- When the hub has violations, the Stop hook still stops the turn once, but it no longer pushes
  the agent to edit files you did not ask it to change. If the turn changed the hub, the agent
  fixes it. If you asked only for a report, or the violations were already there, it lists them
  and ends the turn without editing.
- `check` now sees every row of the model-mapping check. The check printed the whole line of the
  provider page as evidence. On a compressed HTML page that line is the whole page, about 860 KB
  in total, and the agent saw only the start: later rows such as STALE and the summary were cut
  off. Each evidence line now shows only the text around the model id, about 3 KB in total.
- The OpenAI standard and most-capable tiers move from `gpt-6.1-sol` to `gpt-6.2-sol`, at the
  same price. The cheap tier stays on `gpt-6-luna`. The check reads OpenAI's models page
  instead of the latest-model guide, which names only the flagship model, so the cheap tier no
  longer reads as STALE.
- New for maintainers: a `claude plugin eval` suite for `check` under `tests/evals/`, run with
  and without the plugin. It is paid and stays out of `npm test`; see
  `docs/maintainers/plugin-evals.md`.

## v1.4.1 (2026-12-09)

- `validate-hub` no longer fails on a large file that another tool installs in a provider
  folder. A file over 1 MiB in `.agents`, `.claude`, `.codex` or `.opencode` that steepy-apex
  does not read, such as the data file of a third-party skill, is now skipped with a warning,
  and the Stop hook stays quiet. Before, one such file blocked every turn.
- The files steepy-apex reads keep the 1 MiB limit: an oversize Claude agent, top-level Codex
  or OpenCode agent, or `SKILL.md` is still an error, and so is an oversize file outside the
  provider folders.
- The check does not look inside a skipped file, so a steepy-apex marker in one is not seen.
  The scripts standard records this.

## v1.4.0 (2026-12-02)

- Gear-3 `implement` now runs a security review before the whole-branch review. A dependency
  scan looks up known CVEs for the dependencies the branch adds or updates, through osv-scanner
  or the ecosystem's own audit (npm, pnpm, composer, uv, pip-audit). A security reviewer then
  checks the code the branch writes. Its findings go through the same fix loop as the other
  reviews, and `implement` says in chat when the security review starts and what it found.
- A High or Critical advisory that the branch adds or updates blocks the branch when a fixed
  version exists. With no fixed version, `review` asks you to accept the risk or change library
  in new work. `review` ends its report with a **Security** block and records each answer under
  `## Security decisions`. In autopilot the answer stays `pending` until you decide it.
- When you approve a gear-3 spec, `brainstorm` lists the ecosystems no installed scanner covers.
  It runs no scan and makes no network call.
- New `/steepy-apex:security` command: an on-demand security audit of the whole project, or of
  one path. A researcher and then a verifier check each hub area, every tracked lockfile goes
  through the dependency scan, and the result is one report under `.apex/work/security/<run>/`
  that you can take into a new brainstorm. It never edits, stages or commits code.
- Scanners never run code from the scanned project and get only a minimal, allow-listed
  environment. steepy-apex never installs a scanner; a lockfile no scanner can check is reported
  `not verified`.
- Privacy policy: two new rows. Gear-3 `implement` and `security` send package names and
  versions from lockfiles to osv.dev or the package registry, through the scanners installed on
  your machine. Your source code is not sent.
- The security audit prompts are adapted from Anthropic's MIT-licensed
  `claude-code-security-review`; the license notice is in `NOTICE`.
- The README, the plugin manifests and the marketplace entries now open with "Your codebase's
  rules, followed by every AI coding agent: for web and mobile apps." Six new search keywords:
  `ai-coding-agents`, `software-development`, `web-development`, `mobile-development`,
  `claude-code`, `codex`.

## v1.3.3 (2026-11-17)

- OpenCode sessions on an Anthropic model now get working `steepy-cheap`, `steepy-standard`
  and `steepy-most-capable` agents. They used the family words `anthropic/haiku`,
  `anthropic/sonnet` and `anthropic/opus`, which are not in OpenCode's catalog and failed as
  "Model unavailable". They now use `anthropic/claude-haiku-5-5`, `anthropic/claude-sonnet-5-5`
  and `anthropic/claude-opus-5-5`.
- Claude Code keeps the `haiku`, `sonnet` and `opus` aliases, so it still follows the newest
  model on each Claude provider, including Bedrock, Google Cloud and Foundry.
- The OpenAI standard and most-capable tiers move from `gpt-6-sol` to `gpt-6.1-sol`, which
  replaces it at the same price. The cheap tier stays on `gpt-6-luna`.
- DeepSeek and Z.ai Coding Plan tiers were checked and are unchanged.

## v1.3.2 (2026-11-06)

- The hub linter and the project scaffold planner no longer scan a linked Git worktree inside the
  repository, such as one under `.claude/worktrees/`. A clean worktree used to raise false
  violations, and the Stop hook then blocked every turn in the main checkout. A submodule, a `.git`
  directory or link, and any other `.git` file stay scanned.
- The project scaffold planner no longer looks inside `node_modules` directories in the provider
  folders, as the hub linter already did. A dependency file carrying a generated marker used to
  raise a conflict in the planner while the linter reported nothing. Directories with similar
  names, an ordinary file named `node_modules` and a symlink named `node_modules` are handled as
  before.
- Inception no longer counts a linked Git worktree inside the repository as part of the
  application. A directory below the snapshot root that Git lists as a linked worktree of that
  repository, and that still holds its `.git` file, is left out of the inventory and of the
  recorded Git status. A Claude Code worktree under `.claude/worktrees/` needs no exclusion, a
  symlink inside it no longer refuses the snapshot, and creating or removing one during a run is
  no drift. Changes inside it are not observed.
- A copied `.git` pointer, a registration left behind, a submodule, a nested repository and another
  repository's worktree stay in the inception inventory, and a root below its repository's top level
  recognizes none. Exclusions written by hand keep working.
- Upgrading during an inception run: if its snapshots already include a worktree's files, they now
  show as removed and `unit finish` refuses them. Accept them with `unit reconcile` and an explicit
  human statement. A run that excluded the worktrees by hand is not affected.

## v1.3.1 (2026-11-06)

- The Claude directory build no longer ships hooks. The directory accepts command hooks only from
  Verified organizations, so `hooks/` and `.claude/settings.json` are now left out of the
  `claude-directory` payload. A directory install has no automatic check at the end of a turn: the
  workflow skills still run `validate-hub`, and `/steepy-apex:check` runs it on demand. GitHub
  installs keep the Stop hook.
- A new test fails if a file in the directory payload declares a command hook.

## v1.3.0 (2026-11-02)

- Long skills survive context compaction. Every `SKILL.md` now stays under 12,000 bytes and holds
  what must hold for the whole run: purpose, standing rules, checklist, a step map, and Model
  Selection. The step detail of `inception`, `implement`, `review`, `brainstorm`, `plan`, `init`,
  `loop-engineer` and `discovery` moved unchanged into step files next to each skill, read in full
  at the step that needs them and re-read after a compaction instead of followed from a summary.
- The five chain skills carry the manual-handoff block as an identical `manual-handoff.md`.
- `implement` caps a review-fix loop that stops converging: three fix rounds at the task's tier
  (never below `standard`), two more one tier up when one is left, then the loop stops and hands
  the open issues to the user (in autopilot it records `BLOCKED`). Rounds are counted from the
  ledger, so the count survives a compaction, and only the user restarts a stopped loop; in
  autopilot, resuming the run is that restart.
- `inception` keeps its "persist a unit before any work" rule in its `SKILL.md`.
- New test `tests/skill-layout.test.mjs` fails when a `SKILL.md` exceeds the ceiling, a step
  file is missing, or a Markdown file in a skill directory is not reachable from its `SKILL.md`.
- Autopilot, `loop-engineer`, review capture and inception capture stop their child processes
  through one shared routine, `scripts/process-group.mjs`: `SIGTERM`, a wait, `SIGKILL`, a wait.
  A process group counts as gone only when the system reports it no longer exists; a permission
  error or any other doubt keeps the run from moving on.
- `loop-engineer` now runs only on Linux and macOS, like Gear-3 autopilot. On other platforms it
  refuses before writing anything, instead of falling back to a weaker stop.
- Stop timings passed to these scripts' APIs are checked before any command starts, so an
  invalid value refuses the run instead of failing while the processes are being stopped.

## v1.2.1 (2026-10-26)

- The README presents inception: it is listed under "What it does" and in the documentation
  list, and the `discovery` row says it imports inception decisions once.
- The first-run table in the installation guide has a "Start from an idea" column with the
  inception syntax for every harness.
- The installation guide has a new "Upgrading an existing hub" section. Its "To v1.2.0" part
  lists the state from earlier versions that v1.2.0 no longer accepts, and what to do about
  each. The README links it.
- The README no longer states a version number and links the changelog instead. A test keeps
  version numbers out of the README.
- `docs/inception.md` opens with plain user sections and keeps the exact rules in a closing
  "Reference" section.
- `docs/inception-acceptance.md` describes scenario C (an asynchronous boundary or a strong
  compatibility constraint), still deferred out of v1. Its setup rule accepts a release tag as
  well as a branch.
- The README links the Steepy website.

## v1.2.0 (2026-10-13)

- New skill `/steepy-apex:inception`: turns an idea and its materials into a minimal, verified,
  runnable first version before the hub exists. It runs reconnaissance, architecture decisions
  with a decision register, versions verified from official sources, one human approval,
  bootstrap of one representative path, and final verification, then points to `init` and
  `discovery`. It is not a gear and has no headless or autopilot mode.
- The run lives under `.apex/inception/` as a v2 descriptor with immutable records, persisted
  work units with one active writer, reserved publications, and exact-ref resume. Every
  registered decision must be covered by the latest approval, and every decision-register row
  `DR-n` needs a contract coverage entry `dr-n`, the one discovery reads.
- New helpers: `inception-state.mjs` records and verifies the run and alone writes its
  descriptor; `inception-protocol.mjs` validates the formats; `inception-snapshot.mjs` takes full
  content/mode application snapshots; `capture-inception-evidence.mjs` runs one approved check and
  seals its output; `inception-governance.mjs` certifies the first `init` after a complete run.
  No tool deletes a run.
- Snapshots leave the reserved areas, recognized scaffold leases, and exact exclusions out of
  both the inventory and Git status: before approval the exclusions bound by `start --exclusions-stdin`
  (for example installed dependencies), from approval the contract's. Application names are
  literal, so a route like `app/[id]/page.tsx` is an ordinary file. Neither Git nor a clean tree
  is required.
- `validate-hub` excludes `.apex/inception/` like `.apex/work/` and rejects stable links into it.
  Before a hub exists, a valid run descriptor makes it exit 0 with the run's phase and next step,
  and the Stop hook stays silent.
- `init` keeps its interview. After a complete run, `inception-governance.mjs` `prepare`,
  `documents`, and `finish` certify the first init: only `documents` writes the stable hub
  documents, exact bytes at mode 0644, and init-provenance receipts bind them to the completion.
- `discovery` offers an inception source for a complete run. Read-only `verify-complete` first
  checks the evidence and the current application, before discovery writes anything; accepted
  decisions go only to `conventions.md`, the routed standards, and `glossary.md`. The import is
  one-time: a later run sees the certified documents drift and refuses the source. Nothing is
  written until every decision is decided, so an interrupted interview can start again.
- Breaking (released as a minor version by decision): v1.2.0 drops every compatibility path for older formats.
  - Specialist adapters rendered by v1.0.0–v1.0.6 are no longer recognized. An untouched one is a `customized` conflict: a `validate-hub` error that blocks the Stop hook. Run `init` repair, or `new-surface` with `--resolution <id>=replace` in an active hub, and choose `replace`. `templates/prior/` is gone.
  - Autopilot runs started on task-result protocol 1 cannot resume: the conductor halts with an unsupported-protocol reason. Finish such a run manually or start a fresh run. In autopilot, implementer, fix and reviewer responses carry exactly `status`, `artifact`, `signals`; a response with `changed-paths` is malformed. `skills/implement/reviewer-response.schema.json` is removed. Manual drive keeps its four-field grammar and `- Task` bullets. An in-flight protocol-2 run whose retained reviewer or task responses carried `changed-paths` also halts on resume; finish it manually or start a fresh run.
  - Inception run descriptors with schema `steepy-inception-run/v1` are refused by every command, `abandon` included; no tool migrates, archives or deletes them. Move `.apex/inception/` out of the repository by hand, including `abandon-intent.json` and `abandoned/` left by an earlier archive, then start a fresh run.
  - A child autopilot status note that carries `phase=` no longer completes a phase. The shipped chain skills already write only `run-id` and `attempt`; drop `phase=` from any custom child or hand-written status marker.
- The dsh, OpenCode, and Pi adapters, the packaging, and the docs list ten skills.
- `docs/inception.md` is the user guide; `docs/inception-acceptance.md` defines the native
  acceptance runs, still not run and a release gate.

## v1.1.7 (2026-10-13)

- `brainstorm` Step 5 applies the spec machine contract to gear-2 specs too: `Owning surface`,
  `Cross-cutting surfaces`, `Feature complexity`, one `## Success criteria` heading and
  `SC1`…`SCn` IDs. It used to name only gear-3 specs, while the Step 5.5 self-review checked
  these fields at gear 2 and direct Gear-2 `implement` copies them into its task brief. A gear-2
  run wrote the spec without them, then the self-review added them back.
- `Feature complexity` now sits in the machine-contract field list instead of a sentence after it,
  and the gear-2 ceremony says its light spec still carries that contract.
- A workflow-skills test keeps the contract unscoped from gear 3.

## v1.1.6 (2026-10-12)

- `.claude-plugin/plugin.json` declares the four Claude directory listing links:
  `documentationUrl` (`docs/`), `supportUrl` (GitHub issues), `privacyPolicyUrl`
  (`PRIVACY.md`) and `termsOfServiceUrl` (`LICENSE`).
- `PRIVACY.md` is the plugin's privacy policy: no server, no telemetry, no personal data,
  and the same external-services table as the README section "Data and external services",
  which now links to it.
- A release-metadata test checks that each listing link points at a file on `main` and that
  the two external-services tables stay identical.
- `RELEASE.md` notes that the directory reads the listing's links and keywords once, from
  the version the submission was created at.

## v1.1.5 (2026-10-09)

- The autopilot conductor's safe-mode secret redaction runs in linear time. A quoted value
  that never closes and is full of double-escaped newlines, like a truncated
  `<persisted-output>` preview, used to backtrack exponentially and freeze the conductor's
  event loop: 20 such newlines took about 16 seconds. It now takes under a millisecond.
- A long run of letters, digits, `-` and `_` with no `:` or `=` no longer costs quadratic
  time: 400 KB took over 30 seconds, and a 1 MiB line now takes about 120 ms. The key
  before `:` or `=` is matched up to 64 characters; every sensitive key is far shorter.
- Regression tests cover both shapes, plus whole quoted values with escaped quotes and
  `--token=`-style flags.

## v1.1.4 (2026-10-07)

- `package.json`, both plugin manifests and the Claude marketplace entry carry the same
  eleven search keywords: `context-engineering`, `workflows`, `skills`,
  `spec-driven-development`, `code-review`, `subagents`, `autonomous-loops`,
  `project-knowledge`, `documentation-drift`, `agents-md` and `model-selection`.
- The Claude marketplace entry declares category `development`.
- Both plugin manifests declare `homepage`, `repository` and `license`.
- A release-metadata test keeps the four keyword lists identical.

## v1.1.3 (2026-10-07)

- The plugin description now reads "Context engineering and governed workflows for AI
  coding agents. Keep project knowledge coherent, route work to specialists, and scale
  from small fixes to bounded autonomous loops." It replaces the old scaffold tagline in
  `package.json`, both plugin manifests and both marketplace files.
- The dogfood `AGENTS.md` and the five Codex agent files are regenerated through the
  public scaffold CLI with the new project description.

## v1.1.2 (2026-10-07)

- The README has a "Data and external services" section. It states that steepy-apex has
  no server and sends no telemetry, and lists the services skills reach: the autopilot
  harness's model provider, the public model pages that `check` reads, and GitHub for the
  pull request that `review` opens after confirmation.

## v1.1.1 (2026-10-07)

- The Release workflow appends one payload commit per new version to the
  `claude-directory` branch, which the Claude plugin directory tracks.
  `scripts/publish-directory-branch.mjs` builds it from the release commit minus
  `tests/`, `.github/`, `.codex-plugin/` and `CLAUDE.md`. The branch is append-only
  and never force-pushed; a version it already carries is skipped.
- `.claude-plugin/` ships the directory listing icon, a byte copy of the Codex plugin icon.
- The workflow gears diagram drops a non-standard metadata chunk, and `docs/workflow.md`
  no longer embeds it.
- `RELEASE.md` and `COMMUNITY_SUBMISSION.md` describe submission through the developer
  portal on branch `claude-directory`, and the UTF-8 log encoding that publishing hosts need.

## v1.1.0 (2026-10-06)

- Specialist adapters reach their standard through the surface's row in the routing
  table in `.apex/_INDEX.md` instead of a `standards/<surface>.md` path, so a surface
  split into the modular form keeps a valid untouched adapter. Claude and OpenCode
  descriptions now name the surface and its path, so each specialist is distinct.
- A digest-pinned registry of prior canonical renderings (`templates/prior/v1.0/`)
  recognizes untouched v1.0.0-v1.0.6 adapters as stale: `validate-hub` warns instead
  of erroring, and the scaffold planner updates them with no conflict question.
- `new-surface --repair` reports each adapter as created, updated, or preserved, and
  lists every other file it writes.
- Upgrade note for existing hubs: the specialist adapter templates changed while their
  generated provenance stayed `v1`. Untouched v1.0.0-v1.0.6 adapters stay valid:
  `validate-hub` exits 0 with one warning per adapter (silent under `--quiet` and in
  the Stop hook), and `/steepy-apex:init` repair or `/steepy-apex:new-surface` rewrites
  them to the current rendering with no conflict question. An adapter changed by even
  one byte or line ending remains a `customized` conflict with `replace` or `abort`.

## v1.0.6 (2026-10-06)

- Correct stale hub facts: the glossary's managed-block markers and template names,
  implement's reference to a nonexistent init Step 4.5, and brainstorm's list of
  harnesses without a headless mode.
- State current rules only in the brainstorm, plan, implement, and review skills:
  drop references to the old `Status: DRAFT` prose marker, the undefined "gate 8",
  and other text written as a diff against earlier versions.
- Keep between-task updates brief instead of capping them at one line, and drop the
  reader-compatibility aside from the writer-side status timestamp rule.

## v1.0.5 (2026-09-29)

- Move the OpenAI tier ladder to GPT-6: `gpt-6-luna` / `gpt-6-sol` / `gpt-6-sol`.
  `gpt-6-astra` stays off the ladder, as Fable does, and is reached only by a
  ledgered override.
- Move the DeepSeek `cheap` tier to `deepseek-flash` (V4.1-Flash); the retired
  `deepseek-v4-flash` is only routed to it.
- Keep Anthropic's `haiku` / `sonnet` / `opus` aliases, which now resolve to
  Haiku 4.5, Sonnet 5.5, and Opus 5.5.

## v1.0.4 (2026-09-18)

- Let halted Gear-3 implementation runs receive exact additional evidence through
  repeatable `--resume-input` arguments or the `resumeInputs` API option.
- Bind those files only to the new implementation attempt's on-demand inventory,
  preserving previous evidence and the run's recorded task-result protocol.
- Reject missing, foreign-run, linked, or duplicate inputs before changing run state,
  including physical case aliases of other inputs, the ledger, and the task-result index.

## v1.0.3 (2026-09-18)

- Derive Gear-3 task changed paths from Git-backed execution receipts so abbreviated
  implementer paths cannot block otherwise valid results.
- Preserve immutable task evidence and cumulative changes across fixes, and resume
  captured work at independent review without repeating implementation.
- Allow explicit retries after resolving valid NEEDS_CONTEXT or BLOCKED results,
  while continuing to reject malformed, incomplete, or changed evidence.
- Validate every execution ancestor against its original phase manifest before
  accepting implementation, including retained approvals on resume.
- Keep existing runs on their recorded protocol and use protocol 2 for fresh runs.

## v1.0.2 (2026-09-18)

- Validate Gear-3 reviewer responses and bind task and final approvals to durable
  evidence before accepting implementation completion.
- Allow one response-only correction for a malformed reviewer changed-paths field,
  preserving the verdict, artifacts, and implementation.
- Revalidate retained approvals on resume and advance review references after fixes
  without overwriting earlier attempt evidence.
- Accept unstaged directory deletions in review snapshots while continuing to reject
  symlink ancestors and detect subsequent source changes.

## v1.0.1 (2026-09-18)

- Authorize the task-result index as an on-demand implementation input, allowing
  halted Gear-3 runs to validate prior progress without requiring fresh outputs.
- Clarify that task reviewers returning `ISSUES_FOUND` must reference the issue
  artifact directly; malformed responses still block without completing the task.
- Add synthetic halt/resume coverage for a third task after two completed tasks,
  including preservation of earlier attempt manifests and logs.

## v1.0.0 (2026-09-16)

First public release.

- Scaffold a governed `.apex/` hub with project instructions, surface standards,
  specialist routing, and a documentation coherence linter.
- Provide nine shared skills for setup, discovery, checks, surface registration,
  brainstorming, planning, implementation, review, and bounded autonomous loops.
- Package native integrations for Claude Code, Codex, OpenCode, Pi, and DeepSeek Harness.
- Scale workflow ceremony from small fixes to spec-driven development; support
  deterministic Gear-3 autopilot and Gear-4 loops on Claude, Codex, and OpenCode.
  Pi and DeepSeek explicitly report `runner-unavailable` for those controllers.
- Keep work artifacts local and gitignored, with explicit handoffs, durable execution
  evidence, crash recovery, and observable resource usage.
- Ship dependency-free Node.js 24 tooling, portable scaffolding and repair, release
  validation, and installation, workflow, architecture, and security documentation.

This changelog starts with the public release line.
