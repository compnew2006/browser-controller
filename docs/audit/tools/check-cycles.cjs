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
 * exact edge set, so a different cycle over the same files is still reported.
 */
const ALLOWED_CYCLE = {
  edges: [
    'mcp-server/src/tools/registry.ts -> mcp-server/src/tasks/tools.ts',
    'mcp-server/src/tasks/tools.ts -> mcp-server/src/tasks/wiring.ts',
    'mcp-server/src/tasks/wiring.ts -> mcp-server/src/tasks/runner.ts',
    'mcp-server/src/tasks/runner.ts -> mcp-server/src/tools/registry.ts',
  ],
  reason: 'load-order seam — the runner loads the registry lazily, so the registry is never read before its definitions exist (mcp-server/src/tasks/runner.ts:230-238)',
};

// A circuit is identified by its edges: the same circuit reported from a
// different starting node is the same circuit, while a different circuit over
// the same files has a different edge set.
const circuitKey = (edges) => [...edges].sort().join('|');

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
 * one.
 */
const MAX_CIRCUITS = 10000;
const MAX_WORK = 2000000;

function findCircuits() {
  // Tarjan's strongly connected components, iterative so that a deep graph
  // cannot overflow the stack.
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

  const circuits = [];
  let budget = MAX_WORK;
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
            if (circuits.length > MAX_CIRCUITS) return;
            continue;
          }
          if (onPath.has(next)) continue;
          if (order.get(next) < order.get(start)) continue;
          path.push(next);
          onPath.add(next);
          visit(next);
          path.pop();
          onPath.delete(next);
          if (--budget <= 0) return;
        }
      };
      visit(start);
      if (circuits.length > MAX_CIRCUITS || budget <= 0) return { circuits, complete: false };
    }
  }
  return { circuits, complete: true };
}

const { circuits, complete } = findCircuits();
if (!complete) {
  console.error(
    `check-cycles: the import graph is too tangled to enumerate ` +
      `(${circuits.length} circuits found, work budget ${MAX_WORK} exhausted). ` +
      `Refusing to report a partial result.`,
  );
  process.exit(1);
}

const allowedKey = circuitKey(ALLOWED_CYCLE.edges);
const seen = new Set();
const violations = [];
let allowed = 0;

for (const circuit of circuits) {
  const circuitEdges = circuit.slice(0, -1).map((node, i) => `${node} -> ${circuit[i + 1]}`);
  const key = circuitKey(circuitEdges);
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
  for (const e of unresolved) console.log(`  UNRESOLVED ${e.from} -> ${e.to}`);
}
process.exit(violations.length === 0 ? 0 : 1);
