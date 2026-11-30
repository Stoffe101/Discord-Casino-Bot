/**
 * Release audit: lobby sync paths that bypass the per-guild lobby queue.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CasinoHarness } from '../harness/casino-harness.js';

describe('release audit: lobby', () => {
  let h: CasinoHarness;
  afterEach(async () => h.close());

  function lobbies(): number {
    return h.fd.channelMessages(h.casino).filter((m) => h.text(m).includes('Welcome to')).length;
  }

  it('admin "Refresh lobby" re-posts a lobby whose message was deleted', async () => {
    h = new CasinoHarness();
    const admin = h.user('Admin', true);
    await h.boot();
    const lobby = h.lobby()!;
    expect(lobby).toBeTruthy();
    lobby.deleted = true; // a moderator deleted it
    const panel = h.seen(await h.slash(admin, 'casinoadmin', { subcommand: 'panel' }))!;
    await h.click(admin, panel, 'Refresh lobby');
    expect(h.text(panel)).toContain('Lobby refreshed');
    expect(h.lobby()?.deleted).toBeFalsy(); // a fresh lobby replaced the deleted one
    expect(lobbies()).toBe(1);
  });

  it('setup racing a queued lobby refresh still leaves exactly one lobby', async () => {
    h = new CasinoHarness();
    const admin = h.user('Admin', true);
    await h.boot();
    h.lobby()!.deleted = true;
    h.app.settings.set(h.guildId, 'casinoName', 'The Emerald Room II'); // the lobby has changed since it was shown
    // An admin re-runs setup in the casino channel while a debounced refresh comes due.
    h.fd.slash(admin, h.casino, 'casinoadmin', { subcommand: 'setup' });
    h.bot.requestLobby(h.guildId, 0);
    await h.settle();
    expect(lobbies()).toBe(1);
    // The one lobby is the recorded one.
    const stored = h.app.settings.lobby(h.guildId).messageId;
    expect(h.fd.channelMessages(h.casino).filter((m) => h.text(m).includes('Welcome to') && m.id !== stored)).toHaveLength(0);
  });
});
