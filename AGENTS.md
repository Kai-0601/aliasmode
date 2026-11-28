# AliasMode fork notes

Fork of `aliasmode/aliasmode` (remote `upstream`). Work happens on `zh-tw-agent-features`; keep `main` equal to upstream.

## Commands

```sh
bun install
bunx tsc --noEmit                      # typecheck
bun test                               # full suite (about 2 minutes)
bun test web/ agent-runner.test.ts dashboard-ui.test.ts ui.test.ts   # UI, i18n and agent tests
bun run i18n:locales                   # regenerate web/locales/registry.ts after adding a locale file
bun run i18n:locales:check
python scripts/sync-zh-tw.py           # add zh-CN keys missing from zh-TW (needs `pip install opencc`)
python scripts/sync-zh-tw.py --check
bun cli.ts serve --port 50477 --state-root <empty dir outside the repo>   # local UI; never use the repo as state root
```

## Things to know

- Tests read source files as text and expect LF line endings. On Windows with `core.autocrlf=true`, convert the working tree to LF first or several tests fail.
- `dashboard-ui.test.ts` and `ui.test.ts` assert exact source lines of `web/app.tsx` and `web/agent.tsx`; rerun them after editing those files.
- UI strings are English keys passed to `t()`. A new string needs an entry in `web/locales/zh-TW.json`; `web/i18n.test.ts` fails when zh-TW lacks a key or keeps a stale one.
- `web/locales/zh-TW.json` is hand-maintained Taiwan wording. The sync script never overwrites existing values.
