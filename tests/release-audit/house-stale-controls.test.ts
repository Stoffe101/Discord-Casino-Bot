/**
 * Release audit (house games): a Blackjack control rendered for one hand must not act on the next.
 * The round sequence restarts at 0 every hand and the action buttons carry only that sequence, so
 * a stale "My hand" view from hand N (never refreshed by the bot) still matches hand N+1.
 * These tests assert the correct behaviour: they FAIL while the defect exists.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { Card } from '../../src/games/cards.js';
import { SOLO_DEAL_DELAY_MS, handToken } from '../../src/tables/blackjack-table-service.js';
import { CasinoHarness } from '../harness/casino-harness.js';
import { createHarness } from '../table-harness.js';
import { GUILD, userId } from '../helpers.js';

let h: CasinoHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('stale Blackjack controls across hands', () => {
  it('service: a hand-1 action token (seq 0) is refused in hand 2', async () => {
    const t = createHarness({ seed: 3 });
    const alex = userId(1);
    t.economy.ensurePlayer(GUILD, alex, 'Alex');
    const table = await t.tables.createTable({ guildId: GUILD, ownerId: alex, ownerName: 'Alex' });
    const id = table.record.id;
    // Hand 1: Alex 10+6 vs dealer 9+8. Hand 2: Alex 10+K = 20 vs dealer 6+9; next card 5.
    await t.tables.debugSetShoe(id, ['TS', '9C', '6D', '8H', 'TH', '6S', 'KD', '9D', '5C'] as Card[]);
    await t.tables.placeBet(id, alex, 25);
    await t.tick(SOLO_DEAL_DELAY_MS);
    const seqHand1 = t.tables.peek(id)!.state.round!.seq;
    const hand1 = handToken(t.tables.peek(id)!.state.roundId); // what hand 1's buttons carry
    await t.tables.act(id, alex, 'stand', seqHand1);
    expect(t.tables.peek(id)!.state.lastResult?.roundNumber).toBe(1);
    await t.tables.debugSetShoe(id, ['TH', '6S', 'KD', '9D', '5C'] as Card[]);
    await t.tables.placeBet(id, alex, 25);
    await t.tick(SOLO_DEAL_DELAY_MS);
    const round2 = t.tables.peek(id)!.state.round!;
    expect(round2.seats[0]!.hands[0]!.cards).toEqual(['TH', 'KD']);
    // A "Double" button rendered in hand 1 carries seq 0, which hand 2 also has.
    // ...but also hand 1's token, which hand 2 doesn't.
    await expect(t.tables.act(id, alex, 'double', seqHand1, undefined, hand1)).rejects.toThrow(/moved on|Refresh|earlier/i);
    expect(t.tables.peek(id)!.state.round!.seats[0]!.hands[0]!.doubled).toBe(false);
    expect(t.economy.reconcile()).toEqual([]);
  });

  it('full stack: the stale "My hand" view from hand 1 doubles Alex\'s 20 in hand 2', async () => {
    h = new CasinoHarness({ allowThreads: true });
    const alex = h.user('Alex');
    await h.openBlackjack(alex);
    const tableId = h.app.blackjack.tableOfUser(h.guildId, alex.id)!.record.id;
    await h.app.blackjack.debugSetShoe(tableId, ['TS', '9C', '6D', '8H', 'TH', '6S', 'KD', '9D', '5C'] as Card[]);
    await h.click(alex, h.tablePanel(tableId), '25');
    await h.advance(SOLO_DEAL_DELAY_MS);
    // Alex opens the private view on hand 1 (16 vs 9): Double is offered.
    const stale = h.seen(await h.click(alex, h.tablePanel(tableId), 'My hand'))!;
    expect(h.text(stale)).toContain('Your turn');
    expect(h.enabled(stale)).toContain('Double');
    // ...but plays the hand on the shared panel instead. The private view is not refreshed.
    await h.click(alex, h.tablePanel(tableId), 'Stand');
    await h.advance(5_000);
    const before = h.balance(alex);
    // Next hand: Alex is dealt 20.
    await h.app.blackjack.debugSetShoe(tableId, ['TH', '6S', 'KD', '9D', '5C'] as Card[]);
    await h.click(alex, h.tablePanel(tableId), '25');
    await h.advance(SOLO_DEAL_DELAY_MS);
    const round2 = h.app.blackjack.peek(tableId)!.state.round!;
    expect(round2.seats[0]!.hands[0]!.cards).toEqual(['TH', 'KD']);
    expect(h.text(stale)).toContain('Your turn'); // still the hand-1 view with live controls
    // Clicking the old view's Double must not double the new hand.
    await h.click(alex, stale, 'Double');
    const now = h.app.blackjack.peek(tableId)!.state;
    const doubled = now.lastResult?.roundNumber === 2 ? now.lastResult.seats[0]!.hands[0]!.doubled : now.round?.seats[0]!.hands[0]!.doubled;
    expect(doubled, `balance ${before} -> ${h.balance(alex)}`).toBe(false);
    expect(h.app.economy.reconcile()).toEqual([]);
  });
});
