# AGENTS.md

## Toolchain

- **Package manager: pnpm** (`pnpm@11.3.0`). **Do NOT use `bun`** — `@gi-tcg/config` ships a `bun` shim that throws `"We do not use bun anymore!"`.
- **Node `^26.1.0`** required (root `engines`).
- **`gnx`** is the TS script runner (tsx-based, provided by `@gi-tcg/config`). Run repo TS scripts via `pnpm exec gnx scripts/foo.ts`.
- **Bundlers**: `tsdown` by default (typings, core, utils, data, config); a few use `tsup` (`mcp`, `agent`), `vite build` (`standalone`, `web-ui-core`), `gnx scripts/build.ts` (`server`), `gnx scripts/prepare.ts` (`cbinding`).
- **Workspace source resolution**: packages export `"development"` -> source TS, `"import"` -> built `dist`. `gnx` enables the `development` condition **only when `NODE_ENV=development`**. By default deps resolve to `dist`, so build deps first (`pnpm build`) or set `NODE_ENV=development` for dev against source.

## Documentation

- 文档的归属与写作规则以 [docs/AGENTS.md](docs/AGENTS.md) 为准；篇幅预算与检查配置分别以 `scripts/doc-budgets.manifest.json`、`scripts/docs-gates.json` 为唯一真源，本文件不抄写其中的数字与清单。
- 改过任何文档后跑 `pnpm docs:check`：本地走点名的窄检查，PR 前跑全量；新增检查一律先进 `scripts/docs-gates.json`。
- 常驻指令文件（`AGENTS.md` / `CLAUDE.md`）只写当前生效的规则：不写变更历史、日期戳、自证读数、节号引用或证据路径；历史与读数归记录层 `docs/records/`（迁移批次 P5）。

## Commands

```bash
pnpm install                       # install deps
pnpm build                        # build all (root pfilter -> pnpm -r build)
pnpm pfilter build core,data       # build only named packages (comma-sep; does NOT pull deps)
pnpm build:no-typing              # build with NO_TYPING=1 (skip type generation)
pnpm test                         # run all package tests (pnpm -r test)
```

`tsup@8` + `typescript@6`: a package that should emit `.d.ts` needs `"types": ["node"]` and `"ignoreDeprecations": "6.0"` in its own `tsconfig.json` — otherwise `tsup` injects the deprecated `baseUrl` and DTS build dies on `TS5101` (see `packages/mcp/tsconfig.json`).

Single-package (run inside the package dir):
```bash
pnpm check                        # tsc --noEmit (packages that define it)
pnpm test                         # vitest (most) / vitest run (agent, ml, mcp, standalone)
pnpm test path/to/file.test.ts    # single test file (vitest path filter)
pnpm exec gnx scripts/foo.ts      # run an ad-hoc TS script in package context
```

No root-level lint or typecheck exists. ESLint (flat `eslint.config.js`) lives in: `web-ui-core`, `standalone`, `web-client`, `deck-builder`, `card-data-viewer`, `mcp`, `state-editor`, `agent`, `llm-deck-analyzer` — run `pnpm lint` where defined.

## Build dependency chain

Root `pfilter` script (`scripts/filter.ts`) wraps `pnpm --recursive --filter`. Critical order:

```
typings -> utils -> core -> data -> (everything else)
```

- **After editing `.proto` (root `proto/`)**: run `pnpm build` (or `pnpm build:buf` inside `typings`, which runs `buf generate` at repo root) to regenerate `typings/src/gen/`. Core validation fails against stale generated code.
- **After editing Ohm grammar `core/src/query-legacy/query.ohm`**: run `pnpm build:ohm` inside `core` (or `pnpm build`). A newer s-expr query system lives in `core/src/query/` (checked-in `query.ohm-bundle.js`); the maintained `.ohm` source is under `query-legacy/`.

## Per-package AGENTS.md

`packages/gi-agent/AGENTS.md` and `packages/gi-ml/AGENTS.md` hold detailed package-specific guidance (structure, CLI entrypoints, dependency boundaries). Read them when working in those packages. Note dir -> package name: `gi-agent` -> `@gi-tcg/agent`, `gi-ml` -> `@gi-tcg/ml`.

## Monorepo structure

Packages live under `packages/*` (`@gi-tcg/` namespace); the full roster is maintained in [docs/development/README.md](docs/development/README.md) — update the package list there, not here. Non-JS siblings (no `package.json`): `pybinding` (Python), `csbinding` / `csbinding-gen` (C#).

## Card data definitions (`@gi-tcg/data`)

- Characters: `src/characters/{element}/{name}.ts` (7 element dirs)
- Cards: `src/cards/{equipment|event|support}/*.ts`
- Builder DSL: `import { character, skill, summon, card, DamageType, SummonHandle } from "@gi-tcg/core/builder";`
- Regenerate from generators: `pnpm regenerate_data` (= `gnx ./scripts/generators/index.ts`).

## Code conventions

- **ESM only**, `"type": "module"` everywhere
- **No semicolons**
- **Strict TS**: `verbatimModuleSyntax`, `isolatedModules`
- **AGPLv3 header** on every source file (copy from any existing file)
- **Errors**: all custom errors extend `GiTcgError` (`core/src/error.ts`)
- **Catalog deps**: shared versions centralized in `pnpm-workspace.yaml` `catalog:`; reference as `"axios": "catalog:"` in deps.

## Gotchas

- **`bun` is intentionally disabled** (shim throws). Use `pnpm` + `gnx`; don't write `bun ...` in scripts or docs.
- **Patched deps** (`pnpm-workspace.yaml` `patchedDependencies`): `ohm-js@17.1.0`, `puppeteer-screen-recorder@3.0.6`. Do not upgrade without re-applying patches.
- **`@gi-tcg/data` peer-depends on `@gi-tcg/core`** (not a regular dep).
- **`@gi-tcg/core` subpath exports**: `@gi-tcg/core`, `@gi-tcg/core/builder`, `@gi-tcg/core/builder/internal`.
- **State is immutable**: mutate only through `Game` / `StateMutator`; never edit state objects directly.
- **Dev server**: `cd packages/standalone && pnpm dev` (or `packages/web-ui-core`).

## Architecture docs

`docs/development/` has detailed docs: `state.md`, `process.md`, `io.md`, `log.md`, `query/` (may be outdated — trust code over docs).
