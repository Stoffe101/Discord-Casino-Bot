/**
 * Audit: the Sosse option of the relief fund (the Broke Boy Buy-in) — the casino title and the
 * real, consented, temporary server nickname, with its persisted lifecycle and restoration.
 *
 * Service level, against a fake member API (tests/integration/broke-boy-buy-in.test.ts drives the
 * same flow through Discord components, the outbound guard and discord.js).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CasinoApp } from '../src/app/casino-app.js';
import { DAY, HOUR, MINUTE, ManualClock } from '../src/core/clock.js';
import { silentLogger } from '../src/core/logger.js';
import { ManualScheduler } from '../src/core/scheduler.js';
import { Database } from '../src/db/database.js';
import { CasinoBot } from '../src/discord/bot.js';
import { SosseNicknames, type Lease, type NicknameBlock, type NicknameMembers } from '../src/domain/sosse-nicknames.js';
import { CasinoHarness } from './harness/casino-harness.js';

const G = '100000000000000001';
const OTHER = '100000000000000002';
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

type Failure = 'refuse' | 'lost' | 'timeout' | 'ratelimit' | 'gone' | null;

class FakeMembers implements NicknameMembers {
  readonly members = new Map<string, { value: string | null; manageable: boolean; blocked?: NicknameBlock }>();
  readonly writes: Array<[string, string | null]> = [];
  /** refuse: Discord answers 403 and changes nothing. lost: the change lands but the answer is lost.
   *  timeout: no answer and no change. ratelimit: 429, no change. gone: 404 Unknown Member. */
  failure: Failure = null;
  lookups = 0;
  lookupFails = false;

  async lookup(_guildId: string, userId: string) {
    this.lookups++;
    if (this.lookupFails) throw new Error('fetch failed');
    const member = this.members.get(userId);
    if (!member) return null;
    return {
      nickname: member.value,
      manageable: member.manageable,
      ...(member.blocked ? { blocked: member.blocked } : {}),
      setNickname: async (value: string | null) => {
        const failure = this.failure;
        if (failure === 'refuse') throw Object.assign(new Error('Missing Permissions'), { status: 403, code: 50013 });
        if (failure === 'ratelimit') throw Object.assign(new Error('You are being rate limited'), { status: 429 });
        if (failure === 'gone') throw Object.assign(new Error('Unknown Member'), { status: 404, code: 10007 });
        if (failure === 'timeout') throw new Error('socket hang up');
        member.value = value;
        this.writes.push([userId, value]);
        if (failure === 'lost') throw new Error('socket hang up after the write');
      },
    };
  }
}

function setup(options: { nickname?: boolean; title?: boolean; approved?: string } = {}) {
  const db = new Database(':memory:');
  db.migrate();
  const clock = new ManualClock();
  const scheduler = new ManualScheduler(clock);
  const app = new CasinoApp({ db, clock, logger: silentLogger, scheduler });
  cleanup.push(() => db.close(), () => app.shutdown());
  for (const [key, value] of Object.entries({
    'economy.startingBalance': 0, 'economy.passivePerHour': 0, 'economy.dailyReward': 0,
    'economy.reliefNickname': options.nickname ?? true, 'economy.reliefTitle': options.title ?? true,
  })) app.settings.set(G, key, value);
  const fake = new FakeMembers();
  const service = new SosseNicknames(app, options.approved ?? G, fake);
  /** A broke player who is a member with this nickname. */
  const player = (id: string, nick: string | null = 'Original', manageable = true) => {
    app.economy.ensurePlayer(G, id);
    fake.members.set(id, { value: nick, manageable });
    return id;
  };
  return { app, db, clock, scheduler, fake, service, player };
}

const leases = (app: CasinoApp) => app.db.all<Lease>('SELECT * FROM relief_nicknames');
const reliefs = (app: CasinoApp, id: string) => app.economy.ledgerPage(G, id, 50).filter((row) => row.type === 'emergency_relief');

describe('consent and enablement', () => {
  it('is offered only in the authorized server, with the Sosse option and nickname on, while the casino is open', () => {
    const { app, service } = setup({ nickname: false });
    expect(service.offered(G)).toBe(false);
    app.settings.set(G, 'economy.reliefNickname', true);
    expect(service.offered(G)).toBe(true);
    expect(service.offered(OTHER)).toBe(false);
    app.settings.set(G, 'economy.reliefTitle', false);
    expect(service.offered(G)).toBe(false);
    app.settings.set(G, 'economy.reliefTitle', true);
    app.settings.set(G, 'enabled', false);
    expect(service.offered(G)).toBe(false);
    app.settings.set(G, 'enabled', true);
    // No authorized server in the deployment: never offered, whatever the server's settings say.
    expect(new SosseNicknames(app, '', new FakeMembers()).offered(G)).toBe(false);
  });

  it('a plain claim never touches the nickname, and the title-only option writes no nickname record', async () => {
    const { app, fake } = setup();
    app.economy.ensurePlayer(G, 'plain');
    fake.members.set('plain', { value: 'Plain', manageable: true });
    app.economy.claimRelief(G, 'plain', false);
    expect(app.economy.requirePlayer(G, 'plain')).toMatchObject({ balance: 50, relief_title_until: null });
    app.economy.ensurePlayer(G, 'titled');
    app.economy.claimRelief(G, 'titled', true);
    expect(app.economy.requirePlayer(G, 'titled').relief_title_until).toBe(app.clock.now() + HOUR);
    expect(fake.writes).toEqual([]);
    expect(leases(app)).toEqual([]);
  });

  it('refuses before paying anything when the nickname cannot work: disabled, other server, owner, hierarchy, permission, not a member, Discord down', async () => {
    const { app, fake, service, player } = setup();
    player('owner', 'Boss', false);
    fake.members.get('owner')!.blocked = 'owner';
    player('high', 'Mod', false);
    player('noperm', 'N', false);
    fake.members.get('noperm')!.blocked = 'permission';
    app.economy.ensurePlayer(G, 'gone');
    await expect(service.claim(G, 'owner')).rejects.toThrow(/server owner/);
    await expect(service.claim(G, 'high')).rejects.toThrow(/highest role/);
    await expect(service.claim(G, 'noperm')).rejects.toThrow(/Manage Nicknames/);
    await expect(service.claim(G, 'gone')).rejects.toThrow(/member of this server/);
    await expect(service.claim(OTHER, 'high')).rejects.toThrow(/switched off/);
    fake.lookupFails = true;
    player('a');
    await expect(service.claim(G, 'a')).rejects.toThrow(/did not answer/);
    fake.lookupFails = false;
    app.settings.set(G, 'economy.reliefNickname', false);
    await expect(service.claim(G, 'a')).rejects.toThrow(/switched off/);
    for (const id of ['owner', 'high', 'noperm', 'gone', 'a']) expect(app.economy.requirePlayer(G, id).balance).toBe(0);
    expect(fake.writes).toEqual([]);
    expect(leases(app)).toEqual([]);
    expect(app.economy.reconcile()).toEqual([]);
  });

  it('keeps every relief rule: an ineligible player gets the relief message and no nickname', async () => {
    const { app, fake, service, player } = setup();
    player('rich');
    app.economy.adminAdjust({ guildId: G, userId: 'rich', actorId: 'admin', reason: 'test', amount: 100 });
    await expect(service.claim(G, 'rich')).rejects.toThrow(/cannot afford any open game/);
    player('a');
    await service.claim(G, 'a');
    app.economy.adminAdjust({ guildId: G, userId: 'a', actorId: 'admin', reason: 'test', amount: -50 });
    await expect(service.claim(G, 'a')).rejects.toThrow(/still Sosse|recently received relief/);
    expect(fake.writes).toEqual([['a', 'Sosse']]);
    expect(reliefs(app, 'a')).toHaveLength(1);
  });
});

describe('lifecycle', () => {
  it('saves the exact original (null) before the change, applies Sosse, restores at the 60-minute expiry and not before', async () => {
    const { app, clock, scheduler, fake, service, player } = setup();
    player('a', null);
    const claim = await service.claim(G, 'a');
    expect(claim).toMatchObject({ nickname: 'applied', until: clock.now() + HOUR });
    expect(claim.ledger).toMatchObject({ type: 'emergency_relief', amount: 50 });
    expect(leases(app)).toMatchObject([{ user_id: 'a', original_nick: null, nickname: 'Sosse', state: 'applied', relief_ref: claim.ledger.id, consented_at: clock.now(), applied_at: clock.now(), expires_at: claim.until }]);
    expect(app.economy.requirePlayer(G, 'a').relief_title_until).toBe(claim.until);
    // The expiry timer is armed for exactly the stored expiry.
    expect(scheduler.nextAt('sosse:restore')).toBe(claim.until);
    clock.advance(HOUR - 1);
    await service.restoreDue();
    expect(fake.members.get('a')!.value).toBe('Sosse');
    clock.advance(1);
    scheduler.runDue();
    await service.restoreDue();
    expect(fake.writes).toEqual([['a', 'Sosse'], ['a', null]]);
    expect(leases(app)).toEqual([]);
    expect(app.economy.reconcile()).toEqual([]);
  });

  it('follows the admin-configured duration', async () => {
    const { app, clock, service, player } = setup();
    app.settings.set(G, 'economy.sosseMinutes', 15);
    player('a');
    expect((await service.claim(G, 'a')).until).toBe(clock.now() + 15 * MINUTE);
  });

  it('restores unusual originals byte for byte', async () => {
    const { clock, fake, service, player } = setup();
    for (const [id, nick] of [['a', '  _Ä*b`c '], ['b', 'Ελβις 🎰 <@123> @everyone'], ['c', 'x'.repeat(32)]] as const) {
      player(id, nick);
      await service.claim(G, id);
    }
    clock.advance(HOUR);
    await service.restoreDue();
    expect(fake.members.get('a')!.value).toBe('  _Ä*b`c ');
    expect(fake.members.get('b')!.value).toBe('Ελβις 🎰 <@123> @everyone');
    expect(fake.members.get('c')!.value).toBe('x'.repeat(32));
  });

  it('a player already called Sosse gets the chips, and nothing is changed or restored', async () => {
    const { app, clock, fake, service, player } = setup();
    player('a', 'Sosse');
    expect(await service.claim(G, 'a')).toMatchObject({ nickname: 'already' });
    expect(app.economy.requirePlayer(G, 'a').balance).toBe(50);
    expect(leases(app)).toEqual([]);
    clock.advance(HOUR);
    await service.restoreDue();
    expect(fake.writes).toEqual([]);
    expect(fake.members.get('a')!.value).toBe('Sosse');
  });

  it('when Discord refuses, the chips stay paid exactly once, the nickname is untouched and nothing is restored', async () => {
    const { app, clock, fake, service, player } = setup();
    player('a');
    fake.failure = 'refuse';
    const claim = await service.claim(G, 'a');
    expect(claim).toMatchObject({ nickname: 'refused' });
    expect(claim.detail).toMatch(/permission/);
    expect(app.economy.requirePlayer(G, 'a').balance).toBe(50);
    expect(leases(app)).toMatchObject([{ state: 'refused', original_nick: 'Original' }]);
    fake.failure = null;
    // No second payment and no second try through the same claim.
    await expect(service.claim(G, 'a')).rejects.toThrow(/cannot afford|recently received/);
    expect(service.authorizes(G, 'a', 'Sosse')).not.toBeNull();
    clock.advance(HOUR);
    await service.restoreDue();
    expect(fake.writes).toEqual([]);
    expect(leases(app)).toEqual([]);
    expect(reliefs(app, 'a')).toHaveLength(1);
  });

  it('a change that landed but whose answer was lost is confirmed by a fresh read, and restored on time', async () => {
    const { clock, fake, service, player } = setup();
    player('a');
    fake.failure = 'lost';
    expect(await service.claim(G, 'a')).toMatchObject({ nickname: 'applied' });
    fake.failure = null;
    clock.advance(HOUR);
    await service.restoreDue();
    expect(fake.writes).toEqual([['a', 'Sosse'], ['a', 'Original']]);
  });

  it('an unanswered change is reported as unconfirmed, never as done, and is closed at expiry without a write', async () => {
    const { app, clock, fake, service, player } = setup();
    player('a');
    fake.failure = 'timeout';
    expect(await service.claim(G, 'a')).toMatchObject({ nickname: 'uncertain' });
    expect(leases(app)).toMatchObject([{ state: 'pending', original_nick: 'Original' }]);
    fake.failure = null;
    clock.advance(HOUR);
    await service.restoreDue();
    expect(fake.writes).toEqual([]);
    expect(fake.members.get('a')!.value).toBe('Original');
    expect(leases(app)).toEqual([]);
  });

  it('leaves a nickname the player or an admin set during the hour alone', async () => {
    const { app, clock, fake, service, player } = setup();
    player('a');
    await service.claim(G, 'a');
    fake.members.get('a')!.value = 'Changed by the player';
    clock.advance(HOUR);
    await service.restoreDue();
    expect(fake.members.get('a')!.value).toBe('Changed by the player');
    expect(fake.writes).toEqual([['a', 'Sosse']]);
    expect(leases(app)).toEqual([]);
  });

  it('duplicate and concurrent claims pay once, write once, and never save Sosse as the original', async () => {
    const { app, fake, service, player } = setup();
    player('a', 'A');
    const results = await Promise.allSettled([service.claim(G, 'a'), service.claim(G, 'a'), service.claim(G, 'a')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(fake.writes).toEqual([['a', 'Sosse']]);
    expect(reliefs(app, 'a')).toHaveLength(1);
    expect(leases(app)).toMatchObject([{ original_nick: 'A' }]);
  });

  it('while a Sosse nickname is still active (duration longer than the cooldown) a new Sosse claim is refused; plain relief still works', async () => {
    const { app, clock, fake, service, player } = setup();
    app.settings.set(G, 'economy.reliefCooldownHours', 1);
    app.settings.set(G, 'economy.sosseMinutes', 180);
    player('a', 'A');
    const first = await service.claim(G, 'a');
    clock.advance(HOUR);
    app.economy.adminAdjust({ guildId: G, userId: 'a', actorId: 'admin', reason: 'test', amount: -50 });
    expect((await service.offer(G, 'a'))).toMatchObject({ available: false, reason: 'active', until: first.until });
    await expect(service.claim(G, 'a')).rejects.toThrow(/still Sosse/);
    app.economy.claimRelief(G, 'a', false);
    expect(leases(app)).toMatchObject([{ original_nick: 'A', expires_at: first.until }]);
    expect(fake.writes).toEqual([['a', 'Sosse']]);
  });

  it('restores after the approval was withdrawn or moved to another server, and after the option was switched off', async () => {
    const { app, clock, fake, service, player } = setup();
    player('a');
    await service.claim(G, 'a');
    app.settings.set(G, 'economy.reliefNickname', false);
    clock.advance(HOUR);
    await new SosseNicknames(app, OTHER, fake).restoreDue();
    expect(fake.members.get('a')!.value).toBe('Original');
    expect(leases(app)).toEqual([]);
    void service;
  });
});

describe('failures and retries', () => {
  it('retries a denied restoration with backoff, without spamming, and waits for an admin after 7 days', async () => {
    const { app, clock, fake, service, player } = setup();
    player('a');
    await service.claim(G, 'a');
    clock.advance(HOUR);
    fake.members.get('a')!.manageable = false;
    const lookups = () => fake.lookups;
    await service.restoreDue();
    expect(leases(app)).toMatchObject([{ state: 'failing', attempts: 1, retry_at: clock.now() + MINUTE }]);
    expect(leases(app)[0]!.last_error).toMatch(/role/);
    const before = lookups();
    await service.restoreDue(); // not due yet: no Discord call
    expect(lookups()).toBe(before);
    for (const minutes of [1, 5, 15, 60, 180]) {
      clock.advance(minutes * MINUTE);
      await service.restoreDue();
    }
    expect(leases(app)).toMatchObject([{ state: 'failing', attempts: 6, retry_at: clock.now() + 360 * MINUTE }]);
    clock.advance(7 * DAY);
    await service.restoreDue();
    expect(leases(app)).toMatchObject([{ state: 'abandoned' }]);
    const stuck = lookups();
    clock.advance(DAY);
    await service.restoreDue();
    expect(lookups()).toBe(stuck);
    // An admin fixed the role order and retries: restored, and the original was never lost.
    fake.members.get('a')!.manageable = true;
    expect(await service.retryNow(G)).toBe(1);
    expect(fake.members.get('a')!.value).toBe('Original');
    expect(leases(app)).toEqual([]);
  });

  it('a rate-limited or failed restoration is retried later; a member who left is closed without a write', async () => {
    const { app, clock, fake, service, player } = setup();
    player('a');
    player('b');
    player('c');
    for (const id of ['a', 'b', 'c']) await service.claim(G, id);
    clock.advance(HOUR);
    fake.members.delete('b');
    fake.failure = 'ratelimit';
    await service.restoreDue();
    expect(leases(app).map((l) => [l.user_id, l.state])).toEqual([['a', 'failing'], ['c', 'failing']]);
    fake.failure = 'gone';
    clock.advance(MINUTE);
    await service.restoreDue();
    expect(leases(app)).toEqual([]);
    expect(fake.writes.filter(([, v]) => v !== 'Sosse')).toEqual([]);
  });

  it('one restoration pass at a time: concurrent passes make a single write', async () => {
    const { clock, fake, service, player } = setup();
    player('a');
    await service.claim(G, 'a');
    clock.advance(HOUR);
    await Promise.all([service.restoreDue(), service.restoreDue(), service.restoreDue()]);
    expect(fake.writes).toEqual([['a', 'Sosse'], ['a', 'Original']]);
  });

  it('restores in bounded batches', async () => {
    const { app, clock, scheduler, fake, service } = setup();
    for (let n = 0; n < 13; n++) {
      app.economy.ensurePlayer(G, 'p' + n);
      fake.members.set('p' + n, { value: null, manageable: true });
      await service.claim(G, 'p' + n);
    }
    clock.advance(HOUR);
    await service.restoreDue();
    expect(leases(app)).toHaveLength(3);
    expect(scheduler.nextAt('sosse:restore')).toBe(clock.now() + 2_000);
    clock.advance(2_000);
    await service.restoreDue();
    expect(leases(app)).toEqual([]);
  });
});

describe('outbound guard authority', () => {
  it('authorizes only Sosse right after the consented claim, or the saved original; nothing else, no one else', async () => {
    const { app, clock, fake, service, player } = setup();
    expect(service.authorizes(G, 'a', 'Sosse')).toMatch(/no Sosse nickname record/);
    player('a', 'Original');
    fake.failure = 'timeout';
    await service.claim(G, 'a'); // stays 'pending': Sosse may still be sent (discord.js retries)
    expect(service.authorizes(G, 'a', 'Sosse')).toBeNull();
    expect(service.authorizes(G, 'a', 'Original')).toBeNull();
    expect(service.authorizes(G, 'a', 'Hacked')).toMatch(/only Sosse or/);
    expect(service.authorizes(G, 'a', null)).toMatch(/only Sosse or/);
    expect(service.authorizes(G, 'b', 'Sosse')).toMatch(/no Sosse nickname record/);
    expect(service.authorizes(OTHER, 'a', 'Sosse')).toMatch(/no Sosse nickname record/);
    app.db.run("UPDATE relief_nicknames SET state = 'applied'");
    expect(service.authorizes(G, 'a', 'Sosse')).toMatch(/only applied once/);
    expect(service.authorizes(G, 'a', 'Original')).toBeNull();
    app.db.run("UPDATE relief_nicknames SET state = 'pending'");
    clock.advance(HOUR);
    expect(service.authorizes(G, 'a', 'Sosse')).toMatch(/only applied once/);
    fake.failure = null;
    await service.restoreDue();
    expect(service.authorizes(G, 'a', 'Original')).toMatch(/no Sosse nickname record/);
  });
});

describe('restarts', () => {
  const instant = { frameDelayMs: 0, dealFrameMs: 0, spinFrameMs: 0, animationScale: 0, tableMinIntervalMs: 0, wheelMinIntervalMs: 0, lobbyDebounceMs: 0 };

  function tempDb(): string {
    const dir = mkdtempSync(join(tmpdir(), 'casino-audit-sosse-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, 'casino.db');
  }

  it('a crash between saving the record and Discord answering is resolved at expiry, either way', async () => {
    const { app, db, clock, fake, player } = setup();
    player('landed');
    player('lost');
    // What a crash leaves behind: the paid claim and a 'pending' record, the Discord answer never seen.
    for (const id of ['landed', 'lost']) {
      const entry = app.economy.claimRelief(G, id, true, clock.now() + HOUR);
      db.run(`INSERT INTO relief_nicknames (guild_id, user_id, original_nick, nickname, state, relief_ref, consented_at, expires_at)
        VALUES (?, ?, 'Original', 'Sosse', 'pending', ?, ?, ?)`, [G, id, entry.id, clock.now(), clock.now() + HOUR]);
    }
    fake.members.get('landed')!.value = 'Sosse';
    clock.advance(HOUR);
    const restarted = new SosseNicknames(app, G, fake);
    await restarted.start();
    expect(fake.members.get('landed')!.value).toBe('Original');
    expect(fake.members.get('lost')!.value).toBe('Original');
    expect(fake.writes).toEqual([['landed', 'Original']]);
    expect(leases(app)).toEqual([]);
  });

  it('a restoration that failed before a restart is retried after it, at the stored retry time, with the stored expiry', async () => {
    const { app, clock, fake, service, player } = setup();
    player('a');
    const { until } = await service.claim(G, 'a');
    clock.advance(HOUR);
    fake.failure = 'timeout';
    await service.restoreDue();
    fake.failure = null;
    const restarted = new SosseNicknames(app, G, fake);
    await restarted.start();
    expect(leases(app)).toMatchObject([{ state: 'failing', expires_at: until }]);
    clock.advance(MINUTE);
    await restarted.restoreDue();
    expect(fake.members.get('a')!.value).toBe('Original');
  });

  it('a full bot restart restores a nickname that expired while it was offline, on its first start-up', async () => {
    const fake = new FakeMembers();
    const dbPath = tempDb();
    const clock = new ManualClock();
    const first = new CasinoHarness({ guard: false, nicknameMembers: fake, dbPath, clock });
    first.app.settings.set(first.guildId, 'economy.startingBalance', 0);
    first.app.settings.set(first.guildId, 'economy.passivePerHour', 0);
    first.app.settings.set(first.guildId, 'economy.dailyReward', 0);
    const user = first.user('Alice');
    first.app.economy.ensurePlayer(first.guildId, user.id);
    fake.members.set(user.id, { value: 'Alice original', manageable: true });
    const { until } = await first.bot.nicknames.claim(first.guildId, user.id);
    await first.close();
    clock.advance(3 * HOUR); // offline past the expiry
    const db = new Database(dbPath);
    db.migrate();
    const app = new CasinoApp({ db, clock, logger: silentLogger, scheduler: new ManualScheduler(clock) });
    expect(db.get<{ expires_at: number }>('SELECT expires_at FROM relief_nicknames')!.expires_at).toBe(until);
    // The approval was withdrawn in the meantime: restoration does not depend on it.
    const bot = new CasinoBot(app, silentLogger, { guard: null, nicknameMembers: fake, animations: false, timing: instant, makeRequest: first.fd.makeRequest as never });
    first.fd.attach(bot.client);
    cleanup.push(() => db.close(), () => app.shutdown(), () => bot.stop());
    await bot.onReady('Emerald Room#0000');
    await bot.idle();
    expect(fake.members.get(user.id)!.value).toBe('Alice original');
  });
});
