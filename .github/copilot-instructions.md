# PR Review

## Task Cross-Reference

Cross-reference every PR against task lists in `docs/changes/` and `docs/tasks.md`. If the PR completes work tracked in those files, the task checkboxes MUST be updated in this same PR. Request changes if missing.

- Credential bootstrap (docs/specs/obsidian-sync/index.md › Credential bootstrap): when the auth token file or its parent directory mode cannot be changed, for any reason, startup deliberately continues and logs one warning naming the path and its full mode. Do not ask to rethrow or narrow `chmod` errors there; the spec decides it.

## Spec Changelog Tables Are History

Each spec's `## Changelog` table is append-only history: a row records what was true or planned on its date and is never edited afterwards. When a change lands, its PR appends a new `Landed:` row; earlier `Planned:` rows that name the same change stay exactly as written, and the newer row supersedes them. Do not ask a PR to edit, trim or remove an older changelog row, and do not treat an older `Planned:` row as contradicting a newer `Landed:` row. The **Planned** markers this applies to are only the `> **Planned:**` blockquotes in spec body sections, which an implementing PR does remove.

## Vault Races Against Outside Processes

The vault containment and entry-type guarantees hold against every operation this server performs: they are checked under the path lock and re-checked at the last filesystem call (`guarded`). A process outside the server can still change the filesystem between that last check and the system call itself; POSIX offers no atomic primitive to close that window (for example, rename cannot be restricted to replacing only a regular file). Do not report that residual window as a defect unless the change drops a check that the guarded path performs, or the race can be won by a request to this server.

## Gate Logic Comes From the Pull Request

The logic a `pull_request` run executes, `.github/workflows/ci.yml` and `test/ci.ts` included, comes from the pull request itself by GitHub's design. Do not report that a pull request could alter it to bypass `gate`: that boundary is the ruleset's required workflow from the default branch and `gate` required from GitHub Actions (docs/specs/architecture/index.md › Image build and CI). Do report defects that let a non-malicious change pass `gate` wrongly, such as a misclassified path or a job left out that its rule requires.

## Completed Change Documents Are History

A change document in `docs/changes/` whose Status is `complete` records the change as it shipped, including the exact dependency versions its tasks named (for example "Declare `apache-arrow` 18.1.0"). A later PR that bumps such a dependency, a Dependabot update included, leaves the completed document as written; current versions belong in the living specs under `docs/specs/` and in `package.json`. Do not ask a PR to edit a completed change document's checked tasks or text to match a newer version.
