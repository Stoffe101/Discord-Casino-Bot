/**
 * The Broke Boy Buy-in end to end: Discord components → router → relief + Sosse lifecycle →
 * discord.js → the outbound channel guard (production rules, with its nickname exception) →
 * the fake Discord, which applies Discord's own nickname rules (Manage Nicknames, role
 * hierarchy, server owner) and records every nickname it actually stored.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DAY, HOUR, MINUTE, ManualClock } from '../../src/core/clock.js';
import type { Lease } from '../../src/domain/sosse-nicknames.js';
import { CasinoHarness } from '../harness/casino-harness.js';
import { FakeDiscord, type FakeMessage, type FakeUser } from '../harness/fake-discord.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function server(setup?: (fd: FakeDiscord, guildId: string) => void): FakeDiscord {
  const fd = new FakeDiscord();
  const guildId = fd.addGuild('Test Server');
  fd.addChannel(guildId, 'casino');
  fd.addChannel(guildId, 'general');
  setup?.(fd, guildId);
  return fd;
}

function casino(options: { discord?: FakeDiscord; dbPath?: string; clock?: ManualClock } = {}): CasinoHarness {
  const h = new CasinoHarness({ guard: true, nicknameGuild: true, discord: options.discord ?? server(), ...(options.dbPath ? { dbPath: options.dbPath } : {}), ...(options.clock ? { clock: options.clock } : {}) });
  cleanup.push(() => h.close());
  for (const [key, value] of Object.entries({ 'economy.startingBalance': 0, 'economy.passivePerHour': 0, 'economy.dailyReward': 0 })) {
    h.app.settings.set(h.guildId, key, value);
  }
  return h;
}

const leases = (h: CasinoHarness) => h.db.all<Lease>('SELECT * FROM relief_nicknames');
const reliefs = (h: CasinoHarness, user: FakeUser) => h.app.economy.ledgerPage(h.guildId, user.id, 50).filter((r) => r.type === 'emergency_relief');
const memberEdits = (h: CasinoHarness) => h.guard!.blocked.filter((b) => b.route.includes('/members/'));

async function consent(h: CasinoHarness, user: FakeUser): Promise<FakeMessage> {
  const wallet = h.seen(await h.slash(user, 'wallet'))!;
  return h.seen(await h.click(user, wallet, /become Sosse/))!;
}

/** Let the Sosse timer fire and wait for the restoration pass it started. */
async function expire(h: CasinoHarness, ms: number): Promise<void> {
  await h.advance(ms);
  await h.bot.nicknames.restoreDue();
}

describe('Broke Boy Buy-in: the Sosse nickname', () => {
  it('consent first, one payment, a real nickname change everyone sees, and the exact original back after an hour', async () => {
    const h = casino();
    const alice = h.user('Alice');
    const wallet = h.seen(await h.slash(alice, 'wallet'))!;
    expect(h.text(wallet)).toContain('The Broke Boy Buy-in');
    expect(h.text(wallet)).toContain('No name, no chips.');
    // No name, no chips: the Sosse claim is the only relief button in this server.
    expect(h.enabled(wallet)).toContain('Claim 50 & become Sosse');
    expect(h.enabled(wallet)).not.toContain('Claim 50 chips');
    const screen = h.seen(await h.click(alice, wallet, 'Claim 50 & become Sosse'))!;
    const text = h.text(screen);
    expect(text).toContain('real Discord nickname in this server');
    expect(text).toContain('**1 hour**');
    expect(text).toContain('your usual name (no server nickname)');
    expect(text).toContain('never your Discord username');
    expect(text).toContain('No name, no chips');
    expect(h.enabled(screen)).toEqual(['Claim 50 chips & become Sosse', 'Back to Wallet']);
    // Nothing happens before the player confirms.
    expect(h.balance(alice)).toBe(0);
    expect(h.fd.nickWrites).toEqual([]);

    const done = h.seen(await h.click(alice, screen, 'Claim 50 chips & become Sosse'))!;
    expect(h.balance(alice)).toBe(50);
    // The member record Discord stored, not just what the casino believes.
    expect(h.fd.users.get(alice.id)!.nick).toBe('Sosse');
    expect(h.fd.nickWrites).toEqual([[alice.id, 'Sosse']]);
    expect(h.text(done)).toContain('Discord confirmed it: you are now **Sosse**');
    expect(h.text(done)).toMatch(/Back to normal:\*\* <t:\d+:R>/);
    expect(h.text(done)).toMatch(/Next relief available <t:\d+:R>/);
    expect(leases(h)).toMatchObject([{ state: 'applied', original_nick: null, expires_at: h.clock.now() + HOUR }]);
    expect(memberEdits(h)).toEqual([]);
    // No public announcement: everything went to the player's private messages.
    expect([...h.fd.messages.values()].filter((m) => (m.flags & (1 << 6)) === 0 && /Sosse/.test(h.text(m)))).toEqual([]);

    await expire(h, HOUR - MINUTE);
    expect(h.fd.users.get(alice.id)!.nick).toBe('Sosse');
    await expire(h, MINUTE);
    expect(h.fd.users.get(alice.id)!.nick).toBeNull();
    expect(h.fd.nickWrites).toEqual([[alice.id, 'Sosse'], [alice.id, null]]);
    expect(leases(h)).toEqual([]);
    expect(reliefs(h, alice)).toHaveLength(1);
    expect(h.app.economy.reconcile()).toEqual([]);
    expect(h.fd.problems).toEqual([]);
  });

  it('a custom nickname with unusual characters comes back exactly', async () => {
    const h = casino();
    const alice = h.user('Alice');
    const original = 'Ä_*`x <@1> ~~y~~';
    h.fd.users.get(alice.id)!.nick = original;
    const screen = await consent(h, alice);
    expect(h.text(screen)).toContain('switches back to **Ä\\_\\*\\`x <@\u200b1\\> \\~\\~y\\~\\~**');
    await h.click(alice, screen, 'Claim 50 chips & become Sosse');
    expect(h.fd.users.get(alice.id)!.nick).toBe('Sosse');
    await expire(h, HOUR);
    expect(h.fd.users.get(alice.id)!.nick).toBe(original);
  });

  it('no name, no chips: a plain claim from a player who can be renamed pays nothing and shows the Sosse terms', async () => {
    const h = casino();
    const alice = h.user('Alice');
    const wallet = h.seen(await h.slash(alice, 'wallet'))!;
    // An old wallet's (or a forged) plain claim button.
    h.fd.clickRaw(alice, wallet, 'eco:relief');
    await h.settle();
    const reply = h.text(h.seen(h.fd.interactions.get([...h.fd.interactions.keys()].at(-1)!)!));
    expect(reply).toContain('Relief in this server comes with the name.');
    expect(reply).toContain('No name, no chips');
    expect(h.balance(alice)).toBe(0);
    expect(h.fd.nickWrites).toEqual([]);
    expect(leases(h)).toEqual([]);
  });

  it('when Discord cannot be asked, a plain claim pays nothing either, and the player can try again', async () => {
    const h = casino();
    const alice = h.user('Alice');
    const wallet = h.seen(await h.slash(alice, 'wallet'))!;
    h.fd.fault = (method, route) => (method === 'GET' && route.includes('/members/') ? { status: 503, body: { message: 'Service Unavailable', code: 0 } } : null);
    h.fd.clickRaw(alice, wallet, 'eco:relief');
    await h.settle();
    h.fd.fault = null;
    const reply = h.seen(h.fd.interactions.get([...h.fd.interactions.keys()].at(-1)!)!);
    expect(h.text(reply)).toContain('Discord did not answer');
    expect(h.enabled(reply)).toEqual(['Try again', 'Back to Wallet']);
    expect(h.balance(alice)).toBe(0);
    const again = h.seen(await h.click(alice, reply, 'Try again'))!;
    expect(h.enabled(again)).toEqual(['Claim 50 chips & become Sosse', 'Back to Wallet']);
  });

  it('players Discord won’t let the casino rename get the chips without the name: server owner, higher role, missing permission', async () => {
    let owner!: FakeUser;
    const cases: Array<[string, FakeDiscord, (h: CasinoHarness) => FakeUser, RegExp]> = [
      ['owner', server((fd, g) => { owner = fd.user('Owner'); fd.setOwner(g, owner); }), () => owner, /server owner/],
      ['high role', server(), (h) => { const u = h.user('Moderator'); h.fd.users.get(u.id)!.rank = 'high'; return u; }, /highest role is at or above/],
      ['permission', server((fd) => { fd.nicknamePermission = false; }), (h) => h.user('Alice'), /Manage Nicknames/],
    ];
    for (const [, fd, make, reason] of cases) {
      const h = casino({ discord: fd });
      const user = make(h);
      const screen = await consent(h, user);
      expect(h.text(screen)).toMatch(reason);
      expect(h.text(screen)).toContain('your **50 chips** come without it');
      expect(h.enabled(screen)).toEqual(['Claim 50 chips', 'Back to Wallet']);
      // Even a confirm button sent anyway pays nothing and changes nothing.
      const forged = h.seen(await (async () => { h.fd.clickRaw(user, screen, `eco:sossego:${user.id}:60:${Math.floor(h.clock.now() / 1000)}`); await h.settle(); return h.fd.interactions.get([...h.fd.interactions.keys()].at(-1)!)!; })());
      expect(h.text(forged)).toMatch(reason);
      expect(h.balance(user)).toBe(0);
      await h.click(user, screen, 'Claim 50 chips');
      expect(h.balance(user)).toBe(50);
      expect(h.fd.nickWrites).toEqual([]);
      expect(leases(h)).toEqual([]);
    }
  });

  it('duplicate and concurrent confirmations pay once and change the nickname once', async () => {
    const h = casino();
    const alice = h.user('Alice');
    const screen = await consent(h, alice);
    const confirm = h.buttons(screen).find((b) => b.label === 'Claim 50 chips & become Sosse')!.custom_id!;
    h.fd.click(alice, screen, 'Claim 50 chips & become Sosse');
    h.fd.click(alice, screen, 'Claim 50 chips & become Sosse');
    h.fd.click(alice, screen, 'Claim 50 chips & become Sosse');
    await h.settle();
    expect(h.balance(alice)).toBe(50);
    expect(reliefs(h, alice)).toHaveLength(1);
    expect(h.fd.nickWrites).toEqual([[alice.id, 'Sosse']]);
    expect(leases(h)).toMatchObject([{ original_nick: null }]);
    // Cooldown: the wallet offers nothing more, and the old confirm button pays nothing.
    const wallet = h.seen(await h.slash(alice, 'wallet'))!;
    expect(h.enabled(wallet).filter((label) => /Sosse|Claim 50/.test(label))).toEqual([]);
    h.app.economy.adminAdjust({ guildId: h.guildId, userId: alice.id, actorId: 'admin', reason: 'test', amount: -50 });
    h.fd.clickRaw(alice, screen, confirm);
    await h.settle();
    expect(h.balance(alice)).toBe(0);
    expect(reliefs(h, alice)).toHaveLength(1);
  });

  it('every relief rule still applies: committed chips, rewards to collect, a recent gift', async () => {
    const h = casino();
    const { economy } = h.app;
    const stack = h.user('Stack');
    economy.ensurePlayer(h.guildId, stack.id);
    economy.adminAdjust({ guildId: h.guildId, userId: stack.id, actorId: 'admin', reason: 'test', amount: 20 });
    economy.reserve({ guildId: h.guildId, userId: stack.id, contextId: 'poker-table', game: 'poker', key: 'buyin', amount: 20 });
    const giver = h.user('Giver');
    const friend = h.user('Friend');
    economy.ensurePlayer(h.guildId, giver.id);
    economy.ensurePlayer(h.guildId, friend.id);
    await h.advance(DAY);
    economy.adminAdjust({ guildId: h.guildId, userId: giver.id, actorId: 'admin', reason: 'test', amount: 10 });
    economy.gift(h.guildId, giver.id, friend.id, 10, 'gift-1');
    const waiting = h.user('Waiting');
    economy.ensurePlayer(h.guildId, waiting.id);
    for (const [user, reason] of [[stack, /no committed chips/], [giver, /last outgoing gift/]] as const) {
      const wallet = h.seen(await h.slash(user, 'wallet'))!;
      expect(h.enabled(wallet)).not.toContain('Claim 50 & become Sosse');
      const reply = h.seen(await (async () => { h.fd.clickRaw(user, wallet, 'eco:sosse'); await h.settle(); return h.fd.interactions.get([...h.fd.interactions.keys()].at(-1)!)!; })());
      expect(h.text(reply)).toMatch(reason);
    }
    h.app.settings.set(h.guildId, 'economy.dailyReward', 100);
    const wallet = h.seen(await h.slash(waiting, 'wallet'))!;
    expect(h.enabled(wallet)).not.toContain('Claim 50 & become Sosse');
    expect(h.fd.nickWrites).toEqual([]);
    expect(leases(h)).toEqual([]);
  });

  it('forged, stale, outdated and other players’ buttons change no nickname and pay nothing', async () => {
    const h = casino();
    const alice = h.user('Alice');
    const bob = h.user('Bob');
    await h.slash(alice, 'wallet');
    const bobWallet = h.seen(await h.slash(bob, 'wallet'))!;
    const now = Math.floor(h.clock.now() / 1000);
    const last = async (user: FakeUser, message: FakeMessage, id: string) => {
      h.fd.clickRaw(user, message, id);
      await h.settle();
      return h.text(h.seen(h.fd.interactions.get([...h.fd.interactions.keys()].at(-1)!)!));
    };
    // Someone else's confirm button: the target is always the player who clicks.
    expect(await last(bob, bobWallet, `eco:sossego:${alice.id}:60:${now}`)).toMatch(/your own wallet/);
    // A consent screen older than 10 minutes, or one that showed another duration: consent again.
    expect(await last(bob, bobWallet, `eco:sossego:${bob.id}:60:${now - 20 * 60}`)).toMatch(/timed out/);
    expect(await last(bob, bobWallet, `eco:sossego:${bob.id}:30:${now}`)).toMatch(/duration just changed/);
    // The two-step button of the earlier build.
    expect(await last(bob, bobWallet, `eco:nickname:${bob.id}`)).toMatch(/older version/);
    expect(h.balance(alice)).toBe(0);
    expect(h.balance(bob)).toBe(0);
    expect(h.fd.nickWrites).toEqual([]);
    // And a nickname change no lifecycle authorized is refused by the guard before it reaches Discord.
    const guild = h.bot.client.guilds.cache.get(h.guildId)!;
    await expect(guild.members.edit(bob.id, { nick: 'Hacked' })).rejects.toThrow(/blocked/);
    await expect(guild.members.edit(bob.id, { nick: 'Sosse' })).rejects.toThrow(/blocked/);
    expect(h.fd.nickWrites).toEqual([]);
  });

  it('a nickname the player sets during the hour is left alone', async () => {
    const h = casino();
    const alice = h.user('Alice');
    await h.click(alice, await consent(h, alice), 'Claim 50 chips & become Sosse');
    h.fd.users.get(alice.id)!.nick = 'Self-chosen';
    await expire(h, HOUR);
    expect(h.fd.users.get(alice.id)!.nick).toBe('Self-chosen');
    expect(h.fd.nickWrites).toEqual([[alice.id, 'Sosse']]);
    expect(leases(h)).toEqual([]);
  });

  it('switching the option off stops new claims but still restores, and the admin screen shows what is pending', async () => {
    const h = casino();
    const alice = h.user('Alice');
    const bob = h.user('Bob');
    const admin = h.user('Admin', true);
    h.fd.users.get(alice.id)!.nick = 'Al';
    await h.click(alice, await consent(h, alice), 'Claim 50 chips & become Sosse');
    const panel = h.seen(await h.slash(admin, 'casinoadmin', { subcommand: 'panel' }))!;
    const sosse = h.seen(await h.click(admin, panel, 'Sosse nicknames'))!;
    expect(h.text(sosse)).toContain('New claims are **on** · lasts 1 hour');
    expect(h.text(sosse)).toContain('✅ The casino has the Manage Nicknames permission');
    expect(h.text(sosse)).toContain('Members with these roles cannot be renamed: Moderator');
    expect(h.text(sosse)).toContain(`<@${alice.id}> · active · back <t:`);
    h.app.settings.set(h.guildId, 'economy.reliefNickname', false);
    const wallet = h.seen(await h.slash(bob, 'wallet'))!;
    expect(h.enabled(wallet)).not.toContain('Claim 50 & become Sosse');
    expect(h.enabled(wallet)).toContain('Claim as Sosse'); // the casino title only
    await expire(h, HOUR);
    expect(h.fd.users.get(alice.id)!.nick).toBe('Al');
    expect(leases(h)).toEqual([]);
  });

  it('a restoration Discord refuses is retried with backoff and shown to admins, then restored', async () => {
    const h = casino();
    const alice = h.user('Alice');
    const admin = h.user('Admin', true);
    await h.click(alice, await consent(h, alice), 'Claim 50 chips & become Sosse');
    h.fd.users.get(alice.id)!.rank = 'high'; // an admin gave Alice a role above the casino's
    await expire(h, HOUR);
    expect(leases(h)).toMatchObject([{ state: 'failing', attempts: 1 }]);
    const panel = h.seen(await h.slash(admin, 'casinoadmin', { subcommand: 'panel' }))!;
    const sosse = h.seen(await h.click(admin, panel, 'Sosse nicknames'))!;
    expect(h.text(sosse)).toMatch(/restore failing · retry <t:\d+:R> · 1 attempt/);
    h.fd.users.get(alice.id)!.rank = 'member';
    const retried = h.seen(await h.click(admin, sosse, 'Retry failed restorations'))!;
    expect(h.text(retried)).toContain('Retried 1 restoration');
    expect(h.fd.users.get(alice.id)!.nick).toBeNull();
    expect(leases(h)).toEqual([]);
  });
});

describe('Broke Boy Buy-in across restarts', () => {
  function tempDb(): string {
    const dir = mkdtempSync(join(tmpdir(), 'casino-sosse-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, 'casino.db');
  }

  it('an unconfirmed change (Discord kept failing) is reported honestly, and closed after a restart without a write', async () => {
    const fd = server();
    const dbPath = tempDb();
    const clock = new ManualClock(Date.now());
    const first = casino({ discord: fd, dbPath, clock });
    const alice = first.user('Alice');
    const screen = await consent(first, alice);
    fd.fault = (method, route) => (method === 'PATCH' && route.includes('/members/') ? { status: 503, body: { message: 'Service Unavailable', code: 0 } } : null);
    const done = first.seen(await first.click(alice, screen, 'Claim 50 chips & become Sosse'))!;
    fd.fault = null;
    expect(first.text(done)).toContain('Discord has not confirmed the change yet');
    expect(first.text(done)).not.toContain('you are now **Sosse**');
    expect(first.balance(alice)).toBe(50);
    expect(leases(first)).toMatchObject([{ state: 'pending' }]);
    const { expires_at } = leases(first)[0]!;
    await first.close();
    cleanup.pop();
    const second = casino({ discord: fd, dbPath, clock });
    await second.boot();
    expect(leases(second)).toMatchObject([{ state: 'pending', expires_at }]);
    await expire(second, HOUR);
    expect(fd.nickWrites).toEqual([]);
    expect(leases(second)).toEqual([]);
  });

  it('a restoration that failed is finished by the restarted bot at the stored times', async () => {
    const fd = server();
    const dbPath = tempDb();
    const clock = new ManualClock(Date.now());
    const first = casino({ discord: fd, dbPath, clock });
    const alice = first.user('Alice');
    await first.click(alice, await consent(first, alice), 'Claim 50 chips & become Sosse');
    const { expires_at } = leases(first)[0]!;
    fd.fault = (method, route) => (method === 'PATCH' && route.includes('/members/') ? { status: 503, body: { message: 'Service Unavailable', code: 0 } } : null);
    await expire(first, HOUR);
    fd.fault = null;
    expect(leases(first)).toMatchObject([{ state: 'failing', expires_at }]);
    expect(fd.users.get(alice.id)!.nick).toBe('Sosse');
    await first.close();
    cleanup.pop();
    clock.advance(10 * MINUTE); // offline past the retry time
    const second = casino({ discord: fd, dbPath, clock });
    await second.boot();
    await second.bot.idle();
    await second.bot.nicknames.restoreDue();
    expect(fd.users.get(alice.id)!.nick).toBeNull();
    expect(leases(second)).toEqual([]);
    expect(second.app.economy.reconcile()).toEqual([]);
  });
});
