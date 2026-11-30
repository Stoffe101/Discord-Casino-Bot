/**
 * Discord outages through the full stack: games are driven by the bot's own timers and database,
 * not by Discord, so a stretch of failed requests must not stall a table, lose chips or crash the
 * bot, and the first update after the outage must bring the panel back in line.
 */
import { afterEach, expect, it } from 'vitest';
import { TURN_GRACE_MS } from '../../src/tables/blackjack-table-service.js';
import type { Card } from '../../src/games/cards.js';
import { CasinoHarness } from '../harness/casino-harness.js';

let h: CasinoHarness;
afterEach(async () => h?.close());

const unavailable = { status: 503, body: { code: 0, message: 'Service Unavailable' } };

it('a Discord outage mid-hand: timers keep the hand going, chips are kept, the panel catches up afterwards', async () => {
  h = new CasinoHarness();
  const [alice, bob] = [h.user('Alice'), h.user('Bob')];
  await h.openBlackjack(alice);
  const tableId = h.app.blackjack.tableOfUser(h.guildId, alice.id)!.record.id;
  await h.click(bob, h.tablePanel(tableId), 'Take a seat');
  await h.app.blackjack.debugSetShoe(tableId, ['TS', '9S', '7H', '6D', '8D', 'TH', '5C', '5D'] as Card[]);
  await h.click(alice, h.tablePanel(tableId), '25');
  await h.click(bob, h.tablePanel(tableId), '25');

  // Discord goes down: every message edit fails (bounded, so discord.js's own retries stay quick).
  let failed = 0;
  h.fd.fault = (method, route) => (route.startsWith('/channels/') && method !== 'GET' && failed++ < 40 ? unavailable : null);
  const settings = h.app.settings.get(h.guildId).blackjack;
  await h.advance(settings.bettingSeconds * 1000); // the deal happens on its timer
  expect(h.app.blackjack.peek(tableId)!.state.phase).toBe('playing');
  // Nobody can click during the outage: both turns time out and the round settles by itself.
  for (let i = 0; i < 3 && h.app.blackjack.peek(tableId)!.state.round; i++) await h.advance(settings.turnSeconds * 1000 + TURN_GRACE_MS + 50);
  expect(h.app.blackjack.peek(tableId)!.state.round).toBeFalsy();
  expect(h.app.economy.reconcile()).toEqual([]);
  expect(h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM escrows WHERE status = 'held'")!.n).toBe(0);
  expect(failed).toBeGreaterThan(0);

  // Discord is back: the next change (a new bet) updates the panel through the click itself.
  h.fd.fault = null;
  const rec = await h.click(alice, h.tablePanel(tableId), '25');
  expect(rec.errors).toEqual([]);
  expect(rec.callbacks).toEqual([7]);
  expect(h.text(h.tablePanel(tableId))).toMatch(/Hand \d+ · results|Place your bets|press a chip|deal starts/i);
  expect(h.app.economy.reconcile()).toEqual([]);
});

it('a click whose image upload fails still applies once, and the next update repairs the panel', async () => {
  h = new CasinoHarness();
  const alice = h.user('Alice');
  await h.openBlackjack(alice);
  const tableId = h.app.blackjack.tableOfUser(h.guildId, alice.id)!.record.id;
  // The bet's answer carries the new table image: Discord refuses that upload (too large, say).
  let refused = 0;
  h.fd.fault = (method, route) => (method === 'POST' && route.includes('/callback') && refused++ < 1 ? { status: 413, body: { code: 40005, message: 'Request entity too large' } } : null);
  await h.click(alice, h.tablePanel(tableId), '25');
  h.fd.fault = null;
  expect(refused).toBe(1);
  // The bet was placed exactly once.
  expect(h.app.economy.getWallet(h.guildId, alice.id).reserved).toBe(25);
  expect(h.app.blackjack.peek(tableId)!.state.bets[alice.id]).toBe(25);
  // The next change shows the table as it is.
  await h.click(alice, h.tablePanel(tableId), 'Clear bet');
  expect(h.app.economy.getWallet(h.guildId, alice.id).reserved).toBe(0);
  expect(h.text(h.tablePanel(tableId))).not.toMatch(/Something went wrong/);
  expect(h.app.economy.reconcile()).toEqual([]);
});
