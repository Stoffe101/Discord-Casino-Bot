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
CASINO_NICKNAME_GUILD_ID=<the friends' server>   the one server where the real Sosse nickname is allowed
```

`CASINO_NICKNAME_GUILD_ID` must be the same server as `CASINO_GUILD_ID` (the bot refuses to start
otherwise). Leave it out to keep the Sosse option as a casino title only; nicknames already changed
are still restored either way.

Development-only settings that must **not** appear in production: `CASINO_TEST_MODE`,
`CASINO_TEST_*`, `DISCORD_DEV_GUILD_ID` (use the guard's server instead) and `ALLOW_DEV_RESET=true`.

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
the channel, which commands are registered, and (`sosseNickname`) whether the Sosse nickname can
work: Manage Nicknames, the bot's highest role, and the roles at or above it.

- The bot needs, in #casino: View Channel, Send Messages, Embed Links, Attach Files, Read Message
  History, Create Public Threads, Create Private Threads, Send Messages in Threads, Manage Threads.
- For the Sosse nickname it also needs **Manage Nicknames** as a server permission (on its role, not
  a channel override), and its role must sit **above the highest role of every player** whose
  nickname it should change. Discord compares the highest roles: the bot can never rename the
  server owner, nor anyone whose highest role is at or above the bot's. Players it cannot rename
  still get ordinary relief; the consent screen tells them why. The bot never needs Manage Roles.
- It does **not** need Administrator.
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
| Someone is still called Sosse after the hour | `/casinoadmin panel` → Sosse nicknames: the state, last error and next retry. Usually a role placed above the bot's or Manage Nicknames removed; fix it and press Retry |

## Sosse nicknames (the Broke Boy Buy-in)

A player who is out of chips can take relief "as Sosse": after a consent screen, their nickname in
this server becomes `Sosse` for the Sosse duration (Economy setting, 60 minutes by default), and
their exact previous nickname (or none) comes back automatically.

- **Where:** only the server in `CASINO_NICKNAME_GUILD_ID`, and only while its admins have both
  Economy switches on (Sosse option, Sosse server nickname). Switching either off stops new
  nicknames; nicknames already changed are still restored on time.
- **Records:** the `relief_nicknames` table holds, per player, the original nickname, the expiry and
  the state (`pending` before Discord answered, `applied`, `refused`, `failing`, `abandoned`). The
  expiry is stored, so a restart or a reboot neither loses nor extends it; a nickname that expired
  while the bot was off is restored at the next start.
- **Restoration** writes the original back only while Discord still shows `Sosse`; a nickname the
  player or an admin chose in the meantime is left alone. Failures are retried after 1, 5, 15, 60,
  180 minutes, then every 6 hours; after 7 days the record waits for an admin (Retry button).
- **Guard:** the channel guard allows exactly one kind of member edit: `PATCH` of a single member's
  nickname (`{ nick }` only), and only `Sosse` for a record that is waiting for Discord, or that
  record's saved original. Roles, kicks, bans, timeouts, voice, other members and other servers stay
  refused.
- **Before stopping production for good** (or rolling back the cutover), open the Sosse nicknames
  screen: anyone still listed keeps `Sosse` until the bot runs again. Either let those expire with
  the bot running, or reset their nickname by hand in Discord.

## First production cutover (v1.0.0)

Prepared already: the installation folder and config, the frozen release `v1.0.0-8a201b9` (commit
`8a201b9`, green CI on Windows and Ubuntu), the scheduled task (registered, **disabled**). The
earlier candidate `v1.0.0-644f4dd` (without the Sosse nickname) was removed from `releases\`. The
cutover itself waits for the owner's go-ahead. About 2 minutes of downtime. Commands run in the
installation folder (`Discord-Casino-Bot-stable`) unless a step names another folder.

**Database.** Production starts from the first release's database
(`Discord-Casino-Bot\data\casino.db`, the original production record). The expansion's test
database (`Discord-Casino-Bot-grand\data\grand-test.db`) is a test environment and is not copied.

1. **Release:** `Get-Content releases\v1.0.0-8a201b9\RELEASE.json` names commit `8a201b9`.
2. **Built and verified:** the release was built by `Update-Casino.ps1 -BuildOnly` (typecheck and
   build in a clean worktree, production dependencies only); its db-tool rehearsed, backed up and
   restore-tested a copy of the first release's database.
3. **Rehearse again** (read-only on the source):
   `node releases\v1.0.0-8a201b9\dist\scripts\db-tool.js rehearse <db> scratch`
   must print `"ok": true` (schema 1 → 8, every balance equal to its ledger).
4. **The database** (`<db>` above and below): `..\Discord-Casino-Bot\data\casino.db` (1 server).
5. **What carries over:** `node releases\v1.0.0-8a201b9\dist\scripts\db-tool.js inspect <db>`
   shows the players and chips (and `"mismatched": 0`).
6. **Nothing in play:** the first release's bot is not running; the test runtime must have no open
   table mid-hand (`node data\deploy-check.mjs inspect` in the grand worktree).
7. **Stop the test runtime** (it uses the same bot token; two gateways on one token are not allowed):
   in the grand worktree, create `data\grand-test.db.stop` and wait until its process
   (`data\grand-test-runtime.json`) has exited. Then retire its lobby, which production would
   otherwise leave in #casino un-updated:
   `node --env-file=..\Discord-Casino-Bot\.env data\retire-test-lobby.mjs --delete` (in the grand
   worktree). It deletes only the message `grand-test.db` records as its lobby, and only if this bot
   wrote it and the test runtime has stopped; without `--delete` it is a dry run. Production keeps
   the first release's lobby message (it updates it) and sweeps that release's closed table panel.
8. **Install, back up and start:**
   `.\scripts\Update-Casino.ps1 -Release v1.0.0-8a201b9 -InitialDatabase <full path of db>`
   copies the database by online backup (the original is only read), rehearses, takes a verified
   pre-upgrade backup, switches to the release, starts it (migrations 2–8 run on the first start)
   and health-checks it for 60 s. On this first install there is no earlier release to fall back
   to: a failed health check exits 1 and leaves the bot running for inspection (`Status-Casino.ps1`,
   the log); stop it with `Stop-Casino.ps1` if it is unhealthy.
9. **Rollback artifacts:** the pre-upgrade backup in `backups\` and the untouched original database;
   the test runtime and its frozen builds stay in the grand worktree.
10. **Exactly one instance:** `.\scripts\Status-Casino.ps1` shows RUNNING with one verified PID; the bot's
    database lock refuses any second one.
11. **Server and channel:** the log line `Channel guard: outgoing Discord actions are limited to one
    channel and its threads` names the configured server and #casino.
12. **Ledger:** `node releases\v1.0.0-8a201b9\dist\scripts\db-tool.js inspect data\casino.db` shows
    `"mismatched": 0`; `/casinoadmin health` in Discord.
13. **Lobby:** the lobby message in #casino updates (or `/casinoadmin setup` in #casino).
14. **Commands:**
    `node --env-file=config\casino.env releases\v1.0.0-8a201b9\dist\scripts\register-commands.js`
    (server only, no development tools), then `npm run check:discord` from the grand worktree with
    the production settings shows `devToolsRegistered: false`.
15. **Games:** Games in Discord shows Blackjack, Hold'em, Roulette, Slots, Coinflip and Events.
16. **Autostart:** `.\scripts\Install-CasinoTask.ps1 -Enable`, then `.\scripts\Status-Casino.ps1`
    shows the task Ready.
17. **Logs:** `.\scripts\Status-Casino.ps1` shows 0 errors; `logs\casino-<today>.log` has the
    startup lines.
18. **Sosse nickname:** `config\casino.env` has `CASINO_NICKNAME_GUILD_ID` = `CASINO_GUILD_ID`;
    `npm run check:discord` with the production settings shows `sosseNickname.authorized: true` and
    `botHasManageNicknames: true`; `/casinoadmin panel` → Sosse nicknames shows ✅ for the
    authorization, the switches and Manage Nicknames, and lists the roles the bot cannot rename.

**Owner's Discord changes before inviting friends** (nothing here is changed by the scripts, and the
bot does not need to be invited again):

1. #casino: give @everyone (or the friends' role) View Channel, Read Message History and Use
   Application Commands.
2. The bot's own role (the integration role named after the bot): give it, as server permissions,
   Manage Nicknames plus the nine #casino permissions listed above (or grant those nine as a #casino
   override instead).
3. Drag the bot's own role **above every role your friends hold** (Server Settings → Roles). Today
   its rights come from a high role with Administrator; once that is gone, its own role decides who
   it can rename, and a role near the bottom of the list could rename nobody.
4. Then remove the high role with Administrator from the bot.
5. Run `npm run check:discord` with the production settings: `botHasAdministrator: false`,
   `botPermissionsOk: true`, `sosseNickname.botHasManageNicknames: true`, and
   `rolesAtOrAboveBot` lists only roles whose holders should not be renamed (Discord never lets a
   bot rename the server owner in any case).
6. Optionally limit the bot's commands to #casino (Server Settings → Integrations).

**Rollback of the cutover:** first open Sosse nicknames in `/casinoadmin panel`: anyone listed keeps
the nickname `Sosse` while the bot is stopped (it is restored when the bot next runs), so wait for
them to expire or reset those nicknames by hand. Then `.\scripts\Stop-Casino.ps1` (its stop flag
keeps it stopped, also across reboots) and, if wanted, restart the test runtime from the grand
worktree. The original database was never modified, so going back loses only what was played in
production since the cutover.
