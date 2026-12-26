# Audit tooling

The scripts that produced every number in `../`. Nothing here is part of the build, the test suite
or the shipped packages — it is read-only analysis tooling, kept so the numbers can be re-derived
instead of trusted.

| File | What it does |
|---|---|
| `extract2.cjs` | Walks the repository, parses every `.ts`/`.js`/`.mjs` file with `@babel/parser`, and writes `symbols.json`, `modules.json` (the resolved import graph), `dups.json` (function-body fingerprints), `flags.json` and `summary.json` into the output directory. |
| `gen-inventory.cjs` | Renders the four `inventory-*.md` tables from `symbols.json` + `modules.json` + `purposes.json`. |
| `check-cycles.cjs` | Enumerates every runtime circuit in the resolved import graph — type-only edges are excluded because the compiler erases them — and exits 1 on any runtime cycle other than the one documented in the script, so it can be a CI step. |
| `purposes.json` | The hand-written purposes. Key is `file:line`; value is the purpose, written after reading the body. This file wins over a doc comment, because a read body beats a comment. |
| `.gitignore` | Keeps the generated JSON and the regenerated markdown out of git. Only `purposes.json` is tracked. |

## Regenerating

Run from the repository root:

```bash
node docs/audit/tools/extract2.cjs "$PWD" docs/audit/tools   # parse + graph + fingerprints
node docs/audit/tools/gen-inventory.cjs docs/audit           # rebuild the four inventory tables
node docs/audit/tools/check-cycles.cjs                       # exit 0 while the only runtime cycle is the documented one
```

`extract2.cjs` takes `<repo-root> <output-dir>`. Output defaults to the script's own directory when
the second argument is omitted; `gen-inventory.cjs` reads its inputs from the script's directory and
writes its markdown to `argv[2]` (or beside itself when omitted). That split is deliberate: the
generated data stays gitignored in `tools/`, the markdown lands where it is read.

`check-cycles.cjs` reads the whole repository, not only the production server — `tests/`,
`extension/` and `scripts/` are in scope too. Measured on this tree (2026-12-07): 472 modules and
1,571 edges, 769 of the edges originating in `tests/`.

## What the numbers should be

Baseline at commit `c2b37f6` (branch `codex/001-credential-vault`):

```
files 193 · parseFailures 0 · symbols 2403 (production 1110 / tests 1293)
exactGroups 45 (119 members) · shapeGroups 22 (68 members)
unusedExports 35 · testOnlyExports 53
modules 193 · edges 325 · unresolved 0 · cycles 2
```

The two cycles are both through `mcp-server/src/tools/batch.ts` and are described in
`../05-architecture-analysis.md` (F5). Phase 2 of `../06-remediation-phases.md` must bring that to 0,
which is what `check-cycles.cjs`'s exit code is for: it prints every runtime circuit it finds and
exits 0 only while exactly one circuit — the one documented in the script — is left.

After phase 1 of the plan, `exactGroups` must drop; after phase 5, `unusedExports` must reach 0.

## Two things to know before trusting the output

1. **`N` means "label, not description".** 391 of the 1,110 production rows have no doc comment and a
   multi-statement body; their purpose is derived from the identifier and printed with `~`. Read the
   body before acting on one. `D`/`R`/`B` rows are safe to quote. The full explanation is in
   `../00-overview.md` §3.
2. **Non-function symbols are not rows.** 98 exported constants and 41 exported `type`/`interface`
   declarations have no inventory row because they are not functions. They are covered by the export
   analysis in `../05-architecture-analysis.md` (F7).

## Dependency note

`extract2.cjs` requires `@babel/parser`, and it is now a **declared devDependency** at
`^8.1.5` (`package.json`). The copy the tool loads is the top-level one: `extract2.cjs`
path-joins `node_modules/@babel/parser` against the repository root rather than resolving
the bare specifier. `package-lock.json` pins that top-level copy to `8.1.5`, which is the
version `@babel/core` and its children (`generator`, `template`, `traverse`) all require,
so they share it and nothing is nested under `@babel/core`. `magicast` (which
`@vitest/coverage-v8` depends on) still requires `^7.29.7`, which 8.x cannot satisfy, so
npm nests `7.29.17` under `node_modules/magicast/node_modules/@babel/parser`; that copy
is not what this tool parses with. The declared range is a caret, not a pin: `npm install`
or `npm update` can move the top-level copy within 8.x, so if the script starts
failing with `Cannot find module '@babel/parser'`, `npm ls @babel/parser` shows what
is actually installed. (`npm ci` installs exactly the tree in `package-lock.json`
and never moves a version within a range.)

Note that the parser's shape for a dynamic import differs between the two major
versions: 7.x parses `import('…')` as a `CallExpression` whose callee is an `Import`
node, while 8.x parses it as an `ImportExpression`. `extract2.cjs` records both, so the
graph does not depend on which one is installed — including on a tree that was installed
before the range moved to 8.x and still has a 7.x copy at the top-level path.
