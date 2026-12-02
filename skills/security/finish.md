# security — Steps 7–8: report and summary

### Step 7 — Report

A compaction can drop the run state this step needs. Rebuild only what is no longer in view, and
never guess:

- The run directory path: ask the user for it; Step 4 in `setup.md` showed it to them. Never list
  `.apex/work/security/`.
- The library receipt: run the Step 5 command in `audit.md` again with the same arguments. It
  rewrites `dependency-scan.md` in this run directory and prints the receipt again. Still never
  read `dependency-scan.md`.
- The branch, commit or scope: run only the branch and commit commands of Step 4 in `setup.md`
  (items 2 and 7) again, never probe or create a run directory again, and take the scope from the
  invocation's argument.
- The areas and their outcomes: redo Step 2 in `setup.md` without writing anything. For each area,
  check only its exact paths `area-<area>-verified.md` and `area-<area>-candidates.md` in the run
  directory; never list it. A verified file means verified. Only a candidates file means blocked or
  no candidates, as its Coverage section says. With neither file, or an outcome still unclear,
  write "not confirmed" as the area's status in Coverage.

Read each area's verified file. For a blocked or no-candidates area, read only the Coverage section
of its candidates file, when it exists.

Write `.apex/work/security/<run>/report.md`, titled `# Security audit — <run>`, with exactly these
sections, in this order:

1. `## Summary` — date, branch, commit, scope, and counts.
2. `## Findings` — the kept `vulnerability` and `secret` items, sorted Critical → High → Medium,
   then by area order, then by location, numbered `F1` … `Fn`. Each has severity, confidence,
   category, `file:line`, description, exploit scenario, and recommendation.
3. `## Insecure defaults and ignore lists` — the kept `insecure default` and `ignore-list entry`
   items, continuing the same `F` numbering, severity Low, no confidence.
4. `## Libraries` — one table row per receipt finding: package and version, advisory, severity,
   fixed version or `none`, lockfile.
5. `## Not verified` — one line per not-verified receipt unit, with its reason and install hints.
6. `## Coverage` — per area: what was read, what was skipped and why, and its status.
7. `## Degradations` — inline passes, session-model use, or `- none`.
8. `## Next step` — the ready line from Step 8.

Write `- none` under any empty section. IDs are stable within this report.

### Step 8 — Chat summary

Tell the user, briefly:

- the finding counts by severity;
- the library advisory counts by severity;
- the number of not-verified units;
- the report path;
- any degradation;
- the ready line.

The ready line hands the fixes to a new brainstorm. It names every `F` ID in the report, and ends
with "and the library advisories" when `## Libraries` has rows:

- When your harness has a native way to invoke the `brainstorm` skill and you know its exact
  spelling, write that invocation followed by `fix <IDs> from <report path>`.
- Otherwise write: run the `brainstorm` skill with: fix <IDs> from <report path>.
- Never invent syntax.

With no `F` IDs but library rows, the native invocation, or "run the `brainstorm` skill with:",
still comes first, followed by `fix the library advisories from <report path>`. For example: run
the `brainstorm` skill with: fix the library advisories from <report path>.
With nothing to fix, say so and emit no ready line; `## Next step` then holds `- none`.
