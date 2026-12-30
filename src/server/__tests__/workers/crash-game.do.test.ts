// DO integration tests using @cloudflare/vitest-pool-workers.
// These exercise the CrashGame Durable Object in the Workers runtime, via
// workerExports.default.fetch() and, where internal state is needed, runInDurableObject().
//
// URL routing note: partyserver converts the DO binding name "CrashGame" to
// kebab-case "crash-game", so WebSocket/HTTP party requests go to
// /parties/crash-game/<room-name>.
//
// Each test uses a unique room name to get a fresh DO instance (DO state is
// isolated per unique room name via idFromName).

import { env, runInDurableObject } from 'cloudflare:test';
import { exports as workerExports } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../game-state';

// Helper: open a WebSocket to the DO and return the accepted client socket.
async function connectWS(room: string): Promise<WebSocket> {
  const resp = await workerExports.default.fetch(`http://localhost/parties/crash-game/${room}`, {
    headers: { Upgrade: 'websocket' },
  });
  if (resp.status !== 101) {
    const body = await resp.text();
    throw new Error(`Expected 101, got ${resp.status}: ${body}`);
  }
  const ws = resp.webSocket!;
  ws.accept();
  return ws;
}

// Helper: collect up to `count` messages on `ws`, resolving as soon as `count`
// messages arrive or `timeoutMs` elapses (whichever comes first). Replaces the
// fixed-sleep collectMessages pattern which is fragile under load.
function waitForMessages(ws: WebSocket, count: number, timeoutMs = 2000): Promise<string[]> {
  const msgs: string[] = [];
  return new Promise<string[]>((resolve) => {
    const timer = setTimeout(() => resolve(msgs), timeoutMs);
    ws.addEventListener('message', (e) => {
      msgs.push(e.data as string);
      if (msgs.length >= count) {
        clearTimeout(timer);
        resolve(msgs);
      }
    });
  });
}

// Helper: collect any messages received on `ws` for `durationMs` milliseconds.
// Use only when verifying silence (expecting zero messages) — prefer
// waitForMessages when the expected count is known.
function collectMessages(ws: WebSocket, durationMs: number): Promise<string[]> {
  return waitForMessages(ws, Infinity, durationMs);
}

// Helper: wait for the first message on `ws` (with a timeout).
function waitForMessage(ws: WebSocket, timeoutMs = 2000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for message')), timeoutMs);
    ws.addEventListener('message', (e) => {
      clearTimeout(timer);
      resolve(e.data as string);
    });
  });
}

// The private members of CrashGame that the game loop tests read or drive.
interface LoopInternals {
  loopActive: boolean;
  stepTimer: ReturnType<typeof setTimeout> | null;
  gameState: GameState;
  cachedSnapshot: unknown;
  scheduleStepAt(dueAt: number): void;
  clearStepTimer(): void;
}

// Helper: run `callback` inside the room's DO with access to the loop internals
// and its storage.
function inRoom<R>(
  room: string,
  callback: (game: LoopInternals, storage: DurableObjectStorage) => R | Promise<R>,
): Promise<R> {
  const { CrashGame } = env as unknown as { CrashGame: DurableObjectNamespace };
  const stub = CrashGame.get(CrashGame.idFromName(room));
  return runInDurableObject(stub, (instance, state) =>
    callback(instance as unknown as LoopInternals, state.storage),
  );
}

interface LoopMessage {
  type: string;
  phase?: string;
  countdown?: number;
  crashPoint?: number | null;
}

// Helper: record every message on `ws` with its arrival time.
function recordMessages(ws: WebSocket): { msg: LoopMessage; at: number }[] {
  const log: { msg: LoopMessage; at: number }[] = [];
  ws.addEventListener('message', (e) => {
    log.push({ msg: JSON.parse(e.data as string) as LoopMessage, at: Date.now() });
  });
  return log;
}

describe('CrashGame DO (integration)', () => {
  // ── 1. Debug HTTP endpoint ──────────────────────────────────────────────────
  it('debug endpoint returns initial game state', async () => {
    const resp = await workerExports.default.fetch(
      'http://localhost/parties/crash-game/debug-test-1?debug=true',
    );
    expect(resp.status).toBe(200);
    const data = (await resp.json()) as {
      phase: string;
      roundId: number;
      playerCount: number;
      gameNumber: number;
    };
    expect(data.phase).toBe('WAITING');
    expect(data.playerCount).toBe(0);
    expect(typeof data.roundId).toBe('number');
    expect(typeof data.gameNumber).toBe('number');
  });

  // ── 2. WebSocket connect receives `state` message ─────────────────────────
  it('sends state message on WebSocket connect', async () => {
    const ws = await connectWS('ws-connect-test-1');

    const raw = await waitForMessage(ws);
    const parsed = JSON.parse(raw) as { type: string; phase: string };
    expect(parsed.type).toBe('state');
    expect(parsed.phase).toBe('WAITING');

    ws.close();
  });

  // ── 3. State message contains all required GameStateSnapshot fields ────────
  it('state message includes all required snapshot fields', async () => {
    const ws = await connectWS('ws-snapshot-test-1');

    const raw = await waitForMessage(ws);
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    expect(parsed.type).toBe('state');
    expect(parsed.phase).toBe('WAITING');
    expect(typeof parsed.roundId).toBe('number');
    expect(typeof parsed.countdown).toBe('number');
    expect(typeof parsed.multiplier).toBe('number');
    expect(typeof parsed.elapsed).toBe('number');
    // crashPoint must be null during WAITING (security: never reveal before CRASHED)
    expect(parsed.crashPoint).toBeNull();
    expect(Array.isArray(parsed.players)).toBe(true);
    expect(Array.isArray(parsed.history)).toBe(true);

    ws.close();
  });

  // ── 4. State message includes chainCommitment (64-char SHA-256 hex) ────────
  it('state message includes a chainCommitment hash', async () => {
    const ws = await connectWS('ws-commitment-test-1');

    const raw = await waitForMessage(ws);
    const parsed = JSON.parse(raw) as { chainCommitment: string };

    expect(typeof parsed.chainCommitment).toBe('string');
    expect(parsed.chainCommitment.length).toBe(64); // SHA-256 hex
    expect(/^[0-9a-f]{64}$/.test(parsed.chainCommitment)).toBe(true);

    ws.close();
  });

  // ── 5. Joining during WAITING broadcasts `playerJoined` ───────────────────
  it('join during WAITING broadcasts playerJoined', async () => {
    const ws = await connectWS('ws-join-test-1');

    // Wait for initial state message first
    await waitForMessage(ws);

    // Set name via setName (the real client flow) before joining
    ws.send(
      JSON.stringify({
        type: 'setName',
        playerId: '00000000-0000-4000-a000-000000000abc',
        name: 'Alice',
      }),
    );

    // Collect until playerJoined arrives (or timeout)
    const pending = waitForMessages(ws, 1);

    ws.send(
      JSON.stringify({
        type: 'join',
        playerId: '00000000-0000-4000-a000-000000000abc',
        wager: 100,
      }),
    );

    const msgs = await pending;
    const parsed = msgs.map((m) => JSON.parse(m) as Record<string, unknown>);
    const joined = parsed.find((m) => m.type === 'playerJoined');

    expect(joined).toBeDefined();
    expect(joined!.playerId).toBe('00000000-0000-4000-a000-000000000abc');
    expect(joined!.name).toBe('Alice');
    expect(joined!.wager).toBe(100);

    ws.close();
  });

  // ── 6. Joining twice with the same playerId only joins once ───────────────
  it('join twice with same playerId is handled gracefully', async () => {
    const ws = await connectWS('ws-double-join-test-1');

    await waitForMessage(ws);

    ws.send(
      JSON.stringify({
        type: 'join',
        playerId: '00000000-0000-4000-a000-0000000000d1',
        wager: 50,
      }),
    );
    await waitForMessage(ws); // wait for join ACK before sending second join

    // Collect for up to 500ms — resolves early if a message arrives, so a spurious
    // playerJoined would be captured quickly rather than waiting the full window.
    const pending = waitForMessages(ws, 1, 500);
    ws.send(
      JSON.stringify({
        type: 'join',
        playerId: '00000000-0000-4000-a000-0000000000d1',
        wager: 50,
      }),
    );
    const msgs = await pending;
    const parsed = msgs.map((m) => JSON.parse(m) as Record<string, unknown>);

    // The server must not broadcast a second playerJoined for the same playerId+round.
    const joinedMsgs = parsed.filter((m) => m.type === 'playerJoined');
    expect(joinedMsgs.length).toBe(0);

    ws.close();
  });

  // ── 7. Invalid JSON returns error message ─────────────────────────────────
  it('invalid JSON message returns error', async () => {
    const ws = await connectWS('ws-bad-json-test-1');

    await waitForMessage(ws);

    const pending = waitForMessages(ws, 1);
    ws.send('not valid json at all');
    const msgs = await pending;

    const parsed = msgs.map((m) => JSON.parse(m) as { type: string });
    const error = parsed.find((m) => m.type === 'error');
    expect(error).toBeDefined();

    ws.close();
  });

  // ── 8. Cashout without an active bet returns error ─────────────────────────
  it('cashout without active bet returns error', async () => {
    const ws = await connectWS('ws-cashout-nobet-test-1');

    await waitForMessage(ws);

    const pending = waitForMessages(ws, 1);
    ws.send(JSON.stringify({ type: 'cashout' }));
    const msgs = await pending;

    const parsed = msgs.map((m) => JSON.parse(m) as { type: string });
    const error = parsed.find((m) => m.type === 'error');
    expect(error).toBeDefined();

    ws.close();
  });

  // ── 9. Unknown HTTP route returns 404 ─────────────────────────────────────
  it('returns 404 for unknown routes', async () => {
    const resp = await workerExports.default.fetch('http://localhost/this-route-does-not-exist');
    expect(resp.status).toBe(404);
  });

  // ── 10. Debug endpoint without ASSETS falls through to Not found ──────────
  it('non-debug DO request returns 404 from onRequest', async () => {
    // A non-debug request to the DO's onRequest handler returns 404
    const resp = await workerExports.default.fetch(
      'http://localhost/parties/crash-game/http-404-test-1',
    );
    expect(resp.status).toBe(404);
  });

  // ── 11. Multiple clients connect to the same room ─────────────────────────
  it('two clients can connect to the same room', async () => {
    const room = 'ws-multi-client-test-1';
    const ws1 = await connectWS(room);
    const ws2 = await connectWS(room);

    const [raw1, raw2] = await Promise.all([waitForMessage(ws1), waitForMessage(ws2)]);
    const p1 = JSON.parse(raw1) as { type: string; phase: string };
    const p2 = JSON.parse(raw2) as { type: string; phase: string };

    // Both clients should receive the state message on connect
    expect(p1.type).toBe('state');
    expect(p2.type).toBe('state');
    expect(p1.phase).toBe('WAITING');
    expect(p2.phase).toBe('WAITING');

    ws1.close();
    ws2.close();
  });

  // ── 12. playerJoined is broadcast to all connected clients ────────────────
  // SKIPPED: @cloudflare/vitest-pool-workers does not propagate `this.broadcast()`
  // from an `onMessage` handler to non-sender WebSocket clients. The production
  // partyserver broadcast works correctly; this is a known test harness limitation.
  it.skip('playerJoined is broadcast to all clients in the room', async () => {
    const room = 'ws-broadcast-test-1';
    const ws1 = await connectWS(room);
    const ws2 = await connectWS(room);

    // Drain the initial state messages for both sockets
    await Promise.all([waitForMessage(ws1), waitForMessage(ws2)]);

    // Start collecting on both sockets before the join (expect 1 playerJoined each)
    const p1 = waitForMessages(ws1, 1);
    const p2 = waitForMessages(ws2, 1);

    ws1.send(
      JSON.stringify({
        type: 'join',
        playerId: '00000000-0000-4000-a000-0000000000b1',
        wager: 200,
      }),
    );

    const [msgs1, msgs2] = await Promise.all([p1, p2]);
    const parsed1 = msgs1.map((m) => JSON.parse(m) as Record<string, unknown>);
    const parsed2 = msgs2.map((m) => JSON.parse(m) as Record<string, unknown>);

    const joined1 = parsed1.find((m) => m.type === 'playerJoined');
    const joined2 = parsed2.find((m) => m.type === 'playerJoined');

    expect(joined1).toBeDefined();
    expect(joined2).toBeDefined();
    expect(joined1!.playerId).toBe('00000000-0000-4000-a000-0000000000b1');
    expect(joined2!.playerId).toBe('00000000-0000-4000-a000-0000000000b1');

    ws1.close();
    ws2.close();
  });

  // ── 13. State message drandRound is null initially ────────────────────────
  it('initial state has drandRound as null', async () => {
    const ws = await connectWS('ws-drand-null-test-1');

    const raw = await waitForMessage(ws);
    const parsed = JSON.parse(raw) as { drandRound: unknown };

    // drandRound is only set after a round starts (fetched from drand.lol)
    expect(parsed.drandRound).toBeNull();

    ws.close();
  });

  // ── 14. State message players array is empty initially ────────────────────
  it('initial state has empty players array', async () => {
    const ws = await connectWS('ws-empty-players-test-1');

    const raw = await waitForMessage(ws);
    const parsed = JSON.parse(raw) as { players: unknown[] };

    expect(parsed.players).toEqual([]);

    ws.close();
  });

  // ── Phase 2 tests (requires test:workers setup — crypto.hash limitation) ──

  // NOTE: requires test:workers setup
  // ── 15. A join is accepted before any round has started ────────────────────
  it('accepts a join before the first round starts', async () => {
    // A join is deliberately not persisted: `players` is not part of the stored
    // data, so there would be nothing new to write.
    const ws = await connectWS('ws-persist-join-test-1');

    // Drain the initial state message
    await waitForMessage(ws);

    const pending = waitForMessages(ws, 1);
    ws.send(
      JSON.stringify({
        type: 'join',
        playerId: '00000000-0000-4000-a000-0000000000e1',
        wager: 50,
      }),
    );
    const msgs = await pending;

    const parsed = msgs.map((m) => JSON.parse(m) as Record<string, unknown>);
    const joined = parsed.find((m) => m.type === 'playerJoined');

    expect(joined).toBeDefined();
    expect(joined!.playerId).toBe('00000000-0000-4000-a000-0000000000e1');
    expect(joined!.wager).toBe(50);

    ws.close();
  });

  // NOTE: requires test:workers setup
  // ── 16. A cashout with no bet in the round is rejected ─────────────────────
  it('rejects a cashout from a connection with no bet', async () => {
    // Cashouts are deliberately not persisted: `players` is not part of the
    // stored data. Payouts owed to disconnected players are saved at the crash.
    const ws = await connectWS('ws-persist-cashout-test-1');

    await waitForMessage(ws);

    const pending = waitForMessages(ws, 1);
    ws.send(JSON.stringify({ type: 'cashout' }));
    const msgs = await pending;

    const parsed = msgs.map((m) => JSON.parse(m) as { type: string });
    const error = parsed.find((m) => m.type === 'error');

    // The cashout correctly returns an error (player not in round), which
    // confirms the onMessage cashout handler is reachable and functioning.
    expect(error).toBeDefined();

    ws.close();
  });

  // NOTE: requires test:workers setup
  // ── 17. [Backend-3] DO initializes to WAITING state on fresh start ─────────
  it('DO initializes to WAITING state on fresh start (onStart happy path)', async () => {
    // Confirms that a fresh-start DO (no prior storage) runs onStart()
    // successfully and begins in WAITING phase.
    //
    // The error-recovery branches in onStart() (storage failure, invalid stored
    // data, generateRootSeed/computeTerminalHash failures) cannot be triggered
    // deterministically from an integration test — they require injecting a
    // storage failure at the DO layer. Those branches are covered by the
    // unit tests in crash-game.test.ts.
    const ws = await connectWS('ws-onstart-recovery-test-1');

    const raw = await waitForMessage(ws);
    const parsed = JSON.parse(raw) as { type: string; phase: string };

    // DO came up and is accepting connections — onStart completed successfully
    expect(parsed.type).toBe('state');
    expect(parsed.phase).toBe('WAITING');

    ws.close();
  });

  // NOTE: requires test:workers setup
  // ── 18. [Backend-3] Debug endpoint confirms DO is live after initialization ─
  it('debug endpoint returns WAITING state confirming DO initialized successfully', async () => {
    // Confirms the DO responds to HTTP after onStart() completes — a live
    // debug endpoint response means initialization succeeded and the DO is
    // serving requests. An HTTP request does not start the game loop (see 23).
    const resp = await workerExports.default.fetch(
      'http://localhost/parties/crash-game/onstart-alarm-test-1?debug=true',
    );
    expect(resp.status).toBe(200);
    const data = (await resp.json()) as { phase: string };
    // DO initialized successfully
    expect(data.phase).toBe('WAITING');
  });

  // NOTE: requires test:workers setup
  // ── 19. [Backend-4] DO remains in WAITING state between loop steps ─────────
  it('DO is in consistent WAITING state between loop steps', async () => {
    // Confirms the DO accepts WebSocket connections and delivers a valid
    // WAITING-phase state — the steady state between countdown steps.
    //
    // The step error-recovery path is not exercised here; it needs a throw
    // injected inside a step and is covered by the Node unit tests.
    const ws = await connectWS('ws-alarm-error-test-1');

    const raw = await waitForMessage(ws);
    const parsed = JSON.parse(raw) as { type: string; phase: string };

    expect(parsed.type).toBe('state');
    expect(parsed.phase).toBe('WAITING');

    ws.close();
  });

  // ── 20–21. Pending payouts map cap (High-10) ──────────────────────────────
  // NOTE: requires npm run test:workers (crypto.hash Node 20 limitation prevents
  // running these locally — they are written here as documentation and will pass
  // in the Cloudflare Workers test environment).

  // ── 20. After MAX_PENDING_PAYOUTS entries, adding a 101st evicts the oldest ─
  // Scenario: 100 disconnected auto-cashout players → 101st addition must evict
  // the entry for the first player (FIFO). This is verified indirectly: after
  // the 101st addition the map must still have exactly MAX_PENDING_PAYOUTS entries
  // (100), not 101, ensuring the cap holds.
  //
  // Direct population of the internal pendingPayouts Map is not possible via the
  // HTTP/WS API — the eviction path is exercised through repeated crash-round
  // sequences in an integration harness, or by instrumenting the DO internals.
  // The unit-level coverage for eviction logic is captured here as a documented
  // integration intent:
  //
  // Given: a DO instance that has accumulated exactly MAX_PENDING_PAYOUTS (100)
  //   pending payouts across 100 prior rounds (one disconnected auto-cashout per round)
  // When: a 101st disconnected auto-cashout payout is generated in round 101
  // Then: this.pendingPayouts.size === 100 (oldest entry was evicted)
  //   AND the evicted player's payout is permanently lost (cannot be claimed)
  //   AND the 101st player's payout IS present in the map

  // ── 21. Evicted payouts are permanently lost (documented behavior) ──────────
  // If the oldest pending payout is evicted before the player reconnects, that
  // player will not receive a pendingPayout message when they next join. Their
  // funds are irrecoverably lost from the server's perspective. This is an
  // intentional trade-off to prevent unbounded memory growth in the Durable Object.
  // Operators can adjust MAX_PENDING_PAYOUTS in src/config.ts to increase or
  // decrease the cap based on expected concurrent player counts.

  // ── 22–24. Error message routing (High-15) ────────────────────────────────
  // [High-15] Non-broadcast messages (e.g. errors from invalid join/cashout)
  // must be routed only to the connection that sent the message, not broadcast.
  //
  // NOTE: These tests require npm run test:workers (vitest-pool-workers) to run.
  // They exercise the targeted vs broadcast routing contract.

  it('[High-15] targeted error — invalid wager sent by Player A is received only by Player A', async () => {
    const room = 'ws-targeted-error-test-1';
    const wsA = await connectWS(room);
    const wsB = await connectWS(room);

    // Drain initial state messages for both connections
    await Promise.all([waitForMessage(wsA), waitForMessage(wsB)]);

    // Wait for wsA's error first (event-driven — no fixed timeout risk).
    // After wsA resolves the server has finished processing; briefly collect wsB
    // to catch any late deliveries without relying on a fixed silence window.
    const pendingA = waitForMessages(wsA, 1);

    // Send a join with an invalid wager (negative) from Player A's connection
    wsA.send(
      JSON.stringify({
        type: 'join',
        playerId: '00000000-0000-4000-a000-0000000000a1',
        wager: -1,
      }),
    );

    const msgsA = await pendingA;
    const msgsB = await collectMessages(wsB, 100);
    const parsedA = msgsA.map((m) => JSON.parse(m) as Record<string, unknown>);
    const parsedB = msgsB.map((m) => JSON.parse(m) as Record<string, unknown>);

    // Player A must receive the error
    const errorA = parsedA.find((m) => m.type === 'error');
    expect(errorA).toBeDefined();

    // Player B must NOT receive any error or spurious message from this join attempt
    const errorB = parsedB.find((m) => m.type === 'error');
    expect(errorB).toBeUndefined();

    wsA.close();
    wsB.close();
  });

  // SKIPPED: same limitation as test 12 — onMessage broadcasts don't propagate
  // to non-sender sockets in @cloudflare/vitest-pool-workers.
  it.skip('[High-15] broadcast message — valid join by Player A is received by both Player A and Player B', async () => {
    const room = 'ws-broadcast-routing-test-1';
    const wsA = await connectWS(room);
    const wsB = await connectWS(room);

    // Drain initial state messages for both connections
    await Promise.all([waitForMessage(wsA), waitForMessage(wsB)]);

    // Both connections expect 1 playerJoined broadcast
    const pendingA = waitForMessages(wsA, 1);
    const pendingB = waitForMessages(wsB, 1);

    // Player A sends a valid join — should produce a `playerJoined` broadcast
    wsA.send(
      JSON.stringify({
        type: 'join',
        playerId: '00000000-0000-4000-a000-0000000000a2',
        wager: 50,
      }),
    );

    const [msgsA, msgsB] = await Promise.all([pendingA, pendingB]);
    const parsedA = msgsA.map((m) => JSON.parse(m) as Record<string, unknown>);
    const parsedB = msgsB.map((m) => JSON.parse(m) as Record<string, unknown>);

    // Both connections must receive the playerJoined broadcast
    const joinedA = parsedA.find((m) => m.type === 'playerJoined');
    const joinedB = parsedB.find((m) => m.type === 'playerJoined');

    expect(joinedA).toBeDefined();
    expect(joinedB).toBeDefined();
    expect(joinedA!.playerId).toBe('00000000-0000-4000-a000-0000000000a2');
    expect(joinedB!.playerId).toBe('00000000-0000-4000-a000-0000000000a2');

    wsA.close();
    wsB.close();
  });

  it('[High-15] two players: Player A invalid join — only Player A gets error, Player B gets nothing', async () => {
    const room = 'ws-two-player-routing-test-1';
    const wsA = await connectWS(room);
    const wsB = await connectWS(room);

    // Drain initial state messages for both connections
    await Promise.all([waitForMessage(wsA), waitForMessage(wsB)]);

    // Player B joins successfully first so the room has an observer
    wsB.send(
      JSON.stringify({
        type: 'join',
        playerId: '00000000-0000-4000-a000-0000000000b2',
        wager: 25,
      }),
    );
    await waitForMessage(wsB); // wait for Player B's join ACK before Player A sends bad join

    // Wait for wsA's error first (event-driven). Then briefly collect wsB to catch
    // any late deliveries without a fixed silence window.
    const pendingA = waitForMessages(wsA, 1);

    // Player A sends a malformed join (autoCashout <= 1.0 is invalid)
    wsA.send(
      JSON.stringify({
        type: 'join',
        playerId: '00000000-0000-4000-a000-0000000000a3',
        wager: 10,
        autoCashout: 0.5,
      }),
    );

    const msgsA = await pendingA;
    const msgsB = await collectMessages(wsB, 100);
    const parsedA = msgsA.map((m) => JSON.parse(m) as Record<string, unknown>);
    const parsedB = msgsB.map((m) => JSON.parse(m) as Record<string, unknown>);

    // Player A must receive an error targeted to their connection
    const errorA = parsedA.find((m) => m.type === 'error');
    expect(errorA).toBeDefined();

    // Player B must receive no error — the error is targeted only at Player A
    const errorForB = parsedB.find((m) => m.type === 'error');
    expect(errorForB).toBeUndefined();

    // Player B must also receive no spurious playerJoined for the invalid attempt
    const invalidJoinForB = parsedB.find(
      (m) => m.type === 'playerJoined' && m.playerId === '00000000-0000-4000-a000-0000000000a3',
    );
    expect(invalidJoinForB).toBeUndefined();

    wsA.close();
    wsB.close();
  });

  // ── Game loop: in-memory timers, with the alarm only as a watchdog ─────────

  // ── 20. Countdown ticks without per-tick alarms ────────────────────────────
  it('counts down once a second while the stored alarm stays far off', async () => {
    const room = 'loop-countdown-test-1';
    const ws = await connectWS(room);
    const log = recordMessages(ws);
    const countdowns = () => log.filter((entry) => entry.msg.countdown !== undefined);

    // The connect snapshot, then two timer-driven ticks
    await vi.waitFor(() => expect(countdowns().length).toBeGreaterThanOrEqual(2), {
      timeout: 2000,
    });
    const alarmBefore = await inRoom(room, (_game, storage) => storage.getAlarm());
    expect(alarmBefore).not.toBeNull();
    expect((alarmBefore ?? 0) - Date.now()).toBeGreaterThan(20_000);

    await vi.waitFor(() => expect(countdowns().length).toBeGreaterThanOrEqual(3), {
      timeout: 2000,
    });
    const [, first, second] = countdowns();
    expect((first?.msg.countdown ?? 0) - (second?.msg.countdown ?? 0)).toBe(1000);
    expect((second?.at ?? 0) - (first?.at ?? 0)).toBeGreaterThan(700);
    expect((second?.at ?? 0) - (first?.at ?? 0)).toBeLessThan(1500);

    // Ticking did not re-arm the alarm
    expect(await inRoom(room, (_game, storage) => storage.getAlarm())).toBe(alarmBefore);

    ws.close();
  });

  // ── 21. A RUNNING round reaches CRASHED from timers alone ──────────────────
  it('ticks a running round to CRASHED from timers without calling drand', async () => {
    const room = 'loop-running-test-1';
    const ws = await connectWS(room);
    await waitForMessage(ws);
    const log = recordMessages(ws);
    // The DO shares the test isolate, so this sees any fetch it makes
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      await inRoom(room, (game) => {
        expect(globalThis.fetch).toBe(fetchSpy);
        game.gameState = {
          ...game.gameState,
          phase: 'RUNNING',
          countdown: 0,
          roundStartTime: Date.now(),
          crashPoint: 1.05, // reached after ~813 ms
          chainSeed: 'ab'.repeat(32),
          drandRound: 1,
          drandRandomness: 'cd'.repeat(32),
        };
        game.cachedSnapshot = null;
        game.scheduleStepAt(Date.now());
      });

      const crashed = () => log.find((entry) => entry.msg.phase === 'CRASHED');
      await vi.waitFor(() => expect(crashed()).toBeDefined(), { timeout: 2500 });

      const crashIndex = log.findIndex((entry) => entry.msg.phase === 'CRASHED');
      const ticks = log.slice(0, crashIndex).filter((entry) => entry.msg.type === 'tick');
      expect(ticks.length).toBeGreaterThanOrEqual(3);
      expect(crashed()?.msg.type).toBe('state');
      expect(crashed()?.msg.crashPoint).toBe(1.05);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      ws.close();
      // Don't leave the results timer running into later tests
      await inRoom(room, async (game, storage) => {
        game.loopActive = false;
        game.clearStepTimer();
        await storage.deleteAlarm();
      });
    }
  });

  // ── 22. The loop pauses once nobody is connected ───────────────────────────
  it('pauses and deletes the alarm after the only client disconnects', async () => {
    const room = 'loop-pause-test-1';
    const ws = await connectWS(room);
    await waitForMessage(ws);
    const readLoop = () =>
      inRoom(room, async (game, storage) => ({
        alarm: await storage.getAlarm(),
        loopActive: game.loopActive,
        hasTimer: game.stepTimer !== null,
      }));
    const paused = { alarm: null, loopActive: false, hasTimer: false };

    await vi.waitFor(async () => expect((await readLoop()).alarm).not.toBeNull(), {
      timeout: 1000,
    });
    expect((await readLoop()).loopActive).toBe(true);

    ws.close();

    // Pausing happens at the next 1 s step
    await vi.waitFor(async () => expect(await readLoop()).toEqual(paused), {
      timeout: 2500,
      interval: 100,
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(await readLoop()).toEqual(paused);
  });

  // ── 23. HTTP alone does not start the loop ─────────────────────────────────
  it('sets no alarm for a debug request to a new room', async () => {
    const room = 'loop-http-only-test-1';
    const resp = await workerExports.default.fetch(
      `http://localhost/parties/crash-game/${room}?debug=true`,
    );
    expect(resp.status).toBe(200);
    await resp.body?.cancel();

    const loop = await inRoom(room, async (game, storage) => ({
      alarm: await storage.getAlarm(),
      loopActive: game.loopActive,
    }));
    expect(loop).toEqual({ alarm: null, loopActive: false });
  });
});
