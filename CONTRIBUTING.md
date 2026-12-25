# Contributing

Participation in this project is covered by the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

Pull request CI installs Node.js 24 and runs `npm ci --legacy-peer-deps` from the repository root. Use the same install locally:

```bash
npm ci --legacy-peer-deps
```

`npm run dev` starts the Worker locally. Cloudflare's page on [remote bindings](https://developers.cloudflare.com/workers/local-development/#remote-bindings) covers mixing local code with real Cloudflare resources. `npm run dev:local` runs the Worker and dashboard offline, with no Cloudflare account. See [Run it offline](docs/reference.md#run-it-offline).

The desktop app lives in [`installer/`](installer/). Its own [README](installer/README.md) lists the Rust toolchain and the `npm install --legacy-peer-deps` plus `installer/` install it uses. CI installs that package with `npm ci` from `installer/`.

## Tests and typecheck

```bash
npm test
npm run typecheck
```

`npm test` runs `vitest run`. It uses the SQLite of Node.js with the limits of D1 on top. `npm run test:workerd` runs the main flows again on the local D1 of `workerd`, the engine Cloudflare uses: run it when you change SQL. `npm run test:upgrade` updates installs of older releases to your code, and goes back: we run it before a release and when the schema changes. It needs our releases before 0.6.0, which are not in this repository, so it does not run in your copy or in CI. It keeps the older releases it built in `~/.cache/brainlocker-upgrade`, so only the first run builds them. Nothing leaves your computer. The golden-set eval replays are not part of that command. Run `npm run test:eval:full` before merging a ranking change. CI does not run that job on pull requests; it runs only when someone starts the workflow by hand.

A test must hold on a busy machine. To show that something stays quick on long input, use `expectLinear` or `expectWithin` from `test/helpers/quick.ts`, and not a clock around one run.

Every pull request also runs:

- `npm run check:scope -- --inventory`
- `npm run test:coverage`
- CPU-budget tests without coverage: `npx vitest run test/unit/quarantine-cold-cpu.test.ts test/unit/quarantine-score.test.ts test/unit/versions-chain.test.ts`
- `npx wrangler deploy --dry-run`
- the Worker smoke check, `npm run smoke`: builds the deploy bundle, runs it in workerd with a fresh local D1 and KV (Workers AI and Vectorize are stand-ins), and checks the MCP tools, the OAuth sign-in, the REST endpoints and every cron. No Cloudflare account is involved. On a pull request CI also runs it on the base branch and compares the answers; when the pull request changes no Worker code (`src/`, `db/`, `public/`, `wrangler.jsonc`), a changed answer fails the job, because it can only have come from a dependency change.
- from `installer/`: `npm ci` and `npm run bundle-worker`
- on macOS and Windows: `npx tsc --noEmit` in `installer/`, then `cargo test --manifest-path installer/src-tauri/Cargo.toml`

## What a useful change looks like

- One focused change. The pull request says what changed and which of the commands above you ran.
- `npm test` and `npm run typecheck` pass.
- A ranking change includes a local `npm run test:eval:full` run.
- A desktop change is checked with the installer bundle, `tsc`, and `cargo test` steps above.
- The diff does not include tokens, credentials, or private memory contents.

Report a vulnerability through [SECURITY.md](SECURITY.md). Do not open a public issue for it.

## Rights in what you contribute

Brain Locker is under the [Brain Locker License](LICENSE), and HodyLabs LLC sells a [Business license](COMMERCIAL-LICENSE.md) for it. We can only do that if we may use every contribution in both. So by opening a pull request you agree to this, for everything in it. It applies instead of the rule in GitHub's terms that a contribution comes under the license of the repository.

- You wrote it, or you have the right to give it to us on these terms. If you made it at work, your employer agrees.
- It stays yours. You may use it anywhere else, and give it to others under any license.
- You give HodyLabs LLC the permanent right, everywhere and free of charge, to use, copy, change, publish and sell it, and to pass it on under any license, also a paid one. This cannot be taken back, and it includes any patent of yours that is needed to use your contribution.
- You get no payment for it, also when we sell licenses for Brain Locker, and you give no guarantee that it works.

If part of a pull request is not yours, say in its description whose it is and which license it has. If you do not agree to these terms, open an issue instead of a pull request.

You need no Business license to prepare and test a change for us.

Would your change also help [Second Brain](https://github.com/rahilp/second-brain-cloudflare), the project Brain Locker is built on? Then please offer it there too. It is under the MIT license.
