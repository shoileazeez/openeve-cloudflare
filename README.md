# OpenEve Cloudflare

An OpenNext-style host adapter that builds Eve projects for Cloudflare Workers. Eve remains the agent framework; this package supplies the Cloudflare build output, Worker entrypoint, Workflow World, CLI, and deployment guide.

## What the adapter configures

- Eve sessions, streaming, and durable workflows on SQLite-backed Durable Objects, R2, and a Worker service entrypoint.
- Eve static Cron handlers through Cloudflare's `scheduled()` event.
- An optional Durable Object dynamic schedule provider. When the CLI detects `defineDynamicSchedules()` under `agent/schedules/`, it offers Cloudflare Durable Objects and Cron and generates a temporary one-minute Eve dispatcher during the build. Pass `--dynamic-schedules=cloudflare` to select it non-interactively, or `--dynamic-schedules=custom` to keep explicit project providers.
- Optional sandbox backends: none, Cloudflare Containers, SandScale, and Vercel Sandbox. Container bindings are generated only for the Cloudflare Container choice.
- PostgreSQL projects choose between a new project-owned Hyperdrive config and a direct connection URL secret. Hyperdrive is recommended for shared connection pooling; direct Worker TCP connections are supported. Existing project bindings and app services otherwise remain project-owned. The adapter does not replace D1, Redis, model providers, or other storage choices.
- Local Wrangler startup, health checks, manual scheduled-event triggering, ACP prompt checks, and Worker deployment.

See [runtime compatibility](./docs/compatibility.md) for the Vercel-to-Cloudflare feature map and its current boundaries.

## Build and run an Eve project

Use the package from the Eve project's root:

```sh
pnpm add -D openeve-cloudflare
pnpm exec openeve doctor
pnpm exec openeve build --sandbox=none
pnpm exec openeve start --schedule-delay=5
```

The build loads values from the project's `.env` and `.env.local`, identifies environment names referenced by Eve files, and asks for missing values in an interactive terminal. PostgreSQL projects choose `--postgres=hyperdrive` or `--postgres=direct`; Hyperdrive mode creates a dedicated config. Local `start` passes referenced values to Wrangler. `openeve deploy` prompts to use `.env.local`, another secrets file, or hidden one-by-one entry, then uploads source-referenced names with the Worker deployment. Pass `--secrets-file=<path>` for non-interactive deployment; add `--include-secrets=NAME,...` to upload an explicitly requested value that Eve source does not reference.

Wrangler prints the Worker URL after the server is ready. The optional `--schedule-delay=5` fires the first project Cron five minutes after that. Trigger a Cron immediately from another terminal with `openeve schedule-test --cron="* * * * *"`; pass a specific expression to exercise that Eve schedule.

Run a real session after the Worker has started:

```sh
pnpm exec openeve prompt-check --url http://127.0.0.1:8787 --prompt "Say hello and confirm you are running on Cloudflare."
```

Deploy the built output with the Worker secrets and resources already configured:

```sh
pnpm exec openeve deploy
```

The CLI does not create Cloudflare accounts or application databases. Hyperdrive mode creates a dedicated config for the selected project database; `openeve deploy` uploads selected secrets with the Worker build. The generated Wrangler config lists other adapter resources.

## New project example

[`examples/hade-growth-agent`](./examples/hade-growth-agent) researches public business growth opportunities for Hade Agency in Ethiopia. It demonstrates AI Gateway, Eve web search, Tavily MCP, PostgreSQL through Hyperdrive, Slack reporting, weekday and Saturday Cron, and opt-in dynamic schedules. It selects no sandbox because it does not use sandbox tools.

The project-owned Hyperdrive ID is stored in `.openeve-cloudflare.json`; the local connection URL remains in ignored `.env.local`.

## Package development

The CLI package depends on the separately published Workflow World package. Build and package them with pnpm:

```sh
pnpm --filter @openeve-cloudflare/workflow-world build
pnpm pack --dry-run
```

Publish `@openeve-cloudflare/workflow-world` before publishing `openeve-cloudflare` so the CLI package's workspace dependency can be resolved by npm users. No package has been published by this workspace.
