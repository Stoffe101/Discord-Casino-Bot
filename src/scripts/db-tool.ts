/**
 * Database operations for the production scripts (ops/windows/*.ps1). Compiled with every release,
 * so the scripts always use the release's own migrations and checks. Prints one JSON object.
 *
 *   node dist/scripts/db-tool.js inspect <db>                 read-only: players, chips, anything in play
 *   node dist/scripts/db-tool.js backup <db> <dir> [kind]     verified online backup (kind: manual | pre-upgrade | auto)
 *   node dist/scripts/db-tool.js check <file>                 verify a backup or database file (read-only)
 *   node dist/scripts/db-tool.js prune <dir>                  apply the retention policy to a backup folder
 *   node dist/scripts/db-tool.js rehearse <db> <scratchDir>   copy (online backup) -> migrate -> reconcile; the source is only read
 *   node dist/scripts/db-tool.js restore-test <backup> <scratchDir>   restore a backup into a scratch copy and start the casino on it
 *
 * Exit code 0 = ok, 1 = a check failed (details in the JSON), 2 = usage error.
 */
import { DatabaseSync, backup } from 'node:sqlite';
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CasinoApp } from '../app/casino-app.js';
import { ManualClock } from '../core/clock.js';
import { silentLogger } from '../core/logger.js';
import { ManualScheduler } from '../core/scheduler.js';
import { Database } from '../db/database.js';
import { checkDatabaseFile, createBackup, pruneBackups, type BackupKind } from '../ops/backups.js';

const [command, ...args] = process.argv.slice(2);

function print(result: Record<string, unknown>, ok: boolean): never {
  console.log(JSON.stringify({ ok, ...result }, null, 1));
  process.exit(ok ? 0 : 1);
}

function usage(): never {
  console.error('usage: db-tool inspect|backup|check|prune|rehearse|restore-test ... (see the header of src/scripts/db-tool.ts)');
  process.exit(2);
}

/** What is in play right now: a stop/upgrade is safest when this is empty (open tables recover either way). */
function inspect(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const n = (sql: string) => Number(Object.values(db.prepare(sql).get() as Record<string, unknown>)[0] ?? 0);
    const has = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    const tables = db.prepare("SELECT game, name, state_json FROM game_tables WHERE status = 'open'").all() as Array<{ game: string; name: string; state_json: string }>;
    return {
      schema: has('schema_migrations') ? n('SELECT COALESCE(MAX(id), 0) FROM schema_migrations') : 0,
      guilds: n('SELECT COUNT(DISTINCT guild_id) FROM players'),
      players: n('SELECT COUNT(*) FROM players'),
      balance: n('SELECT COALESCE(SUM(balance), 0) FROM players'),
      reserved: n('SELECT COALESCE(SUM(reserved), 0) FROM players'),
      heldEscrows: has('escrows') ? n("SELECT COUNT(*) FROM escrows WHERE status = 'held'") : 0,
      mismatched: n(`SELECT COUNT(*) FROM players p WHERE p.balance <> (SELECT COALESCE(SUM(amount), 0) FROM ledger l WHERE l.guild_id = p.guild_id AND l.user_id = p.user_id)`),
      openTables: tables.map((t) => {
        const state = JSON.parse(t.state_json) as { phase?: string; hand?: unknown; bets?: unknown[]; round?: unknown };
        return { game: t.game, name: t.name, inPlay: !!(state.round || state.hand || (Array.isArray(state.bets) && state.bets.length)) };
      }),
      pendingCoinflips: has('coinflip_challenges') ? n("SELECT COUNT(*) FROM coinflip_challenges WHERE status = 'pending'") : 0,
    };
  } finally {
    db.close();
  }
}

/** Start the casino (no Discord) on a database file: migrations run, recovery runs, the ledger is reconciled. */
function startOn(path: string) {
  const db = new Database(path);
  const migrated = db.migrate();
  const clock = new ManualClock(Date.now());
  const app = new CasinoApp({ db, clock, logger: silentLogger, scheduler: new ManualScheduler(clock) });
  const recovery = app.recover();
  const reconcile = app.economy.reconcile();
  return { db, app, migrated, recovery, reconcile };
}

async function main(): Promise<void> {
  switch (command) {
    case 'inspect': {
      const [path] = args;
      if (!path || !existsSync(path)) usage();
      const result = inspect(path);
      print(result, result.mismatched === 0);
      break;
    }
    case 'backup': {
      const [path, dir, kind = 'manual'] = args;
      if (!path || !dir || !existsSync(path) || !['manual', 'pre-upgrade', 'auto'].includes(kind)) usage();
      const source = new DatabaseSync(path, { readOnly: true });
      try {
        const result = await createBackup(source, dir, kind as BackupKind);
        print({ file: result.file, bytes: result.bytes, ms: result.ms, check: result.check }, true);
      } catch (error) {
        print({ error: error instanceof Error ? error.message : String(error) }, false);
      } finally {
        source.close();
      }
      break;
    }
    case 'check': {
      const [file] = args;
      if (!file || !existsSync(file)) usage();
      try {
        const check = checkDatabaseFile(file);
        print({ file, check }, check.ok);
      } catch (error) {
        print({ file, error: error instanceof Error ? error.message : String(error) }, false);
      }
      break;
    }
    case 'prune': {
      const [dir] = args;
      if (!dir) usage();
      print({ removed: pruneBackups(dir) }, true);
      break;
    }
    case 'rehearse':
    case 'restore-test': {
      const [source, scratch] = args;
      if (!source || !scratch || !existsSync(source)) usage();
      mkdirSync(scratch, { recursive: true });
      const copy = join(scratch, `${command}-${Date.now()}.db`);
      if (command === 'rehearse') {
        // An online backup of the live database (consistent with its WAL); the source is only read.
        const live = new DatabaseSync(source, { readOnly: true });
        try {
          await backup(live, copy);
        } finally {
          live.close();
        }
      } else {
        copyFileSync(source, copy);
      }
      const beforeCheck = checkDatabaseFile(copy);
      const run = startOn(copy);
      const after = { players: run.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM players')!.n };
      await run.app.shutdown();
      run.db.close();
      const afterCheck = checkDatabaseFile(copy);
      const ok = beforeCheck.ok && afterCheck.ok && run.reconcile.length === 0 && after.players === beforeCheck.players;
      // The scratch copy is disposable either way; the report says everything about it.
      rmSync(copy, { force: true });
      rmSync(`${copy}-wal`, { force: true });
      rmSync(`${copy}-shm`, { force: true });
      print({ schemaBefore: beforeCheck.schema, applied: run.migrated.applied, schemaAfter: afterCheck.schema, before: beforeCheck, after: afterCheck, recovery: run.recovery, reconcileIssues: run.reconcile.length }, ok);
      break;
    }
    default:
      usage();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
