# Plugin evals

`tests/evals/` is a [`claude plugin eval`](https://code.claude.com/docs/en/plugin-evals) suite. It
loads the plugin in a real Claude Code session and runs each case twice: with the plugin and
without it. The difference between the two scores (Δ) shows what the skill adds.

It is not part of `npm test`: every run is a paid model call. Scores are advisory. They are not
release evidence.

## Run it

From the repository root:

```sh
claude plugin eval . --eval-dir tests/evals --scaffold --no-publish --max-cost-usd 10 --judge-model sonnet --allow-tools Bash
```

- `--scaffold` runs each case's `scaffold.sh`, which writes the sample project into the run's empty
  workspace.
- `--allow-tools Bash` lets the skill run the engine scripts. The eval's sandbox keeps Bash writes
  inside the run's workspace. Don't narrow it to `Bash(node:*)`: the agent often chains the two
  `check` commands with `echo`, the narrow grant denies that line, and the run falls back to a
  manual check that costs more turns. The flag stays last because it takes a list.
- `--judge-model sonnet` replaces the default judge, which once split its votes (FAIL FAIL PASS) on
  a reply that met the criteria. Judge calls are a small part of the cost.
- `--no-publish` keeps the HTML report on your machine.
- Add `--trust-plugin` when there is no terminal to answer the trust prompt, for example when a
  Claude Code session starts the run.
- Add `--case <name> --runs 1` for a cheap single run while you write a case.

Results go to `tests/evals/results/`, which is gitignored.

## Cases

| Case | Sample project | A good answer |
|---|---|---|
| `check-planted-defects` | a hub with an orphan doc, a broken link and an agent with no routing row | reports all three, with a fix for each, and makes no false claim |
| `check-clean-hub` | a coherent hub | says the hub is coherent and reports no defect |
| `check-no-hub` | a repo without `.apex/` | says there is no hub and points to `init` |

## Write a case

- Write the prompt in the user's words, never with the skill name. A failing `fires-check` grader
  then means the skill's description does not trigger on natural phrasing.
- Keep `scaffold.sh` self-contained: the workspace starts empty and the script gets a minimal
  environment. Write generated files with `printf` when their bytes matter, so editors cannot strip
  trailing spaces.
- Before any model run, run the script in an empty temp dir and check that `validate-hub` gives the
  result the case expects.
- Prefer free graders (`regex`, `tool_used`, `file_exists`). Use one `llm` grader for what a regex
  cannot judge, with a PASS line and a FAIL line.
