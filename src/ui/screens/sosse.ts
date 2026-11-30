import type { CasinoApp } from '../../app/casino-app.js';
import { chips, discordTime, escapeMarkdown, plural } from '../../core/format.js';
import { SOSSE_UNAVAILABLE_TEXT, type Lease, type NicknameServerStatus, type SosseClaim, type SosseOffer } from '../../domain/sosse-nicknames.js';
import { cid } from '../custom-id.js';
import { button, container, row, separator, text, type Screen } from '../kit.js';
import { COLORS, ICONS } from '../theme.js';
import { NAV, type Viewer } from './common.js';

/** A consent screen is valid for this long; an older confirm button shows a fresh one instead. */
export const SOSSE_CONSENT_TTL_MS = 10 * 60_000;

/** "1 hour", "90 minutes", "2 hours". */
export function sosseDuration(minutes: number): string {
  return minutes % 60 === 0 ? plural(minutes / 60, 'hour') : plural(minutes, 'minute');
}

/** The Broke Boy Buy-in block on the wallet (shown only while the player is eligible for relief). */
export function brokeBoyBlock(amount: number, minutes: number, sosse: 'nickname' | 'title' | null) {
  const lines = [
    '### The Broke Boy Buy-in',
    `Out of chips? The Emerald Relief Fund has you covered: **${chips(amount)} free chips**.`,
    sosse === 'nickname'
      ? `${ICONS.sosse} **Dare to be Sosse?** Take them as Sosse and your server nickname becomes **Sosse** for ${sosseDuration(minutes)}. Everyone here will see it.`
      : sosse === 'title' ? `-# Or take them as **Sosse**: a casino title on your profile for ${sosseDuration(minutes)}, just for fun.` : null,
  ];
  return [
    text(lines.filter(Boolean).join('\n')),
    row(
      sosse === 'nickname' ? button({ id: cid('eco', 'sosse'), label: `Claim ${chips(amount)} & become Sosse`, emoji: ICONS.sosse, tone: 'success' }) : null,
      button({ id: cid('eco', 'relief'), label: `Claim ${chips(amount)} chips`, emoji: ICONS.rewards, tone: sosse === 'nickname' ? 'secondary' : 'success' }),
      sosse === 'title' ? button({ id: cid('eco', 'relief', 'title'), label: 'Claim as Sosse', emoji: ICONS.sosse }) : null,
    ),
  ];
}

/** Before anything happens: exactly what the Sosse option does, and the choice to say no. */
export function sosseConsentScreen(viewer: Viewer, amount: number, offer: SosseOffer, now: number, note?: string): Screen {
  if (!offer.available) {
    const until = offer.reason === 'active' && offer.until ? ` Your nickname comes back ${discordTime(offer.until)}.` : '';
    return {
      components: [container(COLORS.gold, [
        text(`## ${ICONS.sosse} The Sosse Challenge\n${SOSSE_UNAVAILABLE_TEXT[offer.reason]}${until}\nYou can still claim your **${chips(amount)} chips** normally.`),
        row(
          button({ id: cid('eco', 'relief'), label: `Claim ${chips(amount)} chips`, emoji: ICONS.rewards, tone: 'success' }),
          button({ id: NAV.wallet, label: 'Back to Wallet', emoji: ICONS.wallet }),
        ),
      ])],
    };
  }
  const duration = sosseDuration(offer.minutes);
  const back = offer.current === null ? 'your usual name (no server nickname)' : `**${escapeMarkdown(offer.current)}**`;
  return {
    components: [container(COLORS.gold, [
      text([
        `## ${ICONS.sosse} The Sosse Challenge`,
        note ?? null,
        `**You get:** ${chips(amount)} emergency chips, straight to your wallet.`,
        `**The catch:** your **real Discord nickname in this server** becomes **Sosse** for **${duration}**. Everyone here sees it: in chat, in voice channels and in the member list.`,
        `**Afterwards:** it switches back to ${back} by itself, ${duration} after you confirm.`,
        '-# Only your nickname in this server changes, never your Discord username. If you change your nickname yourself in the meantime, the casino leaves it alone.',
      ].filter(Boolean).join('\n')),
      row(
        button({ id: cid('eco', 'sossego', viewer.userId, offer.minutes, Math.floor(now / 1000)), label: `Claim ${chips(amount)} chips & become Sosse`, emoji: ICONS.sosse, tone: 'success' }),
        button({ id: cid('eco', 'relief'), label: 'Claim normally' }),
        button({ id: NAV.wallet, label: 'Back to Wallet', emoji: ICONS.wallet }),
      ),
    ])],
  };
}

/** After a Sosse claim: chips, what Discord actually did, when it ends, the next relief. */
export function sosseClaimedScreen(claim: SosseClaim, nextReliefAt: number | undefined): Screen {
  const nickname = {
    applied: `**Nickname:** Discord confirmed it: you are now **Sosse** in this server.`,
    already: `**Nickname:** you were already called **Sosse**, so nothing changed.`,
    refused: `**Nickname:** ${claim.detail ?? 'Discord refused the nickname change.'} Your nickname is unchanged, and the chips are yours to keep.`,
    uncertain: `**Nickname:** Discord has not confirmed the change yet. If it goes through, it switches back ${discordTime(claim.until)} by itself.`,
  }[claim.nickname];
  const changed = claim.nickname === 'applied';
  return {
    components: [container(changed ? COLORS.gold : COLORS.emerald, [
      text([
        `## ${ICONS.sosse} ${changed ? 'Welcome to the club, Sosse' : 'Relief received'}`,
        `**+${chips(claim.ledger.amount)} chips** are in your wallet.`,
        nickname,
        changed ? `**Back to normal:** ${discordTime(claim.until)} (${discordTime(claim.until, 't')}), automatically.` : null,
        nextReliefAt ? `-# Next relief available ${discordTime(nextReliefAt)}.` : null,
      ].filter(Boolean).join('\n')),
      row(button({ id: NAV.wallet, label: 'Back to Wallet', emoji: ICONS.wallet })),
    ])],
  };
}

const STATE_LABEL: Record<Lease['state'], string> = {
  pending: 'unconfirmed',
  applied: 'active',
  refused: 'refused by Discord',
  failing: 'restore failing',
  abandoned: 'needs an admin',
};

/** Admins: is the real nickname working here, and what is waiting to be restored. */
export function sosseAdminScreen(app: CasinoApp, guildId: string, approved: boolean, status: NicknameServerStatus | null, leases: Lease[], note?: string): Screen {
  const settings = app.settings.get(guildId).economy;
  const now = app.clock.now();
  const on = approved && settings.reliefTitle && settings.reliefNickname;
  const check = (ok: boolean) => (ok ? '✅' : '❌');
  const lines = [
    `${check(approved)} Authorized for this server by the deployment (CASINO_NICKNAME_GUILD_ID)`,
    `${check(settings.reliefTitle && settings.reliefNickname)} Sosse option and Sosse server nickname switched on (Economy settings)`,
    status ? `${check(status.manageNicknames)} The casino has the Manage Nicknames permission` : '❔ Discord did not answer the permission check',
    status?.botRole ? `Casino’s highest role: **${escapeMarkdown(status.botRole.name)}**. It can rename members whose highest role is below it.` : null,
    status?.rolesAtOrAbove.length
      ? `-# Members with these roles cannot be renamed: ${status.rolesAtOrAbove.slice(0, 12).map((r) => escapeMarkdown(r)).join(', ')}${status.rolesAtOrAbove.length > 12 ? '…' : ''}. Nor can the server owner, ever.`
      : '-# Discord never lets a bot rename the server owner.',
  ];
  const active = leases.filter((l) => l.state !== 'refused');
  const leaseLines = active.slice(0, 15).map((l) => {
    const when = l.expires_at > now ? `back ${discordTime(l.expires_at)}` : l.state === 'abandoned' ? 'retries stopped' : `retry ${discordTime(l.retry_at)}`;
    const error = l.last_error ? ` · ${escapeMarkdown(l.last_error.slice(0, 80))}` : '';
    return `<@${l.user_id}> · ${STATE_LABEL[l.state]} · ${when}${l.attempts ? ` · ${plural(l.attempts, 'attempt')}` : ''}${error}`;
  });
  const failing = active.some((l) => l.state === 'failing' || l.state === 'abandoned');
  return {
    components: [container(COLORS.gold, [
      text(`## ${ICONS.sosse} Sosse nicknames\n${note ? `${note}\n` : ''}New claims are **${on ? 'on' : 'off'}** · lasts ${sosseDuration(settings.sosseMinutes)}.\n${lines.filter(Boolean).join('\n')}`),
      separator(),
      text(`### Waiting to be restored\n${leaseLines.join('\n') || '-# Nobody is Sosse right now.'}\n-# Turning the option off stops new claims; nicknames already changed are still restored on time.`),
      row(
        failing ? button({ id: cid('adm', 'sosseretry'), label: 'Retry failed restorations', emoji: ICONS.refresh, tone: 'primary' }) : null,
        button({ id: cid('adm', 'group', 'economy'), label: 'Back', emoji: ICONS.back }),
      ),
    ])],
  };
}
