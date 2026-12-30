# Game State Machine

## 3.1 Phase State Machine

```mermaid
stateDiagram-v2
    [*] --> WAITING : initial state (onStart)

    WAITING --> WAITING : countdown tick (countdown > 0)
    WAITING --> STARTING : countdown reaches 0
    WAITING --> PAUSED : no connections and no players

    PAUSED --> WAITING : first connection (onConnect)

    STARTING --> RUNNING : drand fetch succeeded
    STARTING --> WAITING : drand fetch failed — void round (gameNumber rewound)
    STARTING --> STARTING : safety reschedule (normally unreachable)

    RUNNING --> CRASHED : multiplier >= crashPoint

    CRASHED --> WAITING : display timer expires (CRASHED_DISPLAY_MS)

    state "PAUSED (internal, not a Phase)" as PAUSED
```

`PAUSED` is a server-internal state of the game loop, not a `Phase`. The phase stays `WAITING` while paused, and clients never see a paused state. See §4.1 of the spec in `docs/specs/2026-12-30-reduce-durable-object-writes.md`.

### Phase summary

| Phase | Duration | Allowed player actions | Server behavior | Step interval |
|---|---|---|---|---|
| `WAITING` | `WAITING_DURATION_MS` (15 s) | `join` | Countdown tick, broadcast state | `COUNTDOWN_TICK_MS` (1 s) |
| `STARTING` | Until drand fetch resolves | none | Fetch drand + derive crash point inside `blockConcurrencyWhile` | `COUNTDOWN_TICK_MS` (1 s, safety reschedule only) |
| `RUNNING` | Until crash point hit | `cashout` | Broadcast `tick` every 100 ms, process auto-cashouts | `TICK_INTERVAL_MS` (100 ms) |
| `CRASHED` | `CRASHED_DISPLAY_MS` (10 s) | none | Broadcast a `state` message with phase `CRASHED`, including seeds and player results | `CRASHED_DISPLAY_MS` (single timer) |

Step intervals are driven by an in-memory timer, not by storage alarms. See §3.10.

---

## 3.2 Void Rounds

A void round occurs when `fetchDrandBeacon` throws a `DrandFetchError` during the STARTING phase.

**Server behavior** (`src/server/crash-game.ts`, `startRound()`):

1. `gameNumber` was incremented before the fetch attempt; it is decremented back (`gameNumber -= 1`) to reuse the same chain seed next attempt.
2. Phase is reset to `WAITING` with a full `countdown = WAITING_DURATION_MS`.
3. `persistState()` is called to prevent seed loss across a potential DO eviction.
4. The next step is scheduled by timer (`COUNTDOWN_TICK_MS` from now) to restart the countdown. No alarm is set.
5. No `crashed` or `playerJoined` messages are sent; the round never began from the client's perspective.

**Effect on players**: Players whose `join` was processed during WAITING remain in `gameState.players`, but the round never started. They effectively participate in the re-scheduled round (same WAITING phase, same players, new countdown). Balance is unaffected (bet deduction only happens on `playerJoined` confirmation, which already occurred).

---

## 3.3 Round Lifecycle

```mermaid
sequenceDiagram
    participant P as Player
    participant S as Server
    participant All as All Clients

    S->>All: state (WAITING, roundId=N, countdown=15000, chainCommitment)
    P->>S: join { playerId, wager, name, autoCashout }
    S->>All: playerJoined { id, playerId, name, wager, autoCashout }
    Note over S,All: countdown ticks every COUNTDOWN_TICK_MS
    S->>All: state (WAITING, countdown decreasing)

    Note over S: countdown reaches 0 → STARTING
    Note over S: blockConcurrencyWhile begins
    S->>S: fetch drand beacon
    S->>S: compute effectiveSeed, crashPoint, nextChainCommitment
    Note over S: blockConcurrencyWhile ends
    S->>All: state (RUNNING, chainCommitment=nextChainCommitment, crashPoint=null)

    loop every TICK_INTERVAL_MS (100ms)
        S->>All: tick { multiplier, elapsed }
    end

    opt manual cashout
        P->>S: cashout
        S->>All: playerCashedOut { id, multiplier, payout }
    end

    Note over S: multiplier >= crashPoint
    S->>All: state (CRASHED, crashPoint, drandRound, drandRandomness, players, history)

    Note over S: CRASHED_DISPLAY_MS elapses
    S->>All: state (WAITING, roundId=N+1, countdown=15000, nextChainCommitment)
```

---

## 3.4 Player State Within a Round

| Action | Phase constraint | Server response | Notes |
|---|---|---|---|
| `join` | WAITING only | `playerJoined` broadcast (or `error`) | Duplicate join rejected; wager must be `> 0` and finite |
| `cashout` (manual) | RUNNING only | `playerCashedOut` broadcast (or `error`) | Player identified by `conn.id` (connection ID), not message payload |
| Auto-cashout | RUNNING, server-triggered | `playerCashedOut` broadcast | Processed in `handleTick` at exact target multiplier |

**Player identification on cashout**: The `cashout` message has no payload (`{ type: 'cashout' }`). The server looks up the player by matching `conn.id` to `player.id` in `gameState.players`. This means only the active connection can cashout; a reconnected player gets a new `conn.id`.

**Player map key**: `gameState.players` is a `Map<string, Player>` keyed by `playerId` (stable UUID), not connection ID. This allows the server to track disconnected players' auto-cashout targets.

---

## 3.5 Disconnect Semantics

**`onClose` does not remove the player** in `src/server/crash-game.ts`. It only drops connection tracking; there is no cleanup of `gameState.players`. This is deliberate:

- Disconnected players' entries persist in `gameState.players`.
- Auto-cashout targets continue to be evaluated in `handleTick` on every tick.
- An outstanding bet from a disconnected player keeps the loop active, so it does not pause until that round is settled.
- If an auto-cashout fires for a disconnected player, `crashRound()` detects that the player's `conn.id` is not in `this.getConnections()` and stores the payout as a `PendingPayout` in `this.pendingPayouts` (a `Map<playerId, PendingPayout>`).

**Pending payout delivery**:

- On reconnect, the client sends a `join` message (including its `playerId`).
- `onMessage` in `crash-game.ts` checks `this.pendingPayouts.get(msg.playerId)` before processing the join.
- If a pending payout exists, it is sent immediately to the reconnecting connection as a `pendingPayout` message, then removed from the map and state is persisted.
- `pendingPayouts` is keyed by `playerId` (stable localStorage UUID), not connection ID.

---

## 3.6 Multiplier Curve

```
multiplier(t) = e^(GROWTH_RATE × t)
```

where `t` is elapsed milliseconds since round start and `GROWTH_RATE = 0.00006`.

Inverse (used to precompute the crash time in `handleStartingComplete`):

```
crashTimeMs(crashPoint) = ln(crashPoint) / GROWTH_RATE
```

**Reference points:**

| Elapsed time | Multiplier |
|---|---|
| 0 ms | 1.00x |
| 11,552 ms (~11.5 s) | 2.00x |
| 18,310 ms (~18.3 s) | 3.00x |
| 38,377 ms (~38.4 s) | 10.00x |

```mermaid
flowchart LR
    t0["0 ms / 1.00x"] --> t11["~11.5 s / 2.00x"] --> t18["~18.3 s / 3.00x"] --> t38["~38.4 s / 10.00x"]
    style t0  fill:#1a1a2e,color:#e0e0e0
    style t11 fill:#1a1a2e,color:#e0e0e0
    style t18 fill:#1a1a2e,color:#e0e0e0
    style t38 fill:#1a1a2e,color:#e0e0e0
```

**Client animation**: The multiplier display uses a CSS transition matching `TICK_INTERVAL_MS` (100 ms) applied directly in `Multiplier.svelte`. There is no tweened Svelte store — the transition is `transition: all 100ms linear` on the displayed value.

---

## 3.7 Auto-Cashout

- Set by the player in the `join` message (`autoCashout: number | null`).
- Processed server-side in `handleTick()` (`src/server/game-state.ts`) on every tick.
- An auto-cashout pays only when **both** are true: `currentMultiplier >= player.autoCashout` and `player.autoCashout <= state.crashPoint`. A target that the crash point has already passed (for example, crash at 2.00x with a 2.005x target) does not pay, because the player lost.
- A target **equal** to the crash point still pays.
- When it pays, the cashout is recorded using the player's **exact `autoCashout` target**, not the current tick multiplier.

```typescript
// game-state.ts — auto-cashout processing in handleTick
if (currentMultiplier >= player.autoCashout && player.autoCashout <= state.crashPoint) {
  const autoCashoutMultiplier = player.autoCashout;           // exact target
  const payout = Math.floor(player.wager * autoCashoutMultiplier * 100) / 100;
}
```

This guarantees the player receives the multiplier they requested (no overshoot penalty). The payout is floored to 2 decimal places.

---

## 3.8 Balance Management

Balance is stored in `localStorage` only — there is no server-side balance authority.

```mermaid
sequenceDiagram
    participant P as Player (Client)
    participant S as Server
    participant LS as localStorage

    Note over P: Places bet
    P->>S: join { wager: 100 }
    S->>P: playerJoined { playerId, wager: 100 }
    Note over P,LS: messageHandler.ts — applyBet(100)<br/>balance -= 100

    Note over S,P: Round plays out
    S->>P: crashed { players: [...] }
    Note over P: lastCrashResult store updated → App.svelte $effect
    Note over P: isRoundRecorded(roundId) guard (prevents double-apply)
    alt player cashed out
        Note over P,LS: applyRoundResult() → applyCashout(payout) + addHistoryEntry(...)
    else player lost
        Note over P,LS: applyRoundResult() → addHistoryEntry({ payout: 0, ... })<br/>(balance unchanged — already deducted at join)
    end

    Note over S,P: OR — player was disconnected during auto-cashout
    P->>S: join (reconnect + new bet attempt)
    S->>P: pendingPayout { roundId, wager, payout, cashoutMultiplier, crashPoint }
    Note over P: lastPendingPayout store updated → App.svelte $effect
    Note over P: isRoundRecorded(roundId) guard
    Note over P,LS: applyPendingPayout() → applyCashout(payout) + addHistoryEntry(...)
```

**Key accounting rules**:

| Rule | Detail |
|---|---|
| Bet deduction | `applyBet()` called in `messageHandler.ts` on `playerJoined` (server confirmation), **not** on bet submit |
| Payout credit | `applyRoundResult()` / `applyPendingPayout()` in `balance.ts`, called from `App.svelte` `$effect` blocks when `lastCrashResult` or `lastPendingPayout` stores update |
| Double-apply guard | `isRoundRecorded(roundId)` checks localStorage history before applying any result |
| Loss recording | No balance change — wager was deducted at join. `addHistoryEntry` records `payout=0` |
| Player ID | `getOrCreatePlayerId()` in `balance.ts` generates a stable UUID via `crypto.randomUUID()`, stored in localStorage under `crashPlayerId` |

**Type distinction**: `RoundResult` (localStorage, in `src/types.ts`) is the client-side record per bet (includes `wager`, `cashoutMultiplier`, `crashPoint`, `timestamp`). `HistoryEntry` (server-broadcast) is per-round public data (includes `roundSeed`, `drandRound`, `drandRandomness`, `chainCommitment`). They are different types with different purposes.

---

## 3.9 State Persistence

The Durable Object stores all persistent data under a **single key** `'gameData'` in DO Storage.

**Stored value shape** (`persistState()` in `crash-game.ts`):

```typescript
{
  rootSeed: string;
  gameNumber: number;
  chainCommitment: string;
  history: HistoryEntry[];                      // last HISTORY_LENGTH (20) rounds
  pendingPayouts: Array<[string, PendingPayout]>; // serialized Map entries
}
```

**When persistence happens** (each `persistState()` call is a billed write):
- On first run (`initFreshState()`), to store the root seed.
- On a successful round start (`startRound()`), because `gameNumber` and `chainCommitment` changed. This prevents a seed being replayed.
- On a void round (drand fetch failure in `startRound()`), because a chain rotation may have happened.
- On crash (`crashRound()`), because history and pending payouts changed.
- On pending payout delivery (`deliverPendingPayout()`), to prevent a payout being delivered twice.

**Not persisted**: joins, cashouts, ticks and `beginNextRound()`. None of them changes a stored field. `players` is not stored, and `beginNextRound()` adds nothing that `crashRound()` has not already saved (it saves only as a retry, if the crash save failed). Saving on these would add billed writes with no durable effect.

**`chainCommitment` in storage**: The stored `chainCommitment` is the value from `this.gameState.chainCommitment` at crash time, which equals `SHA-256(chainSeed_for_that_game)`. On restart (`onStart`), `createInitialState` is called with this value, so the commitment is correctly restored without recomputing the chain.

**`PendingPayout` interface** is defined and exported from `validation.ts` (not via `src/types.ts`), imported by `crash-game.ts`:

```typescript
interface PendingPayout {
  roundId: number;
  wager: number;
  payout: number;
  cashoutMultiplier: number;
  crashPoint: number;
}
```

---

## 3.10 Game Loop Scheduling and Recovery

The game loop runs on an in-memory `setTimeout`, not on storage alarms. Every `setAlarm()` is a billed storage write, so ticking on alarms would cost a write per step. Only the watchdog (below) uses an alarm. See §4.2 and §4.3 of the spec.

**Loop**: `scheduleStepAt()` holds at most one pending timer (`stepTimer`). Scheduling a step replaces any existing timer. `runStep()` runs one step and schedules the next. Steps never overlap: `stepInProgress` is set while a step awaits, such as the drand fetch.

**Error recovery**: `runStep()` never rejects. If a step throws, the error is logged, `Server error — retrying` is broadcast, and the step runs again after:

- 100 ms (`TICK_INTERVAL_MS`) while the phase is `RUNNING`;
- 1 s (`COUNTDOWN_TICK_MS`) otherwise.

A failed broadcast during recovery is logged and does not stop the loop.

**Pause**: The loop pauses only when the phase is `WAITING`, `gameState.players` is empty and there are no open connections. The check runs before each step and again after it, so the last countdown tick cannot start an empty round, and no connection can arrive between the check and the pause. Pausing:

- clears the timer and marks the loop inactive;
- resets `countdown` to `WAITING_DURATION_MS` (15 s);
- deletes the watchdog alarm. A failure is logged and ignored, because a leftover alarm does nothing while paused.

**Resume**: The first connection calls `onConnect()`, which resumes the loop. The client receives a `WAITING` snapshot with a full countdown, the first step runs `COUNTDOWN_TICK_MS` later, and the watchdog alarm is armed. A connection made while the loop is active changes nothing. `onStart()` and HTTP requests never start the loop.

**Watchdog**: While the loop is active, one alarm is kept 30 s ahead (`WATCHDOG_INTERVAL_MS = 30_000`). When it fires, `onAlarm()`:

1. returns without re-arming if the loop is paused;
2. if the loop is stalled, schedules an immediate step and logs a warning;
3. arms the next alarm. A failure to arm is logged and does not stop the loop.

The loop is stalled when no step is in progress and either no timer is pending or the pending timer is more than 5 s overdue (`WATCHDOG_GRACE_MS = 5_000`). The watchdog also gives the DO a regular wake-up while a disconnected player's bet is outstanding.

**After an eviction or deploy**: The in-memory timer is lost. Sockets close, `partysocket` reconnects, and `onConnect()` resumes the loop. If nobody reconnects, a leftover alarm wakes the DO, finds the loop paused and stops. The interrupted round is lost, because `players` is not stored.
