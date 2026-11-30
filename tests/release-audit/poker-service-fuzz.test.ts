/**
 * Release audit: the Hold'em table service under random play, including the awkward cases:
 * leaving on your own turn, sitting out and joining mid-hand, turn timeouts, and restarts on
 * every street. After every step: no internal (non-UserError) failure, no stalled hand (an
 * active hand always has a live, funded actor and a pending timer), stacks equal escrows, and
 * chips are conserved.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CasinoApp } from '../../src/app/casino-app.js';
import { DAY, ManualClock } from '../../src/core/clock.js';
import { isUserError } from '../../src/core/errors.js';
import { silentLogger } from '../../src/core/logger.js';
import { seededRng } from '../../src/core/random.js';
import { ManualScheduler } from '../../src/core/scheduler.js';
import { Database } from '../../src/db/database.js';
import { pokerActions, type PokerAction } from '../../src/games/poker/engine.js';

const G = '200000000000000001';
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function setup() {
  const db = new Database(':memory:');
  db.migrate();
  const clock = new ManualClock();
  let scheduler = new ManualScheduler(clock);
  const boot = (seed: number) => {
    scheduler = new ManualScheduler(clock);
    const app = new CasinoApp({ db, clock, logger: silentLogger, scheduler, rng: seededRng(seed) });
    cleanup.push(() => app.shutdown());
    return app;
  };
  cleanup.push(() => db.close());
  let app = boot(1);
  app.settings.set(G, 'poker.enabled', true);
  app.settings.set(G, 'economy.passivePerHour', 0);
  return {
    db, clock,
    get app() { return app; },
    get scheduler() { return scheduler; },
    async restart(seed: number) {
      const before = structuredClone(app.poker.openTables().map((table) => table.state));
      await app.shutdown();
      app = boot(seed);
      const recovered = app.recover().poker as { refunded: number };
      expect(recovered.refunded).toBe(0);
      expect(app.poker.openTables().map((table) => table.state)).toEqual(before);
    },
  };
}

const allRestartStreets: string[] = [];
const allTimeoutStreets: string[] = [];
const allLeaveStreets: string[] = [];

describe('release audit: table service fuzz', () => {
  for (const seed of [11, 23, 57, 101, 4242, 9001]) {
    it(`random play with leaves on turn, mid-hand joins, sit-outs, timeouts and restarts (seed ${seed})`, async () => {
      const t = setup();
      const everyone = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
      for (const user of everyone) t.app.economy.ensurePlayer(G, user, user);
      t.clock.advance(DAY + 1);
      const rng = seededRng(seed);
      const id = (await t.app.poker.create({ guildId: G, userId: 'a', name: 'a', buyIn: 100 + rng.int(200) })).record.id;
      for (const user of ['b', 'c', 'd']) await t.app.poker.join(id, user, user, 100 + rng.int(200));
      const peek = () => t.app.poker.peek(id);
      const stats = { hands: 0, leaveOnTurn: 0, midJoin: 0, timeouts: 0, restarts: 0, sitMid: 0, internal: [] as string[] };
      const restartStreets = new Set<string>();
      const timeoutStreets = new Set<string>();
      const leaveStreets = new Set<string>();
      const attempt = async (what: string, run: () => Promise<unknown>) => {
        try { await run(); } catch (error) {
          if (!isUserError(error)) stats.internal.push(`${what}: ${(error as Error).message}`);
        }
      };
      const check = () => {
        const table = peek();
        expect(stats.internal).toEqual([]);
        expect(t.app.economy.reconcile()).toEqual([]);
        const rewards = t.db.get<{ n: number }>("SELECT COALESCE(SUM(amount), 0) AS n FROM ledger WHERE type IN ('achievement_reward', 'mission_reward')")!.n;
        expect(everyone.reduce((sum, user) => sum + t.app.economy.getWallet(G, user).total, 0) - rewards).toBe(500 * everyone.length);
        if (!table) return;
        for (const seat of table.state.seats) {
          const held = t.app.economy.heldInContext(G, id).filter((e) => e.user_id === seat.userId).reduce((s, e) => s + e.amount, 0);
          expect([seat.userId, held]).toEqual([seat.userId, seat.stack]);
        }
        const hand = table.state.hand;
        if (hand) {
          const actor = hand.seats.find((s) => s.seat === hand.actor);
          expect(actor && !actor.folded && actor.stack > 0).toBe(true);
          expect(table.state.seats.find((s) => s.userId === actor!.userId)!.leaving).toBe(false);
          expect(t.scheduler.nextAt('poker:' + id)).toBe(table.state.deadline);
          expect(hand.seats.reduce((s, p) => s + p.stack + p.committed, 0))
            .toBe(hand.seats.reduce((s, p) => s + table.state.seats.find((x) => x.userId === p.userId)!.stack, 0));
        }
      };
      for (let step = 0; step < 900 && peek(); step++) {
        const table = peek()!;
        const seated = table.state.seats.map((s) => s.userId);
        const away = everyone.filter((u) => !seated.includes(u) && t.app.economy.getWallet(G, u).balance >= 100);
        const hand = table.state.hand;
        const roll = rng.int(100);
        if (!seated.length) {
          if (!away.length) break;
          await attempt('refill-empty', () => t.app.poker.join(id, away[0]!, 'x', 100));
          check();
          continue;
        }
        if (!hand) {
          if (roll < 10 && away.length) await attempt('join', () => t.app.poker.join(id, away[rng.int(away.length)]!, 'x', 100 + rng.int(Math.min(400, t.app.economy.getWallet(G, away[0]!).balance - 100) + 1)));
          else if (roll < 16 && seated.length > 2) await attempt('leave', () => t.app.poker.leave(id, seated[rng.int(seated.length)]!));
          else if (roll < 24) { const u = seated[rng.int(seated.length)]!; await attempt('sit', () => t.app.poker.sitOut(id, u, !table.state.seats.find((s) => s.userId === u)!.sittingOut)); }
          else if (roll < 30) await attempt('wait', () => t.app.poker.waitForBigBlind(id, seated[rng.int(seated.length)]!, rng.int(2) === 0));
          else {
            const now = peek();
            if (!now) break;
            const ready = now.state.seats.filter((s) => !s.sittingOut && s.stack > 0);
            if (ready.length < 2) {
              for (const s of now.state.seats) if (s.sittingOut) await attempt('sit-in', () => t.app.poker.sitOut(id, s.userId, false));
              if (peek()!.state.seats.length < 2 && away.length) await attempt('refill', () => t.app.poker.join(id, away[0]!, 'x', 100));
            }
            await attempt('start', () => t.app.poker.start(id, peek()!.record.ownerId, peek()!.record.version));
            if (peek()?.state.hand || peek()?.state.result) stats.hands++;
          }
        } else {
          const actor = hand.seats.find((s) => s.seat === hand.actor)!.userId;
          if (roll < 5) {
            stats.leaveOnTurn++;
            leaveStreets.add(hand.street);
            await attempt('leave-on-turn', () => t.app.poker.leave(id, actor));
          } else if (roll < 8) {
            await attempt('leave-other', () => t.app.poker.leave(id, seated[rng.int(seated.length)]!));
          } else if (roll < 12 && away.length) {
            stats.midJoin++;
            await attempt('mid-join', () => t.app.poker.join(id, away[rng.int(away.length)]!, 'x', 100));
          } else if (roll < 16) {
            stats.sitMid++;
            const u = seated[rng.int(seated.length)]!;
            await attempt('sit-mid', () => t.app.poker.sitOut(id, u, !table.state.seats.find((s) => s.userId === u)!.sittingOut));
          } else if (roll < 21) {
            stats.timeouts++;
            timeoutStreets.add(hand.street);
            t.clock.advance(table.record.config.turnSeconds * 1000);
            t.scheduler.runDue();
            await t.app.poker.idle();
          } else if (roll < 25) {
            stats.restarts++;
            restartStreets.add(hand.street);
            await t.restart(seed * 1000 + step);
          } else {
            const legal = pokerActions(hand, actor)!;
            const options: PokerAction[] = [{ type: 'fold' }];
            if (legal.check) options.push({ type: 'check' }, { type: 'check' }, { type: 'check' });
            if (legal.call !== null) options.push({ type: 'call' }, { type: 'call' }, { type: 'call' });
            if (legal.minTo !== null) options.push({ type: 'raise', to: legal.minTo + rng.int(Math.max(1, legal.maxTo - legal.minTo + 1)) });
            if (legal.allIn) options.push({ type: 'all-in' });
            await attempt('act', () => t.app.poker.act(id, actor, table.state.handId!, hand.seq, options[rng.int(options.length)]!));
          }
        }
        check();
      }
      expect(stats.hands).toBeGreaterThan(30);
      expect(stats.leaveOnTurn).toBeGreaterThan(5);
      expect(stats.restarts).toBeGreaterThan(5);
      expect(stats.midJoin).toBeGreaterThan(0);
      expect(stats.timeouts).toBeGreaterThan(0);
      expect(stats.sitMid).toBeGreaterThan(0);
      allRestartStreets.push(...restartStreets);
      allTimeoutStreets.push(...timeoutStreets);
      allLeaveStreets.push(...leaveStreets);
    });
  }
  it('covered restarts, timeouts and leaves on every street', () => {
    for (const streets of [allRestartStreets, allTimeoutStreets, allLeaveStreets]) {
      expect(new Set(streets)).toEqual(new Set(['preflop', 'flop', 'turn', 'river']));
    }
  });
});
