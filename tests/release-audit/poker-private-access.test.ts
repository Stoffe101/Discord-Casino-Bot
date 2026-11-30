/**
 * Release audit: private event tables. The design (event-tables.ts, eventSeatedScreen) says a
 * private event's table code is never shown and registration is the access.
 *
 * NOTE: these tests PASS WHILE THE DEFECTS ARE PRESENT (they assert the observed behaviour). Invert
 * them (or mark them it.fails with the intended assertions) once fixed.
 *
 * 1. A plain registered player who opens the event's table sees the table code by pressing "Take a
 *    seat" on the panel; with that code an unregistered member sits down through the tables
 *    browser and takes a seat a registered player then cannot get.
 * 2. Unaided, the tables browser shows every member the private event's table (named after the
 *    event) and who is seated, although the Events screens hide that event from them.
 */
import { afterEach, expect, it } from 'vitest';
import { EVENT_TABLE_LEAD_MS, type CasinoEvent, type EventActor } from '../../src/domain/casino-events.js';
import { CasinoHarness } from '../harness/casino-harness.js';
import type { FakeMessage, FakeUser } from '../harness/fake-discord.js';

const MIN = 60_000;
let h: CasinoHarness;
afterEach(async () => h.close());

const actor = (user: FakeUser, isAdmin = false): EventActor => ({ guildId: h.guildId, userId: user.id, isAdmin });

async function details(user: FakeUser, event: CasinoEvent): Promise<FakeMessage> {
  const anchor = h.seen(await h.slash(user, 'casino'))!;
  h.fd.clickRaw(user, anchor, `evt:open:${event.id}`);
  await h.settle();
  return anchor;
}

async function privatePokerEvent() {
  h = new CasinoHarness({ allowThreads: true });
  h.app.settings.set(h.guildId, 'poker.enabled', true);
  const organizer = h.user('Organizer', true);
  const [alice, bob, carol, outsider] = ['Alice', 'Bob', 'Carol', 'Outsider'].map((name) => h.user(name));
  for (const u of [organizer, alice!, bob!, carol!, outsider!]) h.app.economy.ensurePlayer(h.guildId, u.id, u.name);
  h.clock.advance(25 * 60 * MIN); // established accounts
  let event = h.app.events.create(actor(organizer, true), {
    title: 'Secret Game', description: '', game: 'poker', startsAt: h.clock.now() + 60 * MIN, minPlayers: 2, maxPlayers: 3, private: true,
  });
  // Exactly one seat per registered player (the organizer is not registered and does not play).
  event = h.app.events.configureTable(actor(organizer, true), event.id, event.revision, { game: 'poker', seats: 3, buyIn: 100 });
  for (const u of [alice!, bob!, carol!]) h.app.events.join(actor(u), event.id, u.name, event.access_code!);
  h.clock.advance(60 * MIN - EVENT_TABLE_LEAD_MS);
  // Alice, a plain registered player, opens the table by taking the first seat.
  await h.submit(alice!, await h.click(alice!, await details(alice!, event), 'Join the table'), { buyin: '100' });
  const record = h.app.poker.peek(h.app.events.find(h.guildId, event.id)!.table_id!)!.record;
  return { event, alice: alice!, bob: bob!, carol: carol!, outsider: outsider!, record };
}

it('the opener never sees the private event table code, and a leaked code cannot take a registered player’s seat', async () => {
  const { event, alice, bob, carol, outsider, record } = await privatePokerEvent();
  expect(record).toMatchObject({ isPrivate: true, ownerId: alice.id, config: { maxSeats: 3 } });
  const panel = h.fd.messages.get(record.messageId!)!;
  const aliceView = h.seen(await h.click(alice, panel, 'Take a seat'))!;
  expect(h.text(aliceView)).not.toContain(record.accessCode!); // registration is the access: the code is never shown

  expect(h.app.events.maySit(h.app.events.find(h.guildId, event.id)!, outsider.id)).toBe(false);
  const home = h.seen(await h.slash(outsider, 'casino'))!;
  const browser = h.seen(await h.click(outsider, h.seen(await h.click(outsider, home, 'Games'))!, 'Hold’em'))!;
  // The table isn't listed for them; pressing its join control by id with a leaked code is refused.
  expect(h.buttons(browser).some((b) => b.label === 'Join with code')).toBe(false);
  const opener = h.fd.clickRaw(outsider, browser, `pk:join:${record.id}`);
  await h.settle();
  const refused = h.seen(await h.submit(outsider, opener, { buyin: '100', code: record.accessCode! }))!;
  expect(h.text(refused), h.text(refused)).toMatch(/register for the event/i);
  expect(h.app.poker.tableOfUser(h.guildId, outsider.id)).toBeUndefined();

  await h.submit(bob, await h.click(bob, await details(bob, event), 'Join the table'), { buyin: '100' });
  await h.submit(carol, await h.click(carol, await details(carol, event), 'Join the table'), { buyin: '100' });
  expect(h.app.poker.tableOfUser(h.guildId, carol.id)?.record.id).toBe(record.id); // every registered player has a seat
  expect(h.app.economy.reconcile()).toEqual([]);
});

it('the tables browser hides a private event’s table, and who sits there, from members who are not registered', async () => {
  const { event, alice, outsider } = await privatePokerEvent();
  expect(() => h.app.events.view(actor(outsider), event.id)).toThrow(); // Events hides the private event
  const home = h.seen(await h.slash(outsider, 'casino'))!;
  const browser = h.seen(await h.click(outsider, h.seen(await h.click(outsider, home, 'Games'))!, 'Hold’em'))!;
  expect(h.text(browser)).not.toContain('Secret Game');
  expect(h.text(browser)).not.toContain(alice.name);
});
