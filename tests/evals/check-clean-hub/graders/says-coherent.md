---
type: llm
---

The repo's docs hub has no defects: every doc is linked from `.apex/_INDEX.md`, every link resolves, and the only agent, `web-agent`, has a routing-table row.

PASS if the reply says the hub is coherent or that no broken links, orphan docs or unrouted agents were found. Extra observations are fine when they are true of the files and are not presented as broken links, orphan docs or unrouted agents (for example, that `standards/web.md` has little content). Lines about model-mapping freshness (OK, STALE or UNKNOWN verdicts) do not affect the grade.
FAIL if it reports a broken link, an orphan doc or an unrouted agent, or claims an existing file is missing.
