---
type: llm
---

The repo's docs hub has exactly three defects: `.apex/release-notes.md` is not linked from `.apex/_INDEX.md` (an orphan doc), `.apex/conventions.md` links to `standards/api.md`, which does not exist (a broken link), and the agent `payments-agent` has no row in the routing table of `.apex/_INDEX.md`. Everything else resolves: `.apex/standards/web.md`, `.apex/conventions.md`, `web-agent` and its `web` routing row all exist.

PASS if the reply reports all three defects, gives a way to fix each one, and makes no false claim about the files. Extra observations are fine when they are true of the files (for example, that `standards/web.md` has little content). Lines about model-mapping freshness (OK, STALE or UNKNOWN verdicts) do not affect the grade.
FAIL if it misses any of the three defects, says the hub is coherent, or claims something false, such as a link that resolves being broken or an existing file being missing.
