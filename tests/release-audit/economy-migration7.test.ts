/**
 * Release audit: migration 7 (passive rebalance) and the schema 1 -> 7 upgrade path.
 *
 * Open defects are `it.fails` (they pass while the defect exists and start failing once fixed).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, resolveSettings, type GuildSettings } from '../../src/config/settings.js';
import { ManualClock } from '../../src/core/clock.js';
import { Database } from '../../src/db/database.js';
import { MIGRATIONS, type Migration } from '../../src/db/migrations.js';
import { EconomyService } from '../../src/domain/economy/economy-service.js';

const HOUR = 3_600_000;
/** SQLite's clock (used by migration 7) can trail Date.now() by a few ms on Windows. */
const MARGIN = 60_000;

const cleanup: Array<() => unknown> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

const withEconomy = (economy: Partial<GuildSettings['economy']>): GuildSettings =>
  ({ ...DEFAULT_SETTINGS, economy: { ...DEFAULT_SETTINGS.economy, ...economy } });

/** Economy defaults shipped by the stable build (feat/emerald-room-v1, schema 1). */
const STABLE = withEconomy({ startingBalance: 1000, passivePerHour: 50, passiveCapHours: 24, dailyReward: 250, dailyStreakBonus: 25 });

type PlayerSnap = { balance: number; reserved: number; highest_balance: number; passive_anchor_at: number };
const playerRow = (db: Database, g: string, u: string) =>
  db.get<PlayerSnap>('SELECT balance, reserved, highest_balance, passive_anchor_at FROM players WHERE guild_id = ? AND user_id = ?', [g, u])!;
const migrationCredit = (db: Database, g: string, u: string) =>
  db.get<{ amount: number; balance_after: number; reserved_after: number }>(
    "SELECT amount, balance_after, reserved_after FROM ledger WHERE guild_id = ? AND user_id = ? AND reference = 'migration:7'", [g, u],
  );

function openAt(migrations: readonly Migration[]) {
  const db = new Database(':memory:');
  db.migrate(migrations);
  // A database at schema 2+ here stands for one the 20/h build has been running on for a while
  // (migration 7 credits time after migration 2 at 20/h, time before it at the first release's 50/h).
  if (migrations.some((m) => m.id === 2)) db.run('UPDATE schema_migrations SET applied_at = ? WHERE id = 2', [Date.now() - 1000 * HOUR]);
  cleanup.push(() => db.close());
  return db;
}

describe('migration 7 on the stable database (schema 1)', () => {
  /** Players created by the stable build: 50/h stored up to 24 h, so 1200 can be waiting. */
  function stableDb(settingsJson?: string) {
    const db = openAt(MIGRATIONS.slice(0, 1));
    const clock = new ManualClock();
    const stable = new EconomyService(db, () => (settingsJson ? resolveSettingsWith(STABLE, settingsJson) : STABLE), clock);
    if (settingsJson !== undefined) {
      db.run("INSERT INTO guild_settings (guild_id, settings_json, updated_at) VALUES ('g', ?, 0)", [settingsJson]);
    }
    clock.set(Date.now() - 30 * HOUR - MARGIN);
    stable.ensurePlayer('g', 'veteran', 'veteran');
    clock.set(Date.now() - 5 * HOUR - MARGIN);
    stable.ensurePlayer('g', 'recent', 'recent');
    clock.set(Date.now());
    // What the stable build shows in Wallet right before the upgrade.
    const shown = (u: string) => stable.passiveStatus('g', stable.getPlayer('g', u)!).available;
    return { db, shown };
  }

  it('sanity: the stable build shows 1200 (veteran) and 250 (recent) waiting', () => {
    const { shown } = stableDb();
    expect(shown('veteran')).toBe(1200);
    expect(shown('recent')).toBe(250);
  });

  it('credits what the stable build showed (no overrides): 50/h, stored up to 24 h', () => {
    const { db, shown } = stableDb();
    const before = { veteran: shown('veteran'), recent: shown('recent') };
    db.migrate();
    expect(migrationCredit(db, 'g', 'veteran')?.amount).toBe(before.veteran); // 1200 expected; migration gives 480
    expect(migrationCredit(db, 'g', 'recent')?.amount).toBe(before.recent); // 250 expected; migration gives 100
  });

  it('a stable server that set only the cap (24 h) is credited at the stable 50/h', () => {
    const { db, shown } = stableDb('{"economy":{"passiveCapHours":24}}');
    const before = shown('veteran');
    expect(before).toBe(1200);
    db.migrate();
    expect(migrationCredit(db, 'g', 'veteran')?.amount).toBe(before);
  });

  it('the books stay balanced after the (short) credit: a one-time shortfall, not a ledger error', () => {
    const { db } = stableDb();
    db.migrate();
    expect(new EconomyService(db, () => DEFAULT_SETTINGS, new ManualClock(Date.now())).reconcile()).toEqual([]);
  });
});

function resolveSettingsWith(base: GuildSettings, json: string): GuildSettings {
  // Same as the app's resolveSettings, but over the stable defaults.
  const saved = structuredClone(DEFAULT_SETTINGS.economy);
  Object.assign(DEFAULT_SETTINGS.economy, base.economy);
  try {
    let overrides: unknown = {};
    try { overrides = JSON.parse(json); } catch { overrides = {}; }
    return resolveSettings(overrides);
  } finally {
    Object.assign(DEFAULT_SETTINGS.economy, saved);
  }
}

describe('migration 7 edge matrix (expansion database at schema 6, old defaults 20/h, 24 h)', () => {
  const OLD = withEconomy({ passivePerHour: 20, passiveCapHours: 24 });
  const guilds: Record<string, string | null> = {
    none: null,
    bad: '{bad',
    empty: '',
    array: '[]',
    jnull: 'null',
    rate: '{"economy":{"passivePerHour":20}}',
    cap: '{"economy":{"passiveCapHours":24}}',
    zero: '{"economy":{"passivePerHour":0}}',
    both: '{"economy":{"passivePerHour":12,"passiveCapHours":10}}',
  };
  const expected: Record<string, { full: number; part: number; skipped: boolean }> = {
    none: { full: 480, part: 100, skipped: false },
    bad: { full: 480, part: 100, skipped: false },
    empty: { full: 480, part: 100, skipped: false },
    array: { full: 480, part: 100, skipped: false },
    jnull: { full: 480, part: 100, skipped: false },
    rate: { full: 480, part: 100, skipped: false },
    cap: { full: 480, part: 100, skipped: false },
    zero: { full: 0, part: 0, skipped: false },
    both: { full: 0, part: 0, skipped: true },
  };

  function build() {
    const db = openAt(MIGRATIONS.filter((m) => m.id < 7));
    const clock = new ManualClock();
    const eco = new EconomyService(db, () => OLD, clock);
    for (const [g, json] of Object.entries(guilds)) {
      if (json !== null) db.run('INSERT INTO guild_settings (guild_id, settings_json, updated_at) VALUES (?, ?, 0)', [g, json]);
      clock.set(Date.now() - 30 * HOUR - MARGIN);
      eco.ensurePlayer(g, 'full', 'full');
      clock.set(Date.now() - 5 * HOUR - MARGIN);
      eco.ensurePlayer(g, 'part', 'part');
    }
    // A player whose anchor is in the future (clock skew) and one with committed chips.
    clock.set(Date.now() - 30 * HOUR - MARGIN);
    eco.ensurePlayer('none', 'held', 'held');
    clock.set(Date.now() - MARGIN);
    eco.reserve({ guildId: 'none', userId: 'held', game: 'blackjack', contextId: 'round-1', amount: 120, key: 'r1' });
    clock.set(Date.now() + 2 * HOUR);
    eco.ensurePlayer('none', 'future', 'future');
    clock.set(Date.now());
    return { db };
  }

  it('credits exactly as the app reads overrides, keeps the books balanced, and runs once', () => {
    const { db } = build();
    const before = new Map<string, PlayerSnap>();
    for (const g of Object.keys(guilds)) for (const u of ['full', 'part']) before.set(`${g}/${u}`, playerRow(db, g, u));
    const heldBefore = playerRow(db, 'none', 'held');
    const futureBefore = playerRow(db, 'none', 'future');
    const t0 = Date.now();
    expect(db.migrate().applied).toEqual([7, 8]);

    for (const [g, exp] of Object.entries(expected)) {
      for (const u of ['full', 'part'] as const) {
        const prior = before.get(`${g}/${u}`)!;
        const after = playerRow(db, g, u);
        const credit = migrationCredit(db, g, u)?.amount ?? 0;
        expect({ g, u, credit }).toEqual({ g, u, credit: exp[u] });
        expect(after.balance).toBe(prior.balance + credit);
        if (exp.skipped) expect(after.passive_anchor_at).toBe(prior.passive_anchor_at);
        else expect(after.passive_anchor_at).toBeGreaterThanOrEqual(t0 - 5_000);
      }
    }

    // Held escrow: credit lands on the available balance, reserved untouched and recorded correctly.
    const held = playerRow(db, 'none', 'held');
    const heldCredit = migrationCredit(db, 'none', 'held')!;
    expect(heldCredit.amount).toBe(480);
    expect(heldCredit.reserved_after).toBe(120);
    expect(held.reserved).toBe(heldBefore.reserved);
    expect(held.balance).toBe(heldBefore.balance + 480);
    expect(held.highest_balance).toBe(Math.max(heldBefore.highest_balance, held.balance + held.reserved));

    // Future anchor: nothing credited, no chips lost, anchor pulled back to "now".
    const future = playerRow(db, 'none', 'future');
    expect(migrationCredit(db, 'none', 'future')).toBeUndefined();
    expect(future.balance).toBe(futureBefore.balance);
    expect(future.passive_anchor_at).toBeLessThan(futureBefore.passive_anchor_at);

    const eco = new EconomyService(db, (g) => resolveSettings(appOverrides(db, g)), new ManualClock(Date.now()));
    expect(eco.reconcile()).toEqual([]);
    expect(db.migrate().applied).toEqual([]);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM ledger WHERE reference = 'migration:7'")!.n)
      .toBe(Object.values(expected).reduce((n, e) => n + (e.full > 0 ? 1 : 0) + (e.part > 0 ? 1 : 0), 0) + 1);
  });

  it('a hand-edited value the app ignores (20.5) is ignored by the migration too', () => {
    const db = openAt(MIGRATIONS.filter((m) => m.id < 7));
    const clock = new ManualClock(Date.now() - 30 * HOUR - MARGIN);
    // App reads: rate 20.5 invalid -> default (old 20 / new 8); cap 24 -> old (20,24), new (8,24): should credit 480.
    db.run("INSERT INTO guild_settings (guild_id, settings_json, updated_at) VALUES ('h', '{\"economy\":{\"passivePerHour\":20.5,\"passiveCapHours\":24}}', 0)");
    new EconomyService(db, () => withEconomy({ passivePerHour: 20, passiveCapHours: 24 }), clock).ensurePlayer('h', 'u', 'u');
    db.migrate();
    expect(migrationCredit(db, 'h', 'u')?.amount).toBe(480);
  });
});

function appOverrides(db: Database, g: string): unknown {
  const row = db.get<{ settings_json: string }>('SELECT settings_json FROM guild_settings WHERE guild_id = ?', [g]);
  if (!row) return {};
  try { return JSON.parse(row.settings_json); } catch { return {}; }
}

describe('migration 7 failure rolls back completely', () => {
  it('leaves no credit, no anchor change, no schema row and no temp table; the real migration then applies', () => {
    const db = openAt(MIGRATIONS.filter((m) => m.id < 7));
    const clock = new ManualClock(Date.now() - 30 * HOUR - MARGIN);
    new EconomyService(db, () => withEconomy({ passivePerHour: 20, passiveCapHours: 24 }), clock).ensurePlayer('g', 'u', 'u');
    const before = playerRow(db, 'g', 'u');
    const real = MIGRATIONS.find((m) => m.id === 7)!;
    // Fail after the INSERT and UPDATE, before DROP TABLE.
    const broken: Migration = { ...real, sql: real.sql.replace('DROP TABLE passive_rebalance;', 'INSERT INTO no_such_table VALUES (1);\nDROP TABLE passive_rebalance;') };
    expect(() => db.migrate([...MIGRATIONS.filter((m) => m.id < 7), broken])).toThrow(/no_such_table/);
    expect(db.inTransaction).toBe(false);
    expect(playerRow(db, 'g', 'u')).toEqual(before);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM ledger WHERE reference = 'migration:7'")!.n).toBe(0);
    expect(db.get('SELECT id FROM schema_migrations WHERE id = 7')).toBeUndefined();
    expect(db.get("SELECT name FROM sqlite_temp_master WHERE name = 'passive_rebalance'")).toBeUndefined();
    expect(db.migrate().applied).toEqual([7, 8]);
    expect(migrationCredit(db, 'g', 'u')?.amount).toBe(480);
  });
});

describe('schema 1 -> 7 preserves every row', () => {
  it('keeps every v1 row and column; only migration 7 credits change balances', () => {
    const db = openAt(MIGRATIONS.slice(0, 1));
    const clock = new ManualClock(Date.now() - 3 * 24 * HOUR);
    const eco = new EconomyService(db, () => STABLE, clock);
    db.run("INSERT INTO guild_settings (guild_id, settings_json, lobby_channel_id, lobby_message_id, updated_at) VALUES ('g', '{\"blackjack\":{\"minBet\":20}}', 'c1', 'm1', 5)");
    eco.ensurePlayer('g', 'a', 'Alice');
    eco.ensurePlayer('g', 'b', 'Bob');
    eco.ensurePlayer('g2', 'a', 'Alice elsewhere');
    clock.advance(HOUR);
    eco.claimDaily('g', 'a');
    eco.claimPassive('g', 'a');
    eco.reserve({ guildId: 'g', userId: 'a', game: 'blackjack', contextId: 'round-x', amount: 200, key: 'bet-x' });
    eco.reserve({ guildId: 'g', userId: 'b', game: 'coinflip', contextId: 'duel-1', amount: 50, key: 'duel-1' });
    eco.adminAdjust({ guildId: 'g', userId: 'b', amount: -25, reason: 'test reason', actorId: 'admin' });
    eco.credit({ guildId: 'g', userId: 'a', amount: 100, type: 'achievement_reward', key: 'achievement:first_hand', memo: 'x' });
    // Everyone collects just before the upgrade so the passive credit is 0 for a and b; g2/a keeps 3 days waiting.
    clock.set(Date.now() - MARGIN);
    eco.claimPassive('g', 'a');
    eco.claimPassive('g', 'b');
    const t = clock.now();
    db.run("INSERT INTO game_tables (id, guild_id, game, number, name, owner_id, config_json, status, state_json, created_at, last_activity_at) VALUES ('t1', 'g', 'blackjack', 1, 'Table 01', 'a', '{}', 'open', '{\"roundId\":\"round-x\"}', ?, ?)", [t, t]);
    db.run("INSERT INTO table_seats (table_id, guild_id, user_id, seat_index, joined_at) VALUES ('t1', 'g', 'a', 0, ?)", [t]);
    db.run("INSERT INTO game_rounds (id, guild_id, game, table_id, status, summary_json, created_at, settled_at) VALUES ('r0', 'g', 'blackjack', 't1', 'settled', '{}', ?, ?)", [t, t]);
    db.run("INSERT INTO round_results (round_id, guild_id, user_id, game, wagered, returned, net, outcome, detail_json, created_at) VALUES ('r0', 'g', 'a', 'blackjack', 10, 20, 10, 'win', null, ?)", [t]);
    db.run("INSERT INTO player_stats (guild_id, user_id, game, stat, value) VALUES ('g', 'a', 'all', 'net', 10)");
    db.run("INSERT INTO player_achievements (guild_id, user_id, achievement_id, unlocked_at) VALUES ('g', 'a', 'first_hand', ?)", [t]);
    db.run("INSERT INTO player_unlocks (guild_id, user_id, kind, item_id, unlocked_at) VALUES ('g', 'a', 'card_back', 'obsidian', ?)", [t]);
    db.run("INSERT INTO player_missions (guild_id, user_id, day, mission_id, progress, target, completed_at) VALUES ('g', 'a', '2026-11-30', 'bj_play', 2, 5, null)");
    db.run("INSERT INTO coinflip_challenges (id, guild_id, challenger_id, opponent_id, amount, challenger_call, status, created_at, expires_at) VALUES ('duel-1', 'g', 'b', 'a', 50, 'heads', 'pending', ?, ?)", [t, t + 120_000]);
    db.run("INSERT INTO highlights (guild_id, kind, user_id, text, created_at) VALUES ('g', 'big_win', 'a', 'x', ?)", [t]);
    expect(eco.reconcile()).toEqual([]);

    const tables = ['guild_settings', 'players', 'ledger', 'escrows', 'game_tables', 'table_seats', 'game_rounds', 'round_results',
      'player_stats', 'player_achievements', 'player_unlocks', 'player_missions', 'coinflip_challenges', 'highlights'];
    const snapshot = () => Object.fromEntries(tables.map((name) => [name, db.all<Record<string, unknown>>(`SELECT rowid AS _rowid, * FROM ${name} ORDER BY rowid`)]));
    const before = snapshot();
    expect(db.migrate().applied).toEqual([2, 3, 4, 5, 6, 7, 8]);
    const after = snapshot();

    for (const name of tables) {
      const extra = name === 'ledger' ? after[name]!.filter((r) => r.reference === 'migration:7') : [];
      const kept = after[name]!.filter((r) => !extra.includes(r));
      expect(kept.length, name).toBe(before[name]!.length);
      before[name]!.forEach((row, i) => {
        const now = kept[i]!;
        const picked = Object.fromEntries(Object.keys(row).map((k) => [k, now[k]]));
        if (name === 'players') {
          const c =migrationCredit(db, row.guild_id as string, row.user_id as string)?.amount ?? 0;
          expect(picked.balance, `${row.guild_id}/${row.user_id}`).toBe((row.balance as number) + c);
          expect({ ...picked, balance: 0, highest_balance: 0, passive_anchor_at: 0 }).toEqual({ ...row, balance: 0, highest_balance: 0, passive_anchor_at: 0 });
        } else {
          expect(picked, `${name} row ${i}`).toEqual(row);
        }
      });
    }
    // a and b had just collected: no credit; g2/a had 3 days waiting at the stable build's 50/h.
    expect(migrationCredit(db, 'g', 'a')).toBeUndefined();
    expect(migrationCredit(db, 'g', 'b')).toBeUndefined();
    expect(migrationCredit(db, 'g2', 'a')?.amount).toBeGreaterThan(0);
    expect(new EconomyService(db, () => DEFAULT_SETTINGS, new ManualClock(Date.now())).reconcile()).toEqual([]);
  });
});
