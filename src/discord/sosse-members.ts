import { PermissionFlagsBits, RESTJSONErrorCodes, type Client, type Guild } from 'discord.js';
import { SOSSE, type NicknameBlock, type NicknameMembers } from '../domain/sosse-nicknames.js';

/**
 * Discord side of the Sosse nickname (sosse-nicknames.ts). Members are always fetched fresh from
 * Discord (never from cache), and the change uses Discord's guild-member nickname edit:
 * PATCH /guilds/{guild}/members/{user} with only { nick }, which the outbound guard checks.
 */
export function discordNicknameMembers(client: Client): NicknameMembers {
  const guildOf = (guildId: string): Guild => {
    const guild = client.guilds.cache.get(guildId);
    if (!guild?.available) throw new Error('The server is temporarily unavailable');
    return guild;
  };
  return {
    async lookup(guildId, userId) {
      const guild = guildOf(guildId);
      let member;
      try {
        member = await guild.members.fetch({ user: userId, force: true });
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === RESTJSONErrorCodes.UnknownMember) return null;
        throw error;
      }
      const bot = await guild.members.fetchMe({ force: true });
      const permitted = bot.permissions.has(PermissionFlagsBits.ManageNicknames);
      // discord.js: false for the server owner and for anyone whose highest role is not below ours.
      const blocked: NicknameBlock | undefined = member.id === guild.ownerId ? 'owner'
        : !permitted ? 'permission'
        : !member.manageable ? 'hierarchy'
        : undefined;
      return {
        nickname: member.nickname,
        manageable: blocked === undefined,
        ...(blocked ? { blocked } : {}),
        setNickname: async (nickname) => {
          const updated = await member.setNickname(nickname, nickname === SOSSE
            ? 'Sosse relief nickname: the player claimed relief as Sosse'
            : 'Sosse relief nickname expired: restoring the original');
          return updated.nickname;
        },
      };
    },

    async status(guildId) {
      const guild = guildOf(guildId);
      const bot = await guild.members.fetchMe({ force: true });
      const top = bot.roles.highest;
      return {
        manageNicknames: bot.permissions.has(PermissionFlagsBits.ManageNicknames),
        botRole: { name: top.name, position: top.position },
        rolesAtOrAbove: [...guild.roles.cache.values()]
          // Members holding any of these cannot be renamed (bots' own integration roles left out).
          .filter((role) => role.id !== guild.id && !role.managed && role.comparePositionTo(top) >= 0)
          .sort((a, b) => b.comparePositionTo(a))
          .map((role) => role.name),
      };
    },
  };
}
