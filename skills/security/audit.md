# security — Steps 5–6: library scan and areas

### Step 5 — Library scan

Run the dependency scan, adding `--path <path>` in path mode, with the path as one quoted shell
argument:

```bash
node <engine-root>/scripts/dependency-scan.mjs project --repo-root . --output .apex/work/security/<run>/dependency-scan.md
```

- Exit 1 or 2 stops the run: report the one stderr line.
- Exit 0 prints one JSON receipt line. Keep only the receipt: it carries every advisory row and
  every not-verified unit with its install hint. Never read `dependency-scan.md` into context.
- Ask nothing about not-verified units, and never install a tool.

### Step 6 — Per area, in the confirmed order

For each area with tracked files, in the order confirmed in Step 3, set the placeholders:

| Placeholder | Value |
|---|---|
| `[AREA]` | the area name |
| `[AREA_SCOPE]` | the exact listing command. A surface: `git ls-files -- <path>`, minus the files of any nested surface path. `_outside`: `git ls-files`, minus every surface path. `_path`: `git --literal-pathspecs ls-files -- <path>`, with the path as one quoted shell argument |
| `[STANDARD_PATHS]` | the area's routed standard, or `none` |
| `[SECURITY_RULES]` | `.apex/security.md` when present, else `none` |
| `[CANDIDATES_FILE]` | `.apex/work/security/<run>/area-<area>-candidates.md` |
| `[VERIFIED_FILE]` | `.apex/work/security/<run>/area-<area>-verified.md` |

Then, for that area:

1. Dispatch the researcher with `area-researcher-prompt.md` at `model: most-capable` and
   `effort: high`.
2. Validate its return: exactly the four fields, `status: DONE`, `artifact` equal to
   `[CANDIDATES_FILE]`, `changed-paths: none`, and the file exists. `DONE` is the only success
   status: any other status counts as BLOCKED, and so does any other mismatch ("malformed
   return").
3. BLOCKED: record the area as blocked and go to the next area.
4. `signals: candidates:0`: dispatch no verifier; the area is "no candidates".
5. Otherwise dispatch the verifier with `area-verifier-prompt.md` at `model: most-capable` and
   `effort: high`, and validate its return the same way against `[VERIFIED_FILE]`. A BLOCKED
   verifier marks the area blocked.
6. Only then move to the next area.

If a compaction drops which areas are done, redo Step 2 in `setup.md` without writing anything, and
check only whether each area with tracked files has its exact `[VERIFIED_FILE]`; never list the run
directory. Resume with the researcher of the first area, in the confirmed order, that has none, and
skip any later area that already has one; a new candidates file replaces the old one.

Never pass one area's files to another area's subagent.
