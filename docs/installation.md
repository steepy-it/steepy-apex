# Installation

steepy-apex installs natively in six harnesses ([Claude Code](https://code.claude.com/docs/en/overview), [Codex](https://developers.openai.com/codex), [OpenCode](https://opencode.ai), [Pi Coding Agent](https://github.com/earendil-works/pi), DeepSeek Harness, `dsh`, and [Antigravity CLI](https://antigravity.google/docs/), `agy`) from one shared package: a single canonical `skills/` tree plus thin per-harness adapters and manifests.

steepy-apex installs from GitHub. For the ChatGPT desktop app it is also in the
[OpenAI plugin directory](https://chatgpt.com/plugins/plugins_6afcc704f4e48191972c4ba0ee13971c).
It is not published on npm or in the Claude plugin directory.

## Requirements

- **A supported harness**, installed first: Claude Code, Codex, OpenCode, Pi Coding Agent, DeepSeek Harness, or Antigravity CLI. One canonical skill set serves all six; where a harness lacks a capability (subagent dispatch, per-dispatch model choice), the skills degrade along a declared path — stated in the output, never silent.
- **Node.js >= 24** — the hub linter (`validate-hub.mjs`) and scaffolders run on Node, with no third-party dependencies (only Node built-ins). Node 24 is the supported runtime floor; CI validates Node 24. They are invoked by the end-of-turn hook and the `check` skill.
- **Git** on your PATH.
- **Linux or macOS** for `review`, inception checks, Gear-3 autopilot, and Gear-4 loops; they refuse other platforms. CI runs on Linux.
- **OpenCode >= 2** when you use OpenCode; steepy-apex v1.5.1 is the last release for OpenCode 1.
- **Claude Code >= 2.1.211** for autopilot and Gear-4 runs on Claude Code, which pass `--forward-subagent-text`. They also need its [auto mode](https://code.claude.com/docs/en/permission-modes).
- **A Codex whose `codex exec` has `--approve-for-me`** for autopilot and Gear-4 runs on Codex (checked with 0.180.0).

## Dependency scanners (optional)

Gear-3 `implement` looks up known CVEs for the dependencies a branch adds or updates, and `security` does it for every lockfile in the project. [osv-scanner](https://github.com/google/osv-scanner) covers every ecosystem and is tried first: `brew install osv-scanner`. When it is absent, the ecosystem's own tool is used: `npm` and `pnpm` (already installed with their runtimes), `composer` (`brew install composer`), `uv` (`brew install uv`) and `pip-audit` (`uv tool install pip-audit`). These commands were checked on 2026-12-01. steepy-apex never installs a scanner by itself; a lockfile no scanner can check is reported `not verified`.

Privacy: the scanners run online, so package names and versions go to osv.dev or to the package registry. Your source code does not.

The scanners run with a minimal environment (`PATH`, `HOME`, locale, temp-dir, proxy and certificate variables), so a registry token they need must come from your own `~/.npmrc` or the tool's user-level config, not from an environment variable. Proxy variables are passed on, and a project's `.npmrc` can read them: if your proxy URL carries a user name and password, a branch you do not trust can send them to a host it names.

## Install by harness

Each harness lists the public install first and a local checkout for development second.

### Claude Code

**From GitHub:**

```
/plugin marketplace add steepy-it/steepy-apex
/plugin install steepy-apex@steepy-apex
```

**From a local checkout** (for development):

```
/plugin marketplace add /path/to/steepy-apex
/plugin install steepy-apex@steepy-apex
```

Then run `/reload-plugins` (or restart Claude Code) and start with `/steepy-apex:init`.

### Codex

**From GitHub:**

```
codex plugin marketplace add steepy-it/steepy-apex
codex plugin add steepy-apex@steepy-apex
```

**From a local checkout** (for development):

```
codex plugin marketplace add /path/to/steepy-apex
codex plugin add steepy-apex@steepy-apex
```

The checkout is itself a marketplace root (`.agents/plugins/marketplace.json` + `.codex-plugin/plugin.json` ship in the repo). Skills are invoked with `$<skill>` or picked automatically; run the `init` skill first.

**From the OpenAI plugin directory**, for the ChatGPT desktop app: open
[Steepy Apex](https://chatgpt.com/plugins/plugins_6afcc704f4e48191972c4ba0ee13971c) and install it
in the app. This version differs from the GitHub one in two ways:

- It works only in local threads of the desktop app. In the Codex CLI, install from GitHub.
- It has no end-of-turn hub check, because the directory does not accept hooks. Run the `check`
  skill instead.

Keep only one of the two versions installed: with both, Codex offers the skills of each.

In the GitHub version, the end-of-turn hub check is a hook, and Codex skips it until you trust it:
open `/hooks` in an interactive session, review the command, and trust it. `codex exec` skips an
untrusted hook without a message (seen on Codex 0.174.0).

### OpenCode

These steps are for OpenCode 2 (npm package `@opencode/cli`), checked with 2.6.7. OpenCode 1
cannot load this version of the plugin: on OpenCode 1, stay on steepy-apex v1.5.1.

**From a git tag** (replace `vX.Y.Z` with a tag from the [releases page](https://github.com/steepy-it/steepy-apex/releases)), in `opencode.json`:

```json
{ "plugins": ["steepy-apex@git+https://github.com/steepy-it/steepy-apex.git#vX.Y.Z"] }
```

**From a local checkout** (for development): keep the complete checkout intact and add its folder to the `plugins` array of your `opencode.json`:

```json
{ "plugins": ["/ABSOLUTE/PATH/TO/steepy-apex"] }
```

Give the folder, not a file inside it: OpenCode 2 skips an entry that points to a single file. Do not copy the entry module by itself into `.opencode/plugins/`; that separates it from the skills it loads.

**From npm** — future release; the package is not published yet.

The adapter registers the eleven skills, eleven `steepy-apex-<skill>` commands, and the specialists in your project's `.opencode/agents/`. Your own skills, commands and agents with the same name win, and your `permissions` rules apply to the specialists too. Skills read templates from the plugin's folder, outside your project. OpenCode 2 allows that by default; if you set `external_directory` to `ask` or `deny`, allow the plugin's folder.

The OpenCode log says `agent file skipped` for each specialist. That is expected: their files name a tier (`sonnet`) instead of an OpenCode model, so OpenCode skips them and the adapter registers them with the right model.

### Pi

**From a git tag** (replace `vX.Y.Z` with a tag from the [releases page](https://github.com/steepy-it/steepy-apex/releases)):

```
pi install git:github.com/steepy-it/steepy-apex@vX.Y.Z
```

**From a local checkout** (for development):

```
pi install /path/to/steepy-apex
```

**From npm** — future release; the package is not published yet.

Skills are invoked with `/skill:<name>` (or model-invoked), plus optional `/steepy-<skill>` wrappers registered by the extension.

### DeepSeek Harness

**From a git tag** (replace `vX.Y.Z` with a tag from the [releases page](https://github.com/steepy-it/steepy-apex/releases)):

```
dsh plugin --profile <name> add git+https://github.com/steepy-it/steepy-apex.git#vX.Y.Z
```

**From a local checkout** (for development):

```
dsh plugin --profile <name> add /path/to/steepy-apex
```

**From npm** — future release; the package is not published yet.

The adapter registers eleven `steepy-<skill>` commands, a model-invocable `steepy_skill` tool, and a marker-guarded bootstrap section in the system prompt. A command's output is rendered to the human and never enters model history, so it can only name the tool call to make — ask the model to call `steepy_skill` directly, or run a `steepy-<skill>` command to see the exact call.

### Antigravity CLI

Checked with Antigravity CLI (`agy`) 1.5.32 and 1.6.3 on macOS. The Antigravity app and IDE are not
verified. Replace `vX.Y.Z` with a tag from the
[releases page](https://github.com/steepy-it/steepy-apex/releases). Choose v1.5.0 or later:
earlier releases have no Antigravity manifest, so a project install of them loads nothing.
With a project install,
everyone who uses steepy-apex in that repository, on any harness, needs v1.5.0 or later.
Older versions report the plugin's own files as hub errors, and their end-of-turn hook can block a turn.

**For one project, shared with the team** (a Git submodule, so the repository records the
version):

```
git submodule add https://github.com/steepy-it/steepy-apex.git .agents/plugins/steepy-apex
git -C .agents/plugins/steepy-apex checkout vX.Y.Z
git add .gitmodules .agents/plugins/steepy-apex
```

Commit the result. Teammates run `git submodule update --init .agents/plugins/steepy-apex`.
Limit: Gear-3 autopilot refuses a repository that contains a submodule, on every harness. If
anyone on the team uses autopilot, use the clone below.

**For one project, only for you** (a clone, kept out of Git):

```
git clone --depth 1 --branch vX.Y.Z https://github.com/steepy-it/steepy-apex.git .agents/plugins/steepy-apex
echo '.agents/plugins/steepy-apex/' >> .gitignore
```

Without the second line Git records the clone as an embedded repository. A symlink in that
folder is not loaded.

**For every project:**

```
agy plugin install https://github.com/steepy-it/steepy-apex/tree/vX.Y.Z
```

The hook stays silent in projects without a hub. `agy` does not record the tag, so the version
is not guaranteed to stay fixed. The Antigravity app shares this folder, so steepy-apex may
load there too; this is not verified.

**From a local checkout** (for development):

```
agy plugin install /path/to/steepy-apex
```

Commands: skills keep their names, such as `/init` and `/check`. `plan` is `/steepy-plan`,
because `/plan` is built into Antigravity. If another plugin ships a skill with the same name,
choose the one from steepy-apex.

Limits: there is no autopilot and no Gear-4 runner, and every task uses the session model.
`init` generates no Antigravity specialist files, so the work runs inline or through
Antigravity's own subagents. The end-of-turn hook is not verified on Windows.

`inception`: with a project install, confirm `.agents/plugins/steepy-apex` as a start
exclusion.

**Removal.** Submodule:

```
git submodule deinit -f .agents/plugins/steepy-apex
git rm -f .agents/plugins/steepy-apex
rm -rf .git/modules/.agents/plugins/steepy-apex
```

Clone: delete the folder and its `.gitignore` line. Every project:
`agy plugin uninstall steepy-apex`.

## First run and troubleshooting

Open the repository you want to govern, then run `init`, `discovery` (for an existing
codebase), and `check` using your harness's syntax. Starting from an idea or a prototype,
run `inception` first; see the [inception guide](inception.md).

### Command syntax by harness

| Harness | Start from an idea | Initialize | Discover | Check |
|---|---|---|---|---|
| Claude Code | `/steepy-apex:inception` | `/steepy-apex:init` | `/steepy-apex:discovery` | `/steepy-apex:check` |
| Codex | `$inception` | `$init` | `$discovery` | `$check` |
| OpenCode | `/steepy-apex-inception` | `/steepy-apex-init` | `/steepy-apex-discovery` | `/steepy-apex-check` |
| Pi | `/skill:inception` | `/skill:init` | `/skill:discovery` | `/skill:check` |
| DeepSeek Harness | Ask the model to call `steepy_skill` with `skill: "inception"` | Use `skill: "init"` | Use `skill: "discovery"` | Use `skill: "check"` |
| Antigravity CLI | `/inception` | `/init` | `/discovery` | `/check` |

On Antigravity CLI a command is the bare skill name; `plan` is `/steepy-plan`.

Every other skill follows the same pattern, for example `/steepy-apex:brainstorm`, `$brainstorm`,
`/steepy-apex-brainstorm`, `/skill:brainstorm`, or `skill: "brainstorm"`.

To audit security on demand, run `/steepy-apex:security`, `$security`, `/steepy-apex-security`,
`/skill:security`, or `skill: "security"`; add a path to audit one folder.

A successful `init` creates `.apex/_INDEX.md`, project instructions, and the local
`.apex/work/` area. `check` should report a coherent hub. See [workflow](workflow.md)
for subsequent tasks and [architecture](architecture.md) for command effects, hooks,
and adapter boundaries. Pi, DeepSeek, and Antigravity have no Steepy deterministic runner for
Gear-3 autopilot or Gear-4 loops.

### Switching agents between phases

You can run one phase in one agent and the next phase in another, for example `brainstorm` in
Claude Code and `plan` in Antigravity CLI. Install steepy-apex in both, and open both in the
same folder: specs and plans live in `.apex/work/`, which Git ignores.

A phase that hands over to another ends with a block to paste in the next session. When the agent
knows its own command for that phase, it prints the command above the block. In Claude Code:

```
/steepy-apex:plan

handoff: steepy-apex/v1
next: steepy-apex/plan
required:
  spec: .apex/work/specs/<spec>.md
onDemand: none
```

To continue in the same agent, open a new session and paste all of it. To continue in another
agent, open a new session there and paste only the block, from `handoff:` down. Leave the command
out: agents spell commands differently, and the same one can start something else. For example,
the command Antigravity CLI prints for `review` starts Claude Code's own review there. To type a
command yourself in Claude Code, use `/steepy-apex:review`.

Use the same steepy-apex version in both agents. v1.4.2 and earlier print `next: plan`, which
newer versions accept, but they may refuse the new form.

The block alone starts the right phase in Claude Code (checked on 2026-12-16) and in Antigravity
CLI 1.6.3 (checked on 2026-12-23: `plan` in the interactive window and in print mode, `agy -p`;
`review` in print mode only). The other agents are not verified.

### Troubleshooting

In Codex, select the skill belonging to **steepy-apex** if another plugin uses the
same name. Restart the harness after installation if skills are not visible.

For OpenCode, merge the plugin entry into your existing configuration and preserve the
complete package. If the skills are missing, check that the entry is the plugin's folder and
that `opencode --version` says 2 or later. To see the adapter's warnings, start OpenCode with
`opencode --standalone --print-logs`.

For DeepSeek Harness, use an existing configured profile. For one-shot verification,
use the shipped `headless` profile: an arbitrary new profile name may have no frontend.

In a JavaScript or TypeScript workspace, `init` proposes one surface per package listed in
`pnpm-workspace.yaml` or in the `workspaces` field of `package.json`. It expands entries
written as a plain path, `dir/*`, or `dir/**`. Other forms, such as `!` exclusions or
braces, are not expanded. In `package.json` they are skipped, so a package you excluded with
`!` is still proposed. In `pnpm-workspace.yaml` they stop the whole proposal. Either way, you
confirm or edit the surface list during setup.

## Upgrading an existing hub

Update the plugin in your harness, then run `check` in each repository it governs.

- **Claude Code:** run `claude plugin marketplace update steepy-apex`, then
  `claude plugin update steepy-apex@steepy-apex`, then `/reload-plugins` or a restart. Inside a
  session, `/plugin marketplace update steepy-apex` refreshes the listing and **Update now** in
  the `/plugin` Installed tab updates the plugin. Auto-update can do this on its own, but it is
  off by default for this marketplace: turn it on from the marketplace's menu in the `/plugin`
  Marketplaces tab.
- **Codex:** run `codex plugin marketplace upgrade steepy-apex`, then start a new session. When a
  release changes the hook script, as v1.5.0 does, Codex skips the hook until you trust it again in
  `/hooks`. The OpenAI plugin directory gets a new release only after OpenAI has reviewed it, so it
  can be behind GitHub.
- **OpenCode:** change the tag in your `opencode.json` entry to the new release. Coming from
  v1.5.1 or earlier, see [OpenCode 2](#to-v160-opencode-2) first.
- **Pi:** `pi update <source>` does not move a pinned tag. Remove the old source with
  `pi remove git:github.com/steepy-it/steepy-apex@<old-tag>`, then install the new one with
  `pi install git:github.com/steepy-it/steepy-apex@<new-tag>`.
- **DeepSeek Harness:** no update command has been checked yet.
- **Antigravity CLI:** for a submodule, run `git -C .agents/plugins/steepy-apex fetch --tags`,
  check out the new tag, then `git add .agents/plugins/steepy-apex`. For a clone, run
  `git -C .agents/plugins/steepy-apex fetch --depth 1 origin tag vX.Y.Z`, then check it out.
  For every project, run `agy plugin uninstall steepy-apex`, then install the new tag.

For a local checkout, check out the new tag in the checkout first. Then run the same update
commands for Claude Code and Codex, or restart OpenCode and Pi.

### To v1.6.0 (OpenCode 2)

Only OpenCode users need to act. Upgrade OpenCode to version 2 first; on OpenCode 1, stay on v1.5.1.
Then, in `opencode.json`:

- Rename the `plugin` key to `plugins`. OpenCode 2 still reads the old name.
- For a local checkout, replace the path of the `.js` file with the path of the checkout folder.
- Remove the `permission` rule for `external_directory` you added for steepy-apex, if any:
  OpenCode 2 allows it by default.

Finish any autopilot or Gear-4 run you started on OpenCode 1 before you upgrade.

### To v1.4.0 (security review)

Finish any gear-3 chain you started on the previous version before you upgrade. An autopilot resume of such a run halts with `missing security reviewer gate`, and a review handoff without `security-review` is refused.

### To v1.3.2

- **An inception run in progress.** If its snapshots already include the files of a linked Git
  worktree inside the repository, those files now show as removed and `unit finish` refuses
  them. Accept them with `unit reconcile` and an explicit human statement. A run that excluded
  the worktrees by hand is not affected.

### To v1.2.0

v1.2.0 drops every compatibility path for older formats, so some state left by earlier
versions stops working:

- **Specialist adapters from v1.0.0–v1.0.6.** `check` and the Stop hook report
  `<agent> <harness> adapter at <path> is customized`, and the Stop hook blocks. Run `init`:
  it repairs the existing hub and asks about each conflict. Choose `replace`: it rewrites the
  adapter to the current rendering, so copy out any hand edits first.
- **An in-flight autopilot run from an earlier version.** A run on task-result protocol 1, or
  one whose saved responses carry `changed-paths`, cannot resume: the conductor halts. Finish
  it manually or start a fresh run.
- **An inception run from a pre-release build** (`steepy-inception-run/v1`). Every command
  refuses it. Move `.apex/inception/` out of the repository by hand, including
  `abandon-intent.json` and `abandoned/`, then start a fresh run.
- **Custom autopilot status markers.** A child status note that carries `phase=` no longer
  completes a phase. Write only `run-id` and `attempt`.

The [changelog](../CHANGELOG.md) lists every change by version.

## Upstream references

The install and update commands on this page were last checked against each host's
documentation on these dates:

- Claude Code, 2026-11-19: [Discover plugins](https://code.claude.com/docs/en/discover-plugins)
  and [commands](https://code.claude.com/docs/en/commands).
- Codex, 2026-11-19 for the marketplace commands and 2026-09-16 for `codex plugin add`:
  [Codex plugin packaging](https://developers.openai.com/plugins/build/plugins). Hook trust, 2026-12-16:
  [Codex hooks](https://learn.chatgpt.com/docs/hooks).
- OpenCode 2, 2026-12-23: [OpenCode plugins](https://opencode.ai/docs/plugins/) and
  [Migrate from V1](https://opencode.ai/docs/migrate-v1/).
- Pi, 2026-11-19: [Pi packages](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md)
  and the [Pi CLI](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md).
- Antigravity CLI, 2026-12-16: [Plugins](https://antigravity.google/docs/plugins) and
  [Build plugins](https://antigravity.google/docs/build-plugins). Google does not document the
  `tree/<tag>` install form; we tested it ourselves.

These dates cover each host's documentation only; they are not a test run of steepy-apex
in that host.
