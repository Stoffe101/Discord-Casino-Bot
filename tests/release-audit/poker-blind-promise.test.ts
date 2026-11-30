/**
 * Release audit: My hand promises "You post them and play the next hand", but a newcomer who took
 * last hand's big-blind seat (this hand's small-blind seat) is never allowed to post there
 * (planBlinds: canPost requires seat !== previous), so the next deal leaves them out.
 * NOTE: this test PASSES WHILE THE DEFECT IS PRESENT (it asserts the observed behaviour).
 */
import { afterEach, expect, it } from 'vitest';
import { CasinoApp } from '../../src/app/casino-app.js';
import { DAY, ManualClock } from '../../src/core/clock.js';
import { silentLogger } from '../../src/core/logger.js';
import { seededRng } from '../../src/core/random.js';
import { ManualScheduler } from '../../src/core/scheduler.js';
import { Database } from '../../src/db/database.js';
import { pokerActions } from '../../src/games/poker/engine.js';
import { playerPokerScreen } from '../../src/ui/screens/poker.js';

const G = '200000000000000001';
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

it('a newcomer in last hand’s big-blind seat is told they wait for the big blind, which is what happens', async () => {
  const db = new Database(':memory:');
  db.migrate();
  const clock = new ManualClock();
  const app = new CasinoApp({ db, clock, logger: silentLogger, scheduler: new ManualScheduler(clock), rng: seededRng(3) });
  cleanup.push(() => db.close(), () => app.shutdown());
  app.settings.set(G, 'poker.enabled', true);
  for (const u of ['a', 'b', 'c', 'd']) app.economy.ensurePlayer(G, u, u);
  clock.advance(DAY + 1);
  const id = (await app.poker.create({ guildId: G, userId: 'a', name: 'a', buyIn: 100 })).record.id;
  await app.poker.join(id, 'b', 'b', 100);
  await app.poker.join(id, 'c', 'c', 100);
  const peek = () => app.poker.peek(id)!;
  await app.poker.start(id, 'a', peek().record.version);
  expect(peek().state.hand!.bigBlindSeat).toBe(2); // c, seat 2
  while (peek().state.hand) {
    const hand = peek().state.hand!;
    const user = hand.seats.find((s) => s.seat === hand.actor)!.userId;
    await app.poker.act(id, user, peek().state.handId!, hand.seq, { type: pokerActions(hand, user)!.check ? 'check' : 'fold' });
  }
  await app.poker.leave(id, 'c');
  await app.poker.join(id, 'd', 'd', 100);
  expect(peek().state.seats.find((s) => s.userId === 'd')!.seat).toBe(2);
  const view = JSON.stringify(playerPokerScreen(peek(), { guildId: G, userId: 'd', displayName: 'd', avatarUrl: null, isAdmin: false, canOrganizeEvents: false } as never));
  expect(view).not.toContain('You post them and play the next hand');
  expect(view).toContain('dealt in when the big blind reaches you');
  expect(view).not.toContain('Wait for big blind'); // no choice the next deal can't honour
  await app.poker.start(id, peek().record.ownerId, peek().record.version);
  const dealt = (peek().state.hand ?? peek().state.result)!.seats.map((s) => s.userId);
  expect(dealt).not.toContain('d'); // as the screen said
});
