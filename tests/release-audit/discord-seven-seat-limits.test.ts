/**
 * Release audit: shared table panels at their largest — seven seats, 32-character names made of
 * characters escapeMarkdown doubles, four split hands of ten cards each, results with extras and
 * log — measured against Discord's Components V2 limits (the production path only logs a bad
 * payload and sends it, so a 50035 here would freeze a panel for everyone).
 */
import { describe, expect, it } from 'vitest';
import { Database } from '../../src/db/database.js';
import { ManualClock } from '../../src/core/clock.js';
import { ManualScheduler } from '../../src/core/scheduler.js';
import { silentLogger } from '../../src/core/logger.js';
import { seededRng } from '../../src/core/random.js';
import { CasinoApp } from '../../src/app/casino-app.js';
import { ALL_IN_DEAL_DELAY_MS } from '../../src/tables/blackjack-table-service.js';
import { currentTurnUserId, handValue } from '../../src/games/blackjack/engine.js';
import type { Card } from '../../src/games/cards.js';
import { validateScreen } from '../../src/ui/validate.js';
import type { Screen } from '../../src/ui/kit.js';
import { blackjackPanel, myHandScreen, tablesScreen } from '../../src/ui/screens/blackjack.js';
import { playerPokerScreen, pokerPanel } from '../../src/ui/screens/poker.js';
import { lobbyScreen } from '../../src/ui/screens/lobby.js';
import { homeScreen } from '../../src/ui/screens/home.js';

const G = '573000000000000001';
const NAME = '[_*(Wild)-~Name|#>`]_*(Wild)-~Na'; // 32 characters, nearly all escaped

function setup() {
  const db = new Database(':memory:');
  db.migrate();
  const clock = new ManualClock(Date.now());
  const scheduler = new ManualScheduler(clock);
  const app = new CasinoApp({ db, logger: silentLogger, clock, scheduler, rng: seededRng(5) });
  app.settings.set(G, 'blackjack.maxSeats', 7);
  app.settings.set(G, 'blackjack.maxSplitHands', 4);
  app.settings.set(G, 'poker.enabled', true);
  app.settings.set(G, 'poker.maxSeats', 7);
  app.settings.set(G, 'tables.maxTables', 25);
  const ids = Array.from({ length: 7 }, (_, n) => `90000000000000000${n}`);
  for (const [n, id] of ids.entries()) app.economy.ensurePlayer(G, id, NAME.slice(0, 31) + n);
  const viewer = (n: number) => ({ guildId: G, userId: ids[n]!, displayName: NAME.slice(0, 31) + n, avatarUrl: 'https://cdn.discordapp.com/embed/avatars/0.png', isAdmin: false });
  return { app, clock, scheduler, ids, viewer };
}

const worst = { components: 0, text: 0 };
function check(name: string, screen: Screen): void {
  const report = validateScreen(screen);
  worst.components = Math.max(worst.components, report.componentCount);
  worst.text = Math.max(worst.text, report.textLength);
  expect(report.errors, name).toEqual([]);
}

describe('release audit: seven-seat panels', () => {
  it('Blackjack: four ten-card split hands per seat, mid-round and on the results screen', async () => {
    const { app, clock, scheduler, ids, viewer } = setup();
    const table = await app.blackjack.createTable({ guildId: G, ownerId: ids[0]!, ownerName: NAME, maxSeats: 7, name: NAME });
    const tableId = table.record.id;
    for (const [n, id] of ids.entries()) if (n > 0) await app.blackjack.join(tableId, id, NAME.slice(0, 31) + n);
    const suits = ['S', 'H', 'D', 'C'];
    await app.blackjack.debugSetShoe(tableId, Array.from({ length: 400 }, (_, n) => `2${suits[n % 4]}` as Card));
    const min = app.blackjack.peek(tableId)!.record.config.minBet;
    for (const id of ids) await app.blackjack.placeBet(tableId, id, min);
    clock.advance(ALL_IN_DEAL_DELAY_MS);
    scheduler.runDue();
    await app.blackjack.idle();
    let steps = 0;
    for (;;) {
      const snap = app.blackjack.peek(tableId)!;
      if (snap.state.phase !== 'playing' || !snap.state.round) break;
      const user = currentTurnUserId(snap.state.round)!;
      // Render sparingly (each panel is a full PNG): the opening, and the last seat's last hand, when every other seat holds four long hands.
      const lastHand = user === ids[6] && snap.state.round.turn!.hand === 3 && handValue(snap.state.round.seats[snap.state.round.turn!.seat]!.hands[3]!.cards).total >= 18;
      if (steps === 0 || lastHand) check(`playing step ${steps}`, await blackjackPanel(app, snap));
      const options = app.blackjack.playerOptions(tableId, user)!;
      const turn = snap.state.round.turn!;
      const hand = snap.state.round.seats[turn.seat]!.hands[turn.hand]!;
      const move = options.split && options.canAffordSplit ? 'split' : options.hit && handValue(hand.cards).total < 20 ? 'hit' : 'stand';
      await app.blackjack.act(tableId, user, move, snap.state.round.seq);
      if (++steps > 1_000) throw new Error('round did not finish');
    }
    const settled = app.blackjack.peek(tableId)!;
    expect(settled.state.lastResult?.seats).toHaveLength(7);
    expect(Math.max(...settled.state.lastResult!.seats.map((s) => s.hands.length))).toBe(4);
    check('results', await blackjackPanel(app, settled));
    check('reveal frame', await blackjackPanel(app, settled, { revealStep: 3 }));
    check('my hand (results)', await myHandScreen(app, viewer(3), tableId));
    check('tables', tablesScreen(app, viewer(1), 'blackjack'));
    check('lobby', await lobbyScreen(app, G));
    check('home', await homeScreen(app, viewer(2)));
    console.log('blackjack worst', worst);
  }, 60_000);

  it('Hold’em: seven seats with long names, mid-hand and private views', async () => {
    const { app, ids, viewer } = setup();
    const table = await app.poker.create({ guildId: G, userId: ids[0]!, name: NAME, tableName: NAME, seats: 7, buyIn: 100 });
    for (const [n, id] of ids.entries()) if (n > 0) await app.poker.join(table.record.id, id, NAME.slice(0, 31) + n, 100);
    await app.poker.start(table.record.id, ids[0]!, app.poker.peek(table.record.id)!.record.version);
    const snap = app.poker.peek(table.record.id)!;
    check('poker panel', await pokerPanel(app, snap));
    check('poker deal animation', await pokerPanel(app, snap, 'dealt'));
    for (const n of [0, 3, 6]) check(`poker my hand ${n}`, playerPokerScreen(snap, viewer(n)));
    check('tables', tablesScreen(app, viewer(1), 'poker'));
    console.log('poker worst', worst);
  }, 60_000);
});
