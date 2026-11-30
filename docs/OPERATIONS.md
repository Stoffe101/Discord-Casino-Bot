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
- **Never run a development bot with the production token while production runs.** The test runtime
  in the grand worktree uses the same bot token as production; starting it would open a second
  gateway connection. Stop production first (`Stop-Casino.ps1`), or use a second application:
- **The development bot** (a second Discord application, so live testing never stops production):
  1. Owner, once: at <https://discord.com/developers/applications> create a new application (for
     example "Emerald Room DEV"), open **Bot**, reset and copy its token (no privileged intents are
     needed), then invite it to the **personal test server only** with
     `https://discord.com/oauth2/authorize?client_id=<its application ID>&scope=bot+applications.commands&permissions=395271326720`.
     Give it access to the test #casino and, for nickname tests, a role above the test subject's.
  2. Copy `ops\dev\dev-bot.env.example` to `data\dev-bot.env` in the development worktree (the
     `data\` folder is never committed) and fill in the token, the application ID and the personal
     server's IDs. The token goes only into that file.
  3. One-time switch of the test database to the new bot: the test lobby in the personal server was
     posted by the production application, which the new bot cannot edit. Record the lobby channel
     without a message (the new bot then posts its own lobby) and retire the old one
     (`data\retire-test-lobby.mjs`, with the production token, REST only). Optionally remove the
     production application's commands from the personal server, so only the development bot's
     appear there.
  4. Register its commands: `node --env-file=data\dev-bot.env dist\scripts\register-commands.js`
     (to `DISCORD_DEV_GUILD_ID`), then `.\ops\dev\Start-DevBot.ps1` / `.\ops\dev\Stop-DevBot.ps1`.
  `Start-DevBot.ps1` refuses the production application (it asks Discord which bot the token
  belongs to), the production server and any database under `Discord-Casino-Bot-stable`, and runs
  hidden from a frozen copy of the build (`data\runtime-dist-dev`).
- Production's database, logs, backups, config and releases live only under
  `Discord-Casino-Bot-stable`; the scripts refuse any other database, and the bot's database lock
  refuses a second process on it. Development never points at that folder.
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

A player who is out of chips gets relief only "as Sosse" (no name, no chips): after a consent
screen, their nickname in this server becomes `Sosse` for the Sosse duration (Economy setting, 60
minutes by default), and their exact previous nickname (or none) comes back automatically. A player
Discord won't let the bot rename (the server owner, a highest role at or above the bot's) gets the
relief without the name; the bot checks this with Discord at the moment of the claim, so moving the
bot's role takes effect immediately. If Discord does not answer that check, nothing is paid and the
player can try again. Where the nickname is switched off, relief is ordinary (with the optional
casino title).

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

## Production launch (v1.0.0)

Production runs in the friends' server; the owner's personal server stays the test server. They are
two separate servers served by one bot application (one token), so only one of the production bot
and the test runtime may be connected at a time (see "Development alongside production").

**Database.** The friends' server is new, so production starts with a fresh database
(`data\casino.db`, created by the release's migrations): every player gets the starting chips once,
when their casino account is created. The first release's database
(`Discord-Casino-Bot\data\casino.db`) and the test database
(`Discord-Casino-Bot-grand\data\grand-test.db`) belong to the personal server. They are not copied
(no personal-server players, lobbies, tables, events or nickname records reach production) and stay
in place for testing, with verified copies in `archive\pre-launch-<date>\`.

Steps (in the installation folder unless a step names another):

1. **Release:** built from the `v1.0.0` tag:
   `.\scripts\Update-Casino.ps1 -Repo <grand worktree> -Commit v1.0.0 -BuildOnly`. Its
   `RELEASE.json` names the tagged commit.
2. **Read-only checks** with the production IDs:
   `node --env-file=config\casino.env releases\<release>\dist\scripts\check-discord.js` shows
   `botPermissionsOk: true`, `botHasAdministrator: false`, members can view the channel and use
   commands, and `sosseNickname.authorized` / `botHasManageNicknames: true`.
3. **Config:** `config\casino.env`: `CASINO_GUILD_ID`, `CASINO_CHANNEL_ID` and
   `CASINO_NICKNAME_GUILD_ID` name the friends' server and its casino channel.
4. **Stop the test runtime** (same token): create `data\grand-test.db.stop` in the grand worktree,
   after checking it has no open tables and no pending Sosse records (`relief_nicknames` empty). Its
   lobby in the personal server stays; it updates again when the test runtime next runs.
5. **Lobby channel:** before the first start, the fresh database is created with the release's own
   code and the casino channel is recorded as the lobby channel (what `/casinoadmin setup` records).
   The bot posts the one lobby at start-up and keeps updating that message.
6. **Install and start:** `.\scripts\Update-Casino.ps1 -Release <release>` (no
   `-InitialDatabase`): pre-upgrade backup, switch, start, 60-s health check.
7. **Commands:**
   `node --env-file=config\casino.env releases\<release>\dist\scripts\register-commands.js`
   registers to the production server only, without the development tools (no global commands).
8. **Verify:** `.\scripts\Status-Casino.ps1` (one PID, 0 errors); `db-tool.js inspect data\casino.db`
   (`"mismatched": 0`); check-discord (`devToolsRegistered: false`); the lobby in the casino channel;
   `/casinoadmin panel` → Sosse nicknames.
9. **Autostart:** `.\scripts\Install-CasinoTask.ps1 -Enable`.

**No console window (v1.0.1).** `Install-CasinoTask.ps1` registers the task to start the supervisor
through Windows' headless console host (`conhost.exe --headless powershell.exe ...`), so no console
window is created at logon or when `Start-Casino.ps1` / `Restart-Casino.ps1` / `Update-Casino.ps1`
start the task, and a fullscreen game keeps its focus. A task registered by v1.0.0 (plain
`powershell.exe -WindowStyle Hidden`) can still flash a console briefly: re-register it before the
first task-started run (see "Updating to v1.0.1").

**Updating to v1.0.1** (in the installation folder; the casino keeps running until step 3):
1. Build: `.\scripts\Update-Casino.ps1 -Repo <grand worktree> -Commit v1.0.1 -BuildOnly`.
2. Re-register the task with the new release's installer, so the restart below already starts
   without a window:
   `& .\releases\<release>\ops\windows\Install-CasinoTask.ps1 -Root (Get-Location).Path`
   (it re-registers `EmeraldRoomCasino-Stable`, enabled; the running casino is not restarted).
3. Deploy: `.\scripts\Update-Casino.ps1 -Release <release>`: pre-upgrade backup, a few seconds
   offline, health check. The first automatic backup afterwards also removes the side files v1.0.0
   backups left in `backups\` (only empty ones, never while a backup is being written).

**Discord setup of the friends' server** (done by the owner; the scripts change nothing in Discord):
members can view #casino, read its history and use application commands; the bot's own role has
Manage Nicknames and the nine #casino permissions, sits directly below the server's top role, and has
no Administrator. Members whose highest role is that top role, and the server owner, cannot be
renamed: they get ordinary relief only (the consent screen says why).

**Rollback:** first open Sosse nicknames in `/casinoadmin panel`: anyone listed keeps the nickname
`Sosse` while the bot is stopped (it is restored when the bot next runs), so wait for them to
expire or reset those nicknames by hand. Then `.\scripts\Stop-Casino.ps1` (its stop flag keeps it
stopped, also across reboots). The personal server's databases were never touched.
