#!/usr/bin/env bash
# Writes a small project that has not opted into steepy-apex: no .apex hub.
# validate-hub must print "no .apex hub found".
set -euo pipefail

mkdir -p src

cat > README.md <<'EOF'
# notes-app

A small note-taking web app. See [the source](src/index.js).
EOF

cat > package.json <<'EOF'
{
  "name": "notes-app",
  "version": "0.1.0",
  "private": true,
  "type": "module"
}
EOF

cat > src/index.js <<'EOF'
export function addNote(notes, text) {
  return [...notes, { text, createdAt: Date.now() }];
}
EOF
