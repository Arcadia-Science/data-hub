# Developer docs

Documentation for developing and self-hosting Data Hub itself, including
deploying the web app and AWS infrastructure (see
[First-time deployment](first-time-deployment.md)). User, operator, and admin
documentation (installing a watcher, adding an instrument, managing tokens)
lives on the [docs site](https://datahub.arcadiascience.com/docs) instead. Its
source is in [`../site`](../site/README.md), and the [`docs/` README](../README.md)
explains the split. These developer docs are plain Markdown read on GitHub, and
the docs site does not render them.

- [Getting started](getting-started.md) — development setup, environment variables, running locally
- [Local development](local-development.md) — zero-credential dev workflow for the web app + API + database (no watcher / Lambda needed)
- [Test watchers on AWS](test-watchers-on-aws.md) — real watchers on Linux and Windows that report to staging: setup, commands, cost, and removal
- [Cursor Cloud](cursor-cloud.md) — PostgreSQL, `web/.env`, and toolchain setup on a Cursor Cloud VM, plus the recommended dashboard install script
- [Architecture](architecture.md) — system overview, data flow, and design decisions
- [MCP Apps](mcp-apps.md) — run-report View: host render flow, the three app-only tools, the shared data source, `mcp-apps:build`, and the gitignored HTML artifact
- [Docs and changelog over MCP](mcp-docs.md) — how the `search_docs`, `read_doc`, and `search_changelog` tools get their content, how search works, how changelog entry links work, and what to update when docs change
- [Testing](testing.md) — per-package test frameworks, the shared test-server fixture, S3 mocking, the end-to-end watcher suite
- [Watcher](watcher.md) — CLI commands, configuration, run detection, upload modes
- [Lambda](lambda.md) — processing pipeline, supported instruments, adding new instruments
- [Shared library](shared-library.md) — module reference for `data-hub-shared`
- [First-time deployment](first-time-deployment.md) — step-by-step self-hosting guide: database, Vercel web app, and AWS S3 + Lambda
- [CI and deployment](ci-and-deployment.md) — GitHub Actions workflows, branch strategy, and how CI redeploys each piece
- [Run archives](run-archives.md) — "Download all" flow, cache/dedup model, and on-call runbook
- [Conventions](conventions.md) — S3 key layout, instrument IDs, code style, environments
- Usage events are listed under [Architecture](architecture.md#key-design-decisions) (Vercel Web Analytics custom events)
