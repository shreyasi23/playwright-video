/** Settings read from environment variables, with defaults. */

import path from 'node:path';

/** Reads a numeric environment variable. */
const num = (name: string, fallback: number) => Number(process.env[name] ?? fallback);

/** The settings used across the service. */
export const config = {
  port: num('PORT', 8080),
  host: process.env.HOST ?? '127.0.0.1',
  apiKey: process.env.API_KEY ?? '',
  dataDir: path.resolve(process.env.DATA_DIR ?? 'data'),
  profilesDir: path.resolve(process.env.PROFILES_DIR ?? 'profiles'),
  concurrency: num('CONCURRENCY', 2),
  maxQueued: num('MAX_QUEUED', 50),
  jobTimeoutMs: num('JOB_TIMEOUT_MS', 5 * 60_000),
  retentionHours: num('RETENTION_HOURS', 24),
  /** Hosts allowed even though they resolve to private addresses, e.g. "localhost,staging.corp". */
  privateHosts: (process.env.ALLOWED_PRIVATE_HOSTS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  /** "chrome" or "msedge" uses the installed browser instead of Playwright's Chromium. */
  browserChannel: process.env.BROWSER_CHANNEL || undefined,
  ttsCommand: process.env.TTS_COMMAND ?? 'espeak-ng -w {out} --stdin',
};
