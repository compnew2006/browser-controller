# ADR-0009: The gesture contract and the call budget

- **Status**: accepted
- **Date**: 2026-12-06
- **Related**: [specs/012-interaction-fidelity-and-latency/spec.md](../../specs/012-interaction-fidelity-and-latency/spec.md), [specs/012-interaction-fidelity-and-latency/tasks.md](../../specs/012-interaction-fidelity-and-latency/tasks.md), [specs/012-interaction-fidelity-and-latency/contracts/tool-schema-deltas.md](../../specs/012-interaction-fidelity-and-latency/contracts/tool-schema-deltas.md), [specs/012-interaction-fidelity-and-latency/research.md](../../specs/012-interaction-fidelity-and-latency/research.md)

## Context

Feature 012 changed three things an agent can observe: how long a gesture
waits before it answers, what a gesture's answer may be shortened to, and how
many calls one client may make per minute. Each of the three is a default
that somebody else's code reads — a caller that parses the gesture result, a
caller that counts calls — so none of them may be changed silently, and each
needed a number of its own rather than a value inherited from the previous
behaviour.

The first two are new options, so their defaults were free to choose. The
third was an existing limit with a measured cost: at 120 calls per minute a
216-page sweep needed 19.3 minutes and was rejected 19 times.

Two things constrain the options themselves. The published tool schemas have a
hard ceiling of 22 000 characters (`tests/v3-server.test.ts`), and the audit
decision in `docs/audit/09` F8-8 is "trim, not raise" — so a new option has
to fit inside a payload that is already close to the ceiling. And the tool
schemas are `.strict()`: an option that is not declared is refused, and an
option that is declared with a published `default` changes what a caller
reads back, because zod then yields `false` where the caller used to read
`undefined`.

## Decision

1. **The rate limit is 600 calls per minute per client, and `0` still disables
   it explicitly.** The window is a fixed 60 s, not a sliding one, and
   `BC_RATE_LIMIT_WINDOW_MS` exists only so a test can compress it (minimum
   1000 ms). The value lives in one place — `DEFAULT_RATE_LIMIT_PER_MIN` in
   `mcp-server/src/core/rate-limit.ts` — and the daemon derives its own
   default from it, so there is no second copy of the number. The rejection
   message and mechanism are unchanged.
2. **The limit is classified `CONTROLLED`.** It throttles resources; it does
   not bound permission. A paired client already has unsandboxed control of
   the browser (`SECURITY.md`), so a higher rate does not widen the trust
   boundary. The owner may raise the class to `CRITICAL`.
3. **`settle` defaults to `fast`.** `full` stays available for a page that is
   still moving, and `none` waits for nothing at all. Inside a batch, a step
   that asked for `none` still keeps the default settle when it is the
   batch's first step or when it navigated, because the page is still
   changing under the next step.
4. **`brief` is optional and off by default.** With `brief: true` the
   gesture result carries its first line alone. Without it the shape is
   exactly what it was. The published schema carries the description
   `Brief: first line only` and **no default**: absent means "no brief",
   which is what "optional" has to mean, and publishing `default: false`
   would make zod yield `false` instead of `undefined` and change what a
   caller reads back.
5. **The router's safety line survives `brief`.** The router appends
   `dialog:` / `fileChooser:` *after* the handler shortens the text, so a
   result that says the page opened a dialog still says so. What `brief`
   drops is every line after the first: where the gesture navigated, the
   print request, the warning that a point is outside the viewport,
   `download:`, and the re-found-ref notes.
6. **`SC-007` was rewritten on 2026-12-06 by the owner's decision.** It asked
   for a median brief result of ≤ 10 bytes, which the delivered mechanism
   cannot reach: the gesture line carries the target's name, so the bound
   holds only for a two-character target. The criterion is now the first line
   alone plus the measured saving. The mechanism did not change — `out[0]`
   was already right, and the criterion was the part that did not describe
   it.

## Consequences

- The sweep's cost is bounded by the limit rather than by it: measured on the
  216-page mirror sweep, 120 calls/min gave 2333 calls with 19 rejections in
  19.3 minutes, and 600 gave 2314 calls with zero rejections in 3.9 minutes.
  The call and rejection counts are readable in the sweep artefacts
  (`rig.calls` / `rig.rateLimited`); the two wall times came from that run's
  own report, which no artefact carries — `research.md` §3.5 records the
  provenance and the arithmetic cross-check (2333 ÷ 120 = 19.4 minutes,
  2314 ÷ 600 = 3.86).
- The payload stays under its ceiling: `tools/list` is 21 959 characters with
  the new options in it. Three of the five trimmed parameter descriptions
  repeated words the tool's own description already carried; the other two
  (`timings` on `browser_click` and `browser_batch`) are described by the
  parameter's name alone, and the batch's "step and batch" scope is no longer
  stated anywhere. No parameter, bound, default or behaviour changed. The next
  option has to bring its own trim.
- **`SC-007` measured**: `brief` is the first line in 9 of 9 gestures on the
  mirror; the median result is 19 bytes against 27 for the full answer. The
  saving is 0 bytes on the six single-line gestures and 55–57 bytes on the
  three multi-line ones — the difference of the two medians is 8 bytes, but
  the median gesture saves nothing.
- **Open, still the owner's**: the budget is spent per *connection*, so
  reconnecting grants a fresh one; the limit is five times weaker than it
  was (10 calls per second instead of 2), which is documented here rather
  than hidden; the internal actions `task_question` and `task_lock_release`
  do not spend the budget; and the batch recognises a rate-limit rejection by
  its text rather than by a recorded code.
- The audit trail for each decision is in the spec's own files: the contract
  holds the shipped schema and the budget arithmetic, `research.md` §3.5 and
  §3.10 hold the measured numbers, and `tasks.md` holds the review rounds.
