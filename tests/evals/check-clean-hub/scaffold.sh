#!/usr/bin/env bash
# Writes a small project with a coherent .apex hub into the run's empty workspace.
# validate-hub must print "OK" on it.
set -euo pipefail

mkdir -p .apex/standards .claude/agents .claude/skills/project-bootstrap .codex/agents .opencode/agents web
: > web/.gitkeep

cat > CLAUDE.md <<'EOF'
# notes-app

## AI navigation
Before touching code, read [.apex/_INDEX.md](.apex/_INDEX.md) (the navigation hub / DAG root).
Specialist agents live in `.claude/agents/`.
EOF

cat > .apex/_INDEX.md <<'EOF'
# Index
- [Conventions](conventions.md)
- [Standards: web](standards/web.md)

| Surface | Docs | Agent | Skill |
|---|---|---|---|
| `web` | [standards/web.md](standards/web.md) | `web-agent` | — |
EOF

cat > .apex/conventions.md <<'EOF'
# Conventions
EOF

cat > .apex/standards/web.md <<'EOF'
# web — Technical Standard

> Owning surface: `web`.
EOF

cat > .claude/skills/project-bootstrap/SKILL.md <<'EOF'
---
name: project-bootstrap
description: Project entry point. Read .apex/_INDEX.md before any change.
---

Read `.apex/_INDEX.md` in full, then the standard of the surface you are changing.
EOF

cat > .claude/agents/web-agent.md <<'EOF'
---
name: web-agent
description: >-
  Specialist for the web surface. Use it for changes under web.
model: inherit
---
<!-- steepy:generated:web-agent-claude:v1 -->

# web-agent

You are the specialist agent for the `web` surface at `web`.

Run the `project-bootstrap` skill, then read the standard linked in the `web` row of the routing table in `.apex/_INDEX.md` before working on this surface. Follow that standard without copying its rules into this adapter.
EOF

# printf keeps the generated file byte-exact: "Project description: " ends in a space.
printf '%s\n' \
  '# steepy:generated:web-agent-codex:v1' \
  '# Project description: ' \
  '# Surface path: web' \
  'name = "web-agent"' \
  'description = "Specialist agent for web work."' \
  'developer_instructions = """' \
  'You are the web-agent specialist for the web surface.' \
  '' \
  'Run the `project-bootstrap` skill, then read the standard linked in the `web` row of the routing table in `.apex/_INDEX.md` before working on this surface. Follow that standard without copying its rules into this adapter.' \
  '"""' > .codex/agents/web-agent.toml

cat > .opencode/agents/web-agent.md <<'EOF'
---
description: >-
  Specialist for the web surface. Use it for changes under web.
mode: subagent
model: inherit
---
<!-- steepy:generated:web-agent-opencode:v1 -->

# web-agent

You are the specialist agent for the `web` surface at `web`.

Run the `project-bootstrap` skill, then read the standard linked in the `web` row of the routing table in `.apex/_INDEX.md` before working on this surface. Follow that standard without copying its rules into this adapter.
EOF
