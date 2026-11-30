/**
 * Release audit: a private event's table is meant to be reachable through registration only
 * ("its code is never shown"), but whoever hosts it is shown the table's access code with an
 * invitation to share it, and the code alone seats anyone through the public table browser.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { EventActor } from '../../src/domain/casino-events.js';
import { CasinoHarness } from '../harness/casino-harness.js';
import type { FakeUser } from '../harness/fake-discord.js';

const MIN = 60_000;

describe('release audit: private event table access', () => {
  let h: CasinoHarness;
  afterEach(async () => h.close());

  function player(name: string, admin = false): FakeUser {
    const user = h.user(name, admin);
    h.app.economy.ensurePlayer(h.guildId, user.id, name);
    return user;
  }
  const actor = (user: FakeUser, isAdmin = false): EventActor => ({ guildId: h.guildId, userId: user.id, isAdmin });

  it('a guest who ends up hosting never sees the code, and a leaked code does not seat an unregistered outsider', async () => {
    h = new CasinoHarness({ allowThreads: true });
    const organizer = player('Organizer', true);
    const [guest, second, outsider] = [player('Guest'), player('Second'), player('Outsider')];
    // Five places on a five-seat table: the (unregistered) organizer must not keep a seat.
    const event = h.app.events.create(actor(organizer, true), {
      title: 'Invite only', description: '', game: 'blackjack', startsAt: h.clock.now() + 60 * MIN, minPlayers: 2, maxPlayers: 5, private: true,
    });
    for (const user of [guest, second]) h.app.events.join(actor(user), event.id, user.name, event.access_code!);

    // The organizer opens the table now; their seat is released straight away.
    const orgView = h.seen(await h.slash(organizer, 'casino'))!;
    h.fd.clickRaw(organizer, orgView, `evt:open:${event.id}`);
    await h.settle();
    await h.click(organizer, orgView, 'Open table now');
    const tableId = h.app.events.find(h.guildId, event.id)!.table_id!;
    const record = h.app.blackjack.peek(tableId)!.record;
    expect(record.isPrivate).toBe(true);
    expect(h.app.blackjack.peek(tableId)!.state.seats).toHaveLength(0);

    // The first registered guest to sit becomes the host…
    const guestView = h.seen(await h.slash(guest, 'casino'))!;
    h.fd.clickRaw(guest, guestView, `evt:open:${event.id}`);
    await h.settle();
    await h.click(guest, guestView, 'Join the table');
    expect(h.app.blackjack.peek(tableId)!.record.ownerId).toBe(guest.id);

    // …but "My seat" never shows them the code: registration is the way in.
    const mySeat = h.seen(await h.click(guest, h.tablePanel(tableId), 'My seat'))!;
    expect(h.text(mySeat)).not.toContain(record.accessCode!);
    expect(h.text(mySeat)).not.toMatch(/share it with friends/);

    // An outsider (never invited, never registered) doesn't see the table in the browser…
    const list = h.seen(await h.slash(outsider, 'blackjack'))!;
    expect(h.text(list)).not.toContain('Invite only');
    // …and even pressing the table's join control directly (a forged id) with the code, passed on by
    // someone, the seat is refused.
    const modal = h.fd.clickRaw(outsider, list, `tbl:join:${tableId}`);
    await h.settle();
    const refused = h.seen(await h.submit(outsider, modal, { code: record.accessCode! }))!;
    expect(h.text(refused), h.text(refused)).toMatch(/register for the event/i);
    expect(h.app.events.registered(event.id, outsider.id)).toBe(false);
    expect(h.app.blackjack.tableOfUser(h.guildId, outsider.id)).toBeUndefined();
    expect(h.fd.log.some((r) => r.method === 'PUT' && r.route === `/channels/${record.threadId}/thread-members/${outsider.id}`)).toBe(false);
  });
});
