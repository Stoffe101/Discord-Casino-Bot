# The Emerald Room v1.0.1 (maintenance)

No gameplay changes. Players' chips, progress and settings are untouched; no database migration.

## Fixed

- **Backups are single files again.** Each verified backup used to leave two small side files
  (`.partial-shm`, `.partial-wal`) in the backup folder: the verification opened the copy in the
  live database's WAL mode. Backups are now switched to a self-contained single file before they are
  verified, so nothing is left beside them. Side files left by v1.0.0 backups are removed by the
  backup prune, but only when that is provably safe: no backup is being written under that name and
  the WAL file is empty. A WAL with content is never removed. The live database keeps running in WAL
  mode, and a restored backup is switched back to WAL when the bot opens it.
- **No console window when the casino starts.** The autostart task now starts the supervisor through
  Windows' headless console host, so no window appears at logon or when the scripts start or
  restart the casino, and a fullscreen game keeps its focus. The task has to be re-registered once
  with the new installer (see `docs/OPERATIONS.md`, "Updating to v1.0.1").

## For development

- **A separate development bot.** `ops\dev\Start-DevBot.ps1` and `Stop-DevBot.ps1` run a second
  Discord application in the personal test server, next to production. The start script refuses the
  production bot (it asks Discord which application the token belongs to), the production server and
  the production database. Setup: `docs/OPERATIONS.md`, "The development bot".
