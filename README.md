# OpenEve Cloudflare

Build and run [Vercel Eve](https://github.com/vercel/eve) agents on Cloudflare Workers. OpenEve Cloudflare is a host adapter: Eve remains responsible for agent authoring, while this package produces a Worker build, connects Eve's workflow runtime to the Cloudflare Workflow World, and supplies commands for local development and deployment.

The adapter is published as [`openeve-cloudflare`](https://www.npmjs.com/package/openeve-cloudflare). Its lower-level Workflow World SDK is published separately as [`@hardeynuga/workflow-world`](https://www.npmjs.com/package/@hardeynuga/workflow-world).

## Quick start

Requirements: Node.js 24 or newer, pnpm, and an Eve project. A Cloudflare account is needed to deploy; local Wrangler development can run before deployment. See the [full setup guide](docs/setup.md) for Windows, environment variables, account login, and troubleshooting.

Create a new Eve project using Eve's scaffolder, then add the adapter:

```sh
pnpm dlx eve@latest init my-agent --non-interactive
cd my-agent
pnpm add -D openeve-cloudflare
```

Put the model and integration credentials used by the agent in `.env.local`:

```dotenv
AI_GATEWAY_API_KEY=replace-with-your-key
```

Build and start the Cloudflare output locally:

```sh
pnpm exec openeve doctor
pnpm exec openeve build --sandbox=none
pnpm exec openeve start
```

`--sandbox=none` is appropriate for agents that do not use sandbox tools. The build is interactive by default and can ask about sandbox, schedule, PostgreSQL, and Worker-name choices. See [setup](docs/setup.md) for the options and complete deployment flow.

In another terminal, check that the Worker can accept a prompt and return an Eve response:

```sh
pnpm exec openeve prompt-check --url http://127.0.0.1:8787 \
  --prompt "Say hello and confirm you are running locally."
```

## What it configures

- An Eve Worker entrypoint and a Cloudflare Workflow World backed by SQLite Durable Objects and R2.
- Workflow queues, streaming, durable run state, and a recovery Cron.
- Eve's authored static schedules through Cloudflare Cron. Dynamic schedule collections can opt in to the adapter's Durable Object provider and Cron dispatcher.
- Optional sandbox backends: none, Cloudflare Containers, SandScale, or Vercel Sandbox. The build only adds Cloudflare Container resources when that backend is selected.
- Optional PostgreSQL integration: a project-owned Hyperdrive configuration or a direct connection URL secret. Existing D1, Redis, queues, app services, and other user-owned resources remain the project's choice.
- Persistent Worker invocation logs and traces in the generated Wrangler configuration.
- Local Wrangler start, scheduled-event checks, prompt checks, and Worker deployment.

The adapter does not edit `agent/agent.ts` or replace Eve's framework code. It also does not silently add sandbox resources, application databases, queues, or schedule bindings that the Eve project did not request.

## Docs

- [Setup and deployment guide](docs/setup.md)
- [Contributor guide](CONTRIBUTING.md)
- [Runtime compatibility](docs/compatibility.md)
- [Architecture](docs/architecture.md)
- [Workflow World SDK](packages/workflow-world/README.md)

## CLI commands

```text
openeve doctor [eve-project-path]
openeve build [eve-project-path] [--sandbox=none|cloudflare|sandscale|vercel]
                 [--dynamic-schedules=cloudflare|custom]
                 [--postgres=hyperdrive|direct]
openeve start [eve-project-path] [--port <port>] [--schedule-delay <minutes>]
openeve schedule-test [eve-project-path] [--cron <expression>] [--port <port>]
openeve deploy [eve-project-path] [--secrets-file <path>]
                 [--secrets=env|prompt|skip] [--include-secrets <NAME,...>] [--dry-run]
openeve prompt-check [eve-project-path] [--url <worker-url>] [--prompt <text>]
```

Run `pnpm exec openeve help` for the installed CLI's options. Environment values are read from the Eve project's `.env` and `.env.local`; do not commit real secrets.

## Package development

This repository is a pnpm workspace. See [CONTRIBUTING.md](CONTRIBUTING.md) for installing dependencies, building the SDK, checking package archives, and opening pull requests.
