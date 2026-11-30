import { REST, Routes } from 'discord.js';
import { ConfigError, loadEnvFile, readEnv } from '../config/env.js';
import { commandDefinitions } from '../discord/commands.js';
import { Logger } from '../core/logger.js';
import { OutboundGuard, allowlistFromEnv } from '../discord/outbound-guard.js';

/**
 * Registers slash commands. With DISCORD_DEV_GUILD_ID set they are registered to that server
 * only (instant); otherwise globally (can take up to an hour to appear).
 *   npm run register-commands            → dev guild if configured, else global
 *   npm run register-commands -- --global
 *   npm run register-commands -- --clear-guild   (remove dev-guild copies after going global)
 */
async function main(): Promise<void> {
  loadEnvFile();
  let env;
  try {
    env = readEnv();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
  const rest = new REST().setToken(env.token);
  // Test mode: only the allowlisted server's commands may be changed (global registration is refused).
  const allowlist = allowlistFromEnv(process.env, env.clientId);
  if (allowlist) new OutboundGuard(allowlist, new Logger({ level: 'warn' })).install(rest);
  const args = new Set(process.argv.slice(2));
  // Production (the channel guard): no development tools, and only ever to the guarded server.
  const production = allowlist?.mode === 'production';
  const body = commandDefinitions({ production: production || env.nodeEnv === 'production' });
  if (production) {
    await rest.put(Routes.applicationGuildCommands(env.clientId, allowlist.guildId), { body });
    console.log(`Registered ${body.length} commands to the casino's server ${allowlist.guildId} (available immediately).`);
    return;
  }

  if (args.has('--clear-guild')) {
    if (!env.devGuildId) throw new Error('DISCORD_DEV_GUILD_ID is not set');
    await rest.put(Routes.applicationGuildCommands(env.clientId, env.devGuildId), { body: [] });
    console.log(`Removed guild commands from ${env.devGuildId}.`);
    return;
  }
  if (env.devGuildId && !args.has('--global')) {
    await rest.put(Routes.applicationGuildCommands(env.clientId, env.devGuildId), { body });
    console.log(`Registered ${body.length} commands to development server ${env.devGuildId} (available immediately).`);
  } else {
    await rest.put(Routes.applicationCommands(env.clientId), { body });
    console.log(`Registered ${body.length} global commands (may take up to an hour to appear everywhere).`);
  }
}

main().catch((error: unknown) => {
  console.error('Command registration failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
