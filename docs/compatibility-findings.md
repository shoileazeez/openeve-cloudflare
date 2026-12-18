# First eve build inspection

## Reproduction

- Scaffolded with `pnpm dlx eve@latest init minimal-eve --non-interactive`.
- Eve CLI resolved to `1.11.0`; the generated app depends on `eve` `^1.11.0` and pins its dependency graph in `pnpm-lock.yaml`.
- The sample scaffold requires Node `26.x`; the adapter root now records `pnpm@12.21.0` as its package manager.
- `pnpm exec eve build` completed successfully on the Node host.

The build warned that no Docker daemon was reachable. Eve still emitted the server output, but its default sandbox provider is not a Cloudflare sandbox implementation.

## Build shape observed

- Nitro used preset `node-server` (reported by Eve's build log).
- `.output/server/index.mjs` imports `./_chunks/node-server.mjs` and exports its default. It is not a Workers `fetch(request, env, ctx)` module.
- The main Nitro chunk imports `node:module`, `node:path`, `node:fs`, and `node:url`, then invokes Nitro's Node server machinery.
- The generated `.output/server` contains 272 `.mjs` files totaling 9,852,252 bytes (about 9.4 MiB, before Wrangler bundling).
- Static inspection found direct imports of `node:sqlite`, `node:child_process`, `node:http2`, `node:vm`, and `node:readline`, alongside APIs such as `node:async_hooks`, `node:crypto`, `node:fs`, `node:http`, and streams.

Cloudflare documents `node:sqlite`, `node:child_process`, `node:http2`, `node:vm`, and `node:readline` as non-functional stubs in Workers: import may work, but those APIs cannot be used. We still need to trace which Eve code paths load and call them. `nodejs_compat` does not turn the Node server preset into a Workers entry point.

Cloudflare's current Worker size limit is 64 MiB uncompressed, so the raw module total alone is not a size blocker. A Wrangler dry run is still needed to measure the actual Worker bundle and startup behavior.

References:

- [Eve deployment guide](https://github.com/vercel/eve/blob/main/docs/guides/deployment/index.md)
- [Cloudflare Node.js compatibility](https://developers.cloudflare.com/workers/runtime-apis/nodejs/)
- [Cloudflare Worker limits](https://developers.cloudflare.com/workers/platform/limits/)

## Cloudflare preset experiment

`NITRO_PRESET=cloudflare_module pnpm exec eve build` is honored by Eve 1.11.0. The first attempt failed until `unenv@^2.0.0-rc.24` was installed as a dev dependency; with `unenv@2.0.0-rc.24`, the Cloudflare preset build completed.

Nitro emitted a Cloudflare module entry and `wrangler.json`. The generated config sets `main: "index.mjs"`, `no_bundle: true`, and an `ASSETS` binding, but no Eve workflow, queue, sandbox, or schedule bindings. It exports a default Worker plus `$DurableObject` from the generated server module.

Two local runtime attempts exposed separate startup blockers:

1. With Nitro's generated `2026-11-03` compatibility date, `createRequire()` received a relative `_libs/eve4.mjs` path. Retrying Wrangler with `--compatibility-date 2026-12-14` enabled Cloudflare's newer module registry and passed that error. The build-time `NITRO_COMPATIBILITY_DATE=2026-12-14` setting did not change Nitro's emitted date, so the adapter must set the generated Wrangler date itself or use a Nitro config hook.
2. After that, Workers rejected an operation at global scope. The stack points into Eve's bundled local Workflow world, which creates a random queue-auth key while modules initialize. The sample must select an edge-compatible Workflow World before the Worker can start; then we need to rerun the local check.

The compatibility date matters because Cloudflare enables the new module registry, which supplies `import.meta.url`, by default starting `2026-11-17`. See [Nitro's preset configuration](https://nitro.build/config/general), [Nitro's Cloudflare deployment guide](https://nitro.build/deploy/providers/cloudflare), and [Cloudflare's compatibility flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/).

## Conclusion and next spike

The Nitro Cloudflare module build path is viable, so the next spike is to implement/select an edge-compatible Workflow World, inject it for build time, and check whether the Worker can initialize and serve Eve's health endpoint. Then implement the Cloudflare sandbox provider and generate the required bindings/configuration.

## D1 and local-server smoke checks

- Added `@workflow/world` 5.4.2 and `@workflow/core` 5.9.0 to the `@hardeynuga/world-d1` pnpm package, matching Eve 1.11.0's dependency graph.
- Added `openeve build <eve-project-path>`; `pnpm start build examples/minimal-eve` successfully runs Eve's Cloudflare Nitro build on Windows and reports the generated Wrangler config and D1 binding.
- Added `examples/minimal-eve/wrangler.jsonc` with a local D1 binding, migration path, `nodejs_compat`, and QuickJS selection. Nitro carries these into `.output/server/wrangler.json` while generating its own Worker entry and assets config.
- Added a project-owned D1 schema plus run creation, ordered event append, and event replay primitives. `pnpm --filter @hardeynuga/world-d1 typecheck` passes.
- Applied the schema to Wrangler's local D1 and ran `d1-smoke-worker.ts`. The Worker returned HTTP 200 with two ordered events and JSON payloads, confirming the D1 binding and initial store code work in `workerd`.
- Rebuilt the official sample with the Node preset; `eve start --host 127.0.0.1 --port 2000` listened successfully and `/eve/v1/health` returned `{"ok":true,"status":"ready"...}`.
- In `eve dev`, a session accepted a message and completed with the reply `Hi!` using a temporary free-tier model. The supplied AI Gateway key authenticated successfully. The generated model usage reported `costUsd: 0`. The sample's original model setting was restored afterward.
- The complete Eve workflow still cannot run on the Cloudflare build: Wrangler sees the D1 binding but fails before serving requests because the generated bundle initializes `@workflow/world-local` at module scope, where it generates a filesystem queue-auth key. The D1 store prototype is not yet a `createWorld()` implementation and is not wired into Eve. We cannot yet claim Eve works on Cloudflare.

## Adapter-owned Workflow World and session attempt

The adapter now owns `packages/workflow-world`, a Cloudflare implementation of the Workflow `createWorld()` contract. Its state uses SQLite-backed Durable Objects, payload/stream storage uses R2, and its queue consumer is wired into the generated Worker. Workflow recovery is handled by Durable Object alarms; Eve schedule triggers are added only for authored static schedules or opted-in dynamic schedules. The postbuild hook replaces Eve's generated local-world initialization in `.output`; it does not modify `agent/agent.ts` or Eve's package.

Verification on 2026-12-16:

- `pnpm --filter @hardeynuga/workflow-world typecheck` and `node --check src/cli.js` passed.
- `pnpm start build examples/minimal-eve --sandbox` completed. The generated Worker has four Workflow SQLite Durable Object classes, R2 bindings, a queue consumer service binding, Cron recovery, and the Cloudflare Sandbox Container binding.
- `pnpm start start examples/minimal-eve` reached Wrangler's ready state; Eve's health endpoint returned HTTP 200. On Windows, local Wrangler skips starting the sandbox container.
- The sample channel API-key auth works locally. ACP created a session (`POST /eve/v1/session` returned 202) and opened the event stream (200).
- The workflow then failed before invoking a model. `WORKFLOW_VM=node` reached Eve's Node execution path, where `node:vm.runInContext` throws `[unenv] vm.runInContext is not implemented yet!`. With `WORKFLOW_VM=quickjs`, Eve rejects QuickJS as unsupported. A stream connection is not evidence of a completed prompt.

This is a Cloudflare Workers runtime limitation, not a storage or session-auth failure. Cloudflare lists `node:vm` as a non-functional stub; enabling its compatibility flag exposes the stub but does not implement the VM methods. Eve's current workflow executor depends on those methods. A working end-to-end path needs an execution architecture that does not invoke Node's VM inside the Worker (for example, a supported remote/container execution boundary) or an upstream Eve runtime that supports the Workers execution model. Do not report this adapter as fully prompt-compatible until the workflow can execute and stream a model response.

Workflow SDK also could not resolve `@workflow/utils/get-port` in the bundled Worker and fell back to port 3000 for internal workflow/webhook URLs. This is separate from the immediate `node:vm` failure and needs follow-up before webhook delivery is verified.

## QuickJS no-Container feasibility probe

Workflow SDK 5.9.0 ships a spec 9 WASM QuickJS replay executor, but Eve 1.11.0 replaces its QuickJS entrypoint with an explicit unsupported stub. An adapter-only generated-output probe restored the SDK executor, replaced its dynamic WASM compilation with Cloudflare `CompiledWasm` imports, and omitted the executor's unused local/Vercel world fallbacks. Eve then created a session and entered the QuickJS workflow path without calling `node:vm` or a Container.

This is a promising prototype, not a supported adapter feature. The probe made an AI Gateway call: the sample's configured `openai/gpt-6-luna-fast` was rejected with a free-tier 403. A subsequent probe with a free-tier model did not finish; local Windows Wrangler skips Containers, and Eve's configured Cloudflare Sandbox provider then failed during sandbox cleanup. The complete streamed prompt path is still unverified. The SDK `@workflow/core` versions, QuickJS dependencies, Eve's deliberate stub, static-Wasm imports, and Sandbox lifecycle all need adapter-owned handling and tests before enabling this by default.

This changes the execution-engine investigation: implement a supported QuickJS adapter path first, while retaining ahead-of-time compilation as another option. The Cloudflare Workflow World remains replaceable and independent of that engine choice.

## SandScale custom sandbox verification

The adapter now generates `agent/sandbox.ts` and an adapter-owned provider that uses Eve's `defineSandboxProvider()` contract. Its build-time `prepare()` seeds the SandScale workspace with Eve's files and skills, snapshots it, and stops the build VM. Sessions start from that snapshot, stream command output, pause on idle, and stop on session end. Configure `SANDSCALE_API_KEY` in `.env.local`; use `SANDSCALE_REGION=eu` for the EU region. SandScale requires the API key to have `sandboxes:create` and `sandboxes:use` permissions.

Verified on 2026-12-16: `openeve build examples/minimal-eve --sandbox=sandscale` completed and reported one initialized sandbox template; the generated Worker bundled `@sandscale/sdk` and generated the configured Workflow World. `openeve start examples/minimal-eve` reached Wrangler's ready state and loaded the SandScale secret. `pnpm exec tsc --noEmit` passed. An ACP request then created a session and stream, but failed inside Eve's Node workflow executor with `[unenv] vm.runInContext is not implemented yet!`; no model response was returned. SandScale's provisioning and Wrangler start work, while the no-Container workflow execution path still needs the QuickJS adapter implementation and a complete streamed prompt verification.
