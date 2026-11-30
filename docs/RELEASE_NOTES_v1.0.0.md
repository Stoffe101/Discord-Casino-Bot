# The Emerald Room v1.0.0

The first official release: a private casino for one Discord server, with free, fictional chips.
Chips can't be bought, sold or cashed out and have no value outside the casino.

## Games

- **Blackjack:** multiplayer tables of up to 7 seats in their own threads, public or private (access
  code), with split, double, insurance and surrender, a 400 ms solo deal, animated deals and draws (a
  round-ending draw shows the card first, then the dealer's turn), and a private "My hand" view.
- **Texas Hold'em:** tables of up to 6 seats with real buy-ins held in escrow, side pots, a moving
  big blind with a dead button, missed-blind rules with "Wait for big blind", turn timers and a private
  "My hand" view. New accounts can put at most two table minimums at risk on their first day.
- **Roulette:** one shared European wheel per server; everyone bets, a majority of "Ready" votes spins
  it early.
- **Emerald Slots:** a personal machine with an animated spin.
- **Coinflip:** challenge a friend; the winner takes the pot.

## Social

- **Casino events:** scheduled sessions with registration, capacity and invitation codes. A Blackjack
  event opens its own table 15 minutes before the start; registered players sit with one click.
  Private events admit registered players only.
- **Chip gifts** between friends (accounts at least a day old, daily limit), table discovery, "My
  table", private tables, casino activity and big-win highlights in the lobby.
- **The Broke Boy Buy-in:** a player who is out of chips can claim the Emerald Relief Fund (50 chips,
  once every 24 hours), but only **as Sosse**: no name, no chips. After a consent screen that says
  exactly what happens, their real nickname in this server becomes `Sosse` for one hour (everyone
  sees it: chat, voice channels, the member list), and their exact previous nickname, or none,
  comes back by itself. Their Discord username never changes. Nothing is announced and nobody is
  pinged; a nickname they change themselves during the hour is left alone. A player Discord won't
  let the bot rename (the server owner, or anyone whose highest role is at or above the bot's) gets
  the chips without the name. Admins can switch the nickname off (relief is then ordinary, with an
  optional casino title) and set the duration (5 minutes to 24 hours); nicknames already changed
  are still restored.

## Economy and progression

- 500 starting chips; passive income of 8 chips an hour, stored for up to 48 hours; daily reward
  with a streak bonus; missions; achievements; the Emerald Relief Fund for players who run dry.
- Wallet, match history, statistics, leaderboards (with opt-out), cosmetics.
- Every chip movement is written to an append-only ledger; every balance always equals its ledger.

## For the server owner

- `/casinoadmin`: settings, wallet adjustments (always audited), audit log, table management, health
  check, a read-only "Unusual transfers" review, and Sosse nicknames (permission and role checks,
  nicknames waiting to be restored, failed restorations with a retry button).
- The bot acts only in the configured casino channel and its threads, keeps #casino to the lobby and
  live items, never pings, and never deletes anyone else's messages. Its one action outside #casino
  is the Sosse nickname: the channel guard lets through only a single member's nickname, set to
  `Sosse` for a player who just consented or back to that player's saved original.
- Needed Discord permissions: the nine #casino permissions plus Manage Nicknames, with the bot's
  role above its players' roles; not Administrator (see [OPERATIONS.md](OPERATIONS.md)).
- Production hosting: automatic start at logon with crash recovery, verified backups every 6 hours,
  log retention, and scripts to start, stop, check, back up, update and roll back
  (see [OPERATIONS.md](OPERATIONS.md)).

## Upgrading an existing casino

Migrations run automatically on the first start and keep every balance, ledger row, match, event,
preference, achievement and setting. Passive income already waiting is credited at the rate it was
earned under (migration 7); migration 8 adds the Sosse nickname records. Defaults change for
servers that never set them: starting chips 1,000 →
500, passive income 50/h → 8/h (stored 48 h instead of 24 h), daily reward 250 → 100, streak bonus
25 → 10, and Hold'em is on. Servers keep any value an administrator set.

## Fixed in the release audit

- A Blackjack button left on an old private view could act on a later hand (buttons now carry their hand).
- A player could be told an action failed when it had succeeded (a second acknowledgement after the
  2.2 s safety acknowledgement).
- A private event's table code reached its host and let unregistered members sit; private event
  tables were listed for everyone.
- "My hand" could promise "post and play" to a player who would not be dealt in.
- Upgrading a first-release database credited waiting passive income at 20/h instead of 50/h.
- Timers firing a millisecond early could leave a roulette wheel unspun or a Hold'em turn without a
  timeout; a clock a few seconds off Discord's made every click slower.
- The admin "Refresh lobby" did nothing after the lobby was deleted; setup could race a refresh into
  two lobbies; a long audit log could exceed Discord's text limit.

## Known limitations

- **Sosse nickname limits are Discord's:** the bot can never rename the server owner, nor anyone
  whose highest role is at or above the bot's; those players are told so before claiming and can
  still claim normally. Discord has no "change only if unchanged" for nicknames, so a nickname
  changed by hand in the fraction of a second between the bot's check and its restore would be
  overwritten. While the bot is stopped, nobody's nickname is restored; it happens when it runs again.
- If Discord fails to apply the Sosse nickname, the player keeps the chips and is told so, but can
  only try the nickname again with their next relief claim.
- Animated images take Discord's own client about 2–4 seconds to load the first time; the game
  itself has already moved on and the buttons work meanwhile.
- If the PC's clock drifts several seconds from Discord's, the bot corrects for it, but keeping
  Windows Time running is recommended.
- Multiplayer behaviour was verified with simulated players (up to 120 at 20 tables) and one real
  Discord account; play by several real people at once has not been observed yet.
- The real nickname change was verified live on Discord against a third-party bot in the owner's
  server (applied, seen in the member list, restored automatically, restored by a restarted bot);
  the full consent-and-claim flow was verified with simulated players. No real person's nickname has
  been changed yet.
