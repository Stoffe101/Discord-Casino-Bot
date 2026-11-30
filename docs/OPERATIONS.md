# Running The Emerald Room in production

This is the runbook for the production casino on the Windows PC: where it lives, how it starts by
itself, how to stop, update, back up and recover it. Development happens in a separate git worktree
and never touches the running release.

## Layout

The production installation is one folder, separate from every git worktree:

```
C:\Users\Skrra\Documents\Programmering\Discord-Casino-Bot-stable\
  config\casino.env        production settings, including the bot token (never commit or share)
  releases\v1.0.0-abc1234\ a frozen release: dist\, assets\, ops\, production node_modules\, RELEASE.json
  current.txt              the active release folder name
  data\casino.db           the production database (and its -wal / -shm files)
  backups\                 verified backups: casino-<auto|manual|pre-upgrade>-<UTC time>.db + .json report
  logs\                    casino-YYYY-MM-DD.log (the bot), node-*.log (console), supervisor.log
  state\                   supervisor state, the intentional-stop flag, previous release
  scripts\                 Start/Stop/Restart/Status/Backup/Update/Rollback-Casino.ps1, run-casino.ps1
```

`RELEASE.json` names the exact git commit, version, build time and Node version of a release. The
scripts are the ones from `ops/windows/` of the active release.

## Configuration (`config\casino.env`)

```
DISCORD_TOKEN=...                       the bot token (Developer Portal → Bot)
DISCORD_CLIENT_ID=...                   the application id
NODE_ENV=production
DATABASE_PATH=C:\Users\Skrra\Documents\Programmering\Discord-Casino-Bot-stable\data\casino.db
LOG_DIR=C:\Users\Skrra\Documents\Programmering\Discord-Casino-Bot-stable\logs
LOG_LEVEL=info                          debug only while investigating something
LOG_RETENTION_DAYS=30
BACKUP_DIR=C:\Users\Skrra\Documents\Programmering\Discord-Casino-Bot-stable\backups
BACKUP_INTERVAL_HOURS=6
ALLOW_DEV_RESET=false
CASINO_CHANNEL_GUARD=true               the bot may only act in this server's casino channel and its threads
CASINO_GUILD_ID=<the friends' server>
CASINO_CHANNEL_ID=<#casino>
CASINO_ALLOW_THREADS=true
```

Development-only settings that must **not** appear in production: `CASINO_TEST_MODE`,
`CASINO_TEST_*`, `DISCORD_DEV_GUILD_ID` (use the guard's server instead), `ALLOW_DEV_RESET=true`, and
`CASINO_NICKNAME_GUILD_ID` (real Sosse nicknames stay off until separately approved).

The scripts refuse to run when `DATABASE_PATH` is not this installation's `data\casino.db`, and the
bot refuses to start while another process holds the same database (an OS-level lock).

## Starting automatically

`scripts\Install-CasinoTask.ps1` registers the scheduled task **EmeraldRoomCasino-Stable** (its own
task; the music bot's task is never read or changed). At logon of this Windows user, after 30 s, it
runs `scripts\run-casino.ps1`, the supervisor:

- runs exactly one bot process for this installation (a second supervisor exits at once);
- restarts the bot after a crash: after 5 s, 15 s, 30 s, 1, 2 and 5 minutes; after 8 quick failures in
  a row it tries every 30 minutes and reports `crash-loop`; a run over 10 minutes resets the count;
- does **not** restart after an intentional stop (`Stop-Casino.ps1` sets a flag first) or when the
  bot refuses to start (exit code 2: a configuration problem or another instance on the database);
- writes `logs\supervisor.log`, per-run console logs (kept 30 days) and `state\casino.json`.

Like the music bot, it runs while you are logged in to Windows (no stored password). After a PC
restart it comes back when you log in.

## Day-to-day commands

From `C:\Users\Skrra\Documents\Programmering\Discord-Casino-Bot-stable\scripts` in PowerShell:

| Task | Command |
| --- | --- |
| Status: running?, verified PID, release, database, uptime, backups, recent errors | `.\Status-Casino.ps1` |
| Start | `.\Start-Casino.ps1` |
| Stop gracefully (no automatic restart until Start) | `.\Stop-Casino.ps1` |
| Restart | `.\Restart-Casino.ps1` |
| Backup now (verified, safe while running) | `.\Backup-Casino.ps1` |
| Update to a commit | `.\Update-Casino.ps1 -Repo <casino git repo> -Commit <sha or tag>` |
| Roll back to the previous release | `.\Rollback-Casino.ps1` |

Every script finds the bot only by its command line containing this installation's exact config
file. Nothing else is ever stopped. A graceful stop asks the bot to finish (it watches
`data\casino.db.stop`): in-flight work completes, the database closes, the process exits 0.

## Backups

- **Automatic:** the bot takes a verified backup every `BACKUP_INTERVAL_HOURS` (6) while it runs, the
  first one shortly after startup when the newest is older than that.
- **Before every update:** `Update-Casino.ps1` takes a `pre-upgrade` backup and stops if it fails.
- **Manual:** `Backup-Casino.ps1`.

Each backup uses SQLite's online backup API (consistent even while the bot writes; the WAL is
included), is opened read-only and checked (`integrity_check`, schema version, every balance equal
to its ledger), and only then gets its final name and a `.json` report. Retention: every automatic
backup for 7 days, then the newest of each day until 30 days; manual and pre-upgrade backups for
90 days; the three newest verified backups are never deleted, whatever their age.

**Restore test (any time):** `node <release>\dist\scripts\db-tool.js restore-test <backup.db> <scratch folder>`
copies the backup into the scratch folder, starts the casino on the copy (migrations, recovery,
reconciliation) and reports players, chips, ledger rows, rounds, events and settings. The original is
not touched.

### Recovering from a corrupted or missing database

1. `.\Stop-Casino.ps1` (if it is still running).
2. Pick the newest backup whose `.json` says `"ok": true` (`.\Status-Casino.ps1` shows the latest).
3. `node releases\<current>\dist\scripts\db-tool.js check <that backup>` must print `"ok": true`.
4. Move the damaged `data\casino.db`, `casino.db-wal` and `casino.db-shm` aside (keep them).
5. Copy the backup to `data\casino.db`.
6. `.\Start-Casino.ps1`, then `.\Status-Casino.ps1`.

Everything played after that backup is lost (at most 6 hours with the defaults); open tables in the
backup are restored and their bets settled or refunded as usual.

## Updating

```
.\Update-Casino.ps1 -Repo C:\Users\Skrra\Documents\Programmering\Discord-Casino-Bot-grand -Commit <sha or tag>
```

1. Builds a frozen release from that commit in a temporary git worktree (`npm ci`, typecheck, build;
   `-RunTests` also runs the test suite), then installs production dependencies only.
2. Rehearses the migrations on an online-backup copy of the production database; any problem stops
   the update with nothing changed.
3. Takes a verified pre-upgrade backup.
4. Stops the bot gracefully, switches `current.txt`, starts it (about 10 s offline).
5. Health check: online, still running after 60 s, no errors logged, every balance equal to its ledger.
6. If the health check fails, switches back to the previous release automatically.

**Rollback keeps the database by default.** Migrations only ever add tables and columns, so an older
release runs on a newer database and nobody's play since the update is lost. Restoring the
pre-upgrade backup instead is a separate, deliberate step:
`.\Rollback-Casino.ps1 -RestoreBackup <file> -AcceptLosingNewerActivity` (it backs up the current
database first).

## Development alongside production

- Develop in the git worktree (`Discord-Casino-Bot-grand` or a new one); test with `npm test`,
  `npm run simulate`, the fake-Discord harness and benches. None of this needs Discord.
- **Never run a development bot with the production token while production runs.** For live Discord
  testing alongside production, create a second Discord application (its own token) and a test server
  or channel, and use the `CASINO_TEST_*` settings with its own database.
- Ship a change by committing, waiting for green CI, then `Update-Casino.ps1 -Commit <sha>`.
- Rehearse migrations before shipping: `node dist/scripts/db-tool.js rehearse <copy of production db> <scratch>`.

## Discord setup checklist (production)

`npm run check:discord` (read-only) reports the bot's permissions in #casino, whether members can see
the channel, and which commands are registered.

- The bot needs, in #casino: View Channel, Send Messages, Embed Links, Attach Files, Read Message
  History, Create Public Threads, Create Private Threads, Send Messages in Threads, Manage Threads.
  It does **not** need Administrator.
- Members need View Channel, Read Message History and Use Application Commands in #casino. Buttons
  and menus need nothing more (they don't need Send Messages); public table threads inherit the
  channel's access, and the bot adds seated players to private table threads itself.
- Recommended: Server Settings → Integrations → the casino bot → limit its commands to #casino. With
  the channel guard on, commands used elsewhere get no answer, so it's better they don't appear there.
- Register the commands for the server in production mode (no development tools):
  `node --env-file=config\casino.env releases\<current>\dist\scripts\register-commands.js`.
- Run `/casinoadmin setup` in #casino once if the lobby is missing.

## Troubleshooting

| Symptom | Look at |
| --- | --- |
| Status says STOPPED and the stop flag is set | Intentionally stopped: `.\Start-Casino.ps1` |
| Supervisor state `refused` | `logs\node-*.err.log`: configuration problem or another bot on the database |
| Supervisor state `crash-loop` | `logs\casino-<today>.log` errors; fix, then `.\Restart-Casino.ps1` |
| Errors in Status | `logs\casino-<date>.log` (JSON lines; `level` = error/warn) |
| "Latest backup: none" or old | `database backup failed` entries in the log; `.\Backup-Casino.ps1` to test |
