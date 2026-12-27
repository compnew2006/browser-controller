# Trusted Click Buttons-Mask Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Coordinate clicks act on canvas/remote-desktop apps (Google Remote Desktop) that read `event.buttons`, not only on ordinary DOM controls.

**Architecture:** Input is already trusted CDP (`Input.dispatchMouseEvent`, `extension/lib/trusted-input.js:26` `cdpClickAt`) — no synthetic `dispatchEvent` path exists. The defect is in the CDP payload: no dispatch carries the `buttons` bitmask, which CDP defaults to 0, so the page sees `pointerdown`/`mousedown` with `button: 0` but `buttons: 0` (a real press reports `buttons: 1`), and drag moves report nothing held. Press and release also go out back-to-back with no hold time. Fix the payload at the source: one `buttonMask` helper in `trusted-input.js`, used by click and drag; a short human-scale hold between press and release.

**Tech Stack:** Chrome MV3 extension (plain JS), CDP `Input` domain, Vitest.

**Spec:** Field report 2026-12-27: on Google Remote Desktop, coordinate clicks reached the canvas at the right point (`pointerdown/mousedown/pointerup/mouseup/click`, tool said clicked) but the remote machine never reacted; keyboard worked.

## Global Constraints

- Branch from latest `origin/main` after `git fetch`; land via PR with green CI.
- Do not touch screenshot files or `drive.mjs` (parallel work).
- No synthetic-event fallback: debugger failure stays `DEBUGGER_UNAVAILABLE`.
- CDP `buttons` values: left=1, right=2, middle=4 (protocol definition).

## Review Focus

- Right/middle click: mask must be 2/4 on press, 0 on release (context menu / auxclick apps read it).
- Double/triple click: each press carries the mask and `clickCount` still increments 1..n.
- Drag: intermediate `mouseMoved` while held reports `buttons: 1`; error-path release reports 0.
- Hover/wheel: `buttons: 0` (nothing held) — unchanged behavior, now explicit.
- Latency: hold adds a fixed small delay per press; settle/cursor budgets must stay green.

---

### Task 1: Failing tests for the buttons mask and press hold

**Files:**
- Test: `tests/trusted-input.test.ts` (click path), `tests/drag-axis.test.ts` (drag path)

**Interfaces:**
- Consumes: existing chrome/CDP mocks recording `Input.dispatchMouseEvent` params.
- Produces: assertions pinning `buttons` on move/press/release and a minimum press-to-release gap.

- [ ] **Step 1:** Add a test: left click dispatches `mouseMoved{buttons:0}`, `mousePressed{button:'left',buttons:1}`, `mouseReleased{button:'left',buttons:0}`; right click press has `buttons:2`, middle `buttons:4`.
- [ ] **Step 2:** Add a test: press-to-release elapsed time is at least the hold floor (measure around `cdpClickAt` via the recorded dispatch timestamps in the mock send).
- [ ] **Step 3:** Add/extend a drag test: press `buttons:1`, every held move `buttons:1`, release `buttons:0`.
- [ ] **Step 4:** Run the three tests; expected FAIL (`buttons` undefined, hold ~0ms). This is the reproduction.

### Task 2: Fix the CDP payload

**Files:**
- Modify: `extension/lib/trusted-input.js` (`cdpClickAt`, new exported `buttonMask(button)`, `PRESS_HOLD_MS`)
- Modify: `extension/handlers/interaction.js` (drag press/moves/releases, hover move)

**Interfaces:**
- Produces: `buttonMask('left'|'right'|'middle') -> 1|2|4`; `cdpClickAt` unchanged signature.

- [ ] **Step 1:** `cdpClickAt`: move `buttons:0`; press `buttons:buttonMask(button)`; `await sleep(PRESS_HOLD_MS)`; release `buttons:0`.
- [ ] **Step 2:** Drag: press/held moves `buttons:1`, releases (normal + error path) `buttons:0`; hover move `buttons:0`.
- [ ] **Step 3:** Run Task 1 tests — PASS. Run full `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`, `npm run arch:check`.
- [ ] **Step 4:** Commit, push, open PR, wait for CI green, merge. Note in PR: live Remote Desktop retest still owed by owner (no remote session available to the agent).
