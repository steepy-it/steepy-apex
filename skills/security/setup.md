# security — Steps 1–4: hub, areas, confirmation, run directory

### Step 1 — Hub check

If `.apex/_INDEX.md` is absent, tell the user the hub does not exist yet: run the `init` skill
(invoke it the way your harness invokes skills). Stop here and write nothing.

### Step 2 — Areas

An area is one part of the project that one researcher audits.

1. Read the routing table in `.apex/_INDEX.md`. Each row gives a surface and its routed standard:
   the link in the row's Min docs column. Links are relative to `.apex/`, so use the repo-relative
   path: `standards/x.md` becomes `.apex/standards/x.md`.
2. Read each surface's path from root `AGENTS.md` → `## Confirmed surfaces`, where each line reads
   `` - `<name>` (`<path>`) — `<agent>` ``. A routed surface with no path there is "path unknown":
   it gets no area, and its files fall into `_outside`.
3. List the tracked files with `git ls-files -z`. A file belongs to the surface whose path equals
   it or is its longest folder prefix; a path of `.` covers every file. The rest form `_outside`:
   CI workflows, Dockerfiles, root config, docs, and the `.apex/` stable docs.
4. Keep the areas in routing-table order, with `_outside` last. An area with no tracked files is
   listed and skipped.

With a `path` argument:

1. Strip a leading `./` and one trailing `/`.
2. Stop with an error if the path is then empty or `.`, is absolute, has an empty, `.` or `..`
   segment (such as `a//b` or `a/./b`), or holds a control character. The dependency scan rejects
   the same paths.
3. In every command, pass the path as one quoted shell argument.
4. Stop with an error if `git --literal-pathspecs ls-files -z -- <path>` lists nothing.
5. Otherwise the only area is `_path`, over those files. Its standard is the routed standard of
   the surface whose path contains the given path, if any; otherwise `none`.

### Step 3 — Confirmation

Show the user:

- a table with one row per area: area, tracked files, standard (`none` when it has none);
- "up to <2 × areas> subagents at the most-capable tier, one at a time", counting only areas with
  tracked files;
- that every tracked lockfile in scope goes through the dependency scan, so package names and
  versions reach osv.dev or the package registry;
- the plain warning "A whole-project audit can take a long time and use many tokens."

Ask once whether to proceed. On no, stop with no writes. Nothing is dispatched before this answer.

### Step 4 — Run directory

1. If `.apex/work/.gitignore` is missing, create it with exactly these two lines, the same body the
   `init` skill writes:

   ```gitignore
   *
   !.gitignore
   ```

2. Branch: `git symbolic-ref --quiet --short HEAD`, or `detached` when it prints nothing.
3. Slug: lowercase the branch, turn every run of characters outside `a-z0-9` into `-`, and trim `-`
   at both ends; an empty result becomes `branch`. For example, `feat/security-reviewer` becomes
   `feat-security-reviewer`.
4. Run name: `<YYYY-MM-DD>-<slug>`, with today's local date.
5. Probe the exact path `.apex/work/security/<run>/`. If it exists, try `<run>-2`, `<run>-3`, and
   so on until one is absent. Never list the folder, never overwrite or reuse a run.
6. Create the directory and tell the user its path, so they can give it back if a compaction drops
   it.
7. Record for the report: the branch, the commit (`git rev-parse --verify --quiet HEAD`, or `none`)
   and the scope (`whole project`, or the path).
