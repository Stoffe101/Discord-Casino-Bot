/**
 * Production backups: taken with SQLite's online backup API, verified before they count, restorable
 * into a working casino, and pruned without ever losing the newest good copy.
 */
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CasinoApp } from '../src/app/casino-app.js';
import { ManualClock } from '../src/core/clock.js';
import { silentLogger } from '../src/core/logger.js';
import { ManualScheduler } from '../src/core/scheduler.js';
import { Database, openDatabase } from '../src/db/database.js';
import { DatabaseSync } from 'node:sqlite';
import { backupFileName, checkDatabaseFile, createBackup, listBackups, parseBackupName, planRetention, pruneBackups, removeOrphanedSideFiles, type BackupFile } from '../src/ops/backups.js';

const G = '300000000000000001';
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'casino-backup-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function casino(path: string) {
  const db = openDatabase(path);
  const clock = new ManualClock(Date.now());
  const app = new CasinoApp({ db, clock, logger: silentLogger, scheduler: new ManualScheduler(clock) });
  cleanup.push(() => db.close(), () => app.shutdown());
  return { db, app, clock };
}

describe('verified backups', () => {
  it('a backup verifies, restores into a working casino and matches the live data', async () => {
    const dir = tempDir();
    const { db, app } = casino(join(dir, 'live.db'));
    for (const name of ['ana', 'ben', 'cleo']) app.economy.ensurePlayer(G, name, name);
    app.settings.set(G, 'poker.enabled', true);
    app.economy.adminAdjust({ guildId: G, userId: 'ana', amount: 150, reason: 'Tournament prize', actorId: 'admin' });
    const result = await createBackup(db.raw, join(dir, 'backups'), 'manual', new Date('2026-12-01T06:00:00Z'));
    expect(result.file.endsWith('casino-manual-20261201-060000.db')).toBe(true);
    expect(existsSync(`${result.file}.json`)).toBe(true);
    expect(result.check).toMatchObject({ ok: true, integrity: 'ok', players: 3, mismatched: 0, guildSettings: 1 });
    expect(result.check.schema).toBeGreaterThanOrEqual(7);
    // Restore: copy the backup into place and start a casino on it.
    const restoredPath = join(dir, 'restored.db');
    copyFileSync(result.file, restoredPath);
    const restored = casino(restoredPath);
    expect(restored.app.economy.reconcile()).toEqual([]);
    for (const name of ['ana', 'ben', 'cleo']) {
      expect(restored.app.economy.getPlayer(G, name)!.balance).toBe(app.economy.getPlayer(G, name)!.balance);
    }
    expect(restored.app.settings.get(G).poker.enabled).toBe(true);
    expect(restored.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ledger')!.n).toBe(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ledger')!.n);
  });

  it('a backup taken while chips are moving is still consistent', async () => {
    const dir = tempDir();
    const { db, app } = casino(join(dir, 'live.db'));
    for (let i = 0; i < 40; i++) app.economy.ensurePlayer(G, `p${i}`, `P${i}`);
    let moves = 0;
    const busy = setInterval(() => {
      // Writes on the same connection while the backup copies pages (the bot does this all the time).
      for (let i = 0; i < 5; i++) app.economy.ensurePlayer(G, `late${moves++}`, 'Late');
    }, 1);
    try {
      const result = await createBackup(db.raw, join(dir, 'backups'), 'auto');
      expect(result.check.ok).toBe(true);
      expect(result.check.players).toBeGreaterThanOrEqual(40);
    } finally {
      clearInterval(busy);
    }
  });

  it('a backup is one self-contained file: no -wal/-shm side files are left in the folder (v1.0.1)', async () => {
    const dir = tempDir();
    const { db, app } = casino(join(dir, 'live.db'));
    app.economy.ensurePlayer(G, 'ana', 'Ana');
    const backups = join(dir, 'backups');
    const first = await createBackup(db.raw, backups, 'auto', new Date('2026-12-01T06:00:00Z'));
    await createBackup(db.raw, backups, 'pre-upgrade', new Date('2026-12-01T06:00:01Z'));
    expect(readdirSync(backups).sort()).toEqual([
      'casino-auto-20261201-060000.db', 'casino-auto-20261201-060000.db.json',
      'casino-pre-upgrade-20261201-060001.db', 'casino-pre-upgrade-20261201-060001.db.json',
    ]);
    // Rollback-journal mode, so even a later read-only check creates no side files.
    const probe = new DatabaseSync(first.file, { readOnly: true });
    expect((probe.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('delete');
    probe.close();
    checkDatabaseFile(first.file);
    expect(readdirSync(backups)).toHaveLength(4);
    // The live database is untouched (still WAL), and a restored copy runs in WAL again.
    expect(db.get<{ journal_mode: string }>('PRAGMA journal_mode')!.journal_mode).toBe('wal');
    copyFileSync(first.file, join(dir, 'restored.db'));
    const restored = casino(join(dir, 'restored.db'));
    expect(restored.db.get<{ journal_mode: string }>('PRAGMA journal_mode')!.journal_mode).toBe('wal');
    expect(restored.app.economy.getPlayer(G, 'ana')).toBeTruthy();
  });

  it('a damaged backup is refused and leaves nothing behind', () => {
    const dir = tempDir();
    const broken = join(dir, 'broken.db');
    writeFileSync(broken, Buffer.alloc(8192, 7));
    expect(() => checkDatabaseFile(broken)).toThrow();
    const db = new Database(join(dir, 'ok.db'));
    db.migrate();
    db.close();
    expect(checkDatabaseFile(join(dir, 'ok.db'))).toMatchObject({ ok: true, players: 0 });
  });
});

describe('side files left by v1.0.0 backups', () => {
  it('removes them only when safe: no backup in progress under that name and an empty WAL', () => {
    const dir = tempDir();
    const old = 'casino-auto-20261130-211031.db';
    const writing = 'casino-auto-20261201-000000.db';
    const busy = 'casino-manual-20261201-010000.db';
    writeFileSync(join(dir, old), 'backup');
    writeFileSync(join(dir, `${old}.json`), '{}');
    writeFileSync(join(dir, `${old}.partial-wal`), '');
    writeFileSync(join(dir, `${old}.partial-shm`), Buffer.alloc(32_768));
    // A backup being written right now: its side files belong to a live connection.
    writeFileSync(join(dir, `${writing}.partial`), 'copying');
    writeFileSync(join(dir, `${writing}.partial-wal`), '');
    writeFileSync(join(dir, `${writing}.partial-shm`), Buffer.alloc(32_768));
    // A WAL with content is never thrown away, nor the index beside it.
    writeFileSync(join(dir, `${busy}.partial-wal`), Buffer.alloc(4_096, 1));
    writeFileSync(join(dir, `${busy}.partial-shm`), Buffer.alloc(32_768));
    // Not ours: the live database's own side files and anything unrelated.
    for (const other of ['casino.db-wal', 'casino.db-shm', 'notes.txt']) writeFileSync(join(dir, other), 'x');
    expect(removeOrphanedSideFiles(dir).sort()).toEqual([`${old}.partial-shm`, `${old}.partial-wal`]);
    expect(readdirSync(dir).sort()).toEqual([
      old, `${old}.json`,
      `${busy}.partial-shm`, `${busy}.partial-wal`,
      'casino.db-shm', 'casino.db-wal',
      `${writing}.partial`, `${writing}.partial-shm`, `${writing}.partial-wal`,
      'notes.txt',
    ].sort());
    expect(removeOrphanedSideFiles(dir)).toEqual([]);
  });

  it('the automatic prune clears them, and an index left without its WAL', () => {
    const dir = tempDir();
    const name = backupFileName('auto', new Date());
    writeFileSync(join(dir, name), 'x');
    writeFileSync(join(dir, `${name}.json`), '{}');
    writeFileSync(join(dir, `${name}.partial-shm`), Buffer.alloc(32_768));
    expect(pruneBackups(dir)).toEqual([`${name}.partial-shm`]);
    expect(readdirSync(dir).sort()).toEqual([name, `${name}.json`].sort());
  });
});

describe('retention', () => {
  const day = 86_400_000;
  const now = new Date('2026-12-31T12:00:00Z');
  const file = (kind: BackupFile['kind'], hoursAgo: number, verified = true): BackupFile => {
    const at = new Date(now.getTime() - hoursAgo * 3_600_000);
    return { name: backupFileName(kind, at), kind, at, verified };
  };

  it('keeps every 6-hourly backup for 7 days, then one per day to 30 days', () => {
    const files = Array.from({ length: 40 * 4 }, (_, i) => file('auto', i * 6 + 1));
    const removed = new Set(planRetention(files, now));
    const kept = files.filter((f) => !removed.has(f.name));
    const recent = kept.filter((f) => now.getTime() - f.at.getTime() <= 7 * day);
    expect(recent).toHaveLength(files.filter((f) => now.getTime() - f.at.getTime() <= 7 * day).length);
    const older = kept.filter((f) => now.getTime() - f.at.getTime() > 7 * day);
    const days = new Set(older.map((f) => f.at.toISOString().slice(0, 10)));
    expect(older.length).toBe(days.size); // one per day
    expect(older.every((f) => now.getTime() - f.at.getTime() <= 30 * day)).toBe(true);
    // Each kept day is that day's newest backup past the 7-day window (its newer ones are kept anyway).
    for (const f of older) {
      const sameDay = files.filter((g) => g.at.toISOString().slice(0, 10) === f.at.toISOString().slice(0, 10) && now.getTime() - g.at.getTime() > 7 * day);
      expect(f.at.getTime()).toBe(Math.max(...sameDay.map((g) => g.at.getTime())));
    }
  });

  it('keeps manual and pre-upgrade backups for 90 days', () => {
    const files = [file('pre-upgrade', 24 * 60), file('manual', 24 * 89), file('manual', 24 * 91), file('auto', 1), file('auto', 2), file('auto', 3)];
    expect(planRetention(files, now)).toEqual([files[2]!.name]);
  });

  it('never deletes the newest verified backups, however old, and does not protect unverified ones', () => {
    // A file without its verification report doesn't count towards the protected newest three.
    const files = [file('auto', 24 * 200), file('auto', 24 * 300), file('auto', 24 * 400), file('auto', 24 * 500), file('auto', 1, false), file('auto', 24 * 600, false)];
    const removed = planRetention(files, now);
    expect(removed).toEqual([files[3]!.name, files[5]!.name]);
  });

  it('prunes a real folder and ignores files that are not casino backups', () => {
    const dir = tempDir();
    const names = [backupFileName('auto', new Date(now.getTime() - 40 * day)), backupFileName('auto', new Date(now.getTime() - 3_600_000))];
    for (const n of names) {
      writeFileSync(join(dir, n), 'x');
      writeFileSync(join(dir, `${n}.json`), '{}');
    }
    writeFileSync(join(dir, 'casino.db'), 'not a backup');
    writeFileSync(join(dir, 'notes.txt'), 'keep me');
    expect(pruneBackups(dir, now, { allDays: 7, dailyDays: 30, manualDays: 90, minKeep: 1 })).toEqual([names[0]]);
    expect(readdirSync(dir).sort()).toEqual([names[1], `${names[1]}.json`, 'casino.db', 'notes.txt'].sort());
    expect(listBackups(dir)).toHaveLength(1);
    expect(parseBackupName('casino-auto-20261231-110000.db')).toMatchObject({ kind: 'auto' });
    expect(parseBackupName('casino.db')).toBeNull();
  });
});

describe('log retention', () => {
  it('deletes only casino daily logs older than the retention window', async () => {
    const { pruneLogFiles } = await import('../src/core/logger.js');
    const dir = tempDir();
    for (const name of ['casino-2026-10-01.log', 'casino-2026-11-15.log', 'casino-2026-12-30.log', 'supervisor.log', 'node-20261001-000000.out.log']) writeFileSync(join(dir, name), 'x');
    expect(pruneLogFiles(dir, 30, new Date('2026-12-31T12:00:00Z'))).toEqual(['casino-2026-10-01.log', 'casino-2026-11-15.log']);
    expect(readdirSync(dir).sort()).toEqual(['casino-2026-12-30.log', 'node-20261001-000000.out.log', 'supervisor.log']);
  });
});

describe('production channel guard settings', () => {
  it('CASINO_CHANNEL_GUARD uses the production names; CASINO_TEST_MODE the older ones', async () => {
    const { allowlistFromEnv } = await import('../src/discord/outbound-guard.js');
    const app = '400000000000000009';
    expect(allowlistFromEnv({}, app)).toBeNull();
    expect(allowlistFromEnv({ CASINO_CHANNEL_GUARD: 'true', CASINO_GUILD_ID: '400000000000000001', CASINO_CHANNEL_ID: '400000000000000002', CASINO_ALLOW_THREADS: 'true' }, app))
      .toEqual({ guildId: '400000000000000001', channelId: '400000000000000002', applicationId: app, allowThreads: true, mode: 'production' });
    expect(allowlistFromEnv({ CASINO_TEST_MODE: 'true', CASINO_TEST_GUILD_ID: '400000000000000001', CASINO_TEST_CHANNEL_ID: '400000000000000002' }, app))
      .toMatchObject({ mode: 'test', allowThreads: false });
    expect(() => allowlistFromEnv({ CASINO_CHANNEL_GUARD: 'true', CASINO_GUILD_ID: 'x' }, app)).toThrow(/CASINO_GUILD_ID/);
  });
});
