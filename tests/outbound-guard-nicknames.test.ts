/**
 * The outbound guard's one exception for guild members: the Sosse nickname lifecycle. Everything
 * else about members, roles and the server stays refused, with or without a lifecycle record.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CasinoApp } from '../src/app/casino-app.js';
import { HOUR, ManualClock } from '../src/core/clock.js';
import { silentLogger } from '../src/core/logger.js';
import { ManualScheduler } from '../src/core/scheduler.js';
import { Database } from '../src/db/database.js';
import { OutboundGuard } from '../src/discord/outbound-guard.js';
import { SosseNicknames, type NicknameMembers } from '../src/domain/sosse-nicknames.js';

const GUILD = '100000000000000001';
const CHANNEL = '100000000000000002';
const APP = '100000000000000003';
const PLAYER = '100000000000000010';
const OTHER_MEMBER = '100000000000000011';
const OTHER_GUILD = '100000000000000099';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function world() {
  const db = new Database(':memory:');
  db.migrate();
  const clock = new ManualClock();
  const app = new CasinoApp({ db, clock, logger: silentLogger, scheduler: new ManualScheduler(clock) });
  cleanup.push(() => db.close(), () => app.shutdown());
  for (const [key, value] of Object.entries({ 'economy.startingBalance': 0, 'economy.passivePerHour': 0, 'economy.dailyReward': 0 })) app.settings.set(GUILD, key, value);
  const current = new Map<string, string | null>([[PLAYER, 'Original'], [OTHER_MEMBER, 'Bystander']]);
  let answer = true;
  const members: NicknameMembers = {
    async lookup(_g, userId) {
      if (!current.has(userId)) return null;
      return {
        nickname: current.get(userId)!,
        manageable: true,
        setNickname: async (nick) => {
          if (!answer) throw new Error('timeout'); // the record stays 'pending'
          current.set(userId, nick);
        },
      };
    },
  };
  const nicknames = new SosseNicknames(app, GUILD, members);
  const guard = new OutboundGuard({ guildId: GUILD, channelId: CHANNEL, applicationId: APP, allowThreads: true, mode: 'production' }, silentLogger, () => clock.now());
  guard.authorizeNicknames((g, u, n) => nicknames.authorizes(g, u, n));
  app.economy.ensurePlayer(GUILD, PLAYER);
  return { app, clock, guard, nicknames, setAnswer: (value: boolean) => { answer = value; } };
}

const member = (guild: string, user: string) => `https://discord.com/api/v10/guilds/${guild}/members/${user}`;
const body = (value: unknown) => JSON.stringify(value);

describe('outbound guard: Sosse nickname exception', () => {
  it('refuses every member edit while nobody has a lifecycle record, and without the lifecycle wired in at all', () => {
    const { guard } = world();
    expect(() => guard.check('PATCH', member(GUILD, PLAYER), body({ nick: 'Sosse' }))).toThrow(/no Sosse nickname record/);
    const bare = new OutboundGuard({ guildId: GUILD, channelId: CHANNEL, applicationId: APP }, silentLogger);
    expect(() => bare.check('PATCH', member(GUILD, PLAYER), body({ nick: 'Sosse' }))).toThrow(/not enabled/);
  });

  it('allows Sosse for the claiming player only while the fresh record awaits Discord, then only the saved original', async () => {
    const { app, clock, guard, nicknames, setAnswer } = world();
    setAnswer(false);
    await nicknames.claim(GUILD, PLAYER);
    // discord.js may retry the same request: allowed while the record is 'pending'.
    expect(() => guard.check('PATCH', member(GUILD, PLAYER), body({ nick: 'Sosse' }))).not.toThrow();
    expect(() => guard.check('PATCH', member(GUILD, PLAYER), body({ nick: 'Original' }))).not.toThrow();
    app.db.run("UPDATE relief_nicknames SET state = 'applied'");
    expect(() => guard.check('PATCH', member(GUILD, PLAYER), body({ nick: 'Sosse' }))).toThrow(/only applied once/);
    expect(() => guard.check('PATCH', member(GUILD, PLAYER), body({ nick: 'Original' }))).not.toThrow();
    app.db.run("UPDATE relief_nicknames SET state = 'pending'");
    clock.advance(HOUR);
    expect(() => guard.check('PATCH', member(GUILD, PLAYER), body({ nick: 'Sosse' }))).toThrow(/only applied once/);
  });

  it('refuses arbitrary nicknames, other members, other servers, the bot itself and @me, even with a record', async () => {
    const { guard, nicknames, setAnswer } = world();
    setAnswer(false);
    await nicknames.claim(GUILD, PLAYER);
    const refused: Array<[string, string, unknown]> = [
      ['PATCH', member(GUILD, PLAYER), { nick: 'Hacked' }],
      ['PATCH', member(GUILD, PLAYER), { nick: null }],
      ['PATCH', member(GUILD, PLAYER), { nick: '' }],
      ['PATCH', member(GUILD, PLAYER), { nick: 'x'.repeat(33) }],
      ['PATCH', member(GUILD, OTHER_MEMBER), { nick: 'Sosse' }],
      ['PATCH', member(GUILD, OTHER_MEMBER), { nick: 'Original' }],
      ['PATCH', member(OTHER_GUILD, PLAYER), { nick: 'Sosse' }],
      ['PATCH', member(GUILD, APP), { nick: 'Sosse' }],
      ['PATCH', member(GUILD, '@me'), { nick: 'Sosse' }],
    ];
    for (const [method, url, payload] of refused) {
      expect(() => guard.check(method, url, body(payload)), `${url} ${body(payload)}`).toThrow();
    }
  });

  it('refuses every other member field, alone or smuggled next to an allowed nickname', async () => {
    const { guard, nicknames, setAnswer } = world();
    setAnswer(false);
    await nicknames.claim(GUILD, PLAYER);
    for (const extra of [{ roles: ['1'] }, { mute: true }, { deaf: true }, { channel_id: null }, { communication_disabled_until: '2030-01-01T00:00:00Z' }, { flags: 1 }]) {
      expect(() => guard.check('PATCH', member(GUILD, PLAYER), body({ nick: 'Sosse', ...extra }))).toThrow(/only the nickname/);
      expect(() => guard.check('PATCH', member(GUILD, PLAYER), body(extra))).toThrow(/only the nickname/);
    }
    expect(() => guard.check('PATCH', member(GUILD, PLAYER), body({}))).toThrow(/only the nickname/);
    expect(() => guard.check('PATCH', member(GUILD, PLAYER), 'not json')).toThrow(/JSON body/);
    expect(() => guard.check('PATCH', member(GUILD, PLAYER), body([{ nick: 'Sosse' }]))).toThrow(/JSON body/);
  });

  it('keeps refusing kicks, bans, role changes, mass edits and server settings', async () => {
    const { guard, nicknames, setAnswer } = world();
    setAnswer(false);
    await nicknames.claim(GUILD, PLAYER);
    const g = `https://discord.com/api/v10/guilds/${GUILD}`;
    const refused: Array<[string, string, unknown?]> = [
      ['DELETE', member(GUILD, PLAYER)],
      ['PUT', member(GUILD, PLAYER), { access_token: 'x' }],
      ['PUT', `${g}/members/${PLAYER}/roles/123456789012345678`],
      ['DELETE', `${g}/members/${PLAYER}/roles/123456789012345678`],
      ['PUT', `${g}/bans/${PLAYER}`],
      ['POST', `${g}/bulk-ban`, { user_ids: [PLAYER] }],
      ['PATCH', `${g}/members`, { nick: 'Sosse' }],
      ['PATCH', `${g}/members/@me`, { nick: 'Sosse' }],
      ['PATCH', `${g}/roles/123456789012345678`, { permissions: '8' }],
      ['POST', `${g}/roles`, { name: 'x' }],
      ['PATCH', g, { name: 'x' }],
      ['POST', `${g}/prune`],
    ];
    for (const [method, url, payload] of refused) {
      expect(() => guard.check(method, url, payload === undefined ? undefined : body(payload)), `${method} ${url}`).toThrow();
    }
    // Reading members stays allowed (that is how the lifecycle checks the current nickname).
    expect(() => guard.check('GET', member(GUILD, PLAYER))).not.toThrow();
    expect(guard.blockedCount).toBe(refused.length);
  });

  it('once the nickname is restored, the record is gone and the original cannot be set again either', async () => {
    const { clock, guard, nicknames } = world();
    await nicknames.claim(GUILD, PLAYER);
    expect(() => guard.check('PATCH', member(GUILD, PLAYER), body({ nick: 'Original' }))).not.toThrow();
    clock.advance(HOUR);
    await nicknames.restoreDue();
    expect(() => guard.check('PATCH', member(GUILD, PLAYER), body({ nick: 'Original' }))).toThrow(/no Sosse nickname record/);
    expect(() => guard.check('PATCH', member(GUILD, PLAYER), body({ nick: 'Sosse' }))).toThrow(/no Sosse nickname record/);
  });
});
