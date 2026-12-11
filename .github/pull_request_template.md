## What changed

## Docs

- [ ] The README, `docs/` and `CONTRIBUTING.md` match this change
- [ ] A new balance setting has an entry in `BALANCE_FIELDS`, a new adapter option has one in `ADAPTER_INFO`, and `pnpm docs:update` has been run
- [ ] Docs this pull request changes:

## Checks

- [ ] `pnpm typecheck`
- [ ] `pnpm test` (on Windows, `pnpm --filter @augur/augurd build:jobhost` first)
- [ ] `cargo fmt --check` and `cargo check` in `apps/desktop/src-tauri`
- [ ] A changed shipped default comes with a matching change to `classic-balance.json` and a changelog note
