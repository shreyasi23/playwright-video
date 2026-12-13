/** Helpers that run ffmpeg, ffprobe and the text-to-speech command. */

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from './config.ts';

/** execFile as a promise; no shell is involved. */
const run = promisify(execFile);

/** Runs ffmpeg quietly, overwriting outputs. */
export async function ffmpeg(args: string[], signal: AbortSignal) {
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { signal, maxBuffer: 10 * 1024 * 1024 });
}

/** Uploaded audio is untrusted: only real audio containers, only local files. */
export const safeAudioInput = (file: string) => [
  '-protocol_whitelist', 'file',
  '-format_whitelist', 'mp3,wav,ogg,flac,mov,aac,matroska',
  '-i', file,
];

/** Returns the length of a media file in seconds. */
export async function duration(file: string, extra: string[] = []): Promise<number> {
  const { stdout } = await run('ffprobe', ['-v', 'error', ...extra, '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  const seconds = Number(stdout.trim());
  if (!Number.isFinite(seconds)) throw new Error('Could not read media duration');
  return seconds;
}

/** Text goes through stdin, so it is never parsed as a command or option. */
export async function textToSpeech(text: string, out: string, signal: AbortSignal) {
  const [cmd, ...args] = config.ttsCommand.split(/\s+/).map((a) => a.replace('{out}', out));
  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmd!, args, { signal, stdio: ['pipe', 'ignore', 'inherit'] });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`TTS command exited with ${code}`))));
    child.stdin.end(text);
  });
}
