import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECKER = path.join(ROOT, 'docs', 'audit', 'tools', 'check-cycles.cjs');
const COLLECTOR = path.join(ROOT, 'docs', 'audit', 'tools', 'extract2.cjs');

/** One edge of the resolved import graph, as `extract2.cjs` writes it. */
interface Edge {
  from: string;
  to: string;
  kind: 'import' | 'dynamic-import' | 'import-type' | 're-export-type' | 're-export' | 'require';
  resolved: boolean;
}

interface Graph {
  modules: { file: string }[];
  edges: Edge[];
}

interface CheckerRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * The one runtime cycle the repository is allowed to have, spelled the way
 * `check-cycles.cjs` spells it: the same four files and the same kind on
 * each edge, with the closing edge a dynamic import. The paths and kinds
 * here mirror that script's `ALLOWED_CYCLE`; if the allowlist changes, this
 * fixture has to change with it, and the real-tree case below is what says
 * so — it fails as soon as the two disagree.
 */
const ALLOWED_CYCLE_FILES = [
  'mcp-server/src/tools/registry.ts',
  'mcp-server/src/tasks/tools.ts',
  'mcp-server/src/tasks/wiring.ts',
  'mcp-server/src/tasks/runner.ts',
];

function allowedCycleEdges(closingEdgeKind: Edge['kind']): Edge[] {
  return [
    { from: ALLOWED_CYCLE_FILES[0], to: ALLOWED_CYCLE_FILES[1], kind: 'import', resolved: true },
    { from: ALLOWED_CYCLE_FILES[1], to: ALLOWED_CYCLE_FILES[2], kind: 'import', resolved: true },
    { from: ALLOWED_CYCLE_FILES[2], to: ALLOWED_CYCLE_FILES[3], kind: 'import', resolved: true },
    { from: ALLOWED_CYCLE_FILES[3], to: ALLOWED_CYCLE_FILES[0], kind: closingEdgeKind, resolved: true },
  ];
}

/** Every directory this file creates, so every one of them can be removed again. */
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-arch-cycles-'));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** Write a graph where the checker can find it, and return that directory. */
function writeGraph(graph: Graph): string {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, 'modules.json'), JSON.stringify(graph, null, 1), 'utf8');
  return dir;
}

/** Run the checker over a directory that holds a `modules.json`. */
function runChecker(dir: string): CheckerRun {
  const result = spawnSync(process.execPath, [CHECKER, dir], { encoding: 'utf8', timeout: 60_000 });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/**
 * A reported cycle is printed as a line starting with `CYCLE:` and an allowed
 * one as a line starting with `ALLOWED CYCLE:`. The marker is anchored to the
 * start of a line because `ALLOWED CYCLE:` contains `CYCLE:` — a plain
 * substring test would call an allowed cycle a reported one.
 */
const REPORTED_CYCLE = /^CYCLE:/m;
const ALLOWED_CYCLE_LINE = /^ALLOWED CYCLE:/m;

describe('the import-cycle checker', () => {
  it('fails on a runtime cycle the allowlist does not cover', () => {
    const dir = writeGraph({
      modules: [{ file: 'a.ts' }, { file: 'b.ts' }],
      edges: [
        { from: 'a.ts', to: 'b.ts', kind: 'import', resolved: true },
        { from: 'b.ts', to: 'a.ts', kind: 'import', resolved: true },
      ],
    });
    const run = runChecker(dir);
    expect(run.status).toBe(1);
    expect(run.stdout).toMatch(REPORTED_CYCLE);
    expect(run.stdout).not.toMatch(ALLOWED_CYCLE_LINE);
  });

  it('passes on exactly the allowed cycle while its closing edge stays a dynamic import', () => {
    const dir = writeGraph({
      modules: ALLOWED_CYCLE_FILES.map((file) => ({ file })),
      edges: allowedCycleEdges('dynamic-import'),
    });
    const run = runChecker(dir);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(ALLOWED_CYCLE_LINE);
  });

  it('fails on the allowed cycle once its closing edge becomes a static import', () => {
    // The exception exists because the runner loads the registry lazily. A
    // static import closes the same cycle over the same files, so the edge
    // set alone would let it through — the kind is part of the match, and
    // this is the case that keeps that part honest.
    const dir = writeGraph({
      modules: ALLOWED_CYCLE_FILES.map((file) => ({ file })),
      edges: allowedCycleEdges('import'),
    });
    const run = runChecker(dir);
    expect(run.status).toBe(1);
    expect(run.stdout).toMatch(REPORTED_CYCLE);
    expect(run.stdout).not.toMatch(ALLOWED_CYCLE_LINE);
  });

  it('passes on the real repository tree', () => {
    // The real graph, collected the way `npm run arch:cycles` collects it:
    // the repository is the input and a temporary directory outside it holds
    // the result. No edge or module count is asserted — the counts move with
    // the tree, and an unresolved edge (the three imports that point into
    // `mcp-server/dist/`, which exists only after a build) must not fail the
    // gate, so the assertion is the exit code and the allowed cycle itself.
    // The two spawns below declare 120 s and 60 s, so this case gets their sum
    // as its own timeout: vitest's 5 s default would otherwise kill a run the
    // spawns themselves allow. The real tree takes about 2 s here and was
    // measured at up to 6.3 s on a slower machine.
    const dir = makeTempDir();
    const collected = spawnSync(process.execPath, [COLLECTOR, ROOT, dir], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(collected.status).toBe(0);
    const run = runChecker(dir);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(ALLOWED_CYCLE_LINE);
  }, 180_000);
});
