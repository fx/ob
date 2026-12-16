# Landing Site

## Overview

`ob` has a one-page public landing site at `https://ob.fx.gd`. It says what `ob` is, shows how to run it, and links to the repository. The site MUST stay minimal. It is not documentation and does not replace the README.

## Background

- Status: **implemented** by [Change 0016](../../changes/0016-landing-site.md), which builds `site/` and publishes it to GitHub Pages; since [Change 0032](../../changes/0032-merge-gate.md) the CI workflow's `site` and `deploy-site` jobs do both. DNS for `ob.fx.gd` resolves as a CNAME to `fx.github.io`.
- The [README](../../../README.md) owns the run instructions, configuration reference, and operator guidance. The [Architecture spec](../architecture/index.md) owns the repository layout and the container image. This spec owns only what a visitor to `ob.fx.gd` can observe, plus how the site gets published.

## Requirements

### Hosting

- The site MUST be served at `https://ob.fx.gd/` over HTTPS. Plain-HTTP requests MUST redirect to HTTPS.
- The site MUST be fully static. The page MUST NOT call any backend or `ob` API, and MUST NOT load analytics or tracking.
- Site assets MUST NOT be part of the `ob` container image.

#### Scenario: HTTP is upgraded

- **GIVEN** the site is published
- **WHEN** a client requests `http://ob.fx.gd/`
- **THEN** it is redirected to `https://ob.fx.gd/`
- **AND** that URL returns 200 with the landing page

### Publishing

- A change to the site merged to `main` MUST be published without manual steps.
- A change that touches only the site MUST NOT publish a container image, run the server's tests, or cut a release.
- A site that fails to build MUST NOT replace the published site.
- The site's code MUST pass the same formatter, linter, and compiler strictness as the server's, checked on every pull request that touches it.

#### Scenario: Site-only merge

- **GIVEN** a merged PR whose diff is confined to the site
- **WHEN** it lands on `main`
- **THEN** the published site reflects it
- **AND** no `ghcr.io/fx/ob` tag is pushed, the server's tests do not run, and release-please does not propose a version bump for it

#### Scenario: Broken build

- **GIVEN** a site change that fails to type-check or build
- **WHEN** it lands on `main`
- **THEN** the previously published site keeps being served

### Content

The site is one page. It MUST contain:

- the project name and a one-sentence description of what `ob` is;
- how to run `ob`, which can be copied in one action: while the `ghcr.io/fx/ob` image is private, how to build it from source and run it, in place of the canonical `docker run` against the published image ([Change 0034](../../changes/0034-site-gates.md#open-questions));
- a short list of core capabilities: Obsidian Sync, natural-language search, REST and MCP access, and a single container;
- how to point an MCP client at a running server;
- path-scoped MCP sessions — a URL that confines a session to one vault folder and presents it as the root — featured prominently, with the note that scoping is not an authentication boundary;
- a brief list of the MCP tools, naming exactly the tools the server on `main` registers, and how many there are;
- a plain statement that the server has no built-in authentication and belongs on a private network or behind an authenticating proxy;
- the license (MIT);
- links to the GitHub repository (README), releases, and issues.

The page MUST NOT restate the configuration reference, env-var table, or operator guidance. It links to the README, which owns them. Anything beyond the list above SHOULD be left out.

#### Scenario: The tool list follows the server

- **GIVEN** a pull request that registers a new MCP tool, or removes one, and leaves the page alone
- **WHEN** CI runs
- **THEN** the static checks fail, naming the difference between the page's list and the server's

#### Scenario: Copying the run command

- **GIVEN** the landing page
- **WHEN** the visitor activates the copy control on the run command
- **THEN** the clipboard holds exactly the command text, with no prompt glyph
- **AND** the control briefly confirms the copy

#### Scenario: Clipboard API unavailable

- **GIVEN** a browser where the async clipboard API is missing or rejects
- **WHEN** the visitor activates the copy control
- **THEN** the command is still copied through a fallback, or the control shows no success state

### Look and Feel

- The page MUST use the fx design system.
- By default the page MUST follow the visitor's system color scheme. It MUST offer a light/dark toggle and remember an explicit choice across visits, with no flash of the wrong theme on load.
- The page MUST be usable at 360 px wide with no horizontal page scroll. Long command lines scroll inside their own block.
- Every interactive control MUST be reachable by keyboard, and icon-only controls MUST have an accessible name.

#### Scenario: Remembered theme

- **GIVEN** a visitor on a light-mode system who switched the page to dark
- **WHEN** they reload the page
- **THEN** it renders dark from the first paint

### Metadata

- The page MUST set a descriptive `<title>`, a meta description, Open Graph title, description, and type, and `og:url` of `https://ob.fx.gd`.
- The page MUST serve a favicon.

## Design

### Architecture

- `site/` is a standalone package with its own lockfile. It is not a workspace of the root package.
- It is a single-page React app built with Vite and styled with `@fx/ui` (the fx design system, from GitHub Packages) plus Tailwind. `vite build` writes static output to `site/dist`.
- The `site` job of the CI workflow (`.github/workflows/ci.yml`) builds `site/` whenever a pull request or push changes a file under it, and on every `v*` tag, and uploads `site/dist`; the `deploy-site` job deploys that build to GitHub Pages on a push to `main`, only after the run's `gate` passed and only when no newer commit on `main` changed `site/` (see [Architecture › Image build and CI](../architecture/index.md#image-build-and-ci)). The custom domain is recorded in `site/public/CNAME`. A pull request only builds, so a broken site shows before merge.
- The `site` job has no `configure-pages` step. That action only hands a base path to a static site generator, and Vite builds against the site root because Pages serves the site from its custom domain; keeping it would grant the `site` job `pages: write` for nothing.
- Tailwind scans `@fx/ui`'s compiled `dist` as a source, because its components ship pre-compiled and Tailwind only generates the utilities it sees.
- The Vite dev server listens on all interfaces and accepts only hosts under `.ts.net`, so it is reachable over a Tailscale tailnet with Vite's DNS-rebinding protection still on.
- An inline script in `index.html` applies the stored or system theme before the first paint.
- The page describes `main`, which is what it deploys from, not the latest release. The MCP tool names live in `site/src/tools.ts`, grouped as the page shows them, and the page states the number of tools from that file, so no count is written in its text. `test/site/tools.test.ts` opens an unscoped and a scoped MCP session on the server and fails unless the file names exactly the tools each `tools/list` answer names, each once. It runs under `bun run test:static`, so the `static` job runs it on every pull request, site-only ones included, and a pull request that changes the tools must change the page with them.
- Biome formats and lints `site/src/` and `site/vite.config.ts` with the root's `biome.json`, from the root and without the site's dependencies, so the `static` job needs no GitHub Packages token for it. `site/tsconfig.json` sets every strict flag the root `tsconfig.json` sets, which `test/site/strictness.test.ts` checks, and `tsc --noEmit` runs in the site's `build`, which the `site` job runs on every pull request that changes `site/`. oxlint's type-aware rules do not cover the site: they need the site's types, which only its install, and so the token, provides (see [Architecture › Testing & Lint](../architecture/index.md#testing--lint)).

### Content Shape

Header: `$ ob` wordmark, GitHub link, theme toggle. Hero: headline, one-sentence description, the copyable run command, and links to the README. A four-cell capability grid. A prominent path-scoped sessions section directly after the grid: the three MCP URL shapes, the per-agent-folder pitch, and a "Connect an agent" client config using a scoped URL, next to the not-an-access-control note and the no-auth statement. A brief MCP tool list, grouped. Footer links. [Change 0016](../../changes/0016-landing-site.md#decisions) records the original copy; [Change 0034](../../changes/0034-site-gates.md) replaced its run command with a build from source and its tool list with `site/src/tools.ts`.

## Constraints

- **DNS:** `ob.fx.gd` → CNAME `fx.github.io`, already in place (verified 2026-09-15). Changing it is outside this repository.
- **Package auth:** `@fx/ui` is public but only published to `npm.pkg.github.com`, which rejects anonymous installs (401, verified 2026-09-15). `fx/ob` has been granted Actions access to the package, so the workflow's own `GITHUB_TOKEN` with `packages: read` is sufficient; no extra secret is needed.
- **Privacy:** the page and its build output carry no personal data, internal hostnames, or private domains.

## Open Questions

- **Image tag on the page.** **Default:** `:latest`, with the README's pinning table linked for anyone who wants an exact version. Moot while the image is private: the page builds a local `ob` image and names no tag ([Change 0034](../../changes/0034-site-gates.md#open-questions)).

## References

- [GitHub Pages custom domains](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site)
- [Architecture › Project Layout](../architecture/index.md#project-layout-source-tree)
- [README](../../../README.md): owns run instructions and configuration

## Changelog

| Date | Change | Document |
|------|--------|----------|
| 2026-09-15 | Initial spec created (planned, not yet implemented) | [0016-landing-site](../../changes/0016-landing-site.md) |
| 2026-09-15 | Implemented: `site/` package and `Pages` workflow; `site/**` excluded from CI, Docker, and release-please | [0016-landing-site](../../changes/0016-landing-site.md) |
| 2026-09-15 | Content amended to feature path-scoped MCP sessions and a brief MCP tool list (user request) | [0016-landing-site](../../changes/0016-landing-site.md) |
| 2026-12-15 | Planned: the site joins the repository's static checks, and its tool list is checked against the server. A site-only change still skips the server's tests and the image, but no longer the static checks. | [0034-site-gates](../../changes/0034-site-gates.md) |
| 2026-12-15 | Design › Architecture gains what the `pages.yml` and `site/` comments recorded: PRs build without deploying, why there is no `configure-pages` step, why Tailwind scans `@fx/ui`'s `dist`, and the dev server's host allow-list. No behaviour change. | [0023-zero-code-comments](../../changes/0023-zero-code-comments.md) |
| 2026-12-16 | Planned: a push to `main` deploys the site only after its `gate` passed. | [0032-merge-gate](../../changes/0032-merge-gate.md) |
| 2026-12-16 | Planned: while the image stays private, the page shows how to build it from source in place of the `docker run` against the published image. | [0034-site-gates](../../changes/0034-site-gates.md) |
| 2026-12-16 | Landed: the site is built by the `site` job of the CI workflow and deployed by its `deploy-site` job, on a push to `main` and only after `gate` passed; the `Pages` workflow is gone. | [0032-merge-gate](../../changes/0032-merge-gate.md) |
| 2026-12-16 | Landed: Biome checks the site and its `tsconfig.json` takes the root's strict flags; the tool list is data in `site/src/tools.ts` that a static test holds to the server's `tools/list`, and the page states its count from it; the run command builds the image from source while the image is private. | [0034-site-gates](../../changes/0034-site-gates.md) |
