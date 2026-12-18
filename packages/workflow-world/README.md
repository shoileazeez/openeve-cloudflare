# `@hardeynuga/workflow-world`

Cloudflare Workers implementation of the [Workflow SDK](https://github.com/vercel/workflow) `World` contract used by Eve. The package stores workflow state in SQLite-backed Durable Objects and stores large payloads in R2. The OpenEve Cloudflare CLI uses this SDK to build Eve's runtime for Workers.

> For a normal Eve application, install [`openeve-cloudflare`](https://www.npmjs.com/package/openeve-cloudflare) and use its `openeve build`, `start`, and `deploy` commands. This package is the low-level runtime library; installing it by itself does not scaffold Eve, produce a Worker, or create Cloudflare resources.

## Install

```sh
pnpm add @hardeynuga/workflow-world
```

The package is designed to run inside a Cloudflare Worker. Its runtime uses Cloudflare Worker APIs and Durable Object/R2 bindings, so importing it into a plain Node process is not a supported runtime configuration.

## Public exports

- `@hardeynuga/workflow-world`: `createWorld`, `registerWorld`, `createExecutor`, queue consumer helpers, `drainOutbox`, `nextEvents`, and related types.
- `@hardeynuga/workflow-world/worker`: `QueueConsumer`, `QueueShard`, `RunStreams`, `Runner`, and `WorldStore` Worker exports.
- `@hardeynuga/workflow-world/schedules`: the opt-in dynamic schedule provider and Durable Object implementation used by the adapter.
- `@hardeynuga/workflow-world/build`: `buildWorkflows()` for advanced standalone Workflow SDK bundle generation.

## Advanced Worker integration

The SDK exports the World factory and registration helper for a custom Worker integration:

```ts
import { env } from 'cloudflare:workers';
import { createWorld, registerWorld } from '@hardeynuga/workflow-world';

registerWorld(createWorld(env));
```

This is an integration primitive, not a complete Eve deployment recipe. A consuming Worker must initialize the World before Workflow SDK calls, export the Durable Object classes and queue entrypoint, declare SQLite migrations, configure R2/service/DO bindings, and bundle Eve's generated flow and step files. Workflow recovery uses Durable Object alarms. Add Cron triggers only if the app defines static or dynamic schedules. See the [adapter setup guide](../../docs/setup.md) for the supported end-to-end path. A separate Eve project should be used to verify any custom integration before relying on it in production.

The World expects these environment bindings:

| Binding | Cloudflare resource |
| --- | --- |
| `WORLD_STORE` | Durable Object namespace for `WorldStore` |
| `QUEUE_SHARD` | Durable Object namespace for `QueueShard` |
| `RUN_STREAMS` | Durable Object namespace for `RunStreams` |
| `RUNNER` | Durable Object namespace for `Runner` |
| `CONSUMER` | Service binding to the Worker's `QueueConsumer` entrypoint |
| `DLQ` | R2 bucket for dead-letter payloads |
| `PAYLOADS` | R2 bucket for large workflow payloads and snapshots |
| `DEPLOYMENT_ID` | Identifier for the currently deployed Worker version |

`WORKFLOW_ENCRYPTION_SECRET` is optional. When set, it must contain 32 random bytes encoded as base64; the SDK derives per-run encryption keys from it. Keep it as a Worker secret and use the same value for deployments that need to read existing encrypted payloads.

The Worker's `scheduled()` handler may call the SDK's recovery drain when a project has Eve static or dynamic schedules. Workflow recovery itself uses Durable Object alarms, so the OpenEve adapter does not add a Cron trigger to projects without schedules. Projects using the standalone SDK must implement and validate their own scheduling and deployment setup.

## Build workflows

Advanced integrations can build Workflow SDK artifacts for a Worker with:

```ts
import { buildWorkflows } from '@hardeynuga/workflow-world/build';

await buildWorkflows({ cwd: process.cwd(), dirs: ['.'] });
```

Or run the compiled helper directly:

```sh
node node_modules/@hardeynuga/workflow-world/dist/build.js .
```

This builds Workflow SDK bundles; it does not replace Eve's own build or generate the complete Wrangler configuration.

## Build this package from the repository

From the repository root:

```sh
pnpm install
pnpm --filter @hardeynuga/workflow-world build
pnpm --filter @hardeynuga/workflow-world typecheck
```

The source implementation is based on the Apache-2.0 `world-cloudflare` 0.2.1 project. See [`ATTRIBUTION.md`](ATTRIBUTION.md) and the included [license](LICENSE).
