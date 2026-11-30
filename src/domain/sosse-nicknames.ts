import { DAY, MINUTE } from '../core/clock.js';
import { UserError } from '../core/errors.js';
import { KeyedSerialQueue } from '../core/serial-queue.js';
import type { CasinoApp } from '../app/casino-app.js';
import { reliefError, type LedgerRow } from './economy/economy-service.js';

/**
 * The Sosse nickname: a player who is out of chips may take their relief "as Sosse". With their
 * explicit consent their real nickname in the one authorized server becomes `Sosse` for the
 * server's Sosse duration (60 minutes by default), and their exact previous nickname (or none)
 * comes back automatically afterwards.
 *
 * SQLite and Discord cannot share a transaction, so the order is what keeps it safe:
 *   1. eligibility, the authorized server, and Discord's view of the member (permissions, role
 *      hierarchy, server owner) are checked; nothing is paid or saved if the change cannot work;
 *   2. ONE transaction pays the relief (EconomyService.claimRelief, the only relief payment) and
 *      saves the lifecycle record: the exact original nickname (null = no nickname), the expiry,
 *      the relief entry and the consent time, state 'pending';
 *   3. only then is Discord asked to set `Sosse`; its answer moves the record to 'applied' or
 *      'refused'. If the answer is lost (timeout, network), the record stays 'pending'.
 * A crash between 2 and 3 leaves a 'pending' record whose original nickname is saved: at expiry it
 * is restored if Discord shows `Sosse`, and closed if it never landed. The expiry is the stored
 * timestamp, so restarts (of the bot or of Windows) never extend or lose it.
 *
 * Restoration writes the saved original only while Discord still shows `Sosse`: a nickname the
 * player or an admin set in the meantime is left alone. Discord has no compare-and-set for
 * nicknames, so the check is a fresh read immediately before the write. Failed restorations are
 * retried with backoff (1 min up to every 6 h); after 7 days they wait for an admin.
 *
 * The outbound guard lets the bot change a nickname only through authorizes(): Sosse for a
 * member whose record was just saved, or that record's saved original. Nothing else.
 */
export const SOSSE = 'Sosse';

/** Why the bot cannot change a member's nickname. */
export type NicknameBlock = 'owner' | 'hierarchy' | 'permission';

export interface NicknameMember {
  nickname: string | null;
  manageable: boolean;
  /** Why not, when not manageable. */
  blocked?: NicknameBlock;
  /** Sets the nickname; resolves with the nickname Discord reports afterwards. */
  setNickname(nickname: string | null): Promise<string | null | void>;
}

/** Server-wide facts for the admin screen. */
export interface NicknameServerStatus {
  manageNicknames: boolean;
  /** The casino's highest role, which must be above the roles of the players it renames. */
  botRole: { name: string; position: number } | null;
  /** Roles at or above the casino's highest role (their members cannot be renamed), highest first. */
  rolesAtOrAbove: string[];
}

export interface NicknameMembers {
  lookup(guildId: string, userId: string): Promise<NicknameMember | null>;
  status?(guildId: string): Promise<NicknameServerStatus | null>;
}

export type LeaseState = 'pending' | 'applied' | 'refused' | 'failing' | 'abandoned';

export interface Lease {
  guild_id: string;
  user_id: string;
  original_nick: string | null;
  nickname: string;
  state: LeaseState;
  relief_ref: string | null;
  consented_at: number | null;
  applied_at: number | null;
  expires_at: number;
  retry_at: number;
  attempts: number;
  last_error: string | null;
}

export type SosseUnavailable = 'disabled' | 'active' | 'unreachable' | 'not_member' | NicknameBlock;

export type SosseOffer =
  | { available: true; current: string | null; minutes: number }
  | { available: false; reason: SosseUnavailable; until?: number };

export type NicknameOutcome = 'applied' | 'refused' | 'uncertain' | 'already';

export interface SosseClaim {
  ledger: LedgerRow;
  /** When the original nickname (and the casino title) come back. */
  until: number;
  nickname: NicknameOutcome;
  /** For 'refused': what Discord said, in words a player understands. */
  detail?: string;
}

/** States whose nickname may still have to be restored. */
const UNFINISHED: readonly LeaseState[] = ['pending', 'applied', 'failing', 'abandoned'];
/** States the restoration pass works on by itself ('abandoned' waits for an admin). */
const RESTORING: readonly LeaseState[] = ['pending', 'applied', 'failing'];
/** Backoff between restoration attempts, in minutes (the last value repeats). */
const BACKOFF_MINUTES = [1, 5, 15, 60, 180, 360];
const GIVE_UP_AFTER = 7 * DAY;
/** Restorations per pass; more due ones continue a moment later. */
const BATCH = 10;
const BATCH_PAUSE_MS = 2_000;
/** Upper bound on one Discord step, so a slow API never holds a player's request for long. */
const DISCORD_TIMEOUT_MS = 8_000;
const TIMER = 'sosse:restore';

export const SOSSE_UNAVAILABLE_TEXT: Record<SosseUnavailable, string> = {
  disabled: 'The Sosse nickname is switched off on this server.',
  active: 'You are still Sosse from an earlier claim.',
  unreachable: 'Discord did not answer just now, so nothing was claimed. Try again in a moment.',
  not_member: 'The casino could not find you as a member of this server.',
  owner: 'Discord never lets a bot change the server owner’s nickname.',
  hierarchy: 'Your highest role is at or above the casino’s role, so Discord does not let the casino change your nickname.',
  permission: 'The casino is missing the Manage Nicknames permission on this server.',
};

class Timeout extends Error {
  constructor(what: string) {
    super(`Discord did not answer within ${DISCORD_TIMEOUT_MS / 1000} s (${what})`);
  }
}

function bounded<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Timeout(what)), DISCORD_TIMEOUT_MS);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Discord's HTTP status for a refused request (DiscordAPIError.status), if there was one. */
function httpStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

function discordCode(error: unknown): number | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? code : undefined;
}

/** A definite refusal: Discord answered and did not apply the change (not 429, not 5xx). */
function refused(error: unknown): boolean {
  const status = httpStatus(error);
  return status !== undefined && status >= 400 && status < 500 && status !== 429;
}

const UNKNOWN_MEMBER = 10007;

function describe(error: unknown): string {
  const status = httpStatus(error);
  const message = error instanceof Error ? error.message : String(error);
  return (status ? `HTTP ${status}: ` : '') + message.slice(0, 180);
}

function refusalText(error: unknown): string {
  const status = httpStatus(error);
  if (discordCode(error) === UNKNOWN_MEMBER) return 'Discord could not find you as a member of this server.';
  if (status === 403) return 'Discord refused: the casino lacks permission to change your nickname.';
  return 'Discord refused the nickname change.';
}

export class SosseNicknames {
  private readonly queue = new KeyedSerialQueue();
  private restoring: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly app: CasinoApp,
    /** The one server the deployment authorized (CASINO_NICKNAME_GUILD_ID); '' = none. */
    readonly approvedGuild: string,
    private readonly members: NicknameMembers,
  ) {}

  /** New Sosse nicknames: only in the authorized server, while its admins have the option on. */
  offered(guildId: string): boolean {
    const settings = this.app.settings.get(guildId);
    return this.approvedGuild !== '' && guildId === this.approvedGuild && settings.enabled
      && settings.economy.reliefTitle && settings.economy.reliefNickname;
  }

  lease(guildId: string, userId: string): Lease | undefined {
    return this.app.db.get<Lease>('SELECT * FROM relief_nicknames WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
  }

  /** Every record of a server, soonest first (admin screen). */
  leases(guildId: string): Lease[] {
    return this.app.db.all<Lease>('SELECT * FROM relief_nicknames WHERE guild_id = ? ORDER BY expires_at LIMIT 25', [guildId]);
  }

  async serverStatus(guildId: string): Promise<NicknameServerStatus | null> {
    if (!this.members.status) return null;
    try {
      return await bounded(this.members.status(guildId), 'server status');
    } catch {
      return null;
    }
  }

  /** What the consent screen may offer this player (reads Discord; changes nothing). */
  async offer(guildId: string, userId: string): Promise<SosseOffer> {
    return this.queue.run(key(guildId, userId), async () => {
      const blocked = this.precheck(guildId, userId);
      if (blocked) return blocked;
      let member: NicknameMember | null;
      try {
        member = await bounded(this.members.lookup(guildId, userId), 'member lookup');
      } catch {
        return { available: false, reason: 'unreachable' };
      }
      if (!member) return { available: false, reason: 'not_member' };
      if (!member.manageable) return { available: false, reason: member.blocked ?? 'hierarchy' };
      return { available: true, current: member.nickname, minutes: this.minutes(guildId) };
    });
  }

  /**
   * The player confirmed the Sosse option: pay relief once and change their nickname. The target
   * is always the player who confirmed (the router passes the interaction's own user).
   */
  async claim(guildId: string, userId: string): Promise<SosseClaim> {
    return this.queue.run(key(guildId, userId), async () => {
      const { db, clock, economy } = this.app;
      const blocked = this.precheck(guildId, userId);
      if (blocked) throw unavailable(blocked.reason);
      const status = economy.reliefStatus(guildId, userId);
      if (!status.eligible) throw reliefError(status.reason);
      let member: NicknameMember | null;
      try {
        member = await bounded(this.members.lookup(guildId, userId), 'member lookup');
      } catch {
        throw unavailable('unreachable');
      }
      if (!member) throw unavailable('not_member');
      if (!member.manageable) throw unavailable(member.blocked ?? 'hierarchy');
      const original = member.nickname;
      const now = clock.now();
      const until = now + this.minutes(guildId) * MINUTE;
      // One transaction: the relief payment (which re-checks eligibility) and the saved original.
      const ledger = db.transaction(() => {
        if (UNFINISHED.includes(this.lease(guildId, userId)?.state as LeaseState)) throw unavailable('active');
        const entry = economy.claimRelief(guildId, userId, true, until);
        if (original !== SOSSE) {
          db.run(
            `INSERT OR REPLACE INTO relief_nicknames
               (guild_id, user_id, original_nick, nickname, state, relief_ref, consented_at, applied_at, expires_at, retry_at, attempts, last_error)
             VALUES (?, ?, ?, ?, 'pending', ?, ?, NULL, ?, 0, 0, NULL)`,
            [guildId, userId, original, SOSSE, entry.id, now, until],
          );
        }
        return entry;
      });
      // Already called Sosse (by their own choice): nothing to change, nothing to restore.
      if (original === SOSSE) return { ledger, until, nickname: 'already' };
      this.arm();
      return { ledger, until, ...(await this.apply(guildId, userId, member)) };
    });
  }

  /** Called right after the record is saved, inside the player's queue. */
  private async apply(guildId: string, userId: string, member: NicknameMember): Promise<{ nickname: NicknameOutcome; detail?: string }> {
    const { db, clock, logger } = this.app;
    const mark = (state: LeaseState, error: string | null) => db.run(
      `UPDATE relief_nicknames SET state = ?, applied_at = CASE WHEN ? = 'applied' THEN ? ELSE applied_at END, last_error = ?
        WHERE guild_id = ? AND user_id = ?`,
      [state, state, clock.now(), error, guildId, userId],
    );
    let failure: unknown;
    try {
      const after = await bounded(member.setNickname(SOSSE), 'nickname change');
      // discord.js answers with the member record Discord saved; the test fakes answer nothing.
      if (after === undefined || after === SOSSE) {
        mark('applied', null);
        logger.info('Sosse nickname applied', { guildId, userId });
        return { nickname: 'applied' };
      }
      failure = new Error('Discord answered with a different nickname');
    } catch (error) {
      if (refused(error)) {
        mark('refused', describe(error));
        logger.warn('Sosse nickname refused by Discord', { guildId, userId, error: describe(error) });
        return { nickname: 'refused', detail: refusalText(error) };
      }
      failure = error;
    }
    // The answer was lost or unclear: ask Discord what the nickname is now.
    try {
      const fresh = await bounded(this.members.lookup(guildId, userId), 'member lookup');
      if (fresh?.nickname === SOSSE) {
        mark('applied', null);
        logger.info('Sosse nickname applied (confirmed by a fresh read)', { guildId, userId });
        return { nickname: 'applied' };
      }
    } catch {
      // Still unknown.
    }
    mark('pending', describe(failure));
    logger.warn('Sosse nickname change not confirmed; restoration will check at expiry', { guildId, userId, error: describe(failure) });
    return { nickname: 'uncertain' };
  }

  /**
   * Restore every due nickname (bounded batch). One pass at a time: a second caller (maintenance
   * and the expiry timer at once) joins the pass already running.
   */
  restoreDue(): Promise<void> {
    if (this.restoring) return this.restoring;
    this.restoring = this.restorePass().finally(() => {
      this.restoring = null;
      this.arm();
    });
    return this.restoring;
  }

  /** Startup: restore what came due while the bot was offline and arm the expiry timer. */
  start(): Promise<void> {
    this.stopped = false;
    return this.restoreDue();
  }

  stop(): void {
    this.stopped = true;
    this.app.scheduler.clear(TIMER);
  }

  /** Admins: try failed restorations of their server again now (after fixing permissions). */
  async retryNow(guildId: string): Promise<number> {
    const { changes } = this.app.db.run(
      `UPDATE relief_nicknames SET retry_at = 0, state = CASE WHEN state = 'abandoned' THEN 'failing' ELSE state END
        WHERE guild_id = ? AND state IN ('failing', 'abandoned')`,
      [guildId],
    );
    await this.restoreDue();
    return Number(changes);
  }

  /**
   * Outbound guard rule: may the bot set this member's nickname to `nick` now? Only `Sosse` for a
   * record saved moments ago and not yet answered, or the record's saved original. Returns the
   * reason for refusing, or null.
   */
  authorizes(guildId: string, userId: string, nick: string | null): string | null {
    const lease = this.lease(guildId, userId);
    if (!lease) return 'no Sosse nickname record for this member';
    if (nick === SOSSE && lease.nickname === SOSSE && lease.original_nick !== SOSSE) {
      return lease.state === 'pending' && this.app.clock.now() < lease.expires_at ? null : 'Sosse is only applied once, right after the player claims it';
    }
    if (nick === lease.original_nick) return UNFINISHED.includes(lease.state) ? null : 'this member has no nickname to restore';
    return 'only Sosse or the member’s saved original nickname may be set';
  }

  private precheck(guildId: string, userId: string): Extract<SosseOffer, { available: false }> | null {
    if (!this.offered(guildId)) return { available: false, reason: 'disabled' };
    const lease = this.lease(guildId, userId);
    if (lease && UNFINISHED.includes(lease.state)) return { available: false, reason: 'active', until: lease.expires_at };
    return null;
  }

  private minutes(guildId: string): number {
    return this.app.settings.get(guildId).economy.sosseMinutes;
  }

  private async restorePass(): Promise<void> {
    const { db, clock } = this.app;
    const now = clock.now();
    // A refused change never altered anything: forget it once it would have expired.
    db.run("DELETE FROM relief_nicknames WHERE state = 'refused' AND expires_at <= ?", [now]);
    const due = db.all<Lease>(
      `SELECT * FROM relief_nicknames WHERE state IN ('pending', 'applied', 'failing') AND expires_at <= ? AND retry_at <= ?
        ORDER BY expires_at LIMIT ?`,
      [now, now, BATCH],
    );
    for (const lease of due) {
      if (this.stopped) return;
      await this.queue.run(key(lease.guild_id, lease.user_id), () => this.restoreOne(lease));
    }
  }

  private async restoreOne(seen: Lease): Promise<void> {
    const now = this.app.clock.now();
    // Read again inside the queue: another pass or a new claim may have handled it already.
    const lease = this.lease(seen.guild_id, seen.user_id);
    if (!lease || lease.expires_at !== seen.expires_at || !RESTORING.includes(lease.state) || lease.expires_at > now || lease.retry_at > now) return;
    const { guild_id: guildId, user_id: userId } = lease;
    try {
      const member = await bounded(this.members.lookup(guildId, userId), 'member lookup');
      if (!member) return this.finish(lease, 'member left the server');
      // A nickname set since (by the player or an admin), or a change that never landed.
      if (member.nickname !== lease.nickname) return this.finish(lease, lease.state === 'pending' ? 'never applied' : 'changed since; left as it is');
      if (lease.original_nick === lease.nickname) return this.finish(lease, 'original was already Sosse');
      if (!member.manageable) throw new Error(SOSSE_UNAVAILABLE_TEXT[member.blocked ?? 'hierarchy']);
      await bounded(member.setNickname(lease.original_nick), 'nickname restore');
      this.finish(lease, 'restored');
    } catch (error) {
      if (discordCode(error) === UNKNOWN_MEMBER) return this.finish(lease, 'member left the server');
      this.retryLater(lease, error);
    }
  }

  private finish(lease: Lease, outcome: string): void {
    this.app.db.run('DELETE FROM relief_nicknames WHERE guild_id = ? AND user_id = ? AND expires_at = ?', [lease.guild_id, lease.user_id, lease.expires_at]);
    this.app.logger.info('Sosse nickname finished', { guildId: lease.guild_id, userId: lease.user_id, outcome });
  }

  private retryLater(lease: Lease, error: unknown): void {
    const now = this.app.clock.now();
    const attempts = lease.attempts + 1;
    const giveUp = now >= lease.expires_at + GIVE_UP_AFTER;
    const delay = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)]! * MINUTE;
    this.app.db.run(
      'UPDATE relief_nicknames SET state = ?, attempts = ?, retry_at = ?, last_error = ? WHERE guild_id = ? AND user_id = ?',
      [giveUp ? 'abandoned' : 'failing', attempts, now + delay, describe(error), lease.guild_id, lease.user_id],
    );
    const details = { guildId: lease.guild_id, userId: lease.user_id, attempts, error: describe(error) };
    if (giveUp) this.app.logger.error('Sosse nickname restoration gave up after 7 days; an admin can retry it', details);
    else this.app.logger.warn('Sosse nickname restoration will retry', { ...details, retryInMinutes: delay / MINUTE });
  }

  /** Arm the expiry timer for the next restoration that comes due. */
  private arm(): void {
    if (this.stopped) return;
    const next = this.app.db.get<{ at: number | null }>(
      "SELECT MIN(MAX(expires_at, retry_at)) AS at FROM relief_nicknames WHERE state IN ('pending', 'applied', 'failing')",
    )?.at;
    if (next === null || next === undefined) {
      this.app.scheduler.clear(TIMER);
      return;
    }
    const now = this.app.clock.now();
    this.app.scheduler.set(TIMER, next <= now ? now + BATCH_PAUSE_MS : next, () => {
      void this.restoreDue().catch((error: unknown) => this.app.logger.error('Sosse nickname restoration failed', { error }));
    });
  }
}

function key(guildId: string, userId: string): string {
  return guildId + ':' + userId;
}

function unavailable(reason: SosseUnavailable): UserError {
  return new UserError(SOSSE_UNAVAILABLE_TEXT[reason], 'sosse_' + reason, 'Sosse nickname unavailable');
}
