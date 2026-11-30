/**
 * v1.0 release scenario: a busy evening on a friends' server, every game at once, through the
 * Discord surface (fake Discord, real router, services, panels, threads and the channel guard).
 *
 * Two 5-seat Blackjack tables, two 6-seat Hold'em tables played from each player's private view,
 * a ten-player roulette wheel, slots and coinflip duels, rewards, gifts, relief, wallet and
 * leaderboard navigation, a scheduled Blackjack event and a private Hold'em event, players
 * leaving and coming back, and finally every table closing itself when the evening is over.
 * Throughout: illegal moves are refused, duplicates don't pay twice, reserved chips can't be
 * spent twice, hole cards stay private, and the ledger reconciles.
 */
import { afterEach, expect, it } from 'vitest';
import { cardLabel } from '../../src/games/cards.js';
import { EVENT_TABLE_LEAD_MS } from '../../src/domain/casino-events.js';
import { CasinoHarness } from '../harness/casino-harness.js';
import { findComponents, type FakeMessage, type FakeUser } from '../harness/fake-discord.js';
import { driveTables } from '../harness/table-driver.js';

let h: CasinoHarness;
afterEach(async () => h?.close());

const MIN = 60_000;
const HOUR = 60 * MIN;
const held = () => h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM escrows WHERE status = 'held'")!.n;

function healthy(): void {
  expect(h.app.economy.reconcile()).toEqual([]);
  expect(h.fd.problems).toEqual([]);
  expect(h.guard!.blocked).toEqual([]);
}

/** Everything public in a table's thread: text, components and image descriptions. */
function threadText(threadId: string | null): string {
  return [...h.fd.messages.values()].filter((m) => m.channelId === threadId && !m.forUser && !m.deleted)
    .map((m) => `${m.content}\n${JSON.stringify(m.components)}`).join('\n');
}

async function games(user: FakeUser): Promise<FakeMessage> {
  const home = h.seen(await h.slash(user, 'casino'))!;
  return h.seen(await h.click(user, home, 'Games'))!;
}

/** Open a 6-seat Hold'em table and seat everyone; returns the table id and its panel. */
async function holdemTable(name: string, players: FakeUser[]) {
  const [host, ...guests] = players;
  const hub = h.seen(await h.click(host!, await games(host!), 'Hold’em'))!;
  await h.submit(host!, await h.click(host!, hub, 'Open a Hold’em table'), { name, visibility: ['public'], seats: '6', buyin: '300' });
  const id = h.app.poker.tableOfUser(h.guildId, host!.id)!.record.id;
  const panel = () => h.fd.messages.get(h.app.poker.peek(id)!.record.messageId!)!;
  for (const g of guests) await h.submit(g, await h.click(g, panel(), 'Take a seat'), { buyin: '300' });
  return { id, host: host!, players, panel };
}

/** Play one Hold'em hand from the players' private views, picking legal moves. */
async function playHand(table: Awaited<ReturnType<typeof holdemTable>>, pick: (labels: string[], turn: number) => string): Promise<void> {
  const threadId = h.app.poker.peek(table.id)!.record.threadId;
  const before = threadText(threadId); // last hand's showdown may still show its cards
  let last = '';
  await h.click(table.host, table.panel(), 'Deal (host)');
  for (let turn = 0; turn < 80; turn++) {
    const { state } = h.app.poker.peek(table.id)!;
    const hand = state.hand;
    if (!hand || hand.result) return;
    // Privacy: no hole card is anywhere public in the table's thread while the hand is played.
    const pub = threadText(threadId);
    const board = new Set(hand.board.map(cardLabel));
    for (const seat of hand.seats) {
      for (const c of seat.cards) {
        const label = cardLabel(c);
        if (!before.includes(label) && !board.has(label)) expect(pub).not.toContain(label);
      }
    }
    const actor = hand.seats.find((s) => s.seat === hand.actor)!;
    const user = table.players.find((p) => p.id === actor.userId)!;
    const view = h.seen(await h.click(user, table.panel(), 'My hand'))!;
    expect(view.forUser).toBe(user.id);
    // Somebody else's move from this view is refused (the controls are only this player's).
    const other = table.players.find((p) => p.id !== user.id && hand.seats.some((s) => s.userId === p.id))!;
    const foreign = h.buttons(view).find((b) => b.label === 'Fold');
    if (foreign && turn % 7 === 0) {
      const seqBefore = hand.seq;
      const rec = h.fd.clickRaw(other, view, foreign.custom_id!);
      await h.settle();
      expect(h.text(h.seen(rec))).toMatch(/turn|Refresh|not/i);
      expect(h.app.poker.peek(table.id)!.state.hand?.seq).toBe(seqBefore);
    }
    const labels = h.enabled(view).filter((l) => /^(Fold|Check|Call|Raise to|Bet|All-in)/.test(l));
    if (!labels.length) throw new Error(`no actions for ${user.name}: ${h.text(view)} | buttons ${h.enabled(view).join(', ')}`);
    const choice = pick(labels, turn);
    const rec = await h.click(user, view, choice);
    last += ` [${user.name} ${choice} seq ${hand.seq}->${h.app.poker.peek(table.id)!.state.hand?.seq} street ${h.app.poker.peek(table.id)!.state.hand?.street} reply: ${h.text(h.seen(rec)).replace(/\s+/g, ' ').slice(-120)}]`;
    if (last.length > 3000) last = last.slice(-3000);
  }
  throw new Error(`hand did not finish; last: ${last}`);
}

it('a busy evening across every game reconciles, stays private and closes itself', async () => {
  h = new CasinoHarness({ allowThreads: true, seed: 1001 });
  h.app.settings.set(h.guildId, 'tables.maxTables', 10);

  // ── Blackjack: two 5-seat tables, three rounds each (seat, bet, basic strategy, settle). ──
  const bj = await driveTables(h, { tables: 2, players: 5, rounds: 3 });
  expect(bj.handsSettled).toBeGreaterThanOrEqual(6);
  expect(bj.reconcile).toEqual([]);
  expect(bj.interactionErrors).toEqual([]);
  expect(bj.lateAcks).toBe(0);

  // Fifteen friends who have been around for a while (the first-day Hold'em limit and the gift
  // age rule are covered by their own tests).
  const names = ['Ana', 'Ben', 'Cleo', 'Dev', 'Eli', 'Fay', 'Gus', 'Hal', 'Ivy', 'Jo', 'Kai', 'Liv', 'Max', 'Nia', 'Oz'];
  const friends = names.map((n) => h.user(n));
  for (const f of friends) h.app.economy.ensurePlayer(h.guildId, f.id, f.name);
  await h.advance(25 * HOUR);

  // ── Hold'em: two 6-seat tables, two hands each, every move from the player's own private view. ──
  const t1 = await holdemTable('Oak', friends.slice(0, 6));
  const t2 = await holdemTable('Elm', friends.slice(6, 12));
  for (const table of [t1, t2]) {
    // One raise early in the hand, then calls and checks (repeated raises at six seats would keep reopening the betting).
    await playHand(table, (labels, turn) => labels.find((l) => (turn === 1 ? /^(Raise to|Bet)/ : /^(Check|Call)/).test(l)) ?? labels[0]!);
    await playHand(table, (labels, turn) => labels.find((l) => (turn % 3 === 0 ? /^Fold/ : /^(Check|Call)/).test(l)) ?? labels[0]!);
  }
  // Stacks are escrowed: a seated player can't spend them elsewhere (only the free balance counts).
  const ana = friends[0]!;
  const free = h.app.economy.getWallet(h.guildId, ana.id).balance;
  expect(h.app.economy.getWallet(h.guildId, ana.id).reserved).toBeGreaterThan(0);
  expect(() => h.app.economy.gift(h.guildId, ana.id, friends[14]!.id, free + 1, 'too-much')).toThrow();
  // Leaving mid-session cashes out; coming back buys in again.
  await h.click(friends[5]!, h.seen(await h.click(friends[5]!, t1.panel(), 'My hand'))!, 'Leave');
  expect(h.app.poker.tableOfUser(h.guildId, friends[5]!.id)).toBeUndefined();
  await h.submit(friends[5]!, await h.click(friends[5]!, t1.panel(), 'Take a seat'), { buyin: '200' });
  await playHand(t1, (labels) => labels.find((l) => /^(Check|Call)/.test(l)) ?? labels[0]!);
  healthy();

  // ── Roulette: ten bettors, everyone ready, one spin, everyone settled once. ──
  const bettors = friends.slice(0, 10);
  await h.click(bettors[0]!, await games(bettors[0]!), 'Roulette');
  const wheel = h.app.roulette.wheelFor(h.guildId)!;
  const wheelPanel = () => h.fd.messages.get(h.app.roulette.peek(wheel.record.id)!.record.messageId!)!;
  const betSelect = findComponents(wheelPanel().components, 3)[0]!.custom_id as string;
  for (const [i, p] of bettors.entries()) {
    const modal = await h.select(p, wheelPanel(), betSelect, [i % 2 ? 'red' : 'black']);
    await h.submit(p, modal, { amount: String(10 + i) });
  }
  expect(h.app.roulette.peek(wheel.record.id)!.state.bets).toHaveLength(10);
  const roundsBefore = h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM game_rounds WHERE game = 'roulette' AND status = 'settled'")!.n;
  for (const p of bettors) await h.click(p, wheelPanel(), 'Ready');
  await h.advance(h.app.settings.get(h.guildId).roulette.minimumReadySeconds * 1000 + 500);
  await h.app.roulette.idle();
  await h.settle();
  expect(h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM game_rounds WHERE game = 'roulette' AND status = 'settled'")!.n).toBe(roundsBefore + 1);
  healthy();

  // ── Slots (a duplicated spin click spins once) and coinflip duels. ──
  for (const p of friends.slice(10, 14)) {
    const machine = h.seen(await h.click(p, await games(p), 'Slots'))!;
    const spin = h.buttons(machine).find((b) => b.label?.startsWith('Spin'))!;
    h.fd.click(p, machine, spin.label!);
    h.fd.click(p, machine, spin.label!);
    await h.settle();
    expect(h.app.slots.spinCount(h.guildId, p.id)).toBe(1);
  }
  const duel = async (from: FakeUser, to: FakeUser) => {
    const pick = await h.select(from, h.seen(await h.click(from, await games(from), 'Coinflip')), 'cf:pick', [to.id]);
    return h.seen(await h.submit(from, pick, { amount: '40', call: 'heads' }))!;
  };
  const card = await duel(friends[12]!, friends[13]!);
  h.fd.click(friends[13]!, card, /^Accept/);
  h.fd.click(friends[13]!, card, /^Accept/); // a double click accepts once
  await h.settle();
  expect(h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM game_rounds WHERE game = 'coinflip' AND status = 'settled'")!.n).toBe(1);
  await h.click(friends[11]!, await duel(friends[10]!, friends[11]!), 'Decline');
  healthy();

  // ── Rewards, a gift, relief, wallet and leaderboards. ──
  const oz = friends[14]!;
  const home = h.seen(await h.slash(oz, 'casino'))!;
  const collect = h.enabled(home).find((l) => l.startsWith('Collect'));
  if (collect) await h.click(oz, home, collect);
  const daily = h.enabled(h.seen(await h.slash(oz, 'casino'))).find((l) => l.startsWith('Daily'));
  if (daily) await h.click(oz, h.seen(await h.slash(oz, 'casino'))!, daily);
  h.app.economy.gift(h.guildId, oz.id, friends[13]!.id, 50, 'birthday');
  expect(() => h.app.economy.gift(h.guildId, oz.id, oz.id, 10, 'self')).toThrow();
  for (const p of friends.slice(0, 4)) {
    const view = h.seen(await h.slash(p, 'casino'))!;
    expect(h.text(h.seen(await h.click(p, view, 'Wallet')))).toMatch(/Wallet/);
    expect(h.text(h.seen(await h.click(p, view, 'Leaderboards')))).toMatch(/Net Winnings|Leaderboard/i);
  }
  healthy();

  // ── A scheduled Blackjack event and a private Hold'em event. ──
  const organizer = { guildId: h.guildId, userId: friends[0]!.id, isAdmin: true };
  const bjEvent = h.app.events.create(organizer, { title: 'Friday Blackjack', description: '', game: 'blackjack', startsAt: h.clock.now() + HOUR, minPlayers: 2, maxPlayers: 5, private: false });
  for (const p of friends.slice(1, 3)) h.app.events.join({ guildId: h.guildId, userId: p.id, isAdmin: false }, bjEvent.id, p.name);
  await h.advance(HOUR - EVENT_TABLE_LEAD_MS);
  await (h.bot as unknown as { maintenance(): Promise<void> }).maintenance();
  await h.settle();
  const eventTable = h.app.events.table(h.app.events.find(h.guildId, bjEvent.id)!);
  expect(eventTable).toBeDefined(); // opened by itself, 15 minutes before the start
  const pokerEvent = h.app.events.create(organizer, { title: 'Private Hold’em', description: '', game: 'poker', startsAt: h.clock.now() + HOUR, minPlayers: 2, maxPlayers: 4, private: true });
  const guest = friends[3]!;
  h.app.events.joinWithCode({ guildId: h.guildId, userId: guest.id, isAdmin: false }, pokerEvent.access_code!, guest.name);
  // Nothing opens by itself for Hold'em, and no chips move until somebody chooses a buy-in.
  const guestBefore = h.app.economy.getWallet(h.guildId, guest.id);
  await (h.bot as unknown as { maintenance(): Promise<void> }).maintenance();
  expect(h.app.economy.getWallet(h.guildId, guest.id)).toEqual(guestBefore);
  healthy();

  // ── Closing time: everybody walks away; every table closes itself and every stack goes home. ──
  await h.advance(3 * HOUR);
  for (let i = 0; i < 4; i++) {
    await (h.bot as unknown as { maintenance(): Promise<void> }).maintenance();
    await h.advance(10 * MIN);
  }
  await h.settle();
  expect(h.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM game_tables WHERE status = 'open' AND game <> 'roulette'")!.n).toBe(0);
  expect(held()).toBe(0);
  expect(h.db.get<{ s: number }>('SELECT COALESCE(SUM(reserved), 0) AS s FROM players')!.s).toBe(0);
  // Every table thread is locked and archived.
  for (const t of h.db.all<{ thread_id: string }>("SELECT thread_id FROM game_tables WHERE thread_id IS NOT NULL")) {
    const thread = h.fd.channels.get(t.thread_id);
    if (thread) expect(thread).toMatchObject({ archived: true, locked: true });
  }
  // Everyone got exactly one starting grant, and the ledger explains every chip (reconcile).
  expect(h.db.all("SELECT user_id FROM ledger WHERE type = 'initial_grant' GROUP BY guild_id, user_id HAVING COUNT(*) > 1")).toEqual([]);
  healthy();
}, 120_000);
