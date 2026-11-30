/**
 * Read-only check of the casino's Discord setup (GET requests only, with the bot's own token).
 *   npm run check:discord          uses CASINO_GUILD_ID / CASINO_CHANNEL_ID (or the CASINO_TEST_* names)
 *
 * Reports: the bot's effective permissions in the casino channel (and which required ones are
 * missing), whether it has Administrator (it shouldn't need it), whether ordinary members
 * (@everyone) can see the channel and use slash commands there, and which commands are registered
 * to the server and globally. For the Sosse nickname (CASINO_NICKNAME_GUILD_ID): whether the bot
 * has Manage Nicknames, its highest role, and which roles sit at or above it (members holding them
 * cannot be renamed, and neither can the server owner). Changes nothing.
 */
import { PermissionFlagsBits, REST, Routes } from 'discord.js';
import { loadEnvFile, readEnv } from '../config/env.js';

loadEnvFile();
const env = readEnv();
const guildId = (process.env.CASINO_GUILD_ID ?? process.env.CASINO_TEST_GUILD_ID ?? '').trim();
const channelId = (process.env.CASINO_CHANNEL_ID ?? process.env.CASINO_TEST_CHANNEL_ID ?? '').trim();
if (!guildId || !channelId) {
  console.error('Set CASINO_GUILD_ID and CASINO_CHANNEL_ID (or CASINO_TEST_GUILD_ID / CASINO_TEST_CHANNEL_ID).');
  process.exit(2);
}

const REQUIRED: Array<[string, bigint]> = [
  ['View Channel', PermissionFlagsBits.ViewChannel],
  ['Send Messages', PermissionFlagsBits.SendMessages],
  ['Embed Links', PermissionFlagsBits.EmbedLinks],
  ['Attach Files', PermissionFlagsBits.AttachFiles],
  ['Read Message History', PermissionFlagsBits.ReadMessageHistory],
  ['Create Public Threads', PermissionFlagsBits.CreatePublicThreads],
  ['Create Private Threads', PermissionFlagsBits.CreatePrivateThreads],
  ['Send Messages in Threads', PermissionFlagsBits.SendMessagesInThreads],
  ['Manage Threads', PermissionFlagsBits.ManageThreads],
];

interface Overwrite { id: string; type: number; allow: string; deny: string }
interface Role { id: string; name: string; position: number; managed: boolean; permissions: string }

/** Discord's permission algorithm for a member in a channel (server roles, then channel overwrites). */
function effective(roles: Role[], memberRoleIds: string[], overwrites: Overwrite[], memberId: string | null): bigint {
  const everyone = roles.find((r) => r.id === guildId)!;
  let perms = BigInt(everyone.permissions);
  for (const r of roles) if (memberRoleIds.includes(r.id)) perms |= BigInt(r.permissions);
  if (perms & PermissionFlagsBits.Administrator) return ~0n;
  const apply = (o: Overwrite | undefined) => {
    if (!o) return;
    perms &= ~BigInt(o.deny);
    perms |= BigInt(o.allow);
  };
  apply(overwrites.find((o) => o.id === guildId));
  let allow = 0n;
  let deny = 0n;
  for (const o of overwrites) if (o.type === 0 && memberRoleIds.includes(o.id)) { allow |= BigInt(o.allow); deny |= BigInt(o.deny); }
  perms = (perms & ~deny) | allow;
  if (memberId) apply(overwrites.find((o) => o.type === 1 && o.id === memberId));
  return perms;
}

async function main(): Promise<void> {
  const rest = new REST().setToken(env.token);
  const me = (await rest.get(Routes.user('@me'))) as { id: string; username: string };
  const roles = (await rest.get(Routes.guildRoles(guildId))) as Role[];
  const member = (await rest.get(Routes.guildMember(guildId, me.id))) as { roles: string[] };
  const channel = (await rest.get(Routes.channel(channelId))) as { guild_id: string; type: number; permission_overwrites?: Overwrite[] };
  if (channel.guild_id !== guildId) throw new Error('The casino channel is not in the casino server.');
  const overwrites = channel.permission_overwrites ?? [];
  const bot = effective(roles, member.roles, overwrites, me.id);
  const serverAdmin = member.roles.some((id) => BigInt(roles.find((r) => r.id === id)?.permissions ?? '0') & PermissionFlagsBits.Administrator)
    || (BigInt(roles.find((r) => r.id === guildId)!.permissions) & PermissionFlagsBits.Administrator) !== 0n;
  const missing = REQUIRED.filter(([, flag]) => (bot & flag) !== flag).map(([name]) => name);
  const everyone = effective(roles, [], overwrites, null);
  // The Sosse nickname: a server-wide permission plus the role order (Discord compares positions;
  // equal positions are ordered by role id, the older role ranking higher).
  const rank = (r: Role) => [r.position, -BigInt(r.id)] as const;
  const above = (a: Role, b: Role) => rank(a)[0] !== rank(b)[0] ? rank(a)[0] > rank(b)[0] : rank(a)[1] > rank(b)[1];
  const myRoles = roles.filter((r) => member.roles.includes(r.id));
  const top = myRoles.reduce<Role | null>((best, r) => (!best || above(r, best) ? r : best), null);
  const serverPerms = myRoles.reduce((p, r) => p | BigInt(r.permissions), BigInt(roles.find((r) => r.id === guildId)!.permissions));
  const manageNicknames = (serverPerms & (PermissionFlagsBits.Administrator | PermissionFlagsBits.ManageNicknames)) !== 0n;
  const nicknameAuthorized = (process.env.CASINO_NICKNAME_GUILD_ID ?? '').trim() === guildId;
  const guildCommands = (await rest.get(Routes.applicationGuildCommands(env.clientId, guildId))) as Array<{ name: string; options?: Array<{ name: string }> }>;
  const globalCommands = (await rest.get(Routes.applicationCommands(env.clientId))) as Array<{ name: string }>;
  const report = {
    bot: me.username,
    botPermissionsOk: missing.length === 0,
    missingBotPermissions: missing,
    botHasAdministrator: serverAdmin,
    everyoneCanViewChannel: (everyone & PermissionFlagsBits.ViewChannel) !== 0n,
    everyoneCanUseCommands: (everyone & PermissionFlagsBits.UseApplicationCommands) !== 0n,
    everyoneCanSendInThreads: (everyone & PermissionFlagsBits.SendMessagesInThreads) !== 0n,
    guildCommands: guildCommands.map((c) => c.name).sort(),
    devToolsRegistered: guildCommands.some((c) => c.name === 'casinoadmin' && c.options?.some((o) => o.name === 'reset-dev')),
    globalCommands: globalCommands.map((c) => c.name),
    sosseNickname: {
      authorized: nicknameAuthorized,
      botHasManageNicknames: manageNicknames,
      botHighestRole: top ? `${top.name} (position ${top.position})` : '@everyone',
      botIntegrationRole: myRoles.find((r) => r.managed)?.name ?? null,
      // Members holding any of these cannot be renamed (other bots' integration roles left out).
      rolesAtOrAboveBot: top ? roles.filter((r) => r.id !== guildId && !r.managed && (r.id === top.id || above(r, top))).sort((a, b) => b.position - a.position).map((r) => r.name) : [],
    },
  };
  console.log(JSON.stringify(report, null, 1));
  process.exit(report.botPermissionsOk && (!nicknameAuthorized || manageNicknames) ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error('check failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
