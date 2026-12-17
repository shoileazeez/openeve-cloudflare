# Architecture notes

## Starting point

Current eve deployment docs describe two build outputs: Vercel Build Output for Vercel and a Nitro Node server in `.output/` for self-hosting. The self-hosted runtime can choose a compatible Workflow World package and a custom sandbox provider. This gives us useful extension points, but it does not establish that the Node output can be moved directly into a Cloudflare Worker.

References:

- [eve deployment guide](https://github.com/vercel/eve/blob/main/docs/guides/deployment/index.md)
- [eve self-hosting guide](https://github.com/vercel/eve/blob/main/docs/guides/deployment/self-hosting.md)
- [eve workflow worlds and agent configuration](https://github.com/vercel/eve/blob/main/docs/agent-config.md)
- [OpenNext Cloudflare](https://opennext.js.org/cloudflare)

## Corrections to validate from the initial research

- The current documented entry point is `agent/agent.ts` (or the flat layout); don't assume `eve.config.ts` is the project config.
- eve's current host build output is Nitro `.output/`; we need to inspect its exact generated server and Nitro version before selecting an adapter strategy.
- Workflow storage is supplied through the Workflow SDK World interface. Cloudflare Queues and Durable Objects may be useful implementation choices, but they are not drop-in replacements for an eve `queue()` handler or a presumed `WorkflowWorldDO` API.
- Sandbox selection is an eve provider extension point. We need to implement against the exported provider contract and the current Cloudflare Sandbox API, not alias an assumed `DefaultSandbox` symbol.
- Cron support should follow eve's schedule representation and Worker platform limits. It should not be generated until the translation is specified and tested.

## Milestone 0: compatibility spike

1. Pin an eve version and create a minimal sample agent using its official initialization flow.
2. Capture `.output/` structure, Nitro configuration, imports, and Node built-in usage.
3. Build the smallest Worker entry module that serves eve's health endpoint on `workerd`.
4. Record blockers, including unsupported Node APIs, external packages, and any required `nodejs_compat` behavior.
5. Decide whether the adapter can transform the Nitro output, needs a Nitro preset/plugin, or must compose eve through a supported server entry API.

## Follow-on milestones

1. Durable Workflow World implementation with persistence and callback semantics that survive Worker suspension/restarts.
2. Sandbox provider backed by Cloudflare's current sandbox/container offering, with explicit session lifetime and network policy.
3. Build CLI and generated Wrangler configuration, including Durable Object migrations and required compatibility settings.
4. Deploy command, secrets guidance, local development, and end-to-end examples.

No production deployment path should be advertised until workflow resume, callbacks, sandbox calls, streaming, and schedule behavior have been exercised in the Cloudflare runtime.
