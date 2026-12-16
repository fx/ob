# Documentation

## Specs

| Spec | Description | Status |
|------|-------------|--------|
| [architecture](specs/architecture/) | Single-process Bun server topology, runtime, config, container, and standing testing/lint conventions. | active |
| [obsidian-sync](specs/obsidian-sync/) | Auth-token bootstrap and per-vault obsidian-headless child-process supervision. | active |
| [vault-indexer](specs/vault-indexer/) | Chokidar watcher, Markdown chunker, embedding providers, and per-vault LanceDB store. | active |
| [rest-api](specs/rest-api/) | Vault-scoped HTTP CRUD over arbitrary files, file-and-folder path operations (list, delete, move, copy), tags, grep, and natural-language search over Markdown. | active |
| [mcp-server](specs/mcp-server/) | MCP HTTP/SSE server exposing the same surface as REST as MCP tools and resources. | active |
| [landing-site](specs/landing-site/) | Minimal static one-page landing site at ob.fx.gd, published to GitHub Pages. | active |

## Changes

| # | Change | Spec | Status | Depends On |
|---|--------|------|--------|------------|
| 0001 | [project-scaffold](changes/0001-project-scaffold.md) | [architecture](specs/architecture/) | complete | — |
| 0002 | [obsidian-supervisor](changes/0002-obsidian-supervisor.md) | [obsidian-sync](specs/obsidian-sync/) | complete | 0001 |
| 0003 | [vault-indexer](changes/0003-vault-indexer.md) | [vault-indexer](specs/vault-indexer/) | complete | 0002 |
| 0004 | [rest-api](changes/0004-rest-api.md) | [rest-api](specs/rest-api/) | complete | 0003 |
| 0005 | [mcp-server](changes/0005-mcp-server.md) | [mcp-server](specs/mcp-server/) | complete | 0004 |
| 0006 | [production-image](changes/0006-production-image.md) | [architecture](specs/architecture/) | complete | 0005 |
| 0007 | [indexer-relevance](changes/0007-indexer-relevance.md) | [vault-indexer](specs/vault-indexer/) | complete | 0006 |
| 0008 | [search-relevance](changes/0008-search-relevance.md) | [vault-indexer](specs/vault-indexer/) | complete | 0007 |
| 0009 | [ci-test-suite](changes/0009-ci-test-suite.md) | [architecture](specs/architecture/) | complete | 0006 |
| 0010 | [release-and-image-publishing](changes/0010-release-and-image-publishing.md) | [architecture](specs/architecture/) | complete | 0009 |
| 0011 | [sync-config-bootstrap](changes/0011-sync-config-bootstrap.md) | [obsidian-sync](specs/obsidian-sync/) | complete | 0002 |
| 0012 | [folder-operations](changes/0012-folder-operations.md) | [rest-api](specs/rest-api/) | complete | 0004, 0005 |
| 0013 | [pdf-text-extraction](changes/0013-pdf-text-extraction.md) | [mcp-server](specs/mcp-server/) | complete | 0004, 0005 |
| 0014 | [mcp-folder-scoping](changes/0014-mcp-folder-scoping.md) | [mcp-server](specs/mcp-server/) | complete | 0005, 0008, 0012 |
| 0015 | [sync-stall-watchdog](changes/0015-sync-stall-watchdog.md) | [obsidian-sync](specs/obsidian-sync/) | complete | 0002, 0011 |
| 0016 | [landing-site](changes/0016-landing-site.md) | [landing-site](specs/landing-site/) | complete | — |
| 0017 | [sync-liveness](changes/0017-sync-liveness.md) | [obsidian-sync](specs/obsidian-sync/) | complete | 0015 |
| 0018 | [mcp-read-only-annotations](changes/0018-mcp-read-only-annotations.md) | [mcp-server](specs/mcp-server/) | complete | 0005 |
| 0019 | [unified-list-and-delete](changes/0019-unified-list-and-delete.md) | [rest-api](specs/rest-api/) | complete | 0012, 0014, 0018 |
| 0020 | [move-and-copy](changes/0020-move-and-copy.md) | [rest-api](specs/rest-api/) | complete | 0019 |
| 0021 | [list-tags](changes/0021-list-tags.md) | [vault-indexer](specs/vault-indexer/) | complete | 0008, 0014, 0018 |
| 0022 | [grep](changes/0022-grep.md) | [rest-api](specs/rest-api/) | complete | 0014, 0018, 0019 |
| 0023 | [zero-code-comments](changes/0023-zero-code-comments.md) | [architecture](specs/architecture/) | complete | — |
| 0024 | [incremental-embedding](changes/0024-incremental-embedding.md) | [vault-indexer](specs/vault-indexer/) | complete | 0007, 0020 |
| 0025 | [frontmatter-safety](changes/0025-frontmatter-safety.md) | [rest-api](specs/rest-api/) | complete | — |
| 0026 | [exact-file-edits](changes/0026-exact-file-edits.md) | [rest-api](specs/rest-api/) | complete | — |
| 0027 | [single-write-path](changes/0027-single-write-path.md) | [rest-api](specs/rest-api/) | complete | 0026 |
| 0028 | [error-contract](changes/0028-error-contract.md) | [rest-api](specs/rest-api/) | complete | 0027 |
| 0029 | [mcp-connection-lifecycle](changes/0029-mcp-connection-lifecycle.md) | [mcp-server](specs/mcp-server/) | complete | — |
| 0030 | [strict-static-checks](changes/0030-strict-static-checks.md) | [architecture](specs/architecture/) | complete | 0025, 0027 |
| 0031 | [test-gates](changes/0031-test-gates.md) | [architecture](specs/architecture/) | complete | — |
| 0032 | [merge-gate](changes/0032-merge-gate.md) | [architecture](specs/architecture/) | draft | 0031 |
| 0033 | [image-contents](changes/0033-image-contents.md) | [architecture](specs/architecture/) | complete | — |
| 0034 | [site-gates](changes/0034-site-gates.md) | [landing-site](specs/landing-site/) | complete | 0030, 0032 |
| 0035 | [move-link-scan](changes/0035-move-link-scan.md) | [rest-api](specs/rest-api/) | complete | 0027 |
| 0036 | [chunker-completeness](changes/0036-chunker-completeness.md) | [vault-indexer](specs/vault-indexer/) | complete | 0025 |
| 0037 | [process-lifecycle](changes/0037-process-lifecycle.md) | [obsidian-sync](specs/obsidian-sync/) | complete | 0029 |
| 0038 | [index-convergence](changes/0038-index-convergence.md) | [vault-indexer](specs/vault-indexer/) | complete | 0025 |
| 0039 | [store-maintenance](changes/0039-store-maintenance.md) | [vault-indexer](specs/vault-indexer/) | complete | — |
| 0040 | [bounded-embedding](changes/0040-bounded-embedding.md) | [vault-indexer](specs/vault-indexer/) | complete | 0038 |
| 0041 | [search-results](changes/0041-search-results.md) | [vault-indexer](specs/vault-indexer/) | complete | — |
| 0042 | [config-strictness](changes/0042-config-strictness.md) | [architecture](specs/architecture/) | complete | — |
| 0043 | [docs-parity](changes/0043-docs-parity.md) | [architecture](specs/architecture/) | complete | 0028, 0031, 0032 |
