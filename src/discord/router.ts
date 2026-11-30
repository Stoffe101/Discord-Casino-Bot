import {
  MessageFlags,
  PermissionFlagsBits,
  type AnySelectMenuInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Interaction,
  type MessageEditOptions,
  type ModalSubmitInteraction,
  type RepliableInteraction,
  type TextChannel,
  type UserContextMenuCommandInteraction,
} from 'discord.js';
import type { CasinoApp } from '../app/casino-app.js';
import { HOUR } from '../core/clock.js';
import { InsufficientFundsError, StaleActionError, UserError, isUserError } from '../core/errors.js';
import { chips, escapeMarkdown, plural, signedChips, parseChipAmount } from '../core/format.js';
import { newId, shortCode } from '../core/random.js';
import { getSpec, type SettingGroup } from '../config/settings.js';
import { parseEventTime } from '../domain/casino-events.js';
import { eventBuyInModal, eventDetailsScreen, eventEditor, eventInviteModal, eventSeatConflictScreen, eventSeatedScreen, eventsScreen, eventTableModal } from '../ui/screens/events.js';
import { assertMaySit, closeEventTable, openEventTable, seatAtEventTable } from './event-tables.js';
import { MIN_GIFT, reliefError } from '../domain/economy/economy-service.js';
import { resetGuildData } from '../domain/dev-reset.js';
import type { LeaderboardCategory, LeaderboardPeriod } from '../domain/leaderboard-service.js';
import { LEADERBOARD_CATEGORIES } from '../domain/leaderboard-service.js';
import type { CosmeticKind } from '../domain/progression.js';
import type { Challenge, CoinSide } from '../games/coinflip/coinflip-service.js';
import { isBetType } from '../games/roulette/engine.js';
import type { PlayerAction } from '../games/blackjack/engine.js';
import { boardComponent, readBoardLocation } from '../ui/navigation.js';
import { cid, intArg, parseCid } from '../ui/custom-id.js';
import { button, linkButton, row, withNote, type Screen } from '../ui/kit.js';
import { COLORS, ICONS } from '../ui/theme.js';
import { noticeScreen, errorScreen, NAV, returnToCasino, type Viewer } from '../ui/screens/common.js';
import { homeScreen, walletScreen, historyScreen, walletStatsScreen } from '../ui/screens/home.js';
import { SOSSE_CONSENT_TTL_MS, sosseAdminScreen, sosseClaimedScreen, sosseConsentScreen } from '../ui/screens/sosse.js';
import { profileScreen, preferencesScreen, achievementsScreen, styleScreen, applyCosmetic } from '../ui/screens/profile.js';
import { leaderboardScreen } from '../ui/screens/leaderboard.js';
import { confirmGiftScreen, giftAmountModal, giftingScreen } from '../ui/screens/wallet-social.js';
import { matchDetailScreen, matchesScreen, parseHistoryGame } from '../ui/screens/match-history.js';
import { rewardsScreen } from '../ui/screens/rewards.js';
import {
  accessCodeModal,
  createTableModal,
  customBetModal,
  myHandScreen,
  rulesScreen,
  tablesScreen,
  TABLE_FILTERS,
  type TableFilter,
} from '../ui/screens/blackjack.js';
import { myTable } from '../ui/screens/my-table.js';
import { challengeLingerMs } from './channel-tidy.js';
import { coinflipLobbyScreen, coinflipModal, gamesHubScreen, paytableScreen, rouletteBetModal, rouletteHelpScreen, slotsScreen } from '../ui/screens/games.js';
import { HELP_TOPICS, helpScreen, type HelpTopic } from '../ui/screens/help.js';
import { adjustModal, adminScreen, adminTablesScreen, auditScreen, devResetModal, settingModal, unusualTransfersScreen } from '../ui/screens/admin.js';
import type { ModalSpec } from '../ui/kit.js';
import type { CasinoBot } from './bot.js';
import { PokerInteractions } from './poker-interactions.js';
import { pokerRulesScreen } from '../ui/screens/poker.js';
import { MIN_FRAME_HOLD_MS, answeringBy, markAnswering, noteReceived, type Carrier } from './panel-sync.js';
import { DISCORD_ERRORS, canKeepAttachments, createOptions, discordErrorCode, editOptions, replyOptions, type ExistingAttachment } from './payload.js';

type Component = ButtonInteraction | AnySelectMenuInteraction;
type AckMode = 'update' | 'reply' | 'none';

const ACK_GUARD_MS = 2_200;
const PLAYER_ACTIONS = new Set<PlayerAction>(['hit', 'stand', 'double', 'split', 'surrender']);

const GIFT_TTL_MS = 5 * 60_000;

interface GiftOffer {
  guildId: string;
  senderId: string;
  recipientId: string;
  amount: number;
  expiresAt: number;
}

/**
 * Routes every interaction. Handlers re-validate everything server-side (guild, table, phase,
 * player, sequence, funds) — custom IDs are treated as untrusted hints.
 */
export class InteractionRouter {
  private readonly claimed = new WeakSet<object>();
  private readonly seen = new Map<string, number>();
  private readonly giftOffers = new Map<string, GiftOffer>();
  private readonly handledChallenges = new Set<string>();
  /** How we deferred each interaction, so later responses go to the right place. */
  private readonly deferredAs = new WeakMap<object, 'update' | 'reply'>();
  private readonly pokerInteractions: PokerInteractions;
  readonly startedAt = Date.now();
  latency = { count: 0, totalMs: 0, maxMs: 0 };

  constructor(
    private readonly app: CasinoApp,
    private readonly bot: CasinoBot,
  ) { this.pokerInteractions = new PokerInteractions(app, bot); }

  /** Called by the panel observers: the interaction that caused a change answers it. */
  claim(origin?: object): Carrier | undefined {
    if (!origin) return undefined;
    // A click on someone's private (ephemeral) message must never be answered with the shared
    // panel — that would replace their private view with the table.
    const message = (origin as { message?: { flags?: { has(flag: number): boolean } } | null }).message;
    if (message?.flags?.has(MessageFlags.Ephemeral)) return undefined;
    this.claimed.add(origin);
    return origin as Carrier;
  }

  async handle(interaction: Interaction): Promise<void> {
    if (this.seen.has(interaction.id)) return; // duplicate delivery
    noteReceived(interaction); // its age is measured from now, not from Discord's clock (panel-sync.ts)
    this.seen.set(interaction.id, Date.now());
    if (this.seen.size > 1000) this.seen.delete(this.seen.keys().next().value!);
    if (!interaction.isRepliable()) {
      if (interaction.isAutocomplete()) await interaction.respond([]).catch(() => undefined);
      return;
    }
    if (!interaction.inGuild()) {
      await interaction.reply({ content: 'The casino lives inside servers — use it from a server channel.', flags: MessageFlags.Ephemeral }).catch(() => undefined);
      return;
    }
    const started = Date.now();
    let guard: NodeJS.Timeout | undefined;
    const arm = (mode: AckMode) => {
      if (mode === 'none') return;
      guard = setTimeout(() => {
        this.defer(interaction, mode).catch(() => undefined);
      }, ACK_GUARD_MS);
    };
    try {
      if (interaction.isChatInputCommand()) await this.command(interaction, arm);
      else if (interaction.isUserContextMenuCommand()) await this.userMenu(interaction);
      else if (interaction.isButton() || interaction.isAnySelectMenu()) await this.component(interaction, arm);
      else if (interaction.isModalSubmit()) await this.modal(interaction, arm);
    } catch (error) {
      await this.fail(interaction, error);
    } finally {
      if (guard) clearTimeout(guard);
      const ms = Date.now() - started;
      this.latency.count++;
      this.latency.totalMs += ms;
      this.latency.maxMs = Math.max(this.latency.maxMs, ms);
      this.app.logger.debug('interaction', { id: 'customId' in interaction ? interaction.customId : interaction.isCommand() ? interaction.commandName : '?', ms });
    }
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private viewer(i: RepliableInteraction): Viewer {
    const member = i.member as GuildMember | { nick?: string | null } | null;
    const displayName =
      (member && 'displayName' in member ? member.displayName : member?.nick) || i.user.globalName || i.user.username;
    const avatarUrl =
      member && 'displayAvatarURL' in member
        ? member.displayAvatarURL({ extension: 'png', size: 128 })
        : i.user.displayAvatarURL({ extension: 'png', size: 128 });
    const isAdmin = i.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false;
    const organizerRole = this.app.settings.get(i.guildId!).eventOrganizerRole;
    const roles = i.member?.roles;
    const canOrganizeEvents = /^\d{15,22}$/.test(organizerRole)
      && (Array.isArray(roles) ? roles.includes(organizerRole) : roles?.cache.has(organizerRole) === true);
    const viewer = { guildId: i.guildId!, userId: i.user.id, displayName, avatarUrl, isAdmin, canOrganizeEvents };
    this.app.economy.ensurePlayer(viewer.guildId, viewer.userId, displayName);
    return viewer;
  }

  private fromEphemeral(i: RepliableInteraction): boolean {
    if (i.isMessageComponent()) return i.message.flags.has(MessageFlags.Ephemeral);
    if (i.isModalSubmit() && i.isFromMessage()) return i.message.flags.has(MessageFlags.Ephemeral);
    return false;
  }

  /**
   * Acknowledge without answering yet. 'update' (component/modal on a message) means the eventual
   * answer edits the user's own panel; 'reply' opens a private "thinking…" reply to fill later.
   */
  private async defer(i: RepliableInteraction, mode: 'update' | 'reply'): Promise<void> {
    if (i.deferred || i.replied) return;
    await this.panelAnswer(i);
    if (i.deferred || i.replied) return;
    if (mode === 'update' && (i.isMessageComponent() || (i.isModalSubmit() && i.isFromMessage()))) {
      this.deferredAs.set(i, 'update');
      await this.answer(i, (i as ButtonInteraction).deferUpdate());
    } else {
      this.deferredAs.set(i, 'reply');
      await this.answer(i, i.deferReply({ flags: MessageFlags.Ephemeral }));
    }
  }

  /** Send the interaction's first answer, recording that the router (not a panel) is giving it. */
  private async answer(i: RepliableInteraction, request: Promise<unknown>): Promise<void> {
    markAnswering(i, 'router', request);
    await request;
  }

  /**
   * If an answer to this interaction is already on its way (a table panel updating its message, or
   * the router's own 2.2 s safety acknowledgement), let it land first. discord.js marks an
   * interaction deferred/replied only once its request returns, so without this a handler finishing
   * just after the safety acknowledgement went out sent a second answer, which Discord refused: the
   * action had happened but the player was told it failed.
   */
  private async panelAnswer(i: RepliableInteraction): Promise<void> {
    const other = answeringBy(i);
    if (other) await other.done;
  }

  /**
   * Show a screen: in place when the click came from the user's own private panel, otherwise as a
   * new private (or public) reply. Never edits a shared message by accident: if the interaction
   * was acknowledged in a way that doesn't match, the screen goes out as a private follow-up.
   */
  private async show(i: RepliableInteraction, screen: Screen, how: 'auto' | 'private' | 'public' = 'auto'): Promise<void> {
    screen = this.bot.checked(screen);
    const inPlace = how === 'auto' && this.fromEphemeral(i) && (i.isMessageComponent() || i.isModalSubmit());
    await this.panelAnswer(i);
    if (!i.deferred && !i.replied) {
      if (inPlace) await this.editInPlace(i, screen, (options) => this.answer(i, (i as ButtonInteraction).update(options)));
      else await this.answer(i, i.reply(replyOptions(screen, how !== 'public')));
      return;
    }
    const deferred = this.deferredAs.get(i);
    if (i.deferred && !i.replied && (deferred === 'reply' || (deferred === 'update' && inPlace))) {
      if (deferred === 'update') await this.editInPlace(i, screen, (options) => i.editReply(options));
      else await i.editReply(editOptions(screen));
      return;
    }
    await i.followUp(replyOptions(screen, how !== 'public'));
  }

  /**
   * Replace the user's own private panel. Images it already carries (Games art after Rules, the
   * wallet badge after Gifting) are not uploaded again; if the message changed under us (a second
   * click replaced its image) Discord refuses the reference and the screen is sent with its images.
   */
  private async editInPlace(i: RepliableInteraction, screen: Screen, send: (options: MessageEditOptions) => Promise<unknown>): Promise<void> {
    const message = (i as { message?: { attachments?: { values(): Iterable<ExistingAttachment> } } | null }).message;
    const keep = canKeepAttachments(screen, message?.attachments?.values() ?? []);
    try {
      await send(editOptions(screen, keep));
    } catch (error) {
      if (!keep || discordErrorCode(error) !== DISCORD_ERRORS.invalidFormBody) throw error;
      await send(editOptions(screen));
    }
  }

  private async notice(i: RepliableInteraction, title: string, body: string, tone: 'success' | 'info' | 'error' | 'gold' = 'info', buttons: ReturnType<typeof button>[] = []): Promise<void> {
    await this.show(i, noticeScreen({ title, body, tone, buttons }), 'private');
  }

  private async fail(i: RepliableInteraction, error: unknown): Promise<void> {
    let screen: Screen;
    if (isUserError(error)) {
      screen = noticeScreen({ title: error.title, body: error.message, tone: 'error' });
      if (error instanceof InsufficientFundsError) {
        screen = noticeScreen({ title: error.title, body: `${error.message}\nCollect your passive income or daily reward for more chips.`, tone: 'error', buttons: [button({ id: NAV.wallet, label: 'Open wallet', emoji: ICONS.wallet })] });
      }
    } else {
      const ref = shortCode(6);
      this.app.logger.error('interaction failed', { ref, error, customId: 'customId' in i ? i.customId : undefined, command: i.isCommand() ? i.commandName : undefined });
      screen = errorScreen('Something went wrong', `That didn't work — sorry about that. Nothing was charged.\n-# Reference \`${ref}\` (for the bot owner's logs)`, false);
    }
    try {
      const opts = replyOptions(screen, true);
      await this.panelAnswer(i);
      if (!i.deferred && !i.replied) await this.answer(i, i.reply(opts));
      else if (this.deferredAs.get(i) === 'reply' && !i.replied) await i.editReply(editOptions(screen));
      else await i.followUp(opts);
    } catch (e) {
      this.app.logger.debug('could not report error to user', { code: discordErrorCode(e) });
    }
  }

  /**
   * Show a short animation on the message the click came from: the first frame answers the click
   * itself, later frames edit the same message `delayMs` apart. Frames are built lazily, so each
   * one is rendered only when it is due.
   */
  private async playFrames(i: Component, frames: Array<() => Promise<Screen>>, delayMs: number): Promise<void> {
    const last = frames.length - 1;
    for (const [index, build] of frames.entries()) {
      let started = Date.now();
      let hold = delayMs;
      try {
        const screen = this.bot.checked(await build());
        const animated = screen.holdMs !== undefined;
        // An animated frame (GIF) stays up for its own length, counted from when Discord has it.
        if (animated) hold = screen.holdMs! * this.bot.timing.animationScale;
        if (index === 0) await this.panelAnswer(i);
        if (index === 0 && !i.deferred && !i.replied) await this.answer(i, i.update(editOptions(screen)));
        else await i.editReply(editOptions(screen));
        if (animated) started = Date.now();
      } catch (error) {
        if (index === 0 && !i.deferred && !i.replied) throw error; // nothing shown yet: normal error path
        // An in-between frame failed: never leave the message mid-animation (its controls are
        // disabled). Show the final state now, as a private follow-up if the edit keeps failing.
        this.app.logger.warn('animation frame failed; jumping to the final frame', { code: discordErrorCode(error) });
        if (index === last) throw error;
        const final = this.bot.checked(await frames[last]!());
        await i.editReply(editOptions(final)).catch(() => i.followUp(replyOptions(final, true)));
        return;
      }
      // Pace by cadence: the request's own time counts towards the frame (with a short minimum hold).
      if (index < last) await new Promise((r) => setTimeout(r, Math.max(hold > 0 ? MIN_FRAME_HOLD_MS : 0, hold - (Date.now() - started))));
    }
  }

  /** If a panel action changed nothing visible, acknowledge the click silently. */
  private async settle(i: Component | ModalSubmitInteraction): Promise<void> {
    if (this.claimed.has(i)) return;
    if (!i.deferred && !i.replied) await i.deferUpdate().catch(() => undefined);
  }

  /** Resolve a table id from a custom id / modal, refusing ids that belong to another server. */
  private table(viewer: Viewer, tableId: string) {
    const snap = this.app.blackjack.peek(tableId);
    if (!snap || snap.record.guildId !== viewer.guildId) {
      throw new UserError('That table has closed. Open the lobby to find another one.', 'table_closed', 'Table closed');
    }
    return snap;
  }

  private wheel(viewer: Viewer, wheelId: string) {
    const wheel = this.app.roulette.peek(wheelId);
    if (!wheel || wheel.record.guildId !== viewer.guildId) {
      throw new UserError('This roulette wheel has closed. Open a new one from the casino.', 'wheel_closed', 'Wheel closed');
    }
    return wheel;
  }

  private requireAdmin(viewer: Viewer): void {
    if (!viewer.isAdmin) throw new UserError('Only server managers can use casino admin tools.', 'not_admin', 'Admins only');
  }

  private requireOpen(viewer: Viewer): void {
    if (!this.app.settings.get(viewer.guildId).enabled && !viewer.isAdmin) {
      throw new UserError('The casino is closed right now. Your chips are safe.', 'casino_closed', 'Casino closed');
    }
  }

  private async showModal(i: Component | ChatInputCommandInteraction, spec: ModalSpec): Promise<void> {
    await i.showModal(spec as unknown as Parameters<ButtonInteraction['showModal']>[0]);
  }

  private async profileTarget(guildId: string, userId: string): Promise<{ userId: string; displayName: string; avatarUrl: string }> {
    const guild = this.bot.client.guilds.cache.get(guildId);
    const member = await guild?.members.fetch(userId).catch(() => null);
    if (member) return { userId, displayName: member.displayName, avatarUrl: member.displayAvatarURL({ extension: 'png', size: 128 }) };
    const user = await this.bot.client.users.fetch(userId).catch(() => null);
    const stored = this.app.economy.getPlayer(guildId, userId)?.display_name;
    return {
      userId,
      displayName: stored || user?.globalName || user?.username || 'Player',
      avatarUrl: user?.displayAvatarURL({ extension: 'png', size: 128 }) ?? 'https://cdn.discordapp.com/embed/avatars/0.png',
    };
  }

  // ───────────────────────────── slash commands ─────────────────────────────

  private async command(i: ChatInputCommandInteraction, arm: (m: AckMode) => void): Promise<void> {
    const viewer = this.viewer(i);
    arm('reply');
    switch (i.commandName) {
      case 'casino':
        return this.show(i, await homeScreen(this.app, viewer));
      case 'wallet':
        return this.show(i, await this.wallet(viewer));
      case 'daily': {
        const claim = this.app.economy.claimDaily(viewer.guildId, viewer.userId);
        return this.show(i, noticeScreen({
          title: `+${chips(claim.amount)} chips`,
          body: `Daily reward collected${claim.streak > 1 ? ` — **${claim.streak}-day streak!**` : '.'} Balance: **${chips(claim.balance)}**.`,
          tone: 'gold',
          buttons: [button({ id: NAV.wallet, label: 'Wallet', emoji: ICONS.wallet }), button({ id: NAV.home, label: 'Home', emoji: ICONS.home })],
        }));
      }
      case 'blackjack':
        return this.show(i, tablesScreen(this.app, viewer, 'blackjack'));
      case 'holdem':
        return this.show(i, tablesScreen(this.app, viewer, 'poker'));
      case 'games':
        return this.show(i, await gamesHubScreen(this.app, viewer));
      case 'roulette':
        return this.openRoulette(i, viewer);
      case 'slots':
        this.requireOpen(viewer);
        return this.show(i, await slotsScreen(this.app, viewer, this.app.settings.get(viewer.guildId).slots.minBet));
      case 'help':
        return this.show(i, helpScreen(this.app, viewer, 'start'));
      case 'profile': {
        const user = i.options.getUser('player');
        const target = user ? await this.profileTarget(viewer.guildId, user.id) : { userId: viewer.userId, displayName: viewer.displayName, avatarUrl: viewer.avatarUrl };
        return this.show(i, profileScreen(this.app, viewer, target));
      }
      case 'leaderboard': {
        const board = (i.options.getString('board') ?? 'net') as LeaderboardCategory;
        return this.show(i, leaderboardScreen(this.app, viewer, board, 'all', 0));
      }
      case 'coinflip': {
        const opponent = i.options.getUser('player', true);
        const stake = i.options.getInteger('stake', true);
        const call = (i.options.getString('call') ?? 'heads') as CoinSide;
        return this.createChallenge(i, viewer, opponent.id, opponent.bot, stake, call);
      }
      case 'casinoadmin':
        return this.adminCommand(i, viewer);
      default:
        throw new UserError('Unknown command — try `/casino`.');
    }
  }

  private async userMenu(i: UserContextMenuCommandInteraction): Promise<void> {
    const viewer = this.viewer(i);
    const target = await this.profileTarget(viewer.guildId, i.targetUser.id);
    await this.show(i, profileScreen(this.app, viewer, target));
  }

  private async adminCommand(i: ChatInputCommandInteraction, viewer: Viewer): Promise<void> {
    this.requireAdmin(viewer);
    const sub = i.options.getSubcommand();
    switch (sub) {
      case 'setup': {
        const channel = (i.options.getChannel('channel') ?? i.channel) as TextChannel | null;
        if (!channel || !('threads' in channel)) throw new UserError('Pick a regular text channel for the casino lobby.');
        if (!this.bot.allowsChannel(channel.id)) {
          throw new UserError('The bot is in test mode and may only post in its allowlisted channel. Run setup there instead.', 'test_mode_channel', 'Test mode');
        }
        await this.defer(i, 'reply');
        const { url, missing } = await this.bot.setupLobby(viewer.guildId, channel);
        if (!url) {
          return this.notice(i, 'Missing permissions', `I need these permissions in <#${channel.id}>: **${missing.join(', ')}**.`, 'error');
        }
        const warn = missing.length ? `\n-# Some optional permissions are missing (${missing.join(', ')}); tables will fall back to channel messages if threads can't be created.` : '';
        return this.notice(i, 'Lobby ready', `The casino lobby is live in <#${channel.id}>. Restarting the bot keeps this same message.${warn}`, 'success', [linkButton('Go to lobby', url)]);
      }
      case 'panel':
        return this.show(i, adminScreen(this.app, viewer.guildId, 'general'));
      case 'adjust': {
        const user = i.options.getUser('player', true);
        if (user.bot) throw new UserError('Bots do not have casino accounts.');
        this.app.economy.ensurePlayer(viewer.guildId, user.id, user.globalName ?? user.username);
        const row = this.app.economy.adminAdjust({
          guildId: viewer.guildId,
          userId: user.id,
          amount: i.options.getInteger('amount', true),
          reason: i.options.getString('reason', true),
          actorId: viewer.userId,
        });
        this.app.logger.info('admin adjustment', { guildId: viewer.guildId, actor: viewer.userId, target: user.id, amount: row.amount });
        return this.notice(i, 'Wallet adjusted', `${signedChips(row.amount)} chips for <@${user.id}> — new balance **${chips(row.balance_after)}**.\n-# Recorded in the audit log: “${escapeMarkdown(row.memo ?? '')}”`, 'success');
      }
      case 'audit':
        return this.show(i, auditScreen(this.app, viewer.guildId));
      case 'health':
        return this.show(i, this.healthScreen(viewer.guildId));
      case 'reset-dev': {
        const env = process.env;
        const devGuild = env.DISCORD_DEV_GUILD_ID;
        if (env.NODE_ENV !== 'development' || env.ALLOW_DEV_RESET !== 'true' || devGuild !== viewer.guildId) {
          throw new UserError('Data resets are only available in the development server with ALLOW_DEV_RESET=true. Real player data is protected.', 'reset_blocked', 'Protected');
        }
        return this.showModal(i, devResetModal(viewer.guildId));
      }
    }
  }

  private healthScreen(guildId: string): Screen {
    const issues = this.app.economy.reconcile(guildId);
    const tables = this.app.blackjack.openTables(guildId);
    const mem = process.memoryUsage();
    const avg = this.latency.count ? Math.round(this.latency.totalMs / this.latency.count) : 0;
    const p = this.bot.tablePanels.stats;
    return noticeScreen({
      title: issues.length ? '⚠️ Ledger problems found' : '✅ Healthy',
      tone: issues.length ? 'error' : 'success',
      body:
        `**Ledger** · ${issues.length ? `${issues.length} problems — ${escapeMarkdown(issues.slice(0, 3).map((x) => x.problem).join('; '))}` : 'every balance matches the ledger and escrows'}\n` +
        `**Tables** · ${tables.length} open · roulette ${this.app.roulette.wheelFor(guildId) ? 'open' : 'closed'}\n` +
        `**Interactions** · ${this.latency.count} handled · avg ${avg} ms · max ${this.latency.maxMs} ms\n` +
        `**Panels** · ${p.renders} renders (${p.viaInteraction} direct, ${p.viaRest} edits, ${p.reusedImage} image reuses, ${p.failures} failures)\n` +
        `**Images** · cache ${this.app.images.hits} hits / ${this.app.images.misses} renders\n` +
        `**Discord API** · ${this.bot.restMetrics.line()}${this.bot.restMetrics.rateLimited ? ` · rate-limited ${this.bot.restMetrics.rateLimited}×` : ''}\n` +
        (this.bot.guard ? `**Test mode** · ${this.bot.guard.allowedCount} requests allowed, ${this.bot.guard.blockedCount} blocked\n` : '') +
        `**Process** · up ${Math.round((Date.now() - this.startedAt) / 60_000)} min · ${Math.round(mem.rss / 1048576)} MB · Discord ping ${this.bot.client.ws.ping} ms`,
    });
  }

  private pokerResponses(arm: (mode: AckMode) => void) {
    return {
      show: (interaction: RepliableInteraction, screen: Screen) => this.show(interaction, screen),
      modal: (interaction: ButtonInteraction, modal: ModalSpec) => this.showModal(interaction, modal),
      arm: (interaction: RepliableInteraction) => arm(this.fromEphemeral(interaction) ? 'update' : 'reply'),
    };
  }

  // ───────────────────────────── components ─────────────────────────────

  private async component(i: Component, arm: (m: AckMode) => void): Promise<void> {
    const { scope, action, args } = parseCid(i.customId);
    const viewer = this.viewer(i);
    const ephemeral = this.fromEphemeral(i);
    switch (scope) {
      case 'nav':
        arm(ephemeral ? 'update' : 'reply');
        return this.nav(i, viewer, action, args);
      case 'lbcat': {
        arm('update');
        const category = (i.isStringSelectMenu() ? i.values[0] : 'net') as LeaderboardCategory;
        const period = (args[0] ?? action) as LeaderboardPeriod;
        const info = LEADERBOARD_CATEGORIES.find((c) => c.id === category);
        return this.show(i, leaderboardScreen(this.app, viewer, category, info?.periods.includes(period) ? period : 'all', 0));
      }
      case 'lbpro':
      case 'lbback': {
        arm(ephemeral ? 'update' : 'reply');
        const location = readBoardLocation(i.customId, viewer);
        if (!location && !(scope === 'lbpro' && action === 'view')) {
          return this.show(i, leaderboardScreen(this.app, viewer, 'net', 'all', 0));
        }
        if (scope === 'lbback' && location) {
          return this.show(i, leaderboardScreen(this.app, viewer, location.category, location.period, location.page));
        }
        if (!i.isStringSelectMenu()) throw new UserError('Choose a player from the leaderboard.');
        const userId = i.values[0] ?? '';
        const player = this.app.economy.getPlayer(viewer.guildId, userId);
        if (!player || player.leaderboard_opt_out) {
          throw new UserError('This player is no longer listed. Refresh the leaderboard to see the current rankings.');
        }
        return this.show(i, profileScreen(this.app, viewer, await this.profileTarget(viewer.guildId, userId),
          location ? boardComponent('lbback', viewer, location) : NAV.leaderboard + ':back'));
      }
      case 'help': {
        arm('update');
        const topic = (i.isStringSelectMenu() ? i.values[0] : 'start') as HelpTopic;
        return this.show(i, helpScreen(this.app, viewer, HELP_TOPICS.includes(topic) ? topic : 'start'));
      }
      case 'style': {
        arm('update');
        if (!i.isStringSelectMenu()) return;
        const problem = applyCosmetic(this.app, viewer, action as CosmeticKind, i.values[0] ?? '');
        if (problem) throw new UserError(problem, 'locked', 'Locked');
        return this.show(i, await styleScreen(this.app, viewer));
      }
      case 'eco':
        arm(ephemeral ? 'update' : 'reply');
        if (action === 'sosse' || action === 'sossego' || action === 'nickname') return this.sosse(i, viewer, action, args);
        return this.claimReward(i, viewer, action, args[0] ?? 'home');
      case 'prefs': {
        arm(ephemeral ? 'update' : 'reply');
        const column = action === 'boards' ? 'leaderboard_opt_out' : action === 'highlights' ? 'highlights_opt_out' : null;
        if (!column || (args[0] !== 'on' && args[0] !== 'off')) throw new UserError('Open your preferences again.');
        this.app.db.run(`UPDATE players SET ${column} = ? WHERE guild_id = ? AND user_id = ?`, [args[0] === 'on' ? 0 : 1, viewer.guildId, viewer.userId]);
        if (action === 'highlights') this.bot.requestLobby(viewer.guildId);
        return this.show(i, preferencesScreen(this.app, viewer));
      }
      case 'match':
        arm(ephemeral ? 'update' : 'reply');
        if (!i.isStringSelectMenu()) throw new UserError('Choose a result or game from your match history.');
        if (action === 'filter') return this.show(i, matchesScreen(this.app, viewer, parseHistoryGame(i.values[0])));
        if (action === 'open') return this.show(i, matchDetailScreen(this.app, viewer, i.values[0] ?? '', parseHistoryGame(args[0]), intArg(args[1])));
        throw new UserError('Open your match history again.');
      case 'gift':
        return this.gift(i, viewer, action, args[0] ?? '', arm);
      case 'tbl':
        return this.tables(i, viewer, action, args, arm);
      case 'lobby':
        if (action === 'table' && i.isStringSelectMenu()) return this.joinTable(i, viewer, i.values[0]!, arm);
        return;
      case 'bj':
        return this.blackjack(i, viewer, action, args, arm);
      case 'evt':
        return this.events(i, viewer, action, args, arm);
      case 'pk':
        if (i.isButton()) return this.pokerInteractions.component(i, viewer, this.pokerResponses(arm));
        return;
      case 'rl':
        return this.roulette(i, viewer, action, args, arm);
      case 'sl':
        return this.slots(i, viewer, action, args, arm);
      case 'cf':
        return this.coinflip(i, viewer, action, args);
      case 'adm':
        return this.admin(i, viewer, action, args, arm);
      default:
        throw new UserError('That button is from an older version of the casino. Open `/casino` for a fresh menu.', 'unknown_component', 'Out of date');
    }
  }

  private async nav(i: Component, viewer: Viewer, action: string, args: string[]): Promise<void> {
    switch (action) {
      case 'home':
        return this.show(i, await homeScreen(this.app, viewer));
      case 'wallet':
        return this.show(i, await this.wallet(viewer));
      case 'history':
        return this.show(i, historyScreen(this.app, viewer, intArg(args[0])));
      case 'matches':
        return this.show(i, matchesScreen(this.app, viewer, parseHistoryGame(args[0]), intArg(args[1])));
      case 'walletstats':
        return this.show(i, walletStatsScreen(this.app, viewer));
      case 'gifting':
        return this.show(i, giftingScreen(this.app, viewer));
      case 'missions':
        return this.show(i, rewardsScreen(this.app, viewer, true));
      case 'preferences':
        return this.show(i, preferencesScreen(this.app, viewer));
      case 'profile': {
        const target = args[0] ? await this.profileTarget(viewer.guildId, args[0]) : { userId: viewer.userId, displayName: viewer.displayName, avatarUrl: viewer.avatarUrl };
        return this.show(i, profileScreen(this.app, viewer, target));
      }
      case 'achv': {
        const targetId = args[0] || viewer.userId;
        const name = targetId === viewer.userId ? viewer.displayName : this.app.economy.getPlayer(viewer.guildId, targetId)?.display_name || 'Player';
        return this.show(i, achievementsScreen(this.app, viewer, targetId, name, intArg(args[1])));
      }
      case 'style':
        return this.show(i, await styleScreen(this.app, viewer));
      case 'privacy': {
        const player = this.app.economy.getPlayer(viewer.guildId, viewer.userId)!;
        this.app.db.run('UPDATE players SET leaderboard_opt_out = ? WHERE guild_id = ? AND user_id = ?', [player.leaderboard_opt_out ? 0 : 1, viewer.guildId, viewer.userId]);
        return this.show(i, profileScreen(this.app, viewer, { userId: viewer.userId, displayName: viewer.displayName, avatarUrl: viewer.avatarUrl }));
      }
      case 'lb': {
        const category = (args[0] ?? 'net') as LeaderboardCategory;
        const period = (args[1] ?? 'all') as LeaderboardPeriod;
        return this.show(i, leaderboardScreen(this.app, viewer, category, period, intArg(args[2])));
      }
      case 'rewards':
        return this.show(i, rewardsScreen(this.app, viewer));
      case 'tables': {
        const filter = TABLE_FILTERS.find((item) => item === args[0]) ?? 'all';
        return this.show(i, tablesScreen(this.app, viewer, filter, intArg(args[1])));
      }
      case 'events':
        return this.show(i, eventsScreen(this.app, viewer, intArg(args[0])));
      case 'rules': {
        // The Games floor's "Rules and how to play…" menu (or a direct rules link).
        const game = i.isStringSelectMenu() ? i.values[0] : args[0];
        if (game === 'poker') return this.show(i, pokerRulesScreen());
        if (game === 'roulette') return this.show(i, rouletteHelpScreen());
        if (game === 'slots') return this.show(i, paytableScreen(this.app.settings.get(viewer.guildId).slots.minBet));
        if (game === 'coinflip') return this.show(i, coinflipLobbyScreen(this.app, viewer));
        return this.show(i, rulesScreen(this.app, viewer.guildId));
      }
      case 'pkrules':
        return this.show(i, pokerRulesScreen());
      case 'bjrules':
        return this.show(i, rulesScreen(this.app, viewer.guildId));
      case 'coinflip':
      case 'cfrules':
        return this.show(i, coinflipLobbyScreen(this.app, viewer));
      case 'games':
        return this.show(i, await gamesHubScreen(this.app, viewer));
      case 'help':
        return this.show(i, helpScreen(this.app, viewer, (HELP_TOPICS as readonly string[]).includes(args[0] ?? '') ? (args[0] as HelpTopic) : 'start'));
      case 'slots':
        this.requireOpen(viewer);
        if (!this.app.settings.get(viewer.guildId).slots.enabled) throw new UserError('Slots are closed on this server.');
        return this.show(i, await slotsScreen(this.app, viewer, intArg(args[0], this.app.settings.get(viewer.guildId).slots.minBet)));
      default:
        return this.show(i, await homeScreen(this.app, viewer));
    }
  }

  private async events(i: Component, viewer: Viewer, action: string, args: string[], arm: (mode: AckMode) => void): Promise<void> {
    const [id = '', rawRevision] = args;
    const events = this.app.events;
    const revision = intArg(rawRevision, -1);
    if (action === 'invite') return this.showModal(i, eventInviteModal());
    if (action === 'create') {
      const settings = this.app.settings.get(viewer.guildId);
      if (!events.canManage(viewer) || !settings.enabled || !settings.blackjack.enabled && !settings.poker.enabled) {
        throw new UserError('Only organizers can schedule an enabled game.');
      }
      return this.showModal(i, eventEditor(this.app, viewer));
    }
    if (action === 'edit') {
      const event = events.view(viewer, id);
      if (!events.canManage(viewer, event)) throw new UserError('Only this event’s organizer can edit it.');
      if (event.revision !== revision) throw new StaleActionError('Refresh the event before editing.');
      return this.showModal(i, eventEditor(this.app, viewer, event));
    }
    if (action === 'table') {
      // The event table's settings, before it opens.
      const event = events.view(viewer, id);
      if (!events.canManage(viewer, event)) throw new UserError('Only this event’s organizer can change its table.');
      if (event.revision !== revision) throw new StaleActionError('Refresh the event before changing its table.');
      if (events.table(event)) throw new UserError('The table is already open, so its settings are fixed.');
      return this.showModal(i, eventTableModal(this.app, event));
    }
    if (action === 'seat' || action === 'opennow') {
      // "Join the table" (registered players) and "Open table now" (organizer).
      this.requireOpen(viewer);
      const event = events.view(viewer, id);
      const opening = action === 'opennow';
      if (opening && !events.canManage(viewer, event)) throw new UserError('Only this event’s organizer can open its table.');
      if (opening && event.revision !== revision) throw new StaleActionError('Refresh the event before opening its table.');
      const table = events.table(event);
      const me = myTable(this.app, viewer);
      // Hold'em seats need a buy-in first: the modal comes before any acknowledgement.
      const needsBuyIn = event.game === 'poker' && !me && !(opening && table) && (!opening || events.maySit(event, viewer.userId));
      if (needsBuyIn) {
        assertMaySit(this.app, viewer, event);
        return this.showModal(i, eventBuyInModal(this.app, event, opening));
      }
      arm(this.fromEphemeral(i) ? 'update' : 'reply');
      if (opening) {
        await openEventTable(this.app, this.bot, viewer.guildId, event.id);
        return this.show(i, eventDetailsScreen(this.app, viewer, events.view(viewer, id)));
      }
      if (me && table && me.id === table.id) {
        return this.show(i, eventSeatedScreen(event, { tableId: table.id, tableName: table.name, url: me.url, opened: false }, 'You already have a seat at this table.'));
      }
      if (me) return this.show(i, eventSeatConflictScreen(event, me));
      return this.show(i, eventSeatedScreen(event, await seatAtEventTable(this.app, this.bot, viewer, id)));
    }
    if (action === 'leave') {
      // Registration is how this player got their seat: withdrawing while seated would keep the
      // seat and free a registration place, so they leave the table first.
      const table = events.table(events.view(viewer, id));
      if (table && myTable(this.app, viewer)?.id === table.id) {
        throw new UserError('You’re seated at this event’s table. Leave the table first, then withdraw.', 'seated', 'Still seated');
      }
    }
    arm(this.fromEphemeral(i) ? 'update' : 'reply');
    let event = action === 'open' ? events.view(viewer, id)
      : action === 'join' ? events.join(viewer, id, viewer.displayName)
      : action === 'leave' ? events.leave(viewer, id)
      : action === 'assign' && i.isStringSelectMenu()
        ? events.assign(viewer, id, revision, i.values[0] === 'detach' ? null : i.values[0] ?? '')
        : events.manageAction(viewer, id, revision, action);
    if (action === 'cancel' && event.opened_table_id) {
      // Cancelling closes the table the event opened, with refunds (an assigned own table stays).
      await closeEventTable(this.app, event.opened_table_id, 'the event was cancelled');
      event = events.view(viewer, id);
    }
    return this.show(i, eventDetailsScreen(this.app, viewer, event));
  }

  /** The wallet, with the Sosse option this server offers. */
  private wallet(viewer: Viewer): Promise<Screen> {
    return walletScreen(this.app, viewer, { sosseNickname: this.bot.nicknames.offered(viewer.guildId) });
  }

  /**
   * The Broke Boy Buy-in as Sosse. 'sosse' shows the consent screen (what changes, for how long,
   * and the way out); 'sossego' is the confirm button on that screen. The target is always the
   * player who clicked: a component ID carries no one else's identity, and its user, duration and
   * age must match, so a forged, stale or someone else's button cannot change any nickname.
   */
  private async sosse(i: Component, viewer: Viewer, action: string, args: string[]): Promise<void> {
    const relief = this.app.economy.reliefStatus(viewer.guildId, viewer.userId);
    if (action === 'nickname') {
      // The two-step button of an earlier build: the nickname is now part of the claim itself.
      throw new UserError('That button belongs to an older version of the relief fund. Open your wallet to see what you can claim.', 'stale', 'Relief fund');
    }
    if (!relief.eligible) throw reliefError(relief.reason);
    const now = this.app.clock.now();
    if (action === 'sossego') {
      const [owner, minutes, issued] = [args[0], intArg(args[1], -1), intArg(args[2], 0) * 1000];
      if (!this.fromEphemeral(i) || owner !== viewer.userId) throw new UserError('Open your own wallet to claim relief.', 'not_yours', 'Relief fund');
      const current = this.app.settings.get(viewer.guildId).economy.sosseMinutes;
      const stale = now - issued > SOSSE_CONSENT_TTL_MS || issued > now + 60_000;
      if (stale || minutes !== current) {
        const offer = await this.bot.nicknames.offer(viewer.guildId, viewer.userId);
        const note = stale ? '-# That offer timed out, so here it is again. Nothing was claimed yet.' : '-# The Sosse duration just changed. Please confirm again.';
        return this.show(i, sosseConsentScreen(viewer, relief.amount, offer, now, note));
      }
      const claim = await this.bot.nicknames.claim(viewer.guildId, viewer.userId);
      const cooldown = this.app.settings.get(viewer.guildId).economy.reliefCooldownHours * HOUR;
      return this.show(i, sosseClaimedScreen(claim, claim.ledger.created_at + cooldown));
    }
    const offer = await this.bot.nicknames.offer(viewer.guildId, viewer.userId);
    return this.show(i, sosseConsentScreen(viewer, relief.amount, offer, now));
  }

  private async claimReward(i: Component, viewer: Viewer, action: string, from: string): Promise<void> {
    let note: string | null = null;
    if (action === 'relief') {
      // No name, no chips: where the real Sosse nickname is offered, relief is paid only as Sosse.
      // The plain claim goes through only for a player Discord won't let the casino rename (the
      // server owner, a role at or above the casino's, a missing permission) or one who is still
      // Sosse from an earlier claim. Everyone else, including any old or forged plain button, gets
      // the consent screen. 'title' is the title-only option of servers without the nickname.
      if (this.bot.nicknames.offered(viewer.guildId)) {
        const relief = this.app.economy.reliefStatus(viewer.guildId, viewer.userId);
        if (!relief.eligible) throw reliefError(relief.reason);
        const offer = await this.bot.nicknames.offer(viewer.guildId, viewer.userId);
        if (offer.available || offer.reason === 'unreachable') {
          return this.show(i, sosseConsentScreen(viewer, relief.amount, offer, this.app.clock.now(),
            offer.available ? '-# Relief in this server comes with the name.' : undefined));
        }
      }
      const claim = this.app.economy.claimRelief(viewer.guildId, viewer.userId, from === 'title');
      return this.show(i, withNote(await this.wallet(viewer), `### Relief received · +${chips(claim.amount)} chips${from === 'title' ? ' · you are **Sosse** on your casino profile' : ''}`));
    }
    if (action === 'passive') {
      const { amount } = this.app.economy.claimPassive(viewer.guildId, viewer.userId);
      if (amount === 0) throw new UserError('Nothing to collect yet — passive income builds up over time.', 'nothing', 'Not yet');
      note = `### ✓ Collected ${plural(amount, 'chip')}`;
    } else if (action === 'daily') {
      const claim = this.app.economy.claimDaily(viewer.guildId, viewer.userId);
      note = `### ✓ Daily reward: +${chips(claim.amount)} chips${claim.streak > 1 ? ` · ${claim.streak}-day streak!` : ''}`;
    }
    // Re-render the personal screen the button was on, with what was just collected.
    const screen = from === 'wallet' ? await this.wallet(viewer) : from === 'rewards' ? rewardsScreen(this.app, viewer) : await homeScreen(this.app, viewer);
    return this.show(i, note ? withNote(screen, note) : screen);
  }

  private async gift(i: Component, viewer: Viewer, action: string, arg: string, arm: (m: AckMode) => void): Promise<void> {
    if (action === 'pick') {
      this.requireOpen(viewer);
      const settings = this.app.settings.get(viewer.guildId).economy;
      if (!settings.giftingEnabled) throw new UserError('Chip gifting is disabled on this server.');
      const user = i.isUserSelectMenu() ? i.users.first() : undefined;
      if (!user || user.bot || user.id === viewer.userId) throw new UserError('Choose another player in this server.');
      const recipient = this.app.economy.requirePlayer(viewer.guildId, user.id);
      return this.showModal(i, giftAmountModal(user.id, recipient.display_name || user.username, settings.giftDailyLimit));
    }
    arm(this.fromEphemeral(i) ? 'update' : 'reply');
    if (action === 'incoming' && (arg === 'on' || arg === 'off')) {
      this.app.db.run('UPDATE players SET gifts_opt_out = ? WHERE guild_id = ? AND user_id = ?', [arg === 'on' ? 0 : 1, viewer.guildId, viewer.userId]);
      return this.show(i, giftingScreen(this.app, viewer));
    }
    const offer = this.giftOffers.get(arg);
    if (!offer || offer.guildId !== viewer.guildId || offer.senderId !== viewer.userId || offer.expiresAt <= this.app.clock.now()) {
      return this.show(i, withNote(giftingScreen(this.app, viewer), '### This confirmation expired. Choose a recipient again.'));
    }
    if (action === 'cancel') {
      this.giftOffers.delete(arg);
      return this.show(i, giftingScreen(this.app, viewer));
    }
    if (action !== 'send') throw new UserError('Choose a recipient again.');
    this.requireOpen(viewer);
    const member = await i.guild?.members.fetch({ user: offer.recipientId, force: true }).catch(() => null);
    if (!member || member.user.bot) throw new UserError('That recipient is no longer available in this server.');
    if (this.giftOffers.get(arg) !== offer || offer.expiresAt <= this.app.clock.now()) {
      throw new UserError('This confirmation is no longer active.');
    }
    const entry = this.app.economy.gift(viewer.guildId, viewer.userId, offer.recipientId, offer.amount, arg);
    this.giftOffers.delete(arg);
    return this.show(i, withNote(await this.wallet(viewer), `### Gift sent · ${chips(-entry.amount)} chips`));
  }

  // ───────────────────────────── tables (finding / creating / joining) ─────────────────────────────

  private async tables(i: Component, viewer: Viewer, action: string, args: string[], arm: (m: AckMode) => void): Promise<void> {
    if (action === 'filter') {
      arm(this.fromEphemeral(i) ? 'update' : 'reply');
      const value = i.isStringSelectMenu() ? i.values[0] : undefined;
      const filter: TableFilter = TABLE_FILTERS.find((item) => item === value) ?? 'all';
      return this.show(i, tablesScreen(this.app, viewer, filter));
    }
    this.requireOpen(viewer);
    switch (action) {
      case 'create': {
        if (!this.app.settings.get(viewer.guildId).blackjack.enabled) throw new UserError('Blackjack is closed on this server.');
        const seat = this.app.blackjack.tableOfUser(viewer.guildId, viewer.userId) ?? this.app.poker.tableOfUser(viewer.guildId, viewer.userId);
        if (seat) {
          arm(this.fromEphemeral(i) ? 'update' : 'reply');
          return this.show(i, tablesScreen(this.app, viewer, 'blackjack'));
        }
        return this.showModal(i, createTableModal(this.app, viewer.guildId));
      }
      case 'quick':
        arm(this.fromEphemeral(i) ? 'update' : 'reply');
        return this.show(i, await gamesHubScreen(this.app, viewer));
      case 'join':
        return this.joinTable(i, viewer, args[0] ?? '', arm);
    }
  }

  private async openTable(i: RepliableInteraction, viewer: Viewer, options: { name?: string; isPrivate?: boolean; maxSeats?: number; minBet?: number; maxBet?: number }): Promise<void> {
    const player = this.app.economy.getPlayer(viewer.guildId, viewer.userId)!;
    await this.defer(i, this.fromEphemeral(i) ? 'update' : 'reply');
    const table = await this.app.blackjack.createTable({
      guildId: viewer.guildId,
      ownerId: viewer.userId,
      ownerName: viewer.displayName,
      ...options,
      feltId: player.felt_id,
      cardBackId: player.card_back_id,
    });
    let url: string | null;
    try {
      ({ url } = await this.bot.createTablePanel(table.record.id, i.channelId, viewer.userId));
    } catch (error) {
      await this.app.blackjack.closeTable(table.record.id, 'could not be created', { force: true });
      this.app.logger.error('table panel creation failed', { error });
      throw new UserError("I couldn't create the table's thread or message. Ask an admin to check my permissions in the casino channel (Send Messages, Attach Files, Create Threads).", 'panel_failed', 'Could not open table');
    }
    const code = table.record.isPrivate ? `\nAccess code: **\`${table.record.accessCode}\`** — share it with the friends you want to invite.` : '';
    return this.show(i, this.seatedScreen(table.record.name, url, `Your table is open and you're the host.${code}`));
  }

  private seatedScreen(tableName: string, url: string | null, body: string): Screen {
    return noticeScreen({
      title: `♠ ${escapeMarkdown(tableName)}`,
      body,
      tone: 'success',
      buttons: [url ? linkButton('Go to the table', url, ICONS.blackjack) : null, button({ id: NAV.home, label: 'Home', emoji: ICONS.home })].filter(
        (b): b is ReturnType<typeof button> => b !== null,
      ),
    });
  }

  private async joinTable(i: Component, viewer: Viewer, tableId: string, arm: (m: AckMode) => void, code?: string): Promise<void> {
    this.requireOpen(viewer);
    const snap = this.app.blackjack.peek(tableId);
    if (!snap || snap.record.guildId !== viewer.guildId) throw new UserError('That table has closed. Open the lobby to find another one.', 'table_closed');
    if (snap.state.seats.some((s) => s.userId === viewer.userId)) {
      arm(this.fromEphemeral(i) ? 'update' : 'reply');
      const url = await this.bot.addToTableThread(tableId, viewer.userId);
      return this.show(i, this.seatedScreen(snap.record.name, url, 'You already have a seat here.'), this.fromEphemeral(i) ? 'auto' : 'private');
    }
    if (myTable(this.app, viewer)) {
      // Seated at another table (either game): explain and offer the way back instead of an error.
      arm(this.fromEphemeral(i) ? 'update' : 'reply');
      return this.show(i, tablesScreen(this.app, viewer, 'blackjack'), this.fromEphemeral(i) ? 'auto' : 'private');
    }
    if (snap.record.isPrivate && snap.record.ownerId !== viewer.userId && !code) {
      return this.showModal(i, accessCodeModal(tableId, snap.record.name));
    }
    arm(this.fromEphemeral(i) ? 'update' : 'reply');
    const seat = await this.app.blackjack.join(tableId, viewer.userId, viewer.displayName, code);
    const url = await this.seatLink(tableId, viewer.userId);
    const inRound = snap.state.phase !== 'betting';
    return this.show(
      i,
      this.seatedScreen(snap.record.name, url, `You're in seat **${seat.seatIndex + 1}**. ${inRound ? "A hand is in progress — you'll be dealt in next hand." : 'Press a chip on the table to bet.'}`),
      this.fromEphemeral(i) ? 'auto' : 'private',
    );
  }

  /** Link (and private-thread access) for a seat just taken; the seat is released if Discord refuses access. */
  private async seatLink(tableId: string, userId: string): Promise<string | null> {
    try {
      return await this.bot.addToTableThread(tableId, userId);
    } catch (error) {
      await this.app.blackjack.leave(tableId, userId).catch(() => undefined);
      this.app.logger.warn('private table thread unavailable for a new seat; seat released', { tableId, error });
      throw new UserError("Discord didn't let me add you to this private table's thread, so your seat was released. Ask the host to try again in a moment.", 'thread_access', 'Could not join');
    }
  }

  // ───────────────────────────── blackjack table panel ─────────────────────────────

  private async blackjack(i: Component, viewer: Viewer, action: string, args: string[], arm: (m: AckMode) => void): Promise<void> {
    const tableId = args[0] ?? '';
    const tables = this.app.blackjack;
    if (action === 'home') {
      arm('reply');
      return this.show(i, await homeScreen(this.app, viewer), this.fromEphemeral(i) ? 'auto' : 'private');
    }
    const snap = this.table(viewer, tableId);
    switch (action) {
      case 'rules':
        arm('reply');
        return this.show(i, rulesScreen(this.app, viewer.guildId, tableId), 'private');
      case 'seat':
        arm(this.fromEphemeral(i) ? 'update' : 'reply');
        return this.show(i, await myHandScreen(this.app, viewer, tableId, { revealing: this.bot.tableAnimating(tableId) }), this.fromEphemeral(i) ? 'auto' : 'private');
      case 'join':
        return this.joinTable(i, viewer, tableId, arm);
      case 'betx':
        return this.showModal(i, customBetModal(tableId, snap.record.config.minBet, snap.record.config.maxBet, snap.state.bets[viewer.userId] ?? null));
    }
    this.requireOpen(viewer);
    switch (action) {
      case 'bet':
      case 'rebet': {
        arm('update');
        let amount = intArg(args[1]);
        const seat = snap.state.seats.find((s) => s.userId === viewer.userId);
        if (action === 'rebet') {
          if (!seat?.lastBet) throw new UserError('You have no previous bet at this table yet — pick a chip.', 'no_last_bet', 'Nothing to repeat');
          amount = seat.lastBet;
        }
        if (!seat) {
          // Pressing a chip while standing at the rail sits you down if there is room.
          if (snap.record.isPrivate) throw new UserError('This is a private table — use **Take a seat** and enter the access code.', 'private');
          await tables.join(tableId, viewer.userId, viewer.displayName);
          void this.bot.addToTableThread(tableId, viewer.userId);
        }
        await tables.placeBet(tableId, viewer.userId, amount, viewer.displayName, i);
        return this.settle(i);
      }
      case 'clear':
        arm('update');
        await tables.clearBet(tableId, viewer.userId, i);
        return this.settle(i);
      case 'deal': {
        arm('update');
        const outcome = await tables.dealNow(tableId, viewer.userId, i, args[1] ?? '');
        if (outcome === 'dealt') return this.settle(i);
        const updating = this.bot.refreshIdleTable(tableId);
        if (this.fromEphemeral(i)) return this.show(i, await myHandScreen(this.app, viewer, tableId, { revealing: this.bot.tableAnimating(tableId) }));
        await this.settle(i);
        return this.notice(i, 'Table update', updating ? 'The deal is in progress. The table is updating.' : 'That betting window has closed. Use the current table controls.');
      }
      case 'act': {
        arm('update');
        const move = args[1] as PlayerAction;
        if (!PLAYER_ACTIONS.has(move)) throw new UserError('Unknown action.');
        // From the private "My hand" view: the table panel updates on its own, and the private
        // view refreshes in place (it must never be answered with the shared panel).
        const privateView = this.fromEphemeral(i);
        // The hand the button was drawn for (buttons from before this check carry none: refresh).
        if (!args[3]) throw new StaleActionError();
        await tables.act(tableId, viewer.userId, move, intArg(args[2], -1), privateView ? undefined : i, args[3]);
        if (privateView) return this.show(i, await myHandScreen(this.app, viewer, tableId, { revealing: this.bot.tableAnimating(tableId) }));
        return this.settle(i);
      }
      case 'ins': {
        arm('update');
        const privateView = this.fromEphemeral(i);
        if (!args[2]) throw new StaleActionError('That insurance offer was for an earlier hand.');
        await tables.decideInsurance(tableId, viewer.userId, args[1] === '1', privateView ? undefined : i, args[2]);
        if (privateView) return this.show(i, await myHandScreen(this.app, viewer, tableId, { revealing: this.bot.tableAnimating(tableId) }));
        return this.settle(i);
      }
      case 'leave': {
        arm(this.fromEphemeral(i) ? 'update' : 'reply');
        const result = await tables.leave(tableId, viewer.userId);
        return this.show(
          i,
          noticeScreen({
            title: result === 'left' ? 'You left the table' : "You'll leave after this hand",
            body: result === 'left' ? 'Any open bet was returned to your wallet. Come back any time!' : 'Your remaining hands will stand automatically and your seat frees up when the hand ends.',
            tone: 'info',
            buttons: [returnToCasino(this.app, viewer.guildId, snap.record.channelId)],
          }),
          this.fromEphemeral(i) ? 'auto' : 'private',
        );
      }
      case 'sit':
        arm('update');
        await tables.setSittingOut(tableId, viewer.userId, args[1] === '1');
        return this.show(i, await myHandScreen(this.app, viewer, tableId, { revealing: this.bot.tableAnimating(tableId) }));
      case 'close':
        arm(this.fromEphemeral(i) ? 'update' : 'reply');
        await tables.closeTable(tableId, `closed by the host`, { actorId: viewer.userId });
        return this.show(i, noticeScreen({ title: 'Table closed', body: 'Any open bets were refunded.', tone: 'success', buttons: [returnToCasino(this.app, viewer.guildId, snap.record.channelId)] }));
      case 'kick': {
        arm('update');
        if (!i.isUserSelectMenu()) return;
        await tables.kick(tableId, viewer.userId, i.values[0]!);
        return this.show(i, await myHandScreen(this.app, viewer, tableId, { revealing: this.bot.tableAnimating(tableId) }));
      }
      default:
        throw new UserError('That control is out of date.', 'stale', 'Out of date');
    }
  }

  // ───────────────────────────── roulette ─────────────────────────────

  private async openRoulette(i: RepliableInteraction, viewer: Viewer): Promise<void> {
    this.requireOpen(viewer);
    const { wheel } = await this.app.roulette.open(viewer.guildId);
    let url: string | null;
    if (!wheel.record.messageId) {
      await this.defer(i, this.fromEphemeral(i) ? 'update' : 'reply');
      url = await this.bot.createWheelPanel(wheel.record.id, i.channelId);
    } else {
      url = wheel.record.threadId
        ? `https://discord.com/channels/${viewer.guildId}/${wheel.record.threadId}`
        : `https://discord.com/channels/${viewer.guildId}/${wheel.record.channelId}/${wheel.record.messageId}`;
    }
    return this.show(i, noticeScreen({
      title: `${ICONS.roulette} The wheel is ready`,
      body: 'Pick a bet from the menu under the wheel. It spins shortly after the first bet, or as soon as most bettors are ready.',
      tone: 'success',
      // Never a dead end: the way to the wheel, and the way back to the floor.
      buttons: [url ? linkButton('Go to the wheel', url, ICONS.roulette) : null, button({ id: NAV.floor, label: 'Games', emoji: ICONS.back })].filter(
        (b): b is ReturnType<typeof button> => b !== null,
      ),
    }));
  }

  private async roulette(i: Component, viewer: Viewer, action: string, args: string[], arm: (m: AckMode) => void): Promise<void> {
    switch (action) {
      case 'open':
        arm(this.fromEphemeral(i) ? 'update' : 'reply');
        return this.openRoulette(i, viewer);
      case 'help':
        return this.show(i, rouletteHelpScreen());
      case 'bet': {
        this.requireOpen(viewer);
        if (!i.isStringSelectMenu()) return;
        const type = i.values[0] ?? '';
        if (!isBetType(type)) throw new UserError('Unknown bet type.');
        const wheel = this.wheel(viewer, args[0] ?? '');
        const limits = this.app.settings.get(viewer.guildId).roulette;
        if (args[1] && args[1] !== wheel.state.roundId) throw new StaleActionError('Pick a bet from the current spin.');
        return this.showModal(i, rouletteBetModal(wheel.record.id, type, limits.minBet, limits.maxBet, wheel.state.roundId));
      }
      case 'clear': {
        arm('update');
        const wheel = this.wheel(viewer, args[0] ?? '');
        if (!args[1]) throw new StaleActionError('Use the controls on the current spin.');
        await this.app.roulette.clearBets(wheel.record.id, viewer.userId, i, args[1]);
        return this.settle(i);
      }
      case 'ready':
      case 'unready':
        arm('update');
        this.requireOpen(viewer);
        await this.app.roulette.vote(this.wheel(viewer, args[0] ?? '').record.id, viewer.userId, args[1] ?? '', action === 'ready', i);
        return this.settle(i);
    }
  }

  // ───────────────────────────── slots ─────────────────────────────

  private async slots(i: Component, viewer: Viewer, action: string, args: string[], arm: (m: AckMode) => void): Promise<void> {
    arm('update');
    if (action === 'pay') return this.show(i, paytableScreen(intArg(args[0], this.app.settings.get(viewer.guildId).slots.minBet)));
    if (action === 'spin') {
      this.requireOpen(viewer);
      const bet = intArg(args[0]);
      // The spin is settled first (money is final); the reels then stop one after another.
      await this.app.slots.spin(viewer.guildId, viewer.userId, bet, intArg(args[1], -1));
      this.bot.requestLobby(viewer.guildId);
      const reels = this.bot.animatesGames(viewer.guildId)
        ? [() => slotsScreen(this.app, viewer, bet, { animate: true }), () => slotsScreen(this.app, viewer, bet, { result: true })]
        : [() => slotsScreen(this.app, viewer, bet, { stopped: 0 }), () => slotsScreen(this.app, viewer, bet, { stopped: 2 }), () => slotsScreen(this.app, viewer, bet, { result: true })];
      return this.playFrames(i, reels, this.bot.timing.spinFrameMs);
    }
  }

  // ───────────────────────────── coinflip ─────────────────────────────

  private async coinflip(i: Component, viewer: Viewer, action: string, args: string[]): Promise<void> {
    if (action === 'pick') {
      this.requireOpen(viewer);
      if (!i.isUserSelectMenu()) return;
      const user = i.users.first();
      if (!user) return;
      if (user.bot) throw new UserError("Bots don't gamble — pick a person.", 'bot');
      if (user.id === viewer.userId) throw new UserError("You can't flip against yourself.", 'self');
      const limits = this.app.settings.get(viewer.guildId).coinflip;
      const member = i.members.get(user.id) as GuildMember | { nick?: string } | undefined;
      const name = (member && 'displayName' in member ? member.displayName : member?.nick) || user.globalName || user.username;
      return this.showModal(i, coinflipModal(user.id, name, limits.minBet, limits.maxBet));
    }
    const id = args[0] ?? '';
    const existing = this.app.coinflip.get(id);
    if (!existing || existing.guildId !== viewer.guildId) throw new UserError('That challenge no longer exists.', 'unknown_challenge');
    this.handledChallenges.add(id);
    try {
      let challenge: Challenge;
      if (action === 'accept') challenge = (await this.app.coinflip.accept(id, viewer.userId)).challenge;
      else if (action === 'decline') challenge = await this.app.coinflip.decline(id, viewer.userId);
      else if (action === 'cancel') challenge = await this.app.coinflip.cancel(id, viewer.userId);
      else return;
      if (action === 'accept' && challenge.status === 'resolved') {
        this.bot.requestLobby(viewer.guildId);
        // The coin goes up first, then lands.
        await this.playFrames(
          i,
          [async () => (await this.bot.coinflipScreen(challenge.id, { flipping: true, animate: this.bot.animatesGames(viewer.guildId) }))!, async () => (await this.bot.coinflipScreen(challenge.id))!],
          this.bot.timing.spinFrameMs * 1.6,
        );
        return;
      }
      const screen = await this.bot.coinflipScreen(challenge.id);
      if (screen) {
        await this.panelAnswer(i);
        if (!i.deferred && !i.replied) await this.answer(i, i.update(editOptions(screen)));
        else if (this.deferredAs.get(i) === 'update') await i.editReply(editOptions(screen));
      }
    } finally {
      setTimeout(() => this.handledChallenges.delete(id), 5_000).unref?.();
    }
  }

  private async createChallenge(i: RepliableInteraction, viewer: Viewer, opponentId: string, isBot: boolean, stake: number, call: CoinSide): Promise<void> {
    this.requireOpen(viewer);
    if (isBot) throw new UserError("Bots don't gamble — pick a person.", 'bot');
    const opponentName = (await this.profileTarget(viewer.guildId, opponentId)).displayName;
    this.app.economy.ensurePlayer(viewer.guildId, opponentId, opponentName);
    const challenge = await this.app.coinflip.create({ guildId: viewer.guildId, challengerId: viewer.userId, opponentId, amount: stake, call });
    const screen = await this.bot.coinflipScreen(challenge.id);
    if (!screen) return;
    // The card mentions the opponent; only this first post is allowed to ping them.
    const options = createOptions(screen, this.bot.guard ? [] : [opponentId]);
    await this.panelAnswer(i);
    let message: { id: string; channelId: string } | undefined;
    if (!i.deferred && !i.replied) {
      const request = i.reply({ ...options, withResponse: true } as Parameters<typeof i.reply>[0] & { withResponse: true });
      markAnswering(i, 'router', request);
      const response = await request;
      message = (response as { resource?: { message?: { id: string; channelId: string } } }).resource?.message;
    } else {
      // The safety acknowledgement went out first: post the card as a follow-up (public) and
      // remove the private "thinking…" placeholder it left.
      const sent = await i.followUp(options as Parameters<typeof i.followUp>[0]);
      message = { id: sent.id, channelId: sent.channelId };
      if (this.deferredAs.get(i) === 'reply') await i.deleteReply().catch(() => undefined);
    }
    if (message) await this.app.coinflip.attachMessage(challenge.id, message.channelId, message.id);
  }

  /** Observer path: refresh a challenge message after expiry (clicks update it directly). */
  private readonly challengeTidy = new Map<string, NodeJS.Timeout>();

  /** A finished challenge card leaves #casino after a short while (the result stays in history). */
  private scheduleChallengeTidy(challenge: Challenge): void {
    const linger = challengeLingerMs(challenge.status);
    const { channelId, messageId } = challenge;
    if (linger === null || !channelId || !messageId || this.challengeTidy.has(challenge.id)) return;
    const timer = setTimeout(() => {
      this.challengeTidy.delete(challenge.id);
      void (async () => {
        const channel = await this.bot.client.channels.fetch(channelId).catch(() => null);
        if (!channel?.isTextBased() || !('messages' in channel)) return;
        this.bot.guard?.allowDelete(messageId);
        await channel.messages.delete(messageId).catch(() => undefined);
      })();
    }, linger);
    timer.unref?.();
    this.challengeTidy.set(challenge.id, timer);
  }

  async refreshChallenge(challenge: Challenge): Promise<void> {
    this.scheduleChallengeTidy(challenge);
    if (this.handledChallenges.has(challenge.id) || !challenge.channelId || !challenge.messageId) return;
    try {
      const screen = await this.bot.coinflipScreen(challenge.id);
      const channel = await this.bot.client.channels.fetch(challenge.channelId);
      if (screen && channel?.isTextBased()) await channel.messages.edit(challenge.messageId, editOptions(screen));
    } catch (error) {
      this.app.logger.debug('challenge refresh failed', { code: discordErrorCode(error) });
    }
  }

  // ───────────────────────────── admin ─────────────────────────────

  private async admin(i: Component, viewer: Viewer, action: string, args: string[], arm: (m: AckMode) => void): Promise<void> {
    this.requireAdmin(viewer);
    switch (action) {
      case 'group': {
        arm('update');
        const group = (i.isStringSelectMenu() ? i.values[0] : args[0] ?? 'general') as SettingGroup;
        return this.show(i, adminScreen(this.app, viewer.guildId, group));
      }
      case 'edit': {
        if (!i.isStringSelectMenu()) return;
        const spec = getSpec(i.values[0] ?? '');
        if (!spec) throw new UserError('Unknown setting.');
        if (spec.type === 'bool' || spec.type === 'enum') {
          arm('update');
          const current = spec.key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], this.app.settings.get(viewer.guildId));
          const next = spec.type === 'bool' ? !current : spec.options[(spec.options.indexOf(String(current)) + 1) % spec.options.length];
          this.app.settings.set(viewer.guildId, spec.key, next);
          this.afterSettingsChange(viewer, spec.key, next);
          return this.show(i, adminScreen(this.app, viewer.guildId, spec.group, `✅ **${spec.label}** is now **${spec.type === 'bool' ? (next ? 'On' : 'Off') : String(next)}**.`));
        }
        return this.showModal(i, settingModal(this.app, viewer.guildId, spec));
      }
      case 'adjust':
        return this.showModal(i, adjustModal());
      case 'audit':
        arm('update');
        return this.show(i, auditScreen(this.app, viewer.guildId));
      case 'tables':
        arm('update');
        return this.show(i, adminTablesScreen(this.app, viewer.guildId));
      case 'transfers':
        // Read-only review of this server's transfers (admins only, checked above).
        arm('update');
        return this.show(i, unusualTransfersScreen(this.app, viewer.guildId));
      case 'sosse':
      case 'sosseretry': {
        // Sosse nicknames: permission and role checks, and what is waiting to be restored.
        arm('update');
        const nicknames = this.bot.nicknames;
        const retried = action === 'sosseretry' ? await nicknames.retryNow(viewer.guildId) : null;
        return this.show(i, sosseAdminScreen(this.app, viewer.guildId, nicknames.approvedGuild === viewer.guildId,
          await nicknames.serverStatus(viewer.guildId), nicknames.leases(viewer.guildId),
          retried === null ? undefined : `✅ Retried ${retried} restoration${retried === 1 ? '' : 's'}.`));
      }
      case 'close':
        arm('update');
        await this.app.blackjack.closeTable(this.table(viewer, args[0] ?? '').record.id, 'closed by an admin', { force: true });
        return this.show(i, adminTablesScreen(this.app, viewer.guildId));
      case 'closewheel':
        arm('update');
        await this.app.roulette.close(this.wheel(viewer, args[0] ?? '').record.id, 'closed by an admin');
        return this.show(i, adminTablesScreen(this.app, viewer.guildId));
      case 'lobby':
        arm('update');
        await this.bot.refreshLobby(viewer.guildId);
        return this.show(i, adminScreen(this.app, viewer.guildId, 'general', '✅ Lobby refreshed.'));
      case 'health':
        arm('update');
        return this.show(i, this.healthScreen(viewer.guildId), 'private');
    }
  }

  private afterSettingsChange(viewer: Viewer, key: string, value: unknown): void {
    this.app.logger.info('setting changed', { guildId: viewer.guildId, actor: viewer.userId, key, value });
    this.bot.requestLobby(viewer.guildId, 500);
  }

  // ───────────────────────────── modals ─────────────────────────────

  private async modal(i: ModalSubmitInteraction, arm: (m: AckMode) => void): Promise<void> {
    const { action, args } = parseCid(i.customId);
    const viewer = this.viewer(i);
    const field = (id: string) => {
      try {
        return i.fields.getTextInputValue(id).trim();
      } catch {
        return '';
      }
    };
    const selectValue = (id: string) => {
      try {
        return i.fields.getStringSelectValues(id)[0] ?? '';
      } catch {
        return '';
      }
    };
    // Accepts 1,000 · 2k · 1.5k and, where a wallet applies, all / max / half.
    const amount = (raw: string, context?: { available: number; max: number }) => {
      const n = parseChipAmount(raw, context);
      if (n === null) throw new UserError(`Please enter a number of chips — e.g. 250, 2k${context ? ' or all' : ''}.`, 'bad_amount', 'Not a number');
      return n;
    };
    if (action === 'evtcode' || action === 'evtnew' || action === 'evtedt' || action === 'evttbl' || action === 'evtbuy') {
      arm(this.fromEphemeral(i) ? 'update' : 'reply');
      const events = this.app.events;
      if (action === 'evtcode') return this.show(i, eventDetailsScreen(this.app, viewer, events.joinWithCode(viewer, field('code'), viewer.displayName)));
      if (action === 'evttbl') {
        const event = events.view(viewer, args[0] ?? '');
        const seats = intArg(selectValue('seats'), -1);
        const config = event.game === 'blackjack'
          ? { game: 'blackjack', seats, minBet: amount(field('min')), maxBet: amount(field('max')) } as const
          : { game: 'poker', seats, buyIn: amount(field('buyin')) } as const;
        return this.show(i, eventDetailsScreen(this.app, viewer, events.configureTable(viewer, event.id, intArg(args[1], -1), config)));
      }
      if (action === 'evtbuy') {
        this.requireOpen(viewer);
        const event = events.view(viewer, args[0] ?? '');
        return this.show(i, eventSeatedScreen(event, await seatAtEventTable(this.app, this.bot, viewer, event.id, amount(field('buyin')))));
      }
      const [game, visibility] = selectValue('format').split('-');
      if ((game !== 'blackjack' && game !== 'poker') || (visibility !== 'public' && visibility !== 'private')) throw new UserError('Choose a game and visibility.');
      const startsAt = parseEventTime(field('time'));
      const capacity = /^(\d+)\s*-\s*(\d+)$/.exec(field('capacity'));
      if (startsAt === null || !capacity) throw new UserError('Enter a time with a UTC offset and a player range such as 2-5.');
      const input = { title: field('title'), description: field('description'), game, startsAt, minPlayers: Number(capacity[1]),
        maxPlayers: Number(capacity[2]), private: visibility === 'private' } as const;
      const event = action === 'evtedt' ? events.edit(viewer, args[0] ?? '', intArg(args[1], -1), input) : events.create(viewer, input);
      return this.show(i, eventDetailsScreen(this.app, viewer, event));
    }
    if (action === 'pkcreate' || action === 'pkjoin' || action === 'pkraise') {
      return this.pokerInteractions.submit(i, viewer, this.pokerResponses(arm), field, selectValue);
    }
    const wallet = () => this.app.economy.getWallet(viewer.guildId, viewer.userId).balance;
    switch (action) {
      case 'tblcreate': {
        this.requireOpen(viewer);
        const bj = this.app.settings.get(viewer.guildId).blackjack;
        const min = field('min') ? amount(field('min')) : bj.minBet;
        const max = field('max') ? amount(field('max')) : bj.maxBet;
        if (min > max) throw new UserError('The minimum bet must not be higher than the maximum.', 'bad_limits');
        if (min < bj.minBet || max > bj.maxBet) throw new UserError(`Bet limits must stay within the server range ${chips(bj.minBet)}–${chips(bj.maxBet)}.`, 'bad_limits');
        return this.openTable(i, viewer, {
          ...(field('name') ? { name: field('name') } : {}),
          isPrivate: selectValue('visibility') === 'private',
          maxSeats: intArg(selectValue('seats'), bj.maxSeats),
          minBet: min,
          maxBet: max,
        });
      }
      case 'tblcode': {
        arm('update');
        const snap = this.table(viewer, args[0] ?? '');
        const tableId = snap.record.id;
        await this.app.blackjack.join(tableId, viewer.userId, viewer.displayName, field('code'));
        const url = await this.seatLink(tableId, viewer.userId);
        return this.show(i, this.seatedScreen(snap.record.name, url, 'Code accepted — welcome to the table.'), this.fromEphemeral(i) ? 'auto' : 'private');
      }
      case 'bjbet': {
        arm('update');
        this.requireOpen(viewer);
        const snap = this.table(viewer, args[0] ?? '');
        const tableId = snap.record.id;
        // A new bet replaces the current one, so its chips count as available.
        const available = wallet() + (snap.state.bets[viewer.userId] ?? 0);
        await this.app.blackjack.placeBet(tableId, viewer.userId, amount(field('amount'), { available, max: snap.record.config.maxBet }), viewer.displayName, i);
        return this.settle(i);
      }
      case 'rlbet': {
        arm('update');
        this.requireOpen(viewer);
        const [rawWheelId = '', type = '', roundId = ''] = args;
        const wheel = this.wheel(viewer, rawWheelId);
        if (wheel.state.roundId !== roundId) throw new StaleActionError('Reopen the bet menu for the current spin.');
        const wheelId = wheel.record.id;
        if (!isBetType(type)) throw new UserError('Unknown bet type.');
        const number = type === 'straight' ? amount(field('number')) : undefined;
        await this.app.roulette.placeBet(wheelId, { roundId, userId: viewer.userId, displayName: viewer.displayName, type, number, amount: amount(field('amount'), { available: wallet(), max: this.app.settings.get(viewer.guildId).roulette.maxBet }) }, i);
        return this.settle(i);
      }
      case 'gift': {
        arm(this.fromEphemeral(i) ? 'update' : 'reply');
        this.requireOpen(viewer);
        const settings = this.app.settings.get(viewer.guildId).economy;
        if (!settings.giftingEnabled) throw new UserError('Chip gifting is disabled on this server.');
        const recipientId = args[0] ?? '';
        if (recipientId === viewer.userId) throw new UserError('Choose another player for your gift.');
        const recipient = this.app.economy.requirePlayer(viewer.guildId, recipientId);
        const sum = amount(field('amount'));
        if (sum < MIN_GIFT || sum > settings.giftDailyLimit) throw new UserError(`A gift must be between ${MIN_GIFT} and ${settings.giftDailyLimit} chips.`);
        const now = this.app.clock.now();
        for (const [id, offer] of this.giftOffers) {
          if (offer.expiresAt <= now) this.giftOffers.delete(id);
        }
        if (this.giftOffers.size >= 500) throw new UserError('Too many pending gift confirmations. Try again shortly.');
        const id = newId();
        this.giftOffers.set(id, { guildId: viewer.guildId, senderId: viewer.userId, recipientId, amount: sum, expiresAt: now + GIFT_TTL_MS });
        return this.show(i, confirmGiftScreen(id, recipient.display_name || 'Player', sum));
      }
      case 'cf': {
        const opponentId = args[0] ?? '';
        const call = (selectValue('call') || 'heads') as CoinSide;
        const user = await this.bot.client.users.fetch(opponentId).catch(() => null);
        return this.createChallenge(i, viewer, opponentId, user?.bot ?? false, amount(field('amount'), { available: wallet(), max: this.app.settings.get(viewer.guildId).coinflip.maxBet }), call);
      }
      case 'admset': {
        this.requireAdmin(viewer);
        arm('update');
        const key = args[0] ?? '';
        const spec = getSpec(key);
        if (!spec) throw new UserError('Unknown setting.');
        try {
          this.app.settings.set(viewer.guildId, key, field('value'));
        } catch (error) {
          throw new UserError(error instanceof Error ? error.message : 'Invalid value.', 'bad_setting', 'Invalid value');
        }
        this.afterSettingsChange(viewer, key, field('value'));
        return this.show(i, adminScreen(this.app, viewer.guildId, spec.group, `✅ **${spec.label}** updated.`));
      }
      case 'admadjust': {
        this.requireAdmin(viewer);
        const users = i.fields.getSelectedUsers('user');
        const target = users?.first();
        if (!target) throw new UserError('Pick a player.');
        if (target.bot) throw new UserError('Bots do not have casino accounts.');
        this.app.economy.ensurePlayer(viewer.guildId, target.id, target.globalName ?? target.username);
        const entry = this.app.economy.adminAdjust({ guildId: viewer.guildId, userId: target.id, amount: amount(field('amount')), reason: field('reason'), actorId: viewer.userId });
        this.app.logger.info('admin adjustment', { guildId: viewer.guildId, actor: viewer.userId, target: target.id, amount: entry.amount });
        return this.show(i, adminScreen(this.app, viewer.guildId, 'economy', `✅ ${signedChips(entry.amount)} chips for <@${target.id}> (balance ${chips(entry.balance_after)}). Logged.`));
      }
      case 'admreset': {
        this.requireAdmin(viewer);
        const env = process.env;
        if (env.NODE_ENV !== 'development' || env.ALLOW_DEV_RESET !== 'true' || env.DISCORD_DEV_GUILD_ID !== viewer.guildId) {
          throw new UserError('Resets are disabled here.', 'reset_blocked', 'Protected');
        }
        if (field('confirm') !== `RESET ${viewer.guildId.slice(-4)}`) throw new UserError('The confirmation text did not match. Nothing was deleted.', 'bad_confirm');
        if (this.app.blackjack.openTables(viewer.guildId).length || this.app.roulette.wheelFor(viewer.guildId)) {
          throw new UserError('Close every table and the roulette wheel first (Admin → Manage tables).', 'tables_open');
        }
        const counts = resetGuildData(this.app.db, viewer.guildId);
        this.app.logger.warn('DEV RESET performed', { guildId: viewer.guildId, actor: viewer.userId, counts });
        return this.notice(i, 'Development data reset', `Deleted ${Object.values(counts).reduce((a, b) => a + b, 0)} rows in this server.`, 'success');
      }
      default:
        throw new UserError('That form is out of date. Please try again.', 'stale_modal', 'Out of date');
    }
  }
}

export { cid, row, COLORS };
