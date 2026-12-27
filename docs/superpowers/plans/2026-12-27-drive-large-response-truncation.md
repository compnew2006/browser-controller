# Drive Large-Response Truncation Fix Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `scripts/drive.mjs` result larger than 65536 bytes reaches a piped stdout complete and parseable.

**Architecture:** Root-cause first (systematic-debugging): IPC receive accumulates chunks until newline and daemon write has no 65536 cap, so the suspect is drive.mjs output: `console.log(...)` then immediate `process.exit()`, which truncates async pipe writes at the 64KiB pipe buffer. Fix by awaiting stdout flush before exit; no IPC protocol change.

**Tech Stack:** Node.js ESM script, Vitest.

**Spec:** Field report 2026-12-27: full screenshot truncated at exactly 65536 bytes in drive.mjs reply; smaller region screenshots succeed.

## Global Constraints
- No mouse-input extension files touched (parallel work).
- Test first, watch it fail, then minimal fix.

### Task 1: Failing test
- [ ] Spawn drive.mjs against a fake IPC server replying >200000 bytes; capture stdout via pipe; assert complete JSON and exact payload.
- [ ] Run it, verify truncation failure.

### Task 2: Fix
- [ ] Await stdout write completion before process.exit in result path (and error paths if same pattern).
- [ ] Re-run test green; run related + full tests, lint, typecheck.
- [ ] PR, CI green, merge.
