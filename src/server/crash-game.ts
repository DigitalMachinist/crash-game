/**
 * `CrashGame` Durable Object — the authoritative game server.
 *
 * Extends `partyserver.Server` to handle WebSocket connections, the timer-driven
 * game loop (paused while nobody is playing), and HTTP debug requests. Delegates all pure state transitions to
 * `game-state.ts` and uses `hash-chain.ts`, `drand.ts`, and `provably-fair.ts`
 * for provably fair seed and crash point computation.
 *
 * @see docs/project-architecture.md §1.4
 * @see docs/game-state-machine.md
 */
import { type Connection, type ConnectionContext, Server } from 'partyserver';
import {
  CHAIN_LENGTH,
  CHAIN_ROTATION_THRESHOLD,
  COUNTDOWN_TICK_MS,
  CRASHED_DISPLAY_MS,
  MAX_PENDING_PAYOUTS,
  MAX_PLAYER_ID_LENGTH,
  MAX_PLAYER_NAME_LENGTH,
  TICK_INTERVAL_MS,
  WAITING_DURATION_MS,
  WATCHDOG_GRACE_MS,
  WATCHDOG_INTERVAL_MS,
} from '../config';
import { sha256Hex } from '../crypto-hex';
import { computeEffectiveSeed, deriveCrashPoint } from '../provably-fair';
import type { DrandBeacon, GameStateSnapshot, ServerMessage } from '../types';
import { computeCurrentDrandRound, fetchDrandBeacon } from './drand';
import {
  buildStateSnapshot,
  createInitialState,
  type GameState,
  handleCashout,
  handleCountdownTick,
  handleCrash,
  handleCrashExpired,
  handleJoin,
  handleStartingComplete,
  handleTick,
  type OutboundMessage,
  type RoundIngredients,
  type RunningGameState,
} from './game-state';
import { computeChainSeedForGame, computeTerminalHash, generateRootSeed } from './hash-chain';
import { isValidClientMessage, isValidStoredGameData, type PendingPayout } from './validation';

interface Env {
  CRASH_DEBUG?: string;
}

export class CrashGame extends Server<Env> {
  private gameState!: GameState;
  private rootSeed!: string;
  private gameNumber!: number;
  /** Transient in-memory map; lost on DO eviction. Scoped to DO lifetime (~5 min idle). */
  private pendingPayouts: Map<string, PendingPayout> = new Map();
  /** Maps connectionId → playerId to support cashout from reconnected connections. [Phase 4.6] */
  private connectionToPlayer: Map<string, string> = new Map();
  /** Transient in-memory map; lost on DO eviction. Re-populated by clients sending setName on reconnect. */
  private playerNames: Map<string, string> = new Map();
  private cachedSnapshot: GameStateSnapshot | null = null;
  /**
   * Open sockets, tracked by object. `getConnections()` is keyed by connection id, which
   * reconnecting clients reuse, so a late close of the old socket drops the live one there.
   */
  private openConnections: Set<Connection> = new Set();
  /** True if the last crash was not saved, so that `beginNextRound` retries the save. */
  private crashSavePending = false;
  /** False while paused (nobody connected, no outstanding bets). Only `onConnect` resumes. */
  private loopActive = false;
  /** The single pending step timer. In-memory, so ticking costs no storage writes. */
  private stepTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the pending step timer should fire (epoch ms). Used to detect a stalled loop. */
  private stepDueAt = 0;
  /** True while `runStep` is awaiting, so that steps never overlap. */
  private stepInProgress = false;

  /** Invalidates the cached snapshot so the next read rebuilds from current state. */
  private invalidateSnapshot(): void {
    this.cachedSnapshot = null;
  }

  /** Returns cached snapshot if valid; otherwise rebuilds and caches it. */
  private getSnapshot(): GameStateSnapshot {
    if (this.cachedSnapshot === null) {
      this.cachedSnapshot = buildStateSnapshot(this.gameState, Date.now());
    }
    return this.cachedSnapshot;
  }

  /** Generates a fresh hash chain and initial game state; shared between first-run and error-recovery paths. */
  private async initFreshState(): Promise<void> {
    this.rootSeed = generateRootSeed();
    this.gameNumber = 0;
    const terminalHash = await computeTerminalHash(this.rootSeed);
    this.gameState = createInitialState(terminalHash);
    await this.persistState();
  }

  // partyserver calls this when the DO is initialized (replaces constructor).
  // Deliberately does not start the game loop: an alarm or HTTP request can also
  // wake the DO, and only a connected player should make it run (see onConnect).
  override async onStart(): Promise<void> {
    try {
      // Load persisted state, validating structure before use [High-3]
      const stored = await this.ctx.storage.get('gameData');

      if (stored && isValidStoredGameData(stored)) {
        this.rootSeed = stored.rootSeed;
        this.gameNumber = stored.gameNumber;
        this.pendingPayouts = new Map(stored.pendingPayouts ?? []);
        this.gameState = createInitialState(stored.chainCommitment, stored.gameNumber + 1);
        this.gameState = { ...this.gameState, history: stored.history ?? [] };
      } else {
        if (stored) {
          console.warn('CrashGame: stored state failed validation, reinitializing from scratch');
        }
        // First run or corrupted state — generate hash chain
        await this.initFreshState();
      }
    } catch (error) {
      console.error('CrashGame initialization failed:', error);
      // Attempt to initialize fresh state so the game can still run [Backend-3]
      try {
        await this.initFreshState();
      } catch (fallbackError) {
        // If even fresh initialization fails, log and let the DO restart naturally
        console.error('CrashGame fallback initialization also failed:', fallbackError);
      }
    }
  }

  override onConnect(conn: Connection, ctx: ConnectionContext): void {
    this.openConnections.add(conn);

    // Register connection→player mapping immediately if playerId is in the URL query string.
    // This lets reconnecting players cashout without re-sending a join. [Phase 4.6]
    const url = new URL(ctx.request.url);
    const playerId = url.searchParams.get('playerId');
    if (
      playerId &&
      playerId.length <= MAX_PLAYER_ID_LENGTH &&
      this.gameState.players.has(playerId)
    ) {
      this.connectionToPlayer.set(conn.id, playerId);
    }

    // Send current game state snapshot to the newly connected client (use cache)
    const snapshot = this.getSnapshot();
    conn.send(JSON.stringify({ type: 'state', ...snapshot } satisfies ServerMessage));

    if (!this.loopActive) {
      this.resumeLoop();
    }
  }

  override async onMessage(conn: Connection, message: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      conn.send(JSON.stringify({ type: 'error', message: 'Invalid JSON' } satisfies ServerMessage));
      return;
    }

    // Runtime validation — reject malformed messages before processing [High-1][High-4]
    if (!isValidClientMessage(parsed)) {
      console.warn('[onMessage] rejected invalid message', {
        connId: conn.id,
        type:
          typeof parsed === 'object' && parsed !== null
            ? (parsed as Record<string, unknown>).type
            : undefined,
      });
      conn.send(
        JSON.stringify({
          type: 'error',
          message: 'Invalid message format',
        } satisfies ServerMessage),
      );
      return;
    }

    const msg = parsed;

    if (msg.type === 'ping') {
      conn.send(JSON.stringify({ type: 'pong', t: msg.t } satisfies ServerMessage));
      return;
    }

    if (msg.type === 'setName') {
      const trimmed = msg.name.trim().slice(0, MAX_PLAYER_NAME_LENGTH);
      if (trimmed) {
        this.playerNames.set(msg.playerId, trimmed);
      }
      return;
    }

    if (msg.type === 'join') {
      // Deliver any stored payout before processing the join (pre-join hook)
      await this.deliverPendingPayout(conn, msg.playerId);

      // Resolve name: explicit join field > stored name registry > fallback in handleJoin
      const resolvedName = msg.name?.trim() || this.playerNames.get(msg.playerId) || undefined;
      const result = handleJoin(
        this.gameState,
        {
          playerId: msg.playerId,
          ...(resolvedName !== undefined ? { name: resolvedName } : {}),
          wager: msg.wager,
          autoCashout: msg.autoCashout ?? null,
        },
        conn.id,
      );
      this.gameState = result.state;
      // Invalidate cache if state changed (player was added successfully)
      if (result.joined) {
        this.invalidateSnapshot();
      }

      // Update connection→player mapping whenever the player is in the game,
      // including RUNNING-phase reconnects where the join itself is rejected. [Phase 4.6]
      if (this.gameState.players.has(msg.playerId)) {
        this.connectionToPlayer.set(conn.id, msg.playerId);
      }

      // Not persisted: `players` is not part of the stored data, so a join changes
      // nothing that persistState() would write.
      this.dispatchMessages(result.messages, conn);
    } else if (msg.type === 'cashout') {
      // Resolve playerId via connection mapping to support reconnected players. [Phase 4.6]
      const playerId = this.connectionToPlayer.get(conn.id);
      if (!playerId || !this.gameState.players.has(playerId)) {
        conn.send(
          JSON.stringify({
            type: 'error',
            message: 'Not in current round',
          } satisfies ServerMessage),
        );
        return;
      }

      const result = handleCashout(this.gameState, playerId, Date.now());
      this.gameState = result.state;
      // Invalidate cache if state changed (cashout was accepted)
      if (result.cashedOut) {
        this.invalidateSnapshot();
      }

      // Not persisted: payouts owed to disconnected players are saved by crashRound().
      this.dispatchMessages(result.messages, conn);
    }
  }

  /**
   * Does not remove the player. Disconnected players' entries persist in `gameState.players`
   * so that server-side auto-cashout processing continues to fire on every
   * tick, and an outstanding bet keeps the loop from pausing. If an auto-cashout fires for a disconnected player, the payout is stored
   * in `pendingPayouts` (keyed by `playerId`) and delivered on their next `join`.
   *
   * @see docs/game-state-machine.md §3.5
   */
  override onClose(conn: Connection, _code: number, _reason: string, _wasClean: boolean): void {
    // Clean up the connection→player mapping. [Phase 4.6]
    // The player entry persists in gameState.players so auto-cashout continues to fire.
    this.connectionToPlayer.delete(conn.id);
    this.openConnections.delete(conn);
  }

  /** A socket that errors may never emit a close event, so stop counting it here too. */
  override onError(conn: Connection, error: unknown): void {
    console.error(`CrashGame: error on connection ${conn.id}:`, error);
    this.openConnections.delete(conn);
  }

  /**
   * Watchdog only: the game loop itself runs on in-memory timers, because every
   * `setAlarm()` is billed as a storage write. Restarts the loop if its timer was
   * lost, and gives the DO a regular event while only disconnected players' bets
   * remain. A leftover alarm on a paused loop is ignored and not re-armed.
   *
   * @see docs/game-state-machine.md §3.10
   */
  override async onAlarm(): Promise<void> {
    if (!this.loopActive) return;

    if (this.isStalled()) {
      console.warn('CrashGame: game loop stalled, restarting');
      this.scheduleStepAt(Date.now());
    }
    await this.armWatchdog();
  }

  /** True if the loop should be ticking but no step is running or about to run. */
  private isStalled(): boolean {
    if (this.stepInProgress) return false;
    return this.stepTimer === null || Date.now() > this.stepDueAt + WATCHDOG_GRACE_MS;
  }

  /** Schedules the next watchdog alarm. Never rejects: the loop must survive an alarm failure. */
  private async armWatchdog(): Promise<void> {
    try {
      await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_INTERVAL_MS);
    } catch (error) {
      console.error('CrashGame: failed to arm watchdog alarm:', error);
    }
  }

  /** The loop may pause only between rounds, with nobody connected and no bets placed. */
  private canPause(): boolean {
    return (
      this.gameState.phase === 'WAITING' &&
      this.gameState.players.size === 0 &&
      this.openConnections.size === 0
    );
  }

  /**
   * Stops the loop until the next connection. All in-memory state is updated
   * before the await, so a connection arriving during it can safely resume.
   */
  private async pauseLoop(): Promise<void> {
    this.loopActive = false;
    this.clearStepTimer();
    this.gameState = { ...this.gameState, countdown: WAITING_DURATION_MS };
    this.invalidateSnapshot();
    try {
      await this.ctx.storage.deleteAlarm();
    } catch (error) {
      // Harmless: onAlarm() ignores a leftover alarm while paused.
      console.error('CrashGame: failed to delete watchdog alarm:', error);
    }
  }

  private resumeLoop(): void {
    this.loopActive = true;
    this.scheduleStepAt(Date.now() + COUNTDOWN_TICK_MS);
    void this.armWatchdog();
  }

  private clearStepTimer(): void {
    if (this.stepTimer !== null) {
      clearTimeout(this.stepTimer);
      this.stepTimer = null;
    }
  }

  /** Schedules the next step, replacing any pending one so only one loop can ever exist. */
  private scheduleStepAt(dueAt: number): void {
    this.clearStepTimer();
    this.stepDueAt = dueAt;
    this.stepTimer = setTimeout(
      () => {
        this.stepTimer = null;
        void this.runStep();
      },
      Math.max(0, dueAt - Date.now()),
    );
  }

  /**
   * Runs one step of the game loop, then schedules the next or pauses. Never
   * rejects: a failed step is logged, reported to clients and retried. [Backend-4]
   *
   * @see docs/game-state-machine.md §3.1
   */
  private async runStep(): Promise<void> {
    if (!this.loopActive || this.stepInProgress) return;

    // Checked before the step so the last countdown tick cannot start an empty round.
    if (this.canPause()) {
      await this.pauseLoop();
      return;
    }

    this.stepInProgress = true;
    let nextStepAt: number;
    try {
      nextStepAt = await this.advancePhase(Date.now());
    } catch (error) {
      nextStepAt = this.recoverFromStepError(error);
    } finally {
      this.stepInProgress = false;
    }

    // No await between this check and pausing, so a connection cannot slip in between.
    if (this.canPause()) {
      await this.pauseLoop();
      return;
    }
    this.scheduleStepAt(nextStepAt);
  }

  /** Logs a failed step, tells clients, and returns when to retry. Must not throw. */
  private recoverFromStepError(error: unknown): number {
    console.error('CrashGame step error:', error);
    try {
      this.broadcast(
        JSON.stringify({
          type: 'error',
          message: 'Server error \u2014 retrying',
        } satisfies ServerMessage),
      );
    } catch (broadcastError) {
      console.error('CrashGame: failed to broadcast error to clients:', broadcastError);
    }
    return Date.now() + (this.gameState.phase === 'RUNNING' ? TICK_INTERVAL_MS : COUNTDOWN_TICK_MS);
  }

  /**
   * Dispatches to the current phase's handler and returns when the next step is due:
   * - WAITING → `handleCountdownTick`; triggers `startRound` when countdown = 0.
   * - STARTING → safety reschedule only; normally unreachable, as steps never overlap.
   * - RUNNING → `handleTick`; triggers `crashRound` when multiplier ≥ crashPoint.
   * - CRASHED → `beginNextRound` after display timer.
   *
   * @see docs/game-state-machine.md §3.1
   */
  private async advancePhase(now: number): Promise<number> {
    switch (this.gameState.phase) {
      case 'WAITING': {
        const result = handleCountdownTick(this.gameState);
        this.gameState = result.state;
        // Countdown changed (or phase transitioned to STARTING); invalidate cache
        this.invalidateSnapshot();
        this.broadcastMessages(result.messages);

        if (result.shouldStartRound) {
          // Transition to STARTING — use blockConcurrencyWhile for isolation
          return this.ctx.blockConcurrencyWhile(() => this.startRound());
        }
        return now + COUNTDOWN_TICK_MS;
      }
      case 'RUNNING': {
        const result = handleTick(this.gameState as RunningGameState, now);
        this.gameState = result.state;
        // Invalidate if any auto-cashouts fired (player state changed)
        if (result.autoCashoutsOccurred) {
          this.invalidateSnapshot();
        }
        this.broadcastMessages(result.messages);

        return result.shouldCrash ? this.crashRound(now) : now + TICK_INTERVAL_MS;
      }
      case 'CRASHED':
        // Display timer expired — transition to WAITING
        return this.beginNextRound();
      case 'STARTING':
        return now + COUNTDOWN_TICK_MS;
      default: {
        // Exhaustive check — TypeScript will error here if a new Phase is added [High-13]
        const _exhaustive: never = this.gameState.phase;
        throw new Error(`Unhandled phase: ${_exhaustive}`);
      }
    }
  }

  /** Advances the game number and rotates the hash chain when near exhaustion. */
  private maybeRotateChain(): void {
    this.gameNumber += 1;
    if (this.gameNumber > CHAIN_LENGTH - CHAIN_ROTATION_THRESHOLD) {
      this.rootSeed = generateRootSeed();
      this.gameNumber = 1;
    }
  }

  /**
   * Transitions from STARTING to RUNNING. Runs inside `blockConcurrencyWhile`
   * so no WebSocket messages can interleave during the drand fetch and crash
   * point computation. On `DrandFetchError`, rewinds `gameNumber` and resets
   * to WAITING (void round). Returns when the next step is due.
   *
   * @see docs/provably-fair.md §1.4
   * @see docs/game-state-machine.md §3.2 (void rounds)
   */
  private async startRound(): Promise<number> {
    // STARTING phase: fetch drand beacon and compute crash point.
    // Runs inside blockConcurrencyWhile so no messages can interleave.
    this.maybeRotateChain();

    const chainSeed = await computeChainSeedForGame(this.rootSeed, this.gameNumber);
    const nextChainCommitment = await sha256Hex(chainSeed);

    let beacon: DrandBeacon;
    let drandRound: number;
    let drandRandomness: string;

    try {
      const round = computeCurrentDrandRound();
      beacon = await fetchDrandBeacon(round);
      drandRound = beacon.round;
      drandRandomness = beacon.randomness;
    } catch (drandErr) {
      // Void round — drand fetch failed; rewind game number and return to WAITING
      console.warn('[startRound] drand fetch failed, voiding round:', drandErr);
      this.gameNumber -= 1;
      this.gameState = { ...this.gameState, phase: 'WAITING', countdown: WAITING_DURATION_MS };
      this.invalidateSnapshot();
      await this.persistState();
      return Date.now() + COUNTDOWN_TICK_MS;
    }

    // HMAC-SHA256(key=drand randomness, data=chainSeed) — drand is the key (§1.5)
    const effectiveSeed = await computeEffectiveSeed(chainSeed, beacon.randomness);
    const crashPoint = deriveCrashPoint(effectiveSeed);
    const now = Date.now();

    const ingredients: RoundIngredients = {
      crashPoint,
      chainSeed,
      drandRound,
      drandRandomness,
      nextChainCommitment,
    };
    const result = handleStartingComplete(this.gameState, ingredients, now);
    this.gameState = result.state;
    this.invalidateSnapshot();
    this.broadcastMessages(result.messages);

    await this.persistState();
    return now + TICK_INTERVAL_MS;
  }

  /**
   * Transitions from RUNNING to CRASHED. Broadcasts a `state{phase:'CRASHED'}` message with
   * provably-fair ingredients, then stores pending payouts for any auto-cashed-out
   * players who are no longer connected. A `Map<connectionId, Connection>` is
   * built once from `this.getConnections()` so disconnection checks are O(1) per
   * player rather than O(n) — keeping the overall loop O(n) instead of O(n²).
   *
   * Returns when the next step is due.
   *
   * @see docs/game-state-machine.md §3.8 (balance management)
   * @see docs/game-state-machine.md §3.5 (disconnect semantics)
   */
  private async crashRound(now: number): Promise<number> {
    if (
      !this.gameState.chainSeed ||
      this.gameState.drandRound === null ||
      !this.gameState.drandRandomness ||
      this.gameState.crashPoint === null
    ) {
      // Throwing routes this through runStep()'s error recovery.
      throw new Error(
        'crashRound: missing provably-fair ingredients (chainSeed, drandRound, drandRandomness, or crashPoint)',
      );
    }

    const result = handleCrash(this.gameState as RunningGameState, now);
    // Cast to RunningGameState: CRASHED state preserves all provably-fair fields from RUNNING.
    const crashedState = result.state as RunningGameState;
    this.gameState = crashedState;
    this.crashSavePending = true; // Until persistState() below succeeds
    this.invalidateSnapshot();

    // Build a connection lookup map once (O(n)) to avoid O(n²) getConnections().some() per player
    const connectionMap = new Map<string, Connection>();
    for (const conn of this.getConnections()) {
      connectionMap.set(conn.id, conn);
    }

    this.storePendingPayouts(crashedState, connectionMap);

    this.broadcastMessages(result.messages);

    await this.persistState();
    this.crashSavePending = false;
    return now + CRASHED_DISPLAY_MS;
  }

  /**
   * Transitions from CRASHED to WAITING and returns when the next step is due.
   * Saves only if crashRound() failed to; otherwise nothing stored has changed.
   */
  private async beginNextRound(): Promise<number> {
    const result = handleCrashExpired(this.gameState);
    this.gameState = result.state;
    this.invalidateSnapshot();

    this.broadcastMessages(result.messages);

    if (this.crashSavePending) {
      await this.persistState();
      this.crashSavePending = false;
    }
    return Date.now() + COUNTDOWN_TICK_MS;
  }

  /**
   * If the player has a stored pending payout (from an auto-cashout while
   * disconnected), sends the `pendingPayout` message and removes the entry.
   * Called as a pre-join hook so the player receives their payout before the
   * join response is processed.
   */
  private async deliverPendingPayout(conn: Connection, playerId: string): Promise<void> {
    const pending = this.pendingPayouts.get(playerId);
    if (!pending) return;
    this.pendingPayouts.delete(playerId);
    conn.send(
      JSON.stringify({
        type: 'pendingPayout',
        ...pending,
      } satisfies ServerMessage),
    );
    try {
      await this.persistState();
    } catch (error) {
      console.error('CrashGame: failed to persist after pending payout delivery:', error);
    }
  }

  /**
   * Iterates all cashed-out players in the just-crashed state and stores a
   * pending payout for every player who is no longer connected. The
   * `connectionMap` (built once from `this.getConnections()`) enables O(1)
   * per-player lookups, keeping the overall loop O(n) rather than O(n²).
   *
   * The stored payouts are delivered on the player's next `join` message via
   * `deliverPendingPayout`. Oldest entries are evicted when the map is at
   * capacity. [High-10]
   *
   * @see docs/game-state-machine.md §3.5 (disconnect semantics)
   */
  private storePendingPayouts(
    crashedState: RunningGameState,
    connectionMap: Map<string, Connection>,
  ): void {
    for (const [, player] of crashedState.players) {
      if (player.cashedOut && player.payout !== null && player.cashoutMultiplier !== null) {
        // O(1) lookup instead of O(n) scan per player
        const isConnected = connectionMap.has(player.id);
        if (!isConnected) {
          // Evict oldest entry if the map is at capacity [High-10]
          if (this.pendingPayouts.size >= MAX_PENDING_PAYOUTS) {
            const entry = this.pendingPayouts.keys().next();
            if (!entry.done) {
              this.pendingPayouts.delete(entry.value);
              console.warn(`Evicting stale pending payout for ${entry.value}`);
            }
          }
          this.pendingPayouts.set(player.playerId, {
            roundId: crashedState.roundId,
            wager: player.wager,
            payout: player.payout,
            cashoutMultiplier: player.cashoutMultiplier,
            crashPoint: crashedState.crashPoint,
          });
        }
      }
    }
  }

  /**
   * Sends all outbound messages from game-loop state transitions.
   * All game-loop handlers only produce broadcast messages; a targeted message
   * here is a programming error, so it is logged and dropped.
   */
  private broadcastMessages(messages: OutboundMessage[]): void {
    for (const outbound of messages) {
      if (outbound.broadcast) {
        this.broadcast(JSON.stringify(outbound.message));
      } else {
        console.warn('[broadcastMessages] targeted message on game loop path — dropped');
      }
    }
  }

  /**
   * Dispatches all outbound messages from message-path handlers (join/cashout).
   * Broadcasts go to every connection; targeted messages go to `conn` (the
   * requesting connection).
   */
  private dispatchMessages(messages: OutboundMessage[], conn: Connection): void {
    for (const outbound of messages) {
      if (outbound.broadcast) {
        this.broadcast(JSON.stringify(outbound.message));
      } else {
        conn.send(JSON.stringify(outbound.message));
      }
    }
  }

  /**
   * Persists all durable game state under the single key `'gameData'`.
   * Every call is a billed write, so call it only when one of these fields has
   * changed: on first run, round start, crash, void round, and pending payout
   * delivery. `players` is not stored; an eviction mid-round loses that round.
   *
   * @see docs/game-state-machine.md §3.9
   */
  private async persistState(): Promise<void> {
    await this.ctx.storage.put('gameData', {
      rootSeed: this.rootSeed,
      gameNumber: this.gameNumber,
      chainCommitment: this.gameState.chainCommitment,
      history: this.gameState.history,
      pendingPayouts: Array.from(this.pendingPayouts.entries()),
    });
  }

  /**
   * Debug HTTP endpoint. Returns a JSON snapshot of non-sensitive game state.
   * Gated by `CRASH_DEBUG === 'true'` env var — disabled in production.
   * `crashPoint`, `chainSeed`, and `drandRandomness` are intentionally omitted
   * from the response to prevent leaking provably-fair ingredients.
   *
   * @see docs/project-architecture.md §1.7
   */
  override onRequest(req: Request): Response {
    const url = new URL(req.url);

    if (url.searchParams.get('debug') === 'true' && this.env.CRASH_DEBUG === 'true') {
      return Response.json({
        phase: this.gameState.phase,
        roundId: this.gameState.roundId,
        countdown: this.gameState.countdown,
        playerCount: this.gameState.players.size,
        gameNumber: this.gameNumber,
        // SECURITY: crashPoint, chainSeed, and drandRandomness are intentionally omitted
      });
    }

    return new Response('Not found', { status: 404 });
  }
}
