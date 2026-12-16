# PR Review

## Task Cross-Reference

Cross-reference every PR against task lists in `docs/changes/` and `docs/tasks.md`. If the PR completes work tracked in those files, the task checkboxes MUST be updated in this same PR. Request changes if missing.

- Credential bootstrap (docs/specs/obsidian-sync/index.md › Credential bootstrap): when the auth token file or its parent directory mode cannot be changed, for any reason, startup deliberately continues and logs one warning naming the path and its full mode. Do not ask to rethrow or narrow `chmod` errors there; the spec decides it.

## Spec Changelog Tables Are History

Each spec's `## Changelog` table is append-only history: a row records what was true or planned on its date and is never edited afterwards. When a change lands, its PR appends a new `Landed:` row; earlier `Planned:` rows that name the same change stay exactly as written, and the newer row supersedes them. Do not ask a PR to edit, trim or remove an older changelog row, and do not treat an older `Planned:` row as contradicting a newer `Landed:` row. The **Planned** markers this applies to are only the `> **Planned:**` blockquotes in spec body sections, which an implementing PR does remove.
