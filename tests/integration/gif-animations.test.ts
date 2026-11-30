/**
 * Animated GIFs (production mode) and the private "My hand" view, through the full stack:
 * every animation is a GIF frame followed by a static PNG, controls never wait on it, and the
 * private view acts privately while the shared panel keeps up.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ALL_IN_DEAL_DELAY_MS, SOLO_DEAL_DELAY_MS } from '../../src/tables/blackjack-table-service.js';
import { COUNTDOWN_CUTOFF_MS } from '../../src/core/format.js';
import type { Card } from '../../src/games/cards.js';
import { basicStrategy } from '../../src/games/blackjack/strategy.js';
import { CasinoHarness } from '../harness/casino-harness.js';
import { findComponents, type TimelineEntry } from '../harness/fake-discord.js';

let h: CasinoHarness;
afterEach(async () => {
  await h?.close();
});

const kinds = (entries: TimelineEntry[]) => entries.map((e) => (e.image?.filename.endsWith('.gif') ? 'gif' : e.image ? 'png' : 'none'));
const isGif = (data: Uint8Array | undefined) => !!data && Buffer.from(data.slice(0, 6)).toString('latin1') === 'GIF89a';

describe('animated GIFs', () => {
  it('deals, draws and settles blackjack as GIFs, each followed by a static table', async () => {
    h = new CasinoHarness({ allowThreads: true, animations: true });
    h.fd.recording = true;
    const [alex, hanna] = [h.user('Alex'), h.user('Hanna')];
    await h.openBlackjack(alex);
    const tableId = h.app.blackjack.tableOfUser(h.guildId, alex.id)!.record.id;
    const panelId = h.tablePanel(tableId).id;
    await h.app.blackjack.debugSetShoe(tableId, ['TS', '5C', '6D', '4H', '6S', 'TD', '3C', '2H', 'KD'] as Card[]);
    await h.click(alex, h.tablePanel(tableId), '25');
    await h.click(hanna, h.tablePanel(tableId), '25');
    h.fd.timeline.length = 0;
    await h.advance(ALL_IN_DEAL_DELAY_MS);
    let frames = h.fd.timeline.filter((e) => e.messageId === panelId);
    expect(kinds(frames)).toEqual(['gif', 'png']); // deal animation, then the table
    expect(isGif(frames[0]!.image!.data)).toBe(true);
    // The deal carries the live turn and its controls: players can act as soon as the cards land.
    expect(frames[0]!.text).toContain('Alex to act');
    expect(frames[0]!.buttons.map((b) => b.label)).toContain('Hit');
    // A hit: the card flies in (GIF), then the still. The click itself carries the GIF.
    h.fd.timeline.length = 0;
    const hit = await h.click(alex, h.tablePanel(tableId), 'Hit');
    expect(hit.callbacks).toEqual([7]);
    frames = h.fd.timeline.filter((e) => e.messageId === panelId);
    expect(kinds(frames)).toEqual(['gif', 'png']);
    expect(frames[0]!.buttons.map((b) => b.label)).toContain('Stand'); // controls don't wait for the animation
    // Finish: the dealer's turn and the payout are one GIF, then the static results.
    await h.click(alex, h.tablePanel(tableId), 'Stand');
    h.fd.timeline.length = 0;
    await h.click(hanna, h.tablePanel(tableId), 'Stand');
    frames = h.fd.timeline.filter((e) => e.messageId === panelId);
    expect(kinds(frames)).toEqual(['gif', 'png']);
    expect(frames[0]!.text).toContain("Dealer's turn");
    expect(frames[0]!.text).not.toMatch(/won|lost|results/);
    expect(frames[1]!.text).toContain('results');
    expect(h.fd.problems).toEqual([]);
    expect(h.app.economy.reconcile()).toEqual([]);
  }, 30_000);

  it('a hit that ends the round shows the drawn card first, then the dealer’s turn, then the results', async () => {
    h = new CasinoHarness({ allowThreads: true, animations: true });
    h.fd.recording = true;
    const alex = h.user('Alex');
    await h.openBlackjack(alex);
    const tableId = h.app.blackjack.tableOfUser(h.guildId, alex.id)!.record.id;
    const panelId = h.tablePanel(tableId).id;
    // Alex 10+6, dealer 5+9; the hit is a king: 26, the round ends on the draw.
    await h.app.blackjack.debugSetShoe(tableId, ['TS', '5C', '6D', '9H', 'KD'] as Card[]);
    await h.click(alex, h.tablePanel(tableId), '25');
    await h.advance(SOLO_DEAL_DELAY_MS);
    h.fd.timeline.length = 0;
    const hit = await h.click(alex, h.tablePanel(tableId), 'Hit');
    const frames = h.fd.timeline.filter((e) => e.messageId === panelId);
    expect(kinds(frames)).toEqual(['gif', 'gif', 'png']);
    expect(hit.callbacks).toEqual([7]); // the click itself carries the first GIF: the card
    const controls = (i: number) => frames[i]!.buttons.map((b) => b.label).filter((l) => ['Hit', 'Stand', 'Double', '25'].includes(l ?? ''));
    expect(frames[0]!.text).toContain('Alex draws a card');
    expect(frames[0]!.text).not.toMatch(/bust|won|lost|results/i);
    expect(controls(0)).toEqual([]);
    expect(frames[1]!.text).toContain("Dealer's turn");
    expect(frames[1]!.text).not.toMatch(/bust|won|lost|results/i);
    expect(controls(1)).toEqual([]);
    expect(frames[2]!.text).toContain('results');
    // The card on its own is a short GIF, so it reaches the table well before the dealer's turn.
    expect(frames[0]!.image!.data.length).toBeLessThan(frames[1]!.image!.data.length);
    expect(isGif(frames[0]!.image!.data) && isGif(frames[1]!.image!.data)).toBe(true);
    expect(h.fd.problems).toEqual([]);
    expect(h.app.economy.reconcile()).toEqual([]);
  }, 30_000);

  it('with the host clock seconds off Discord’s, clicks are still answered with their frame', async () => {
    // Interaction age used to come from Discord's timestamp: a host 3 s ahead (an unsynchronised
    // Windows clock) saw every click as expired, acknowledged it empty and sent frames as extra edits.
    for (const offset of [-3_000, 3_000]) {
      h = new CasinoHarness({ allowThreads: true, animations: true });
      h.fd.discordClockOffsetMs = offset;
      const alex = h.user('Alex');
      await h.openBlackjack(alex);
      const tableId = h.app.blackjack.tableOfUser(h.guildId, alex.id)!.record.id;
      // Alex 10+6 against 5+9; the hit is a 2 (18), so play goes on.
      await h.app.blackjack.debugSetShoe(tableId, ['TS', '5C', '6D', '9H', '2C'] as Card[]);
      await h.click(alex, h.tablePanel(tableId), '25');
      await h.advance(SOLO_DEAL_DELAY_MS);
      const hit = await h.click(alex, h.tablePanel(tableId), 'Hit');
      expect(hit.callbacks).toEqual([7]); // the click itself carries the new frame
      expect(h.fd.problems).toEqual([]);
      await h.close();
    }
  }, 30_000);

  it('spins roulette, slots and the coin as GIFs before the result', async () => {
    h = new CasinoHarness({ animations: true });
    h.fd.recording = true;
    const [alex, hanna] = [h.user('Alex'), h.user('Hanna')];
    const hub = async (u: typeof alex) => h.seen(await h.click(u, h.seen(await h.slash(u, 'casino'))!, 'Games'))!;
    // Slots: the click answers with rolling reels, then the result.
    const machine = h.seen(await h.click(alex, await hub(alex), 'Slots'))!;
    h.fd.timeline.length = 0;
    await h.click(alex, machine, h.buttons(machine).find((b) => b.label?.startsWith('Spin'))!.label!);
    expect(kinds(h.fd.timeline.filter((e) => e.messageId === machine.id))).toEqual(['gif', 'png']);
    // Roulette.
    await h.click(alex, await hub(alex), 'Roulette');
    const wheel = h.app.roulette.wheelFor(h.guildId)!.record;
    const panel = () => h.fd.messages.get(h.app.roulette.peek(wheel.id)!.record.messageId!)!;
    const select = findComponents(panel().components, 3)[0]!;
    await h.submit(alex, await h.select(alex, panel(), select.custom_id, ['red']), { amount: '20' });
    // Shortly before the spin the countdown is redrawn as "spinning now" (never "1 seconds ago").
    await h.advance(h.app.settings.get(h.guildId).roulette.bettingSeconds * 1000 - COUNTDOWN_CUTOFF_MS + 100);
    await h.settle();
    expect(h.text(panel())).toContain('spinning now');
    h.fd.timeline.length = 0;
    await h.advance(COUNTDOWN_CUTOFF_MS);
    await h.app.roulette.idle();
    await h.settle();
    expect(kinds(h.fd.timeline.filter((e) => e.messageId === panel().id))).toEqual(['gif', 'png']);
    // Coinflip.
    const card = h.seen(await h.submit(alex, await h.select(alex, h.seen(await h.click(alex, await hub(alex), 'Coinflip')), 'cf:pick', [hanna.id]), { amount: '25', call: 'tails' }))!;
    h.fd.timeline.length = 0;
    await h.click(hanna, card, /^Accept/);
    expect(kinds(h.fd.timeline.filter((e) => e.messageId === card.id))).toEqual(['gif', 'png']);
    expect(h.fd.problems).toEqual([]);
  }, 30_000);
});

describe('animation timing (real timings, simulated latency)', () => {
  it('a second click during an animation is answered at once and its card never shows early', async () => {
    h = new CasinoHarness({ timing: 'real' });
    h.fd.recording = true;
    h.fd.latencyMs = 100;
    const alex = h.user('Alex');
    await h.openBlackjack(alex);
    const tableId = h.app.blackjack.tableOfUser(h.guildId, alex.id)!.record.id;
    const panelId = h.tablePanel(tableId).id;
    await h.app.blackjack.debugSetShoe(tableId, ['2S', '9C', '3D', '7H', '4C', '5H', '2C'] as Card[]);
    await h.click(alex, h.tablePanel(tableId), '25');
    await h.advance(ALL_IN_DEAL_DELAY_MS);
    h.fd.timeline.length = 0;
    const first = h.fd.click(alex, h.tablePanel(tableId), 'Hit');
    // The second Hit must use the new controls delivered with the first GIF.
    const firstGifDelivered = () => h.fd.timeline.some((entry) => entry.messageId === panelId && entry.image?.filename.endsWith('.gif'));
    for (let i = 0; i < 200 && !firstGifDelivered(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(firstGifDelivered()).toBe(true);
    const second = h.fd.click(alex, h.tablePanel(tableId), 'Hit');
    await h.settle();
    expect(first.errors).toEqual([]);
    expect(second.errors).toEqual([]);
    expect(second.ackedAt! - second.createdAt).toBeLessThan(1_500); // not queued behind the first animation
    // The first hit's still is skipped: its picture would already be superseded.
    const frames = h.fd.timeline.filter((e) => e.messageId === panelId);
    expect(kinds(frames)).toEqual(['gif', 'gif', 'png']);
    expect(h.app.blackjack.peek(tableId)!.state.round!.seats[0]!.hands[0]!.cards).toHaveLength(4);
  }, 30_000);

  it('a click during the deal animation is answered at once and plays its own card', async () => {
    h = new CasinoHarness({ timing: 'real' });
    h.fd.recording = true;
    h.fd.latencyMs = 100;
    const alex = h.user('Alex');
    await h.openBlackjack(alex);
    const tableId = h.app.blackjack.tableOfUser(h.guildId, alex.id)!.record.id;
    const panelId = h.tablePanel(tableId).id;
    // Alex 2+3 vs dealer 9 (7 in the hole); the hit draws a 4.
    await h.app.blackjack.debugSetShoe(tableId, ['2S', '9C', '3D', '7H', '4C', '5H'] as Card[]);
    await h.click(alex, h.tablePanel(tableId), '25');
    h.fd.timeline.length = 0;
    h.clock.advance(ALL_IN_DEAL_DELAY_MS);
    h.scheduler.runDue();
    // As soon as the deal GIF is on the panel its buttons are live: hit during its hold.
    const dealt = () => h.fd.timeline.some((e) => e.messageId === panelId && e.image?.filename.endsWith('.gif'));
    for (let i = 0; i < 200 && !dealt(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(dealt()).toBe(true);
    const hit = h.fd.click(alex, h.tablePanel(tableId), 'Hit');
    await h.settle();
    expect(hit.errors).toEqual([]);
    expect(hit.ackedAt! - hit.createdAt).toBeLessThan(1_500);
    // The deal, the hit's card, then one still (the deal's own still would already be out of date).
    expect(kinds(h.fd.timeline.filter((e) => e.messageId === panelId))).toEqual(['gif', 'gif', 'png']);
    expect(h.app.blackjack.peek(tableId)!.state.round!.seats[0]!.hands[0]!.cards).toHaveLength(3);
    expect(h.fd.problems).toEqual([]);
  }, 30_000);

  it('animates a dealer blackjack at the deal and settles it', async () => {
    h = new CasinoHarness({ animations: true });
    h.fd.recording = true;
    const [alex, hanna] = [h.user('Alex'), h.user('Hanna')];
    await h.openBlackjack(alex);
    const tableId = h.app.blackjack.tableOfUser(h.guildId, alex.id)!.record.id;
    const panelId = h.tablePanel(tableId).id;
    // Dealer shows a king and holds an ace: the hand ends at the deal.
    await h.app.blackjack.debugSetShoe(tableId, ['9S', 'TC', 'KD', '7H', '8D', 'AS'] as Card[]);
    await h.click(alex, h.tablePanel(tableId), '25');
    await h.click(hanna, h.tablePanel(tableId), '25');
    h.fd.timeline.length = 0;
    await h.advance(ALL_IN_DEAL_DELAY_MS);
    const frames = h.fd.timeline.filter((e) => e.messageId === panelId);
    expect(kinds(frames)).toEqual(['gif', 'png']);
    expect(frames[0]!.text).not.toMatch(/won|lost|results/);
    expect(frames[1]!.text).toContain('Dealer had **blackjack**');
    expect(h.app.economy.reconcile()).toEqual([]);
  });
});

describe('My hand (private view)', () => {
  it('shows your hand with a tip, acts privately, and keeps the table panel in step', async () => {
    h = new CasinoHarness({ allowThreads: true });
    const [alex, hanna] = [h.user('Alex'), h.user('Hanna')];
    await h.openBlackjack(alex);
    const tableId = h.app.blackjack.tableOfUser(h.guildId, alex.id)!.record.id;
    // Alex 8,8 vs dealer 10 → basic strategy: split.
    await h.app.blackjack.debugSetShoe(tableId, ['8S', '9C', 'TD', '8H', '9H', '7C', '3D', '2S'] as Card[]);
    await h.click(alex, h.tablePanel(tableId), '25');
    await h.click(hanna, h.tablePanel(tableId), '25');
    await h.advance(ALL_IN_DEAL_DELAY_MS);
    const open = await h.click(alex, h.tablePanel(tableId), 'My hand');
    const view = h.seen(open)!;
    expect(view.forUser).toBe(alex.id);
    expect(h.text(view)).toContain('8♠ 8♥ → **16**');
    expect(h.text(view)).toContain('Your turn');
    expect(h.text(view)).toMatch(/Basic strategy says \*\*Split\*\*/);
    expect(h.text(view)).toContain('Dealer shows 10♦');
    expect(view.attachments).toHaveLength(1);
    // Hanna's private view says she's waiting.
    const hView = h.seen(await h.click(hanna, h.tablePanel(tableId), 'My hand'))!;
    expect(h.text(hView)).toMatch(/waiting for \*\*Alex\*\*/);
    // Alex splits from the private view: it refreshes in place; the shared panel updates too.
    const split = await h.click(alex, view, 'Split');
    expect(split.callbacks).toEqual([7]);
    expect(split.original!.id).toBe(view.id);
    expect(h.text(view)).toContain('Hand 1');
    expect(h.text(h.tablePanel(tableId))).toContain('hand 1 of 2');
    expect(h.fd.problems).toEqual([]);
  });

  it.each([
    [['8S', '8H'], 'TD', 'split'],
    [['TS', '6H'], 'TD', 'surrender'],
    [['TS', '6H'], '5D', 'stand'],
    [['6S', '5H'], '9D', 'double'],
    [['AS', '7H'], '5D', 'double'],
    [['AS', '7H'], 'TD', 'hit'],
    [['TS', '2H'], '4D', 'stand'],
    [['TS', '7H'], 'AD', 'stand'],
  ] as const)('basic strategy: %s vs %s → %s', (cards, up, move) => {
    expect(basicStrategy([...cards] as Card[], up as Card, { double: true, split: true, surrender: true }).move).toBe(move);
  });

  it('only suggests moves that are available', () => {
    expect(basicStrategy(['6S', '5H', '2C'] as Card[], '9D' as Card, { double: false, split: false, surrender: false }).move).toBe('hit');
    expect(basicStrategy(['8S', '8H'] as Card[], 'TD' as Card, { double: false, split: false, surrender: false }).move).toBe('hit');
  });
});
