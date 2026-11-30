/**
 * Verified SQLite backups of the casino database, with retention.
 *
 * A backup is taken with SQLite's online backup API (consistent even while the bot writes, WAL
 * included), written to `<name>.partial`, then opened read-only and checked: `PRAGMA
 * integrity_check`, the schema version, and the ledger invariant (every balance equals the sum of
 * its ledger rows). Only a backup that passes is renamed to its final name, with a `.json`
 * report beside it; a failed one is deleted and reported. Retention never deletes the newest
 * verified backup and never deletes anything that isn't one of these files.
 *
 * File names: casino-<kind>-<UTC yyyymmdd-hhmmss>.db, kind = auto | manual | pre-upgrade.
 */
import { DatabaseSync, backup } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type BackupKind = 'auto' | 'manual' | 'pre-upgrade';

export interface BackupCheck {
  ok: boolean;
  integrity: string;
  schema: number;
  players: number;
  balance: number;
  reserved: number;
  ledgerRows: number;
  /** Players whose balance differs from the sum of their ledger rows (must be 0). */
  mismatched: number;
  heldEscrows: number;
  rounds: number;
  events: number;
  guildSettings: number;
}

export interface BackupResult {
  file: string;
  bytes: number;
  ms: number;
  check: BackupCheck;
}

const NAME = /^casino-(auto|manual|pre-upgrade)-(\d{8})-(\d{6})\.db$/;

export function backupFileName(kind: BackupKind, at: Date): string {
  const iso = at.toISOString(); // 2026-12-01T06:00:00.000Z
  return `casino-${kind}-${iso.slice(0, 10).replaceAll('-', '')}-${iso.slice(11, 19).replaceAll(':', '')}.db`;
}

export function parseBackupName(name: string): { kind: BackupKind; at: Date } | null {
  const m = NAME.exec(name);
  if (!m) return null;
  const [, kind, d, t] = m;
  const at = new Date(`${d!.slice(0, 4)}-${d!.slice(4, 6)}-${d!.slice(6, 8)}T${t!.slice(0, 2)}:${t!.slice(2, 4)}:${t!.slice(4, 6)}Z`);
  return Number.isNaN(at.getTime()) ? null : { kind: kind as BackupKind, at };
}

const count = (db: DatabaseSync, sql: string): number => {
  const row = db.prepare(sql).get() as Record<string, unknown> | undefined;
  return Number(row ? Object.values(row)[0] ?? 0 : 0);
};
const hasTable = (db: DatabaseSync, name: string): boolean =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

/** Open a database file read-only and check it the way a restore would rely on it. */
export function checkDatabaseFile(path: string): BackupCheck {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = String((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check);
    const check: BackupCheck = {
      ok: false,
      integrity,
      schema: hasTable(db, 'schema_migrations') ? count(db, 'SELECT COALESCE(MAX(id), 0) FROM schema_migrations') : 0,
      players: count(db, 'SELECT COUNT(*) FROM players'),
      balance: count(db, 'SELECT COALESCE(SUM(balance), 0) FROM players'),
      reserved: count(db, 'SELECT COALESCE(SUM(reserved), 0) FROM players'),
      ledgerRows: count(db, 'SELECT COUNT(*) FROM ledger'),
      mismatched: count(db, `SELECT COUNT(*) FROM players p WHERE p.balance <>
        (SELECT COALESCE(SUM(amount), 0) FROM ledger l WHERE l.guild_id = p.guild_id AND l.user_id = p.user_id)`),
      heldEscrows: hasTable(db, 'escrows') ? count(db, "SELECT COUNT(*) FROM escrows WHERE status = 'held'") : 0,
      rounds: hasTable(db, 'round_results') ? count(db, 'SELECT COUNT(DISTINCT round_id) FROM round_results') : 0,
      events: hasTable(db, 'casino_events') ? count(db, 'SELECT COUNT(*) FROM casino_events') : 0,
      guildSettings: count(db, 'SELECT COUNT(*) FROM guild_settings'),
    };
    check.ok = integrity === 'ok' && check.mismatched === 0;
    return check;
  } finally {
    db.close();
  }
}

/** Rewrite a freshly copied backup (nobody else has it open) as one file in rollback-journal mode. */
function singleFile(path: string): void {
  const db = new DatabaseSync(path);
  try {
    const mode = String((db.prepare('PRAGMA journal_mode = DELETE').get() as { journal_mode: string }).journal_mode);
    if (mode.toLowerCase() !== 'delete') throw new Error(`backup copy stayed in ${mode} mode`);
  } finally {
    db.close();
  }
}

/** Take, verify and keep one backup. Throws (after removing the partial file) if it doesn't verify. */
export async function createBackup(source: DatabaseSync, dir: string, kind: BackupKind, at = new Date()): Promise<BackupResult> {
  mkdirSync(dir, { recursive: true });
  const name = backupFileName(kind, at);
  const file = join(dir, name);
  const partial = `${file}.partial`;
  const started = Date.now();
  rmSync(partial, { force: true });
  try {
    await backup(source, partial);
    // The copy carries the live database's WAL mode. Switch it to a single self-contained file
    // (rollback journal) before checking it: a read-only open of a WAL-mode file creates -wal/-shm
    // side files that would be left behind under the temporary name. The bot sets WAL again when
    // it opens a restored database.
    singleFile(partial);
    const check = checkDatabaseFile(partial);
    if (!check.ok) throw new Error(`backup did not verify (integrity: ${check.integrity}, mismatched balances: ${check.mismatched})`);
    renameSync(partial, file);
    const result: BackupResult = { file, bytes: statSync(file).size, ms: Date.now() - started, check };
    writeFileSync(`${file}.json`, JSON.stringify({ ...result, kind, takenAt: at.toISOString() }, null, 1));
    return result;
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
}

export interface RetentionPolicy {
  /** Keep every automatic backup this long. */
  allDays: number;
  /** Then keep the newest automatic backup of each UTC day until this age. */
  dailyDays: number;
  /** Manual and pre-upgrade backups are kept this long. */
  manualDays: number;
  /** Never go below this many verified backups, whatever their age. */
  minKeep: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = { allDays: 7, dailyDays: 30, manualDays: 90, minKeep: 3 };

export interface BackupFile {
  name: string;
  kind: BackupKind;
  at: Date;
  /** A `.json` report beside it says it verified. */
  verified: boolean;
}

/** Names of backups to delete. Pure: the newest verified backup and the `minKeep` newest always stay. */
export function planRetention(files: BackupFile[], now: Date, policy: RetentionPolicy = DEFAULT_RETENTION): string[] {
  const day = 86_400_000;
  const newestFirst = [...files].sort((a, b) => b.at.getTime() - a.at.getTime());
  const protectedNames = new Set(newestFirst.filter((f) => f.verified).slice(0, Math.max(1, policy.minKeep)).map((f) => f.name));
  const dailyKept = new Set<string>();
  const remove: string[] = [];
  for (const f of newestFirst) {
    if (protectedNames.has(f.name)) continue;
    const age = now.getTime() - f.at.getTime();
    let keep: boolean;
    if (f.kind !== 'auto') keep = age <= policy.manualDays * day;
    else if (age <= policy.allDays * day) keep = true;
    else if (age <= policy.dailyDays * day) {
      const key = f.at.toISOString().slice(0, 10);
      keep = !dailyKept.has(key); // newest-first: the first one seen for a day is that day's newest
      if (keep) dailyKept.add(key);
    } else keep = false;
    if (!keep) remove.push(f.name);
  }
  return remove;
}

export function listBackups(dir: string): BackupFile[] {
  if (!existsSync(dir)) return [];
  const out: BackupFile[] = [];
  for (const name of readdirSync(dir)) {
    const parsed = parseBackupName(name);
    if (parsed) out.push({ name, ...parsed, verified: existsSync(join(dir, `${name}.json`)) });
  }
  return out;
}

/** Apply the retention policy to a backup folder. Returns the deleted file names. */
export function pruneBackups(dir: string, now = new Date(), policy: RetentionPolicy = DEFAULT_RETENTION): string[] {
  const remove = planRetention(listBackups(dir), now, policy);
  for (const name of remove) {
    rmSync(join(dir, name), { force: true });
    rmSync(join(dir, `${name}.json`), { force: true });
  }
  return [...remove, ...removeOrphanedSideFiles(dir)];
}

const SIDE_FILE = /^(casino-(?:auto|manual|pre-upgrade)-\d{8}-\d{6}\.db\.partial)-(wal|shm)$/;

/**
 * Backups taken by v1.0.0 left `<backup>.db.partial-wal` / `-shm` behind (their read-only check
 * ran on the WAL-mode copy). These are removed only when it is provably safe: no backup is in
 * progress under that name (its `.partial` file is gone) and the WAL holds nothing (0 bytes).
 * A non-empty WAL, and the index beside it, are left alone. Returns the deleted names.
 */
export function removeOrphanedSideFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const names = new Set(readdirSync(dir));
  const removed: string[] = [];
  for (const name of names) {
    const m = SIDE_FILE.exec(name);
    if (!m || m[2] !== 'wal') continue;
    const partial = m[1]!;
    if (names.has(partial)) continue; // a backup is being written under this name
    if (statSync(join(dir, name)).size !== 0) continue; // never discard WAL content
    rmSync(join(dir, name));
    removed.push(name);
    if (names.has(`${partial}-shm`)) {
      rmSync(join(dir, `${partial}-shm`));
      removed.push(`${partial}-shm`);
    }
  }
  // An index without its WAL file (nothing to lose: the index only describes a WAL).
  for (const name of names) {
    const m = SIDE_FILE.exec(name);
    if (!m || m[2] !== 'shm' || names.has(m[1]!) || names.has(`${m[1]}-wal`) || removed.includes(name)) continue;
    rmSync(join(dir, name));
    removed.push(name);
  }
  return removed;
}

interface SchedulerLogger {
  info(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

/**
 * Automatic backups while the bot runs: one at startup when the newest automatic backup is older
 * than the interval, then every interval. Failures are logged as errors (they show in the status
 * script and the admin health check); the bot keeps running.
 */
export class BackupScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  last: { at: string; ok: boolean; file?: string; error?: string } | null = null;

  constructor(
    private readonly source: DatabaseSync,
    readonly dir: string,
    private readonly intervalMs: number,
    private readonly logger: SchedulerLogger,
    private readonly policy: RetentionPolicy = DEFAULT_RETENTION,
  ) {}

  start(): void {
    const newest = listBackups(this.dir).filter((f) => f.kind === 'auto' && f.verified).sort((a, b) => b.at.getTime() - a.at.getTime())[0];
    if (newest) this.last = { at: newest.at.toISOString(), ok: true, file: newest.name };
    const due = newest ? Math.max(0, newest.at.getTime() + this.intervalMs - Date.now()) : 0;
    // The first one shortly after startup (not during it), then on the interval.
    this.schedule(Math.max(due, 60_000));
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(() => {
      const running = this.run('auto').then(() => undefined);
      this.running = running;
      void running.then(() => {
        this.running = null;
        if (this.timer) this.schedule(this.intervalMs); // stop() clears the timer: no new round
      });
    }, ms);
    this.timer.unref?.();
  }

  async run(kind: BackupKind): Promise<BackupResult | null> {
    try {
      const result = await createBackup(this.source, this.dir, kind);
      const removed = pruneBackups(this.dir, new Date(), this.policy);
      this.last = { at: new Date().toISOString(), ok: true, file: result.file };
      this.logger.info('database backup verified', { kind, file: result.file, kb: Math.round(result.bytes / 1024), ms: result.ms, players: result.check.players, ledgerRows: result.check.ledgerRows, pruned: removed.length });
      return result;
    } catch (error) {
      this.last = { at: new Date().toISOString(), ok: false, error: error instanceof Error ? error.message : String(error) };
      this.logger.error('database backup failed', { kind, error });
      return null;
    }
  }

  /** Stop scheduling; waits for a backup in progress so the database isn't closed under it. */
  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }
}
