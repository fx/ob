# 0030: Strict static checks

## Summary

Let the compiler and linters decide everything they can: current TypeScript and Biome, stricter compiler flags, a type-aware linter for dropped promises, enforced module boundaries, dead-code detection, and size limits that only go down.

**Spec:** [Architecture](../specs/architecture/)
**Status:** complete
**Depends On:** 0025, 0027

## Motivation

Measured at 446edc0:

- **A dropped `await` passes every gate.** Removing each `await` statement in `src/` one at a time gives 164 variants, and no rule looks for any of them.
- **Declared rules are not enforced.** The spec says schemas live in `src/schemas/` and no field is defined twice; seven MCP tools define their own. `frontmatterToObject` exists twice. `apache-arrow` is imported and not declared. Three module cycles exist.
- **Tools are behind.** TypeScript 5.7 against 7.0, Biome 1.9 against 2.6. Biome 2 has the cycle, boundary and dependency rules needed here.
- **Dead code has collected:** 13 exports nobody uses.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture › Testing & Lint](../specs/architecture/index.md#testing--lint)). CI runs these on every pull request:

- Tests run under `bun test` only; no `.skip` / `.only`.
- The 100% per-file line and function coverage gate on `src/` MUST hold (`bun run test:cov`). New code without tests is a defect.
- A capability on both REST and MCP keeps its parity test under `test/parity/`.
- LanceDB is exercised with a real store in a temporary directory; calls to Obsidian and OpenAI stay mocked.
- `bun run lint` and `tsc --noEmit` MUST pass, with no code comment and no inline suppression.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

### Behavior owned by the spec

[Architecture › Static checks](../specs/architecture/index.md#static-checks) owns what must fail the build, and [Shared Service Core](../specs/architecture/index.md#shared-service-core) the dependency direction. Their scenarios are this change's acceptance criteria and are not restated here. The change removes their **Planned** markers when it lands.

### What this change owns

- **Three PRs in order:** compiler, linters, boundaries and dead code. Each leaves `main` with no known hit.
- **The recorded maxima**, written in `biome.json` for `src/`: cognitive complexity 47, function length 319 lines, file length 877 lines, measured when the limits landed. The reading at 446edc0 was 53, 247 and 720; the longest function and file grew in the changes merged since, and meeting the earlier values would mean the splitting this change leaves out. The limits stop further growth from here and are only ever lowered.

## Design

| Tool | Owns | Hits to fix |
|---|---|---|
| TypeScript 7.0.2, `@types/bun` 1.4.4 | `exactOptionalPropertyTypes`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noUncheckedSideEffectImports`, `erasableSyntaxOnly`, `allowUnreachableCode: false`, `allowUnusedLabels: false` | 17 from the Bun types (one cause: the injected `fetch` type), 9, 5, then 0 each |
| Biome 2.6.11, `--error-on-warnings` | format, style, `noUndeclaredDependencies`, `noImportCycles` with types, `noCommonJs`, `noUnassignedVariables`, the three size limits | 72 files reformatted; 1, 10, 9, 7, 1 |
| oxlint 1.98.0 with oxlint-tsgolint 7.0.2009 | type-aware rules only: floating and misused promises, `await-thenable`, exhaustive switch, unsafe `any` in `src/` | 5 |
| ast-grep with `sgconfig.yml` | comment ban, vault filesystem, literal replacement | 0 after 0026 and 0027 |
| knip 6.56.0, `ignoreExportsUsedInFile` | unused files, exports, dependencies | 13 |

Measured again when the third PR landed: knip found 12 unused exports and exported types, `SetupTransientError` among them, which nothing threw; Biome reported the same three cycles and no other, the `vault` one running through eight modules; the seven tool schemas were still inline; and nothing imported against the dependency direction.

All of it together takes about 2 seconds. `sgconfig.yml` replaces the file-list part of `lint:comments`; the two `git grep` checks stay, because ast-grep reads neither TOML, the Dockerfile, the Makefile nor ignore files.

### Decisions

- **Decision:** Add oxlint for type-aware rules instead of relying on Biome's floating-promise rule.
  - **Why:** It caught 156 of the 164 removed awaits; Biome caught 138 and missed every `fs` call, the ones that matter most here. The 8 left end in `.catch(...)`, which is allowed by design.
  - **Alternatives considered:** typescript-eslint finds the same but does not support TypeScript 7. Accepting Biome's result leaves file writes uncovered.
- **Decision:** Size limits start at today's worst value.
  - **Why:** They stop growth now without a refactoring nobody asked for.
  - **Alternatives considered:** Common defaults (complexity 15, 50 lines) give more than 50 hits in `src/`.
- **Decision:** Move the tool schemas to `src/schemas/` and ban the schema library in `src/mcp/tools/`.
  - **Why:** The rule exists already; the ban makes it hold.
- **Decision:** Break each cycle by moving the shared types into a module that imports none of the cycle: `embeddings/embedder.ts`, `mcp/deps.ts`, and in `vault` `service.ts` for the service's dependencies and helpers, `hooks.ts` for the hook and guard types, `grepProtocol.ts` for the grep worker's messages.
  - **Why:** No behaviour changes, and each importer names the module that defines what it uses.
  - **Alternatives considered:** Merging the modules of a cycle into one file grows files past the size limit.
- **Decision:** Check the dependency direction and the package restrictions with `test/check-imports.ts`, over `oxc-parser` 0.162.0, on what each module reference resolves to.
  - **Why:** Biome's `noRestrictedImports` matches how a specifier is spelled. Review found one bypass after another: a folder root, an escaped or absolute specifier, a backslash in a module URL, an `import("…")` type, a template literal. Resolving after decoding closes the class instead of each spelling.
  - **Alternatives considered:** Biome's patterns plus ast-grep rules (each fix left another spelling open); oxlint has no `import/no-restricted-paths`; `Bun.Transpiler.scanImports` drops `import type`, `import("…")` types and module URLs.
- **Decision:** knip ignores `@ast-grep/cli` and `@stryker-mutator/core`, and the binaries mise installs.
  - **Why:** They are used through `xargs ast-grep` and `node_modules/.bin/stryker`, which knip does not read, and mise, not `package.json`, owns the binaries.

### Non-Goals

Considered, measured, and left off:

- `noPropertyAccessFromIndexSignature` (188 hits, already safe through `noUncheckedIndexedAccess`), `isolatedDeclarations` (207, nothing emits declarations), `skipLibCheck: false` (142, all in dependencies).
- Biome `noUnnecessaryConditions` (7 of 7 false), `noUnresolvedImports` (10 of 10 false), `useAwait` (251), `useErrorCause` (23, mostly intended).
- dependency-cruiser (one rule more than Biome, for another tool), a duplication gate (1% today), and a ban on empty `catch` (misses the cases that matter).
- Splitting large files.

## Tasks

- [x] Compiler: TypeScript 7.0.2, `@types/bun` 1.4.4, the flags above; type the injected `fetch` by what is used of it; `engines.bun` becomes `1.4.4`.
- [x] Linters: Biome 2.6.11 with the rules above (the reformat is its own commit), oxlint, `sgconfig.yml`, one `lint` script. Declare `apache-arrow` 18.1.0.
  - [x] Test that lint fails on one planted violation per rule family: dropped `await fs.rename`, undeclared import, cycle, adapter importing against the direction, unused export, schema in a tool file.
- [x] Boundaries and dead code: move the seven tool schemas to `src/schemas/`; break the three cycles (`embeddings/index`, `mcp/index` with `scope`, `vault/files` with `guarded`); remove the 13 unused exports and `SetupTransientError`; turn on the layer rules and knip.
- [x] Tracking: tick this list, set Status to complete, remove the spec's **Planned** markers for this change, sync `docs/index.yml` / `docs/index.md`.

## References

- Spec: [Architecture](../specs/architecture/)
