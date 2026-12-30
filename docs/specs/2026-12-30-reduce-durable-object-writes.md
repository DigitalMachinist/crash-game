# Reduce Durable Object Writes

**Date**: 2026-12-30
**Status**: Approved 2026-12-30

## 1. Overview

Cut the storage writes made by the `CrashGame` Durable Object (DO) by about 97%, and to zero while nobody is playing. There are four changes:

1. **Pause** the game loop when nobody is connected and no bets are outstanding.
2. **Drive the loop with in-memory timers**, keeping one infrequent alarm as a safety net.
3. **Remove saves** that rewrite identical data.
4. **Fix auto-cashout** so a target above the crash point never pays.

## 2. Motivation

Cloudflare bills every `setAlarm()` as one write. The loop calls it on every tick, around the clock, whether or not anyone is connected.

A cycle averages about 41.6 s: 15 s countdown, 16.5 s running and 10 s results. That is about 2,080 rounds a day.

| Source | Writes per round now | After |
|---|---|---|
| Loop alarms | ~181 | ~1.4 |
| State saves (~6 KB, or 2 write units each) | 6 | 4 |
| Saves per join or cashout | 2 each | 0 |
| **Per month, always occupied, excluding joins and cashouts** | **~11.7M** | **~0.34M** |
| **While empty** | same | **0** |

These figures are derived from the code and Cloudflare's published pricing, not from account analytics. A save costs more than 2 units when many pending payouts are stored.

## 3. Current behaviour

- `onAlarm()` runs one step of the loop and schedules the next with `setAlarm()`.
- `onStart()` always starts the loop, so any wake-up runs the game indefinitely.
- `persistState()` stores `rootSeed`, `gameNumber`, `chainCommitment`, `history` and `pendingPayouts`. It does **not** store `players`, so an eviction mid-round already loses that round's bets.

## 4. Design

### 4.1 Pausing when empty

The loop is either **active** or **paused**. This is server-internal; it is not a new `Phase`, and the WebSocket protocol does not change.

**Pause** when all three are true at a `WAITING` step, including the transition into `WAITING`:

- there are no open connections, tracked by socket and not by connection id, which reconnecting clients reuse;
- `gameState.players` is empty;
- the loop is active.

On pausing, the server clears the timer, deletes the alarm and resets `countdown` to `WAITING_DURATION_MS`.

**Resume** in `onConnect()`. The client receives a `WAITING` snapshot with a full countdown, and the first step follows `COUNTDOWN_TICK_MS` later. Connecting while the loop is active does not start a second loop or reset the countdown.

Consequences:

- A round in progress always finishes, even if everyone leaves.
- A disconnected player's bet keeps the loop active until that round is settled and any payout is saved.
- `onStart()` loads state but no longer starts the loop. HTTP requests, including the debug endpoint, do not start it either.
- No rounds or history entries are generated while paused. The seed chain resumes exactly where it stopped.

### 4.2 Timer-driven loop

The body of `onAlarm()` moves to a private `runStep()`, scheduled by `setTimeout`. Step intervals are unchanged:

| Phase | Next step |
|---|---|
| `WAITING` | `COUNTDOWN_TICK_MS` |
| `RUNNING` | `TICK_INTERVAL_MS` |
| `CRASHED` | `CRASHED_DISPLAY_MS` |
| `STARTING` | `COUNTDOWN_TICK_MS` (existing safety reschedule) |

Rules:

- At most one timer is pending. Scheduling a step replaces any existing timer.
- Steps never overlap. An in-progress flag covers the asynchronous part of a step, such as the drand fetch.
- A failed step is logged, broadcast as `Server error — retrying`, and rescheduled at the interval for its phase, as today.
- `startRound()` still runs inside `blockConcurrencyWhile`.

### 4.3 Watchdog alarm

New constant: `WATCHDOG_INTERVAL_MS = 30_000`.

Resuming the loop sets one alarm 30 s ahead. When it fires, `onAlarm()`:

1. **Paused:** does nothing and does not set another alarm.
2. **Active and healthy:** sets the next watchdog alarm only.
3. **Active but stalled:** schedules an immediate step, then sets the next watchdog alarm.

The loop is stalled if no step is in progress and either no timer is pending or the pending timer is more than 5 s overdue (`WATCHDOG_GRACE_MS = 5_000`).

The watchdog also gives the DO a regular event while a disconnected player's bet is outstanding, so the object is not left idle mid-round.

A failure to set or delete the alarm is logged and must not stop the timer loop.

**After an eviction or deploy**, sockets close and `partysocket` reconnects, which resumes the loop. If nobody reconnects, a leftover alarm finds the loop paused and stops. The interrupted round is lost, as it is today.

### 4.4 Saves

| Call site | Decision | Reason |
|---|---|---|
| `initFreshState()` | Keep | First write of the root seed |
| `startRound()` success | Keep | `gameNumber` and `chainCommitment` changed; prevents a seed being replayed |
| `startRound()` void round | Keep | May follow a chain rotation |
| `crashRound()` | Keep | History and pending payouts changed |
| `deliverPendingPayout()` | Keep | Prevents a payout being delivered twice |
| Join | **Remove** | No stored field changes |
| Cashout | **Remove** | No stored field changes |
| `beginNextRound()` | **Remove** | Identical to the `crashRound()` save. Kept only as a retry if that save failed |

The comments claiming that join and cashout saves protect wagers and payouts are removed.

### 4.5 Auto-cashout fix

`handleTick()` pays any target the current multiplier has reached, even if the round crashed below that target between ticks. Example: crash at 2.00x, target 2.005x, next tick at 2.01x. The player is paid but should have lost.

New rule: an auto-cashout pays only if **both** are true:

- `currentMultiplier >= autoCashout`
- `autoCashout <= crashPoint`

A target **equal** to the crash point still pays, as it does today. This matches the published odds: the chance of a crash point of at least `x` is `0.99 / x`, which gives exactly the configured 1% house edge.

Manual cashout rules are unchanged.

## 5. Files affected

| File | Change |
|---|---|
| `src/config.ts` | Add the two watchdog constants |
| `src/server/crash-game.ts` | Sections 4.1 to 4.4 |
| `src/server/game-state.ts` | Section 4.5 |
| `src/server/__tests__/crash-game.test.ts` | Loop tests move from alarms to timers |
| `src/server/__tests__/game-state.test.ts` | Auto-cashout boundary tests |
| `src/server/__tests__/workers/crash-game.do.test.ts` | Timer loop tests in the Workers runtime |
| `docs/game-state-machine.md` | Sections 3.1, 3.2, 3.5, 3.7, 3.9 and 3.10, including its outdated 10 s and 5 s phase durations |
| `docs/project-architecture.md` | Loop driver diagrams and constants |

No client, protocol, stored-data or `wrangler.toml` changes.

## 6. Acceptance criteria

**Pausing**
1. With no connections and no players, the loop pauses at the next `WAITING` step and makes no further writes.
2. The first connection after a pause gets a full countdown, and the round starts normally.
3. Extra connections never create a second loop or reset the countdown.
4. If a player with an auto-cashout disconnects and nobody else is connected, the round finishes, and any payout is saved and delivered on their next join.
5. Waking the DO by HTTP or a leftover alarm does not start the loop.

**Loop**
6. Clients see the same message sequence and intervals as today.
7. A complete round runs from timers alone, without `onAlarm()` being called.
8. A step that throws is retried, and the loop continues.
9. The watchdog restarts a stalled loop and never runs a step on a healthy one or during the drand fetch.
10. A `setAlarm()` or `deleteAlarm()` failure does not stop the loop.

**Writes**
11. Over a simulated 10 minutes of continuous play, there are at most 21 `setAlarm()` calls and exactly 2 `gameData` saves per completed, non-void round.
12. Join, cashout and `beginNextRound()` make no `gameData` saves, except when a join delivers a pending payout.

**Auto-cashout**
13. Targets below or equal to the crash point pay at the exact target. Targets above it lose, even when one tick passes both values.

**Regression**
14. All test suites, typecheck and formatting checks pass.

## 7. Risks

| Risk | Mitigation |
|---|---|
| Timers behave differently in the Workers runtime than in Node | Test the timer loop in the Workers pool first, before the main refactor |
| Timers are lost on eviction | Clients reconnect and resume the loop; the watchdog covers stalls within a live object |
| A half-open socket or background tab keeps the game active | Accepted. Cost is limited to the "always occupied" figure in section 2 |
| A lone player who refreshes may see the countdown restart | Accepted. Nobody else is connected to be affected |

**Rollback:** redeploy the previous version. The stored data format is unchanged, and the old `onStart()` restarts the alarm loop. A leftover watchdog alarm can delay the first countdown tick by up to 30 s.

## 8. Out of scope

- Migrating to SQLite storage
- Persisting bets so rounds survive an eviction
- Changing the tick rate
- WebSocket hibernation

## 9. Verification after deploy

Compare DO write units and requests in the Cloudflare dashboard for the 24 hours before and after release. Confirm that writes reach zero while the game is empty.
