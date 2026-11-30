import { existsSync } from 'node:fs';
import type { LogLevel } from '../core/logger.js';

export interface AppEnv {
  token: string;
  clientId: string;
  devGuildId: string | undefined;
  nodeEnv: 'development' | 'production';
  databasePath: string;
  logLevel: LogLevel;
  logDir: string | undefined;
  /** Daily log files older than this many days are deleted (LOG_RETENTION_DAYS, default 30). */
  logRetentionDays: number;
  /** Folder for automatic verified database backups (BACKUP_DIR); unset = no automatic backups. */
  backupDir: string | undefined;
  /** Hours between automatic backups (BACKUP_INTERVAL_HOURS, default 6). */
  backupIntervalHours: number;
  allowDevReset: boolean;
  nicknameGuildId: string | undefined;
}

/** Load `.env` (if present) using Node's built-in loader — no dotenv dependency needed. */
export function loadEnvFile(path = '.env'): void {
  if (existsSync(path)) process.loadEnvFile(path);
}

export class ConfigError extends Error {}

export function readEnv(options: { requireToken: boolean } = { requireToken: true }): AppEnv {
  const env = process.env;
  const token = (env.DISCORD_TOKEN ?? '').trim();
  const clientId = (env.DISCORD_CLIENT_ID ?? '').trim();
  const problems: string[] = [];
  if (options.requireToken && !token) problems.push('DISCORD_TOKEN is not set');
  if (options.requireToken && !/^\d{15,22}$/.test(clientId)) problems.push('DISCORD_CLIENT_ID must be your application ID');
  const devGuildId = (env.DISCORD_DEV_GUILD_ID ?? '').trim() || undefined;
  if (devGuildId && !/^\d{15,22}$/.test(devGuildId)) problems.push('DISCORD_DEV_GUILD_ID must be a server ID');
  const nicknameGuildId = (env.CASINO_NICKNAME_GUILD_ID ?? '').trim() || undefined;
  if (nicknameGuildId && !/^\d{15,22}$/.test(nicknameGuildId)) problems.push('CASINO_NICKNAME_GUILD_ID must be a server ID');
  const level = (env.LOG_LEVEL ?? 'info').trim() as LogLevel;
  if (!['trace', 'debug', 'info', 'warn', 'error'].includes(level)) problems.push('LOG_LEVEL is invalid');
  const logRetentionDays = Number((env.LOG_RETENTION_DAYS ?? '30').trim() || '30');
  if (!Number.isInteger(logRetentionDays) || logRetentionDays < 1) problems.push('LOG_RETENTION_DAYS must be a whole number of days (1 or more)');
  const backupIntervalHours = Number((env.BACKUP_INTERVAL_HOURS ?? '6').trim() || '6');
  if (!Number.isFinite(backupIntervalHours) || backupIntervalHours < 1 || backupIntervalHours > 168) problems.push('BACKUP_INTERVAL_HOURS must be between 1 and 168');
  if (problems.length) {
    throw new ConfigError(`Configuration problem:\n  • ${problems.join('\n  • ')}\nCopy .env.example to .env and fill it in.`);
  }
  return {
    token,
    clientId,
    devGuildId,
    nodeEnv: env.NODE_ENV === 'production' ? 'production' : 'development',
    databasePath: (env.DATABASE_PATH ?? './data/casino.db').trim() || './data/casino.db',
    logLevel: level,
    logDir: (env.LOG_DIR ?? './logs').trim() || undefined,
    logRetentionDays,
    backupDir: (env.BACKUP_DIR ?? '').trim() || undefined,
    backupIntervalHours,
    allowDevReset: env.ALLOW_DEV_RESET === 'true',
    nicknameGuildId,
  };
}
