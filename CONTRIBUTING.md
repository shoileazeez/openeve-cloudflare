# Contributing

Thanks for helping improve OpenEve Cloudflare. Issues and focused pull requests are welcome for the CLI, Cloudflare Worker runtime, Workflow World SDK, compatibility documentation, and examples.

## Before you begin

- Read the [setup guide](docs/setup.md) to understand how an Eve project is built and deployed.
- Read [runtime compatibility](docs/compatibility.md) before proposing a runtime integration or claiming a Vercel feature works on Workers.
- For a substantial change, open an issue or discussion first so the approach can be agreed before implementation.
- Keep changes in this repository. Do not patch an application's `agent/` files or Eve's source as part of the adapter build.

## Fork and set up the repository

1. Fork `shoileazeez/openeve-cloudflare` on GitHub.
2. Clone your fork and enter the checkout:

   ```sh
   git clone https://github.com/<your-github-name>/openeve-cloudflare.git
   cd openeve-cloudflare
   ```

3. Use Node.js 24 or newer and the pnpm version declared by `package.json` (`pnpm@12.21.0`). Corepack can activate it:

   ```sh
   corepack enable
   corepack prepare pnpm@12.21.0 --activate
   pnpm --version
   ```

4. Install workspace dependencies:

   ```sh
   pnpm install --frozen-lockfile
   ```

   The repository has pnpm build-script approvals for its required native and Worker packages. If pnpm reports a minimum-release-age policy violation, review the affected lockfile versions and retry when they satisfy the configured policy; do not disable the policy to make a check pass.

5. Create a topic branch:

   ```sh
   git switch -c <short-change-name>
   ```

## Project layout

- `src/cli.js`: project discovery, interactive configuration, build, local start, secret selection, and deploy commands.
- `src/runtime/`: generated Worker entrypoint and Eve/Workflow runtime shims.
- `src/sandbox/`: sandbox providers selected by the CLI.
- `packages/workflow-world/`: Cloudflare Durable Object implementation of the Workflow SDK `World` contract.
- `packages/world-d1/`: D1 storage exploration and smoke worker; it is not the default Workflow World.
- `docs/`: setup, compatibility, design, and operational notes.
- `examples/`: Eve projects used to exercise adapter behavior. Keep test credentials out of these files.

## Make and verify a change

Keep changes narrow and document the user-visible behavior. Do not add a Cloudflare binding unless a selected feature needs it. Preserve Eve's project-owned database, queues, channels, connections, and agent files.

Run the checks relevant to the files you changed:

```sh
# Check the CLI JavaScript syntax.
node --check src/cli.js

# Compile and type-check the Workflow World package.
pnpm --filter @hardeynuga/workflow-world build
pnpm --filter @hardeynuga/workflow-world typecheck

# Inspect the CLI npm archive contents.
pnpm pack --dry-run

# Inspect the SDK archive contents (run from the SDK directory).
cd packages/workflow-world
pnpm pack --dry-run
```

For an integration change, create or use a disposable Eve project outside the adapter repository. Install the adapter package into that project, then verify the relevant build, local Worker start, prompt or schedule path, and generated Wrangler bindings. Describe what was exercised and any unverified boundary in the pull request. Do not run a production deploy from a contributor checkout.

There is no single repository-wide test command yet. Do not state that a feature is fully verified based only on a successful TypeScript build or package pack.

## Open a pull request

1. Check the diff and whitespace:

   ```sh
   git status --short
   git diff --check
   ```

2. Commit with a concise message that describes the change.
3. Push your topic branch to your fork and open a pull request against `shoileazeez/openeve-cloudflare:master`.
4. In the pull request, include:
   - The problem and intended behavior.
   - Relevant commands and outcomes.
   - Wrangler bindings or generated output affected.
   - Documentation updates and known limitations.
   - Confirmation that no secrets, tokens, `.env` files, or personal deployment state are included.

Keep pull requests focused. A maintainer may ask for changes before merging. Publishing to npm is a maintainer release task; do not publish a package from a pull request or change a published version without coordinating a release.

## Security and secrets

Never commit API keys, Cloudflare credentials, Slack tokens, database URLs, or `.dev.vars`. If a credential is exposed, revoke it and replace it before continuing. Report security issues privately to the repository maintainers instead of publishing exploit details in an issue.
