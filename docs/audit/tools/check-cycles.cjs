#!/usr/bin/env node
/*
 * Reports every runtime import cycle in the resolved module graph.
 *
 * Reads modules.json (written by extract2.cjs) from this script's directory,
 * or from argv[2] when given. Exit code 0 = no runtime cycle other than the
 * one documented below, 1 = a runtime cycle was found, so a CI step can use
 * it directly:
 *   node docs/audit/tools/check-cycles.cjs <dir-with-modules.json>
 *
 * Type-only edges (`import type`, `export type`, `export type * from`) are
 * erased by the compiler, so the module they name is never loaded at runtime
 * and such an edge cannot close a runtime cycle. They are counted and left
 * out of the graph.
 *
 * Scope: the whole repository is in the graph, not only the production
 * server — `tests/`, `extension/` and `scripts/` are in it too. Measured on
 * this tree (2026-12-07): 472 modules (mcp-server 151, tests 224, extension
 * 75, scripts 17, specs 2, agent-config 1 and the two root config files) and
 * 1,571 edges, 769 of them originating in `tests/`. A test helper that
 * imports back into production is a cycle this gate reports.
 */
const fs = require('node:fs');
const path = require('node:path');

const dir = process.argv[2] ? path.resolve(process.argv[2]) : __dirname;
const file = path.join(dir, 'modules.json');
if (!fs.existsSync(file)) {
  console.error(`check-cycles: ${file} not found. Run extract2.cjs first.`);
  process.exit(2);
}

/*
 * The one runtime cycle this repository is allowed to have.
 *
 *   mcp-server/src/tools/registry.ts -> tasks/tools.ts -> tasks/wiring.ts
 *     -> tasks/runner.ts -> tools/registry.ts
 *
 * The closing edge is the dynamic `import('../tools/registry.js')` at
 * mcp-server/src/tasks/runner.ts:230-238, documented there as a load-order
 * seam: the registry is loaded lazily so that a caller which imported the
 * task tools first cannot reach the registry while its definitions are still
 * uninitialised. The cycle is a property of that seam rather than a defect,
 * so it is allowed here — and only here. The allowlist is matched by its
 * exact edge set *and* by each edge's kind, so a different cycle over the
 * same files is still reported, and so is this cycle if its closing edge
 * stops being a dynamic import — that change would make the reason below
 * false, which is the whole reason the exception exists.
 */
const ALLOWED_CYCLE = {
  edges: [
    { from: 'mcp-server/src/tools/registry.ts', to: 'mcp-server/src/tasks/tools.ts', kinds: ['import'] },
    { from: 'mcp-server/src/tasks/tools.ts', to: 'mcp-server/src/tasks/wiring.ts', kinds: ['import'] },
    { from: 'mcp-server/src/tasks/wiring.ts', to: 'mcp-server/src/tasks/runner.ts', kinds: ['import'] },
    { from: 'mcp-server/src/tasks/runner.ts', to: 'mcp-server/src/tools/registry.ts', kinds: ['dynamic-import'] },
  ],
  reason: 'load-order seam — the runner loads the registry lazily, so the registry is never read before its definitions exist (mcp-server/src/tasks/runner.ts:230-238)',
};

/*
 * A circuit is identified by its edges *and* their kinds: the same circuit
 * reported from a different starting node is the same circuit, while a
 * different circuit over the same files has a different edge set.
 *
 * The kind is part of the identity on purpose. The allowed cycle's reason
 * says the registry is loaded lazily, which is true only while its closing
 * edge is a dynamic import; if that edge became a static import the reason
 * would be false while the edge set stayed the same. Keying on the kind
 * turns that change into a reported cycle instead of a silently allowed one.
 */
const pairKey = (from, to) => `${from}\u0000${to}`;
const edgeLabel = (from, to, kinds) => `${from} -> ${to} [${[...kinds].sort().join(',')}]`;
const circuitKey = (circuit, kindsByPair) =>
  circuit
    .slice(0, -1)
    .map((node, i) => edgeLabel(node, circuit[i + 1], kindsByPair.get(pairKey(node, circuit[i + 1])) ?? []))
    .sort()
    .join('|');

const { modules, edges } = JSON.parse(fs.readFileSync(file, 'utf8'));
const unresolved = edges.filter((e) => !e.resolved);
const typeOnly = edges.filter((e) => e.resolved && (e.kind === 'import-type' || e.kind === 're-export-type'));
const runtime = edges.filter((e) => e.resolved && e.kind !== 'import-type' && e.kind !== 're-export-type');

const adj = new Map();
for (const e of runtime) {
  if (!adj.has(e.from)) adj.set(e.from, []);
  if (!adj.has(e.to)) adj.set(e.to, []);
  adj.get(e.from).push(e.to);
}

// The kinds of the runtime edges between each pair of modules. A circuit's
// identity carries them, so the allowlist cannot be satisfied by the same
// edges under a different kind.
const kindsByPair = new Map();
for (const e of runtime) {
  const key = pairKey(e.from, e.to);
  if (!kindsByPair.has(key)) kindsByPair.set(key, new Set());
  kindsByPair.get(key).add(e.kind);
}

/**
 * Every elementary circuit of the runtime graph, each reported once.
 *
 * The search runs over the strongly connected components, because every cycle
 * lies inside one. Within a component it starts at each node in turn and
 * only descends into nodes that come later in the component's order, so a
 * circuit is found once rather than once per rotation, and no circuit is
 * missed: the node a circuit starts from is its earliest one.
 *
 * The search is bounded. Enumerating every circuit is exponential in the
 * size of a component, so a graph too tangled to enumerate exhausts the
 * budget and the tool fails — it never reports a partial result as a clean
 * one. The component pass is iterative, but the circuit search below is
 * recursive: a component deep enough to exhaust the call stack is caught and
 * reported as the same refusal, not as a crash.
 */
const MAX_CIRCUITS = 10000;
const MAX_WORK = 2000000;

function findCircuits() {
  const circuits = [];
  try {
    // Tarjan's strongly connected components, iterative so that this pass
    // cannot overflow the stack on a deep graph. The circuit search below is
    // recursive and can; that overflow is caught below and reported as a
    // refusal to report a partial result.
    const index = new Map();
    const low = new Map();
    const onStack = new Set();
    const stack = [];
    const components = [];
    let counter = 0;

    for (const root of adj.keys()) {
      if (index.has(root)) continue;
      const work = [[root, 0]];
      while (work.length) {
        const frame = work[work.length - 1];
        const [node, cursor] = frame;
        if (cursor === 0) {
          index.set(node, counter);
          low.set(node, counter);
          counter++;
          stack.push(node);
          onStack.add(node);
        }
        const next = (adj.get(node) || [])[cursor];
        if (next === undefined) {
          work.pop();
          if (work.length) {
            const parent = work[work.length - 1][0];
            low.set(parent, Math.min(low.get(parent), low.get(node)));
          }
          if (low.get(node) === index.get(node)) {
            const component = [];
            let member;
            do {
              member = stack.pop();
            onStack.delete(member);
            component.push(member);
          } while (member !== node);
          components.push(component);
        }
        continue;
      }
      frame[1] += 1;
      if (!index.has(next)) {
        work.push([next, 0]);
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node), index.get(next)));
      }
    }
  }

    let budget = MAX_WORK;
    // Which bound stopped the search — 'circuits' or 'work'. The message
    // below has to name the one that actually tripped.
    let limit = null;
    for (const component of components) {
      const members = new Set(component);
      const selfLoop = component.some((node) => (adj.get(node) || []).includes(node));
      if (component.length < 2 && !selfLoop) continue;

      const order = new Map(component.map((node, i) => [node, i]));
      for (const start of component) {
        const path = [start];
        const onPath = new Set(path);
        const visit = (node) => {
          for (const next of adj.get(node) || []) {
            if (!members.has(next)) continue;
            if (next === start) {
              circuits.push(path.concat(start));
              if (circuits.length > MAX_CIRCUITS) {
                limit = 'circuits';
                return;
              }
              continue;
            }
            if (onPath.has(next)) continue;
            if (order.get(next) < order.get(start)) continue;
            path.push(next);
            onPath.add(next);
            visit(next);
            path.pop();
            onPath.delete(next);
            if (limit) return;
            if (--budget <= 0) {
              limit = 'work';
              return;
            }
          }
        };
        visit(start);
        if (limit) return { circuits, complete: false, limit };
      }
    }
    return { circuits, complete: true, limit: null };
  } catch (err) {
    // A component deep enough to exhaust the call stack is a refusal to
    // report, not a crash: printing a partial result as a clean one would
    // let a cycle through.
    if (err instanceof RangeError && /call stack size exceeded/.test(err.message)) {
      return { circuits, complete: false, limit: 'stack' };
    }
    throw err;
  }
}

const { circuits, complete, limit } = findCircuits();
if (!complete) {
  const LIMIT_LABEL = {
    circuits: `circuit budget ${MAX_CIRCUITS} exceeded`,
    work: `work budget ${MAX_WORK} exhausted`,
    stack: 'the circuit search overflowed the call stack',
  };
  const detail =
    limit === 'stack' ? LIMIT_LABEL.stack : `${circuits.length} circuits found, ${LIMIT_LABEL[limit]}`;
  console.error(
    `check-cycles: the import graph is too tangled to enumerate ` +
      `(${detail}). ` +
      `Refusing to report a partial result.`,
  );
  process.exit(1);
}

const allowedKey = ALLOWED_CYCLE.edges
  .map((e) => edgeLabel(e.from, e.to, e.kinds))
  .sort()
  .join('|');
const seen = new Set();
const violations = [];
let allowed = 0;

for (const circuit of circuits) {
  const key = circuitKey(circuit, kindsByPair);
  if (seen.has(key)) continue;
  seen.add(key);
  if (key === allowedKey) {
    allowed++;
    console.log(`ALLOWED CYCLE: ${circuit.join(' -> ')}`);
    console.log(`  allowed: ${ALLOWED_CYCLE.reason}`);
  } else {
    violations.push(circuit);
    console.log(`CYCLE: ${circuit.join(' -> ')}`);
  }
}

console.log(
  `\nmodules ${modules.length} · edges ${runtime.length} runtime (${typeOnly.length} type-only ignored) · ` +
    `${unresolved.length} unresolved · ${seen.size} distinct runtime cycles ` +
    `(${allowed} allowed, ${violations.length} reported)`,
);
if (unresolved.length) {
  // An unresolved edge is a hole in the graph: the module it names is not in
  // the graph at all, so a cycle that runs through it cannot be seen. The
  // gate does not fail on it — that is an open decision — but it says so
  // out loud instead of shrinking the graph silently.
  console.log(
    `WARNING: ${unresolved.length} import edge(s) did not resolve, so the graph is incomplete ` +
      `and a cycle could be hidden behind an unresolved path.`,
  );
  for (const e of unresolved) console.log(`  UNRESOLVED ${e.from} -> ${e.to}`);
}
process.exit(violations.length === 0 ? 0 : 1);
