## What changed

## How it was tested

Pull request CI runs the checks below. Note which ones you ran.

- `npm run typecheck`
- `npm run check:scope -- --inventory`
- `node scripts/rename-upstream.mjs --check`
- `npm run test:coverage`
- CPU-budget tests without coverage: `npx vitest run test/unit/quarantine-cold-cpu.test.ts test/unit/quarantine-score.test.ts test/unit/versions-chain.test.ts`
- `npx wrangler deploy --dry-run`
- `npm run smoke`
- from `installer/`: `npm ci` and `npm run bundle-worker`
- on macOS and Windows: `npx tsc --noEmit` in `installer/`, then `cargo test --manifest-path installer/src-tauri/Cargo.toml`

`npm test` is the fast suite (`vitest run`). A ranking change also needs `npm run test:eval:full` locally. That job does not run on pull requests.

## Your rights and ours

By opening this pull request on `hodylabs/brainlocker`, I agree to the [contributor terms](https://github.com/hodylabs/brainlocker/blob/main/CONTRIBUTING.md#rights-in-what-you-contribute): I may give this code, it stays mine, and HodyLabs LLC may use it under any license, a paid one too.

There are no notes, keys, tokens or private addresses in this pull request.
