# Reduce Durable Object Writes: Implementation Plan

**Spec**: `docs/specs/2026-12-30-reduce-durable-object-writes.md` (approved 2026-12-30)
**Date**: 2026-12-30
**Status**: Approved 2026-12-30

"AC" numbers below refer to the acceptance criteria in section 6 of the spec.

## 1. Baseline

Run on 2026-12-30 in WSL with Node v24.14.0, before any code changes:

| Check | Result |
|---|---|
| `test` | 441 passed |
| `test:svelte` | 268 passed |
| `test:workers` | 20 passed, 2 skipped |
| `typecheck`, `typecheck:server` | Pass |
| `check` | Pass, with 167 existing warnings |

`node_modules` contains Linux binaries, so every npm command **and every commit** (the pre-commit hook runs `lint-staged`) must run in WSL.

## 2. Critical path

```mermaid
flowchart LR
    S0["0. Runtime spike"] --> S2
    S1B["1B. Loop tests (red)"] --> S2["2. Loop refactor"]
    S1A["1A. Auto-cashout fix"] --> S4
    S2 --> S3A["3A. Workers tests"] --> S4["4. Verify and review"]
    S2 --> S3B["3B. Docs"] --> S4
```

Critical path: **0 → 1B → 2 → 3A → 4**. Most of the work is in `crash-game.ts`, so only one agent edits that file at a time.

| Step | Agent | Files owned |
|---|---|---|
| 0 | Main session | Temporary test only |
| 1A | Sonnet | `game-state.ts`, `game-state.test.ts` |
| 1B | Sonnet | New `crash-game-loop.test.ts` |
| 2 | Opus (concurrency-sensitive) | `crash-game.ts`, `config.ts`, `crash-game.test.ts` |
| 3A | Sonnet | `workers/crash-game.do.test.ts` |
| 3B | Haiku | `docs/game-state-machine.md`, `docs/project-architecture.md` |
| 4 | Opus reviewer; main session applies fixes | All |

1A and 1B run in parallel, as do 3A and 3B. No more than two agents run at once.

## 3. Steps

### Step 0: Prove timers work in the Workers runtime

Add a temporary Workers test, with no changes to `src/server/*.ts`:

1. Connect a WebSocket.
2. With `runInDurableObject`, start a `setTimeout` chain that writes to storage and then broadcasts.
3. Assert that several broadcasts arrive after the connect request has completed.

Delete the test afterwards; step 3A adds the permanent version.

**Gate:** if this fails, stop and report. The spec's section 4.2 would need to change.

### Step 1A: Auto-cashout fix (AC 13)

**Red.** Add to `game-state.test.ts`, with a crash point of 2.00 and one tick landing past every target:

| Target | Expected |
|---|---|
| 1.99 | Paid at 1.99 |
| 2.00 | Paid at 2.00 |
| 2.005 | Not paid; `handleCrash` then sets payout to 0 |

Also assert that the losing player produces no `playerCashedOut` message.

**Green.** In `handleTick()`:

```typescript
if (currentMultiplier >= player.autoCashout && player.autoCashout <= state.crashPoint) {
```

### Step 1B: Loop tests, written first

Create `src/server/__tests__/crash-game-loop.test.ts`.

**Harness:**

- `vi.useFakeTimers()` and `advanceTimersByTimeAsync()`.
- Mock `drand`, `hash-chain`, `provably-fair` and `crypto-hex`. Real WebCrypto work does not finish under fake timers.
- Mock `partyserver` with a mutable connection list.
- A fake alarm: `setAlarm` registers one fake timer that calls `onAlarm()`, a new alarm replaces the old one, and `deleteAlarm` cancels it.

**Tests:**

| Group | Cases | AC |
|---|---|---|
| Pause | Empty after results; everyone leaves mid-countdown, including on its final second; no writes for 10 minutes afterwards | 1 |
| Resume | First connection gets a full countdown; a second connection neither resets it nor doubles the tick rate | 2, 3 |
| Orphaned bet | Player disconnects, round completes, payout is saved, loop then pauses; payout is delivered on next join | 4 |
| Wake-ups | `onStart()`, `onRequest()` and a leftover alarm leave the loop paused | 5 |
| Sequence | Message order and intervals over one full round, with the alarm disabled | 6, 7 |
| Errors | A step throws; a broadcast throws inside the error handler; a void round | 8 |
| Watchdog | Healthy, missing timer, overdue timer, step in progress | 9 |
| Alarm failure | `setAlarm` and `deleteAlarm` reject; loop continues or pauses cleanly | 10 |
| Write budget | 10 simulated minutes: at most 21 `setAlarm` calls and 2 saves per completed round | 11 |
| Saves | Join, cashout and `beginNextRound()` save nothing; delivering a payout saves once | 12 |

Confirm that the new-behaviour tests fail for the expected reason before starting step 2.

### Step 2: Loop refactor

**`config.ts`:** add `WATCHDOG_INTERVAL_MS = 30_000` and `WATCHDOG_GRACE_MS = 5_000`.

**`crash-game.ts`:** add four private fields: `loopActive`, `stepTimer`, `stepDueAt` and `stepInProgress`.

| Method | Responsibility |
|---|---|
| `scheduleStepAt(dueAt)` | Replace any pending timer |
| `runStep()` | Run one step, handle errors, then pause or schedule. Never rejects |
| `advancePhase(now)` | The old `onAlarm()` phase dispatch. Returns the next due time |
| `canPause()` | `WAITING`, no players and no open connections |
| `pauseLoop()` | Clear state and timer, reset the countdown, delete the alarm |
| `resumeLoop()` | Activate, schedule the first step, arm the watchdog |
| `armWatchdog()` | `setAlarm()` with errors caught and logged |
| `onAlarm()` | Watchdog only |

Core shape:

```typescript
private async runStep(): Promise<void> {
  if (!this.loopActive || this.stepInProgress) return;
  // Checked before the step so the last countdown tick cannot start an empty round.
  if (this.canPause()) return this.pauseLoop();

  this.stepInProgress = true;
  let nextAt: number;
  try {
    nextAt = await this.advancePhase(Date.now());
  } catch (error) {
    nextAt = this.recoverFromStepError(error); // logs, guarded broadcast, phase interval
  } finally {
    this.stepInProgress = false;
  }

  // No await between this check and pausing, so a connection cannot slip in between.
  if (this.canPause()) return this.pauseLoop();
  this.scheduleStepAt(nextAt);
}
```

Implementation notes:

- `advancePhase()`, `startRound()`, `crashRound()` and `beginNextRound()` return the next due time. This replaces the `alarmScheduled` flag, and TypeScript then enforces that every phase schedules a next step.
- Due times are based on the step's start time, as now, so ticks do not drift further than they do today.
- `pauseLoop()` updates all in-memory state **before** awaiting `deleteAlarm()`. A connection arriving during that await must be able to resume cleanly.
- `onConnect()` sends the snapshot, then resumes the loop if it is paused.
- `onStart()` loses its alarm code. Its fallback path still creates fresh state.
- Remove the three saves listed in spec section 4.4 and correct the related comments.

**`crash-game.test.ts`:** move the eight `onAlarm()` dispatch tests to `runStep()`, keeping what each one checks. Do not delete a case without an equivalent.

### Step 3A: Workers runtime tests

Add to `crash-game.do.test.ts`:

1. After connecting, countdown messages arrive about once a second while the stored alarm stays more than 20 s away.
2. A round set to `RUNNING` with a crash point of 1.05 ticks and reaches `CRASHED` from timers alone. No drand request is needed.
3. After the only client disconnects, the loop pauses and `getAlarm()` returns `null`.
4. A debug HTTP request to a new room leaves `getAlarm()` as `null`.

Also correct the comments on the two existing persistence tests, which describe the removed saves.

### Step 3B: Documentation

Update the sections listed in spec section 5. In `game-state-machine.md`, add the paused state to the diagram, rewrite section 3.10 around the watchdog, and correct the outdated 10 s and 5 s durations.

### Step 4: Verification and review

**Verification.** Run three independent streams at the same time in WSL:

| Stream | Commands |
|---|---|
| 1 | `test` |
| 2 | `test:svelte` |
| 3 | `typecheck`, `typecheck:server`, `check`, `test:workers`, in order |

Limit the Vitest workers in streams 1 and 2 so the machine is not overloaded. Some hash-chain tests already take over 3 s, so if one times out, rerun that file alone before treating it as a failure. All 729 passing baseline tests must still pass or have a named replacement.

**Review passes:**

1. **Self-review** against every acceptance criterion, naming the test that covers each.
2. **Opus review** of the diff, without my conclusions. Focus on timer and event interleaving, pausing during a connection, payout loss and duplicate loops.
3. Fix serious findings, rerun verification, then hold a second and final Opus round if anything serious was found.
4. **Local smoke test** with `dev:server`: play a round, close every tab, confirm the loop stops, reopen and confirm a full countdown.

## 4. Branch and commits

Branch `reduce-do-writes` from `main`, with one commit each for the spec and plan, auto-cashout, loop and tests, and docs. Red tests are not committed separately, so every commit passes.

The existing changes to `TODO.md` and the `2026-03-18-lighthouse-qa-fixes` files are unrelated and will not be staged. Nothing is pushed, opened as a PR or deployed without a separate request.

## 5. Risks

| Risk | Handling |
|---|---|
| Timers do not survive past the connect request | Step 0 gate |
| Two loops running at once | Single timer handle, in-progress flag, tick-rate test |
| Fake timers hide real async ordering | Steps 0 and 3A run in the real runtime |
| A migrated test silently loses coverage | Case-by-case replacement, checked in review |
