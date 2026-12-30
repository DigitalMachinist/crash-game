/**
 * Game loop tests for CrashGame: pausing, resuming, the in-memory timer loop,
 * the watchdog alarm and storage write counts.
 *
 * Everything runs on fake timers. The fake Durable Object alarm is itself a fake
 * timer that calls `onAlarm()`, and crypto and network modules are mocked
 * because real WebCrypto work does not finish under fake timers.
 *
 * @see docs/specs/2026-12-30-reduce-durable-object-writes.md
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COUNTDOWN_TICK_MS,
  CRASHED_DISPLAY_MS,
  TICK_INTERVAL_MS,
  WAITING_DURATION_MS,
} from '../../config';
import type { ServerMessage } from '../../types';
import { CrashGame } from '../crash-game';
import { fetchDrandBeacon } from '../drand';

const WATCHDOG_INTERVAL_MS = 30_000;

// ─── Module mocks ────────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({ crashPoint: 1.05 }));

vi.mock('../drand', () => ({
  computeCurrentDrandRound: vi.fn(() => 12345),
  fetchDrandBeacon: vi.fn(),
}));

vi.mock('../hash-chain', () => ({
  generateRootSeed: vi.fn(() => 'a'.repeat(64)),
  computeTerminalHash: vi.fn(async () => 'b'.repeat(64)),
  computeChainSeedForGame: vi.fn(async () => 'd'.repeat(64)),
}));

vi.mock('../../provably-fair', () => ({
  computeEffectiveSeed: vi.fn(async () => 'e'.repeat(64)),
  deriveCrashPoint: vi.fn(() => mocks.crashPoint),
}));

vi.mock('../../crypto-hex', () => ({
  sha256Hex: vi.fn(async () => 'c'.repeat(64)),
}));

vi.mock('partyserver', () => {
  class Server {
    ctx: unknown;
    env: unknown;
    /** Open connections. Tests add before onConnect and remove before onClose. */
    connections: Array<{ id: string; send: (msg: string) => void }> = [];
    broadcasts: Array<{ time: number; message: unknown }> = [];
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
    broadcast(msg: string): void {
      this.broadcasts.push({ time: Date.now(), message: JSON.parse(msg) });
      for (const conn of this.connections) conn.send(msg);
    }
    getConnections() {
      return [...this.connections];
    }
  }
  return { Server };
});

// ─── Harness ─────────────────────────────────────────────────────────────────

const T0 = new Date('2026-01-01T00:00:00Z').getTime();
const PLAYER_ID = '11111111-1111-4111-8111-111111111111';
const BEACON = { round: 12345, randomness: 'f'.repeat(64), signature: 'sig' };

interface MockConn {
  id: string;
  send: ReturnType<typeof vi.fn<(msg: string) => void>>;
}

interface Broadcast {
  time: number;
  message: ServerMessage;
}

interface MockServer {
  connections: MockConn[];
  broadcasts: Broadcast[];
}

/** Private loop fields, only used to break the loop in the watchdog tests. */
interface LoopInternals {
  stepTimer: ReturnType<typeof setTimeout> | null | undefined;
}

interface StoredData {
  gameNumber: number;
  history: unknown[];
  pendingPayouts: Array<[string, unknown]>;
}

/**
 * Storage with a fake alarm. Alarm changes take effect when called (as ordered
 * Durable Object storage operations do), even if a test delays the promise.
 */
function makeStorage(fireAlarm: () => void) {
  const data = new Map<string, unknown>();
  let alarmTime: number | null = null;
  let alarmTimer: ReturnType<typeof setTimeout> | undefined;

  const cancel = () => {
    clearTimeout(alarmTimer);
    alarmTime = null;
  };

  return {
    data,
    get: vi.fn(async (key: string) => structuredClone(data.get(key))),
    put: vi.fn(async (key: string, value: unknown) => {
      data.set(key, structuredClone(value));
    }),
    getAlarm: vi.fn(async () => alarmTime),
    setAlarm: vi.fn(async (time: number) => {
      cancel();
      alarmTime = time;
      alarmTimer = setTimeout(
        () => {
          alarmTime = null;
          fireAlarm();
        },
        Math.max(0, time - Date.now()),
      );
    }),
    deleteAlarm: vi.fn(async () => {
      cancel();
    }),
  };
}

function setup(env: Record<string, unknown> = {}) {
  const storage = makeStorage(() => void game.onAlarm());
  const ctx = {
    storage,
    blockConcurrencyWhile: vi.fn((fn: () => Promise<void>) => fn()),
  };
  // @ts-expect-error — ctx/env are minimal mocks, not full CF types
  const game: CrashGame = new CrashGame(ctx, env);
  const server = game as unknown as MockServer;
  const internals = game as unknown as LoopInternals;
  let nextConnId = 0;

  const sent = (conn: MockConn): ServerMessage[] =>
    conn.send.mock.calls.map(([raw]) => JSON.parse(raw) as ServerMessage);

  async function connect(id = `conn-${++nextConnId}`): Promise<MockConn> {
    const conn: MockConn = { id, send: vi.fn<(msg: string) => void>() };
    server.connections.push(conn);
    const context = { request: { url: 'http://localhost/parties/crash-game/crash-main' } };
    // @ts-expect-error — minimal connection and context mocks
    await game.onConnect(conn, context);
    return conn;
  }

  async function close(conn: MockConn): Promise<void> {
    server.connections = server.connections.filter((c) => c !== conn);
    // @ts-expect-error — minimal connection mock
    await game.onClose(conn, 1000, '', true);
  }

  async function send(conn: MockConn, message: object): Promise<void> {
    // @ts-expect-error — minimal connection mock
    await game.onMessage(conn, JSON.stringify(message));
  }

  const join = (conn: MockConn, autoCashout: number | null = null) =>
    send(conn, { type: 'join', playerId: PLAYER_ID, wager: 10, autoCashout });

  const states = () =>
    server.broadcasts.flatMap((b) =>
      b.message.type === 'state' ? [{ time: b.time, ...b.message }] : [],
    );

  return {
    game,
    server,
    internals,
    storage,
    connect,
    close,
    send,
    join,
    sent,
    states,
    stored: () => storage.data.get('gameData') as StoredData,
  };
}

type Harness = ReturnType<typeof setup>;

/** A game that has been through onStart(), with the initial save forgotten. */
async function startGame(env: Record<string, unknown> = {}): Promise<Harness> {
  const h = setup(env);
  await h.game.onStart();
  h.storage.put.mockClear();
  return h;
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const elapsed = () => Date.now() - T0;

/** Advances 10 minutes and asserts the game does and schedules nothing at all. */
async function expectDormant(h: Harness): Promise<void> {
  const broadcasts = h.server.broadcasts.length;
  const puts = h.storage.put.mock.calls.length;
  const alarms = h.storage.setAlarm.mock.calls.length;

  await advance(600_000);

  expect(h.server.broadcasts.length).toBe(broadcasts);
  expect(h.storage.put.mock.calls.length).toBe(puts);
  expect(h.storage.setAlarm.mock.calls.length).toBe(alarms);
  expect(await h.storage.getAlarm()).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  mocks.crashPoint = 1.05; // crashes on the tick 900 ms into the round
  vi.mocked(fetchDrandBeacon).mockReset().mockResolvedValue(BEACON);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ─── Pause (AC 1) ────────────────────────────────────────────────────────────

describe('CrashGame loop — pausing when empty', () => {
  it('finishes a round everyone left, then pauses after the results', async () => {
    const h = await startGame();
    const conn = await h.connect();
    await advance(WAITING_DURATION_MS + 500);
    await h.close(conn);

    await advance(400 + CRASHED_DISPLAY_MS);

    expect(h.states().map((s) => s.phase)).toContain('CRASHED');
    expect(h.states().at(-1)?.phase).toBe('WAITING');
    expect(h.stored().history).toHaveLength(1);
    await expectDormant(h);
  });

  it('pauses when everyone leaves mid-countdown', async () => {
    const h = await startGame();
    const conn = await h.connect();
    await advance(5_000);
    await h.close(conn);
    const broadcasts = h.server.broadcasts.length;

    await advance(COUNTDOWN_TICK_MS);

    expect(h.server.broadcasts.length).toBe(broadcasts);
    expect(h.storage.deleteAlarm).toHaveBeenCalled();
    await expectDormant(h);
    expect(h.storage.put).not.toHaveBeenCalled();
  });

  it('does not start an empty round when everyone leaves on the final second', async () => {
    const h = await startGame();
    const conn = await h.connect();
    await advance(WAITING_DURATION_MS - COUNTDOWN_TICK_MS);
    expect(h.states().at(-1)?.countdown).toBe(COUNTDOWN_TICK_MS);
    await h.close(conn);

    await advance(COUNTDOWN_TICK_MS);

    expect(fetchDrandBeacon).not.toHaveBeenCalled();
    expect(h.states().map((s) => s.phase)).not.toContain('STARTING');
    await expectDormant(h);
    expect(h.storage.put).not.toHaveBeenCalled();
  });

  it('keeps running for a reconnected client when its old socket closes late', async () => {
    // partysocket reuses its connection id. partyserver tracks connections by id, so
    // the old socket's close also drops the live replacement from getConnections().
    const h = await startGame();
    const oldConn = await h.connect('same-id');
    const newConn = await h.connect('same-id');
    h.server.connections = [];
    // @ts-expect-error — minimal connection mock
    await h.game.onClose(oldConn, 1006, '', false);

    await advance(2 * COUNTDOWN_TICK_MS);
    await h.join(newConn);
    await advance(WAITING_DURATION_MS);

    expect(h.stored().history).toHaveLength(1);
  });

  it('pauses when the last connection ends with an error', async () => {
    const h = await startGame();
    const conn = await h.connect();
    h.server.connections = [];
    // @ts-expect-error — minimal connection mock
    h.game.onError(conn, new Error('connection lost'));

    await advance(COUNTDOWN_TICK_MS);

    await expectDormant(h);
  });

  it('pauses after a void round that everyone left during the drand fetch', async () => {
    const beacon = deferred<typeof BEACON>();
    vi.mocked(fetchDrandBeacon).mockReturnValueOnce(beacon.promise);
    const h = await startGame();
    const conn = await h.connect();
    await advance(WAITING_DURATION_MS);
    await h.close(conn);

    beacon.reject(new Error('drand unavailable'));
    await advance(0);

    await expectDormant(h);
  });
});

// ─── Resume (AC 2, 3) ────────────────────────────────────────────────────────

describe('CrashGame loop — resuming', () => {
  it('gives the first connection a full countdown, however long the game sat idle', async () => {
    const h = await startGame();
    await advance(307_000);

    const conn = await h.connect();

    expect(h.sent(conn)[0]).toMatchObject({
      type: 'state',
      phase: 'WAITING',
      countdown: WAITING_DURATION_MS,
    });
    const resumedAt = Date.now();
    await advance(COUNTDOWN_TICK_MS - 1);
    expect(h.server.broadcasts.filter((b) => b.time >= resumedAt)).toEqual([]);
    await advance(1);
    expect(h.states().at(-1)).toMatchObject({
      time: resumedAt + COUNTDOWN_TICK_MS,
      countdown: WAITING_DURATION_MS - COUNTDOWN_TICK_MS,
    });
  });

  it('restarts with a full countdown after a pause and runs the round normally', async () => {
    const h = await startGame();
    const first = await h.connect();
    await advance(5_000);
    await h.close(first);
    await advance(60_000);

    const second = await h.connect();
    const resumedAt = Date.now();

    expect(h.sent(second)[0]).toMatchObject({ phase: 'WAITING', countdown: WAITING_DURATION_MS });
    await advance(WAITING_DURATION_MS);
    expect(h.states().at(-1)).toMatchObject({
      phase: 'RUNNING',
      time: resumedAt + WAITING_DURATION_MS,
    });
  });

  it('a second connection neither resets the countdown nor doubles the loop', async () => {
    mocks.crashPoint = 1_000;
    const h = await startGame();
    await h.connect();
    await advance(5_000);
    const before = h.server.broadcasts.length;

    const second = await h.connect();

    expect(h.sent(second)[0]).toMatchObject({ countdown: 10_000 });
    await advance(5_000);
    expect(
      h
        .states()
        .slice(before)
        .map((s) => s.countdown),
    ).toEqual([9_000, 8_000, 7_000, 6_000, 5_000]);

    await advance(5_000);
    await h.connect();
    const beforeTicks = h.server.broadcasts.length;
    await advance(1_000);
    expect(h.server.broadcasts.length - beforeTicks).toBe(1_000 / TICK_INTERVAL_MS);
  });

  it('keeps a running loop and an armed alarm when a connection arrives mid-pause', async () => {
    const h = await startGame();
    const first = await h.connect();
    await advance(5_000);
    const deletion = deferred<void>();
    const deleteNow = h.storage.deleteAlarm.getMockImplementation();
    h.storage.deleteAlarm.mockImplementationOnce(() => {
      void deleteNow?.();
      return deletion.promise;
    });
    await h.close(first);
    await advance(COUNTDOWN_TICK_MS);
    expect(h.storage.deleteAlarm).toHaveBeenCalled();

    const second = await h.connect();
    deletion.resolve();
    await advance(0);

    expect(h.sent(second)[0]).toMatchObject({ phase: 'WAITING', countdown: WAITING_DURATION_MS });
    expect(await h.storage.getAlarm()).not.toBeNull();
    const before = h.server.broadcasts.length;
    await advance(3 * COUNTDOWN_TICK_MS);
    expect(
      h
        .states()
        .slice(before)
        .map((s) => s.countdown),
    ).toEqual([14_000, 13_000, 12_000]);
    expect(await h.storage.getAlarm()).not.toBeNull();
  });
});

// ─── Orphaned bet (AC 4) ─────────────────────────────────────────────────────

describe('CrashGame loop — disconnected player with a bet', () => {
  it('finishes the round, saves the payout, pauses, and pays out on the next join', async () => {
    const h = await startGame();
    const first = await h.connect();
    await h.join(first, 1.02);
    await h.close(first);

    await advance(WAITING_DURATION_MS + 900 + CRASHED_DISPLAY_MS);

    expect(h.stored().history).toHaveLength(1);
    expect(h.stored().pendingPayouts).toEqual([
      [
        PLAYER_ID,
        expect.objectContaining({
          payout: Math.floor(10 * 1.02 * 100) / 100,
          cashoutMultiplier: 1.02,
        }),
      ],
    ]);
    await expectDormant(h);

    const second = await h.connect();
    h.storage.put.mockClear();
    await h.join(second, 1.02);

    expect(h.sent(second)).toContainEqual(
      expect.objectContaining({ type: 'pendingPayout', payout: Math.floor(10 * 1.02 * 100) / 100 }),
    );
    expect(h.stored().pendingPayouts).toEqual([]);
    expect(h.storage.put).toHaveBeenCalledTimes(1);
  });
});

// ─── Wake-ups (AC 5) ─────────────────────────────────────────────────────────

describe('CrashGame loop — wake-ups that must not start it', () => {
  it('onStart() leaves the loop paused', async () => {
    const h = await startGame();

    expect(h.storage.setAlarm).not.toHaveBeenCalled();
    await expectDormant(h);
    expect(h.server.broadcasts).toEqual([]);
  });

  it('an HTTP debug request leaves the loop paused', async () => {
    const h = await startGame({ CRASH_DEBUG: 'true' });

    const response = h.game.onRequest(new Request('http://localhost/room?debug=true'));

    expect(response.status).toBe(200);
    await expectDormant(h);
    expect(h.storage.setAlarm).not.toHaveBeenCalled();
    expect(h.server.broadcasts).toEqual([]);
  });

  it('a leftover alarm finds the loop paused and sets no other', async () => {
    const h = setup();
    await h.storage.setAlarm(T0 + 5_000);
    h.storage.setAlarm.mockClear();
    await h.game.onStart();
    h.storage.put.mockClear();

    await advance(5_000);

    expect(h.storage.setAlarm).not.toHaveBeenCalled();
    await expectDormant(h);
    expect(h.server.broadcasts).toEqual([]);
    expect(h.storage.put).not.toHaveBeenCalled();
  });
});

// ─── Sequence (AC 6, 7) ──────────────────────────────────────────────────────

describe('CrashGame loop — full round from timers alone', () => {
  it('sends the expected messages at the expected times without onAlarm()', async () => {
    const h = await startGame();
    h.storage.setAlarm.mockImplementation(async () => {});
    const onAlarm = vi.spyOn(h.game, 'onAlarm');
    const conn = await h.connect();
    await h.join(conn, 1.02);

    await advance(WAITING_DURATION_MS + 900 + CRASHED_DISPLAY_MS + COUNTDOWN_TICK_MS);

    const actual = h.server.broadcasts.map(({ time, message }) => {
      const at = time - T0;
      if (message.type !== 'state') return [at, message.type];
      return [at, message.phase, message.countdown];
    });
    const countdown = Array.from({ length: 14 }, (_, i) => [
      (i + 1) * 1_000,
      'WAITING',
      WAITING_DURATION_MS - (i + 1) * 1_000,
    ]);
    const ticks = Array.from({ length: 9 }, (_, i) => [15_000 + (i + 1) * 100, 'tick']);

    expect(actual).toEqual([
      [0, 'playerJoined'],
      ...countdown,
      [15_000, 'STARTING', 0],
      [15_000, 'RUNNING', 0],
      ...ticks.slice(0, 3),
      [15_400, 'playerCashedOut'],
      ...ticks.slice(3),
      [15_900, 'CRASHED', 0],
      [25_900, 'WAITING', WAITING_DURATION_MS],
      [26_900, 'WAITING', WAITING_DURATION_MS - COUNTDOWN_TICK_MS],
    ]);
    expect(h.states().every((s) => (s.phase === 'CRASHED') === (s.crashPoint !== null))).toBe(true);
    expect(onAlarm).not.toHaveBeenCalled();
  });
});

// ─── Errors (AC 8) ───────────────────────────────────────────────────────────

describe('CrashGame loop — errors', () => {
  const failBroadcast = (h: Harness, times: number) => {
    const spy = vi.spyOn(h.game, 'broadcast');
    for (let i = 0; i < times; i += 1) {
      spy.mockImplementationOnce(() => {
        throw new Error('broken socket');
      });
    }
    return spy;
  };

  it('reports a failed countdown step and retries one interval later', async () => {
    const h = await startGame();
    await h.connect();
    failBroadcast(h, 1);

    await advance(2 * COUNTDOWN_TICK_MS);

    expect(h.server.broadcasts[0]).toEqual({
      time: T0 + 1_000,
      message: { type: 'error', message: 'Server error \u2014 retrying' },
    });
    expect(h.states().at(-1)).toMatchObject({ time: T0 + 2_000, countdown: 13_000 });
  });

  it('retries a failed running tick at the tick interval', async () => {
    mocks.crashPoint = 1_000;
    const h = await startGame();
    await h.connect();
    await advance(WAITING_DURATION_MS);
    failBroadcast(h, 1);
    const before = h.server.broadcasts.length;

    await advance(3 * TICK_INTERVAL_MS);

    expect(h.server.broadcasts.slice(before).map((b) => [b.time - T0, b.message.type])).toEqual([
      [15_100, 'error'],
      [15_200, 'tick'],
      [15_300, 'tick'],
    ]);
  });

  it('keeps going when broadcasting the error also throws', async () => {
    const h = await startGame();
    await h.connect();
    const broadcast = failBroadcast(h, 2);

    await advance(2 * COUNTDOWN_TICK_MS);

    expect(broadcast).toHaveBeenCalledTimes(3);
    expect(h.states().at(-1)).toMatchObject({ time: T0 + 2_000, countdown: 13_000 });
  });

  it('continues after the save at the crash fails', async () => {
    const h = await startGame();
    await h.connect();
    await advance(WAITING_DURATION_MS);
    h.storage.put.mockRejectedValueOnce(new Error('storage unavailable'));

    await advance(900 + CRASHED_DISPLAY_MS);

    expect(h.states().at(-1)?.phase).toBe('WAITING');
    // The next step retries the save, so the round is not left in memory only.
    expect(h.stored().history).toHaveLength(1);
  });

  it('restarts the countdown after a void round and runs the next one', async () => {
    vi.mocked(fetchDrandBeacon).mockRejectedValueOnce(new Error('drand unavailable'));
    const h = await startGame();
    await h.connect();

    await advance(WAITING_DURATION_MS);
    expect(h.storage.put).toHaveBeenCalledTimes(1);
    expect(h.stored().gameNumber).toBe(0);

    await advance(COUNTDOWN_TICK_MS);
    expect(h.states().at(-1)).toMatchObject({ phase: 'WAITING', countdown: 14_000 });

    await advance(WAITING_DURATION_MS - COUNTDOWN_TICK_MS);
    expect(h.states().at(-1)).toMatchObject({ phase: 'RUNNING', time: T0 + 30_000 });
  });
});

// ─── Watchdog (AC 9) ─────────────────────────────────────────────────────────

describe('CrashGame loop — watchdog alarm', () => {
  it('arms one alarm on resume and only re-arms it while the loop is healthy', async () => {
    mocks.crashPoint = 1_000;
    const h = await startGame();
    await h.connect();

    expect(h.storage.setAlarm.mock.calls).toEqual([[T0 + WATCHDOG_INTERVAL_MS]]);
    await advance(90_000);

    expect(h.storage.setAlarm.mock.calls).toEqual(
      [1, 2, 3, 4].map((n) => [T0 + n * WATCHDOG_INTERVAL_MS]),
    );
    const times = h.server.broadcasts.map((b) => b.time - T0);
    const countdown = Array.from({ length: 15 }, (_, i) => (i + 1) * 1_000);
    const running = Array.from({ length: 750 }, (_, i) => 15_000 + (i + 1) * 100);
    // 15_000 appears twice: the STARTING and RUNNING states.
    expect(times).toEqual([...countdown, 15_000, ...running]);
  });

  it('never runs a step on a healthy loop', async () => {
    const h = await startGame();
    await h.connect();
    await advance(5_500);
    const before = h.server.broadcasts.length;

    await h.game.onAlarm();
    await advance(0);

    expect(h.server.broadcasts.length).toBe(before);
    await advance(500);
    expect(h.server.broadcasts.length).toBe(before + 1);
  });

  /** Kills the pending step timer at `stallAt`; `forget` also drops the handle. */
  async function stallAt(stallTime: number, forget: boolean): Promise<Harness> {
    const h = await startGame();
    const idleHandle = h.internals.stepTimer;
    await h.connect();
    await advance(stallTime);
    clearTimeout(h.internals.stepTimer ?? undefined);
    if (forget) h.internals.stepTimer = idleHandle;
    return h;
  }

  it.each([
    ['there is no pending timer', true],
    ['the pending timer is overdue', false],
  ])('restarts the loop when %s', async (_label, forget) => {
    const h = await stallAt(5_000, forget);
    const before = h.server.broadcasts.length;

    await advance(WATCHDOG_INTERVAL_MS - elapsed() - 1);
    expect(h.server.broadcasts.length).toBe(before);

    await advance(2);
    // A zero-delay timer fires 1 ms later on the fake clock.
    const restarted = h.states().slice(before);
    expect(restarted.map((s) => s.countdown)).toEqual([9_000]);
    expect(restarted[0]?.time).toBeLessThanOrEqual(T0 + WATCHDOG_INTERVAL_MS + 1);
    await advance(COUNTDOWN_TICK_MS);
    expect(
      h
        .states()
        .slice(before)
        .map((s) => s.countdown),
    ).toEqual([9_000, 8_000]);
    expect(await h.storage.getAlarm()).toBe(T0 + 2 * WATCHDOG_INTERVAL_MS);
  });

  it('leaves a timer overdue by less than the grace period until the next firing', async () => {
    // Step due at 27_000 is only 3 s late when the watchdog fires at 30_000.
    const h = await stallAt(26_000, false);
    mocks.crashPoint = 1_000;
    const before = h.server.broadcasts.length;

    await advance(2 * WATCHDOG_INTERVAL_MS - elapsed() - 1);
    expect(h.server.broadcasts.length).toBe(before);

    await advance(2);
    expect(h.server.broadcasts.length).toBeGreaterThan(before);
  });

  it('does not run a step while the drand fetch is in progress', async () => {
    mocks.crashPoint = 1_000;
    const beacon = deferred<typeof BEACON>();
    vi.mocked(fetchDrandBeacon).mockReturnValueOnce(beacon.promise);
    const h = await startGame();
    await h.connect();
    await advance(WAITING_DURATION_MS);
    const before = h.server.broadcasts.length;

    await advance(2 * WATCHDOG_INTERVAL_MS);

    expect(fetchDrandBeacon).toHaveBeenCalledTimes(1);
    expect(h.server.broadcasts.length).toBe(before);
    expect(await h.storage.getAlarm()).not.toBeNull();

    beacon.resolve(BEACON);
    await advance(10 * TICK_INTERVAL_MS);
    expect(h.server.broadcasts.slice(before).map((b) => b.message.type)).toEqual([
      'state',
      ...Array.from({ length: 10 }, () => 'tick'),
    ]);
  });
});

// ─── Alarm failure (AC 10) ───────────────────────────────────────────────────

describe('CrashGame loop — alarm failures', () => {
  it('plays on when setAlarm() always rejects', async () => {
    const h = await startGame();
    h.storage.setAlarm.mockRejectedValue(new Error('alarm unavailable'));
    await h.connect();

    await advance(WAITING_DURATION_MS + 900 + CRASHED_DISPLAY_MS + COUNTDOWN_TICK_MS);

    expect(h.states().map((s) => s.phase)).toContain('CRASHED');
    expect(h.states().at(-1)).toMatchObject({ phase: 'WAITING', countdown: 14_000 });
    await expect(h.game.onAlarm()).resolves.toBeUndefined();
  });

  it('pauses cleanly and resumes when deleteAlarm() rejects', async () => {
    const h = await startGame();
    h.storage.deleteAlarm.mockRejectedValue(new Error('alarm unavailable'));
    const first = await h.connect();
    await advance(5_000);
    await h.close(first);
    const broadcasts = h.server.broadcasts.length;

    // The alarm that could not be deleted fires once and is not re-armed.
    await advance(600_000);

    expect(h.storage.deleteAlarm).toHaveBeenCalled();
    expect(h.server.broadcasts.length).toBe(broadcasts);
    expect(h.storage.setAlarm).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    await h.connect();
    await advance(COUNTDOWN_TICK_MS);
    expect(h.states().at(-1)).toMatchObject({ countdown: 14_000 });
  });
});

// ─── Write budget (AC 11) ────────────────────────────────────────────────────

describe('CrashGame loop — write budget', () => {
  it('uses at most 21 alarms and 2 saves per round over 10 minutes of play', async () => {
    mocks.crashPoint = 2.7; // about 16.5 s of running, the average round
    const h = await startGame();
    await h.connect();

    await advance(600_000);

    const phases = h.states().map((s) => s.phase);
    const completed = phases.filter((p) => p === 'CRASHED').length;
    const inProgress = phases.filter((p) => p === 'RUNNING').length - completed;
    expect(completed).toBeGreaterThanOrEqual(14);
    expect(h.storage.setAlarm.mock.calls.length).toBeLessThanOrEqual(21);
    // A round in progress at the cut-off has made only its start save.
    expect(h.storage.put).toHaveBeenCalledTimes(2 * completed + inProgress);
  });
});

// ─── Saves (AC 12) ───────────────────────────────────────────────────────────

describe('CrashGame loop — saves', () => {
  it('saves nothing on join', async () => {
    const h = await startGame();
    const conn = await h.connect();

    await h.join(conn);

    expect(h.server.broadcasts.map((b) => b.message.type)).toContain('playerJoined');
    expect(h.storage.put).not.toHaveBeenCalled();
  });

  it('saves nothing on cashout', async () => {
    mocks.crashPoint = 1_000;
    const h = await startGame();
    const conn = await h.connect();
    await h.join(conn);
    await advance(WAITING_DURATION_MS + 500);
    h.storage.put.mockClear();

    await h.send(conn, { type: 'cashout' });

    expect(h.server.broadcasts.map((b) => b.message.type)).toContain('playerCashedOut');
    expect(h.storage.put).not.toHaveBeenCalled();
  });

  it('saves nothing when the next round begins', async () => {
    const h = await startGame();
    await h.connect();
    await advance(WAITING_DURATION_MS + 900);
    expect(h.states().at(-1)?.phase).toBe('CRASHED');
    h.storage.put.mockClear();

    await advance(CRASHED_DISPLAY_MS);

    expect(h.states().at(-1)?.phase).toBe('WAITING');
    expect(h.storage.put).not.toHaveBeenCalled();
  });

  it('saves exactly once when a join delivers a pending payout', async () => {
    const h = setup();
    const payout = {
      roundId: 1,
      wager: 10,
      payout: 15,
      cashoutMultiplier: 1.5,
      crashPoint: 2,
    };
    h.storage.data.set('gameData', {
      rootSeed: 'a'.repeat(64),
      gameNumber: 1,
      chainCommitment: 'b'.repeat(64),
      history: [],
      pendingPayouts: [[PLAYER_ID, payout]],
    });
    await h.game.onStart();
    const conn = await h.connect();

    await h.join(conn);

    expect(h.sent(conn)).toContainEqual({ type: 'pendingPayout', ...payout });
    expect(h.storage.put).toHaveBeenCalledTimes(1);
    expect(h.stored().pendingPayouts).toEqual([]);
  });
});
