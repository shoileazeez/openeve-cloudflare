# Setup and deployment

This guide takes an Eve project from local development to a Cloudflare Worker. The adapter consumes an Eve project; use Eve's own scaffolder and authoring guide to create the agent, then add OpenEve Cloudflare to that project.

## Requirements

- Node.js 24 or newer.
- pnpm (the repository uses pnpm 12.21.0; an Eve application can use its own compatible pnpm release).
- An Eve project with `package.json`, an installed `eve` dependency, and `agent/` source files.
- A Cloudflare account with Workers access for deployment. The adapter uses Wrangler 4.173.1.
- Docker with WSL 2 on Windows only when locally exercising the Cloudflare Containers sandbox. Other sandbox choices do not require local Docker.

Cloudflare account access is not required just to build or use local Wrangler development. Local Worker state is stored under `.wrangler/`.

## Create an Eve project

Use Eve's initializer so the project files and dependencies match Eve's current release:

```sh
pnpm dlx eve@latest init my-agent --non-interactive
cd my-agent
pnpm add -D openeve-cloudflare
```

To add Eve to an existing project, follow Eve's [getting started guide](https://github.com/vercel/eve/blob/main/docs/getting-started.mdx), then install the adapter from that project's root:

```sh
pnpm add -D openeve-cloudflare
```

The CLI locates Eve from the target project's dependencies. Run it from the Eve project root or pass the project directory as the positional argument:

```sh
pnpm exec openeve doctor
# or
pnpm exec openeve doctor ./path/to/my-agent
```

## Configure environment values

Keep local credentials in `.env.local` (or `.env`) in the Eve project root. The build reads both files, with `.env.local` taking precedence, and can prompt for source-referenced values that are missing.

```dotenv
AI_GATEWAY_API_KEY=replace-with-your-key
# Add only values used by this agent, for example:
# TAVILY_API_KEY=...
# SLACK_BOT_TOKEN=...
# DATABASE_URL=postgresql://...
```

Use `.env.example` to document required variable names with empty or placeholder values. Keep `.env`, `.env.local`, Cloudflare state, generated Eve output, and deployment secret files out of Git. Do not paste credentials into source files.

The adapter scans Eve source for environment variable names. It uses values already found in `.env` and `.env.local` without prompting or printing them, and securely asks for missing values only. Use `--env-file=<path>` to load another dotenv or JSON file. It adds `AI_GATEWAY_API_KEY` when the agent uses an AI Gateway model, `SANDSCALE_API_KEY` when SandScale is selected, or one Vercel token when Vercel Sandbox is selected and no token is configured. The adapter does not invent secrets for tools, channels, MCP connections, or databases.

## Build for Cloudflare

Run:

```sh
pnpm exec openeve build
```

The build runs Eve's Nitro build with the Cloudflare module preset and then adapts the generated `.output/` into a Worker. The CLI asks only about features detected in the Eve source that need an adapter choice. Existing `.env` and `.env.local` values are loaded automatically; it requests only missing referenced values. Set explicit flags for automation:

```sh
# This agent does not use sandbox tools.
pnpm exec openeve build --sandbox=none

# A project with dynamic schedule definitions opts into adapter-owned storage and dispatch.
pnpm exec openeve build --sandbox=none --dynamic-schedules=cloudflare

# Use a project-owned Hyperdrive config for this PostgreSQL project.
pnpm exec openeve build --sandbox=none --postgres=hyperdrive
```

### Sandbox choice

The CLI does not ask about a sandbox or generate sandbox bindings for projects with no sandbox usage. When Eve source calls the sandbox API without an authored `agent/sandbox.ts`, interactive builds offer a backend choice. Existing project-authored sandbox files are preserved. Pass `--sandbox=<choice>` to opt in explicitly or skip the question:

| Option | Use it when | Generated Cloudflare Container bindings |
| --- | --- | --- |
| `none` | The agent does not use Eve sandbox tools | No |
| `cloudflare` | The agent uses the Cloudflare Containers sandbox | Yes |
| `sandscale` | The agent uses the SandScale custom sandbox provider | No |
| `vercel` | The agent uses the Vercel Sandbox custom provider | No |

Container builds skip Eve's sandbox prewarm in containerized build environments. On Windows, local Wrangler disables local Containers; use WSL 2 with Docker to exercise that backend locally. SandScale asks for `SANDSCALE_API_KEY` only when it is missing. Vercel Sandbox asks for either `VERCEL_TOKEN` or `VERCEL_OIDC_TOKEN` only when neither is configured. These values are stored in `.env.local` when entered. Use `--env-file=<path>` to load an alternate dotenv or JSON file.

### Schedules

Eve-authored static schedules are mapped into the Worker Cron configuration. Cron expressions use UTC. The adapter adds no Cron triggers for projects without schedules; workflow recovery uses Durable Object alarms.

When dynamic schedules are found under `agent/schedules/`, the CLI asks whether to use the adapter's Durable Object provider and then asks how often to dispatch them: every minute, every 30 minutes, or hourly. Coarser intervals reduce dispatcher invocations, but dynamic schedule times must align to the selected interval and may wait up to that interval to run. Choose these non-interactively with `--dynamic-schedules=cloudflare --dynamic-schedule-interval=minute|30m|hour`, or use `--dynamic-schedules=custom` when the project already supplies its own provider. Projects without dynamic schedules get no dynamic-schedule provider override or dispatcher Cron.

Local Wrangler does not fire cron expressions against wall-clock time automatically. Start with a delayed smoke check, then inspect Wrangler's logs:

```sh
pnpm exec openeve start --schedule-delay=5
```

That triggers the first configured Eve schedule five minutes after Wrangler reports readiness. Projects without static or dynamic schedules have no Cron trigger; `--schedule-delay` reports that there is nothing to trigger. To trigger an expression immediately from another terminal while the server is running:

```sh
pnpm exec openeve schedule-test --cron="* * * * *"
```

Replace the expression with the one authored by the Eve project. Cloudflare Cron is UTC; convert local times before deployment.

### PostgreSQL choice

If the project uses PostgreSQL, the build asks how it should connect:

- `--postgres=hyperdrive` creates a dedicated Hyperdrive config for this project. Put `DATABASE_URL` in `.env.local` for local development. The remote Worker uses the generated `HYPERDRIVE` binding.
- `--postgres=direct` generates no Hyperdrive binding and deploys the connection URL as a Worker secret. Choose this when direct Worker TCP connectivity is appropriate for the target database.

Projects without PostgreSQL get no Hyperdrive binding. The adapter leaves D1, Redis, and other application storage configured by the Eve project alone.

## Run locally and verify a prompt

Build first, then start Wrangler in a foreground terminal:

```sh
pnpm exec openeve start
```

Wait for Wrangler to print that the local Worker is ready (usually `http://127.0.0.1:8787`). Keep this process running. In a second terminal, send a real prompt through Eve's session API and inspect the returned stream:

```sh
pnpm exec openeve prompt-check --url http://127.0.0.1:8787
```

By default, `prompt-check` sends “What can you help with?” You can override that with `--prompt "..."`.

For another port, pass the same `--port` to `start` and update the URL. `openeve doctor` checks the Eve project layout and whether a build output exists; it does not start the Worker or send a prompt.

## Log in to Cloudflare

Use Wrangler's OAuth browser login once on the development machine:

```sh
pnpm dlx wrangler@4.173.1 login
pnpm dlx wrangler@4.173.1 whoami
```

Wrangler opens a browser to authorize the account. If it cannot open one, copy the URL printed by Wrangler into a browser. For CI or headless deployment, use Cloudflare's documented API-token setup rather than an interactive browser login. See [Wrangler authentication](https://developers.cloudflare.com/workers/wrangler/commands/general/#login).

## Deploy

Build with the production sandbox, schedule, and database choices, then deploy from the Eve project root:

```sh
pnpm exec openeve build --sandbox=none
pnpm exec openeve deploy
```

In an interactive terminal, deploy asks whether to read values from `.env.local`, another `.env`/JSON file, enter secrets one at a time, or keep existing Worker secrets. Examples for automation:

```sh
# Read source-referenced variables from .env.local.
pnpm exec openeve deploy --secrets=env

# Read source-referenced variables from a separate file.
pnpm exec openeve deploy --secrets-file=.env.production

# Keep existing Worker secrets and add none.
pnpm exec openeve deploy --secrets=skip

# Preview the Wrangler deployment without uploading secrets/resources.
pnpm exec openeve deploy --secrets=skip --dry-run
```

Only names referenced by the Eve source are read from the chosen secret source. `--include-secrets=NAME,OTHER_NAME` adds explicit names not discovered from source. Hyperdrive mode leaves `DATABASE_URL` local and uses the generated binding; direct mode sends the URL as a secret. The CLI creates missing R2 buckets required by the generated Worker and runs Wrangler deploy. Existing project-owned bindings remain in the generated configuration.

The generated Wrangler file enables persistent invocation logs and traces. By default, it samples 10% of logs and 5% of traces to stay within Cloudflare Free's shared observability allowance; set `--log-sample-rate=1 --trace-sample-rate=1` to capture every event. Open the deployed Worker in the Cloudflare dashboard to inspect logs and traces. Eve-specific OpenTelemetry exporters remain an application-level configuration.

## What the adapter generates

The Worker build is written under `.output/server/`. The generated Wrangler configuration includes the Workflow World Durable Objects, R2 payload/dead-letter buckets, the internal queue consumer service, compatibility flags, and observability settings. Cron triggers are included only when Eve static or dynamic schedules are configured. Optional bindings are added only for selected features, such as a Cloudflare Container sandbox, dynamic schedules, or Hyperdrive.

### What uses Cloudflare quotas

| Generated feature | What it does | Free-plan usage to watch |
| --- | --- | --- |
| Worker | Serves Eve sessions, streams, workflow delivery, and channels | Workers Free includes 100,000 requests per account per day. |
| Durable Objects | `WORLD_STORE`, `QUEUE_SHARD`, `RUN_STREAMS`, and `RUNNER` persist workflow state and coordinate delivery. DO alarms retry due workflow work. `WORKFLOW_WORLD` is added only for the Cloudflare dynamic schedule provider. | Durable Objects Free includes 100,000 requests and 13,000 GB-seconds per day, plus 5 GB total SQLite storage. Each DO RPC call and alarm invocation counts as a request; each object is limited to 1 GB on Free. |
| R2 | `PAYLOADS` stores larger workflow payloads and stream data; `DLQ` stores dead-letter payloads. | Standard R2 includes 10 GB-month storage, 1 million Class A operations, and 10 million Class B operations per month. |
| Service binding | `CONSUMER` routes internal workflow delivery to the Worker's `QueueConsumer` entrypoint. | It is not a separate Worker deployment, but the calls still execute Worker code and can cause Durable Object requests. |
| Cron | Eve static schedules keep their authored expressions. Dynamic schedules add one dispatcher Cron only when opted in. | Workers Free allows five Cron trigger expressions per account. A dynamic dispatcher runs 1,440 times/day at one-minute cadence, 48/day at 30-minute cadence, or 24/day hourly. The removed five-minute recovery Cron no longer runs for projects without schedules. |
| Logs and traces | Persist sampled invocation logs and trace spans for debugging. | Free Observability has a shared 0.5 GB/day ingestion allowance across the account, with seven-day retention. On Free, Cloudflare stops ingesting after the cap until 00:00 UTC. Sampling defaults to 10% for logs and 5% for traces; use `--log-sample-rate=1 --trace-sample-rate=1` for full capture, or lower rates to retain more allowance. |

Bindings themselves do not consume daily requests while idle. Usage comes from Worker invocations, Durable Object calls and alarms, R2 operations, schedule dispatches, and observability data. The adapter does not create native Cloudflare Queues for Eve's workflow delivery; that queue is implemented with Durable Objects.

The normal adapter workflow is the supported path for building Eve for Workers. The [`@hardeynuga/workflow-world` SDK](../packages/workflow-world/README.md) is a lower-level Workflow SDK `World` implementation; importing it alone does not scaffold an Eve app, build its Worker, or generate the required bindings.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `Could not find Eve` | Install the Eve project's dependencies from its root and confirm `eve` is declared in `package.json`. |
| `No Cloudflare build found` from `start` | Run `pnpm exec openeve build` successfully before starting. |
| Model authentication fails locally | Confirm the key is in the Eve project's `.env.local`, and that the model/provider is configured in Eve. |
| `wrangler login` asks for auth during deploy | Run the Wrangler login commands above, then check `whoami` and the selected Cloudflare account. |
| A scheduled handler did not run locally | Keep Wrangler running; use `--schedule-delay` or `schedule-test` to trigger the local handler. |
| PostgreSQL is unavailable locally | Set `DATABASE_URL` in `.env.local`; local Hyperdrive uses it as the local connection string. |
| Cloudflare Container sandbox does not start on Windows | Use WSL 2 with Docker for local container execution. The Worker can still be built for remote deployment. |
| A dependency relies on unsupported Node behavior | Check [runtime compatibility](compatibility.md) and validate that dependency under the Worker runtime. |

## Related guides

- [Eve getting started](https://github.com/vercel/eve/blob/main/docs/getting-started.mdx)
- [Cloudflare Workers local development](https://developers.cloudflare.com/workers/local-development/)
- [Wrangler commands](https://developers.cloudflare.com/workers/wrangler/commands/)
- [Runtime compatibility map](compatibility.md)
