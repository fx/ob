# PR Review

## Task Cross-Reference

Cross-reference every PR against task lists in `docs/changes/` and `docs/tasks.md`. If the PR completes work tracked in those files, the task checkboxes MUST be updated in this same PR. Request changes if missing.

- Credential bootstrap (docs/specs/obsidian-sync/index.md › Credential bootstrap): when the auth token file or its parent directory mode cannot be changed, for any reason, startup deliberately continues and logs one warning naming the path and its full mode. Do not ask to rethrow or narrow `chmod` errors there; the spec decides it.
