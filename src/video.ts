/** ffmpeg side: turns captures into clips and joins them with transitions and audio. */

import path from 'node:path';
import type { Shot } from './capture.ts';
import { duration, ffmpeg, safeAudioInput, textToSpeech } from './media.ts';
import type { Job } from './schema.ts';

/** Rounds to milliseconds for ffmpeg arguments. */
const round = (n: number) => Math.round(n * 1000) / 1000;
/** Video encoder settings used for clips and the final file. */
const encode = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'];

/** Turns one capture into a clip with the job's exact size and frame rate. */
async function renderClip(shot: Shot, seconds: number, caption: string | undefined, job: Job, out: string, signal: AbortSignal) {
  const { width: W, height: H } = job.viewport;
  const fps = job.fps;
  const frames = Math.round(seconds * fps);
  const fit = `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`;
  let input: string[];
  let chain: string;

  if (shot.kind === 'video') {
    input = ['-i', shot.file];
    // Freeze the last frame when narration is longer than the recording.
    chain = `${fit},fps=${fps},tpad=stop_mode=clone:stop_duration=${seconds}`;
  } else if (shot.mode === 'zoom') {
    input = ['-i', shot.file];
    const { x, y, scale } = shot.focus;
    // Ease in over 60% of the clip. zoompan works on a 2x image to limit jitter.
    const p = `min(on/${Math.max(1, Math.round(frames * 0.6))},1)`;
    const ease = `(${p}*${p}*(3-2*${p}))`;
    chain = `scale=${W * 2}:${H * 2},zoompan=z='1+${round(scale - 1)}*${ease}'` +
      `:x='clip(iw*${round(x)}-iw/zoom/2,0,iw-iw/zoom)':y='clip(ih*${round(y)}-ih/zoom/2,0,ih-ih/zoom)'` +
      `:d=${frames}:s=${W}x${H}:fps=${fps}`;
  } else {
    input = ['-loop', '1', '-framerate', String(fps), '-i', shot.file];
    chain = shot.mode === 'pan'
      // Hold at the top and bottom for one second each, pan in between.
      ? `scale=${W}:-2,pad=${W}:'max(ih,${H})':0:0,crop=${W}:${H}:0:'(ih-oh)*clip((t-1)/${round(Math.max(0.5, seconds - 2))},0,1)'`
      : fit;
  }

  const overlay = caption ? ['-i', caption] : [];
  const graph = caption
    ? `[0:v]${chain}[base];[base][1:v]overlay=0:0,setsar=1[v]`
    : `[0:v]${chain},setsar=1[v]`;
  await ffmpeg([...input, ...overlay, '-filter_complex', graph, '-map', '[v]', '-t', String(seconds), '-r', String(fps), ...encode, '-an', out], signal);
}

/**
 * Builds the final video.mp4: speaks narration, renders each clip,
 * then adds transitions, voice and music. Returns the file path and length.
 */
export async function compose(
  job: Job,
  captures: { shot: Shot; caption?: string }[],
  dir: string,
  assetPath: (id: string) => string,
  signal: AbortSignal,
) {
  const T = job.transition.type === 'none' || captures.length < 2 ? 0 : job.transition.durationSec;
  const clips: string[] = [];
  const lengths: number[] = [];
  const voices: ({ file: string; uploaded: boolean } | undefined)[] = [];

  for (const [i, { shot, caption }] of captures.entries()) {
    const scene = job.scenes[i]!;
    let voice: (typeof voices)[number];
    if (scene.narration && 'text' in scene.narration) {
      voice = { file: path.join(dir, `voice-${i}.wav`), uploaded: false };
      await textToSpeech(scene.narration.text, voice.file, signal);
    } else if (scene.narration) {
      voice = { file: assetPath(scene.narration.assetId), uploaded: true };
    }
    let seconds = scene.type === 'screenshot' ? scene.durationSec : await duration(shot.file);
    // Narration must finish outside the transitions on both sides.
    if (voice) seconds = Math.max(seconds, (await duration(voice.file)) + 2 * T + 0.3);
    seconds = Math.max(seconds, 2 * T + 0.5);
    // Whole frames keep the transition offsets exact.
    seconds = Math.ceil(seconds * job.fps) / job.fps;

    const clip = path.join(dir, `clip-${i}.mp4`);
    await renderClip(shot, seconds, caption, job, clip, signal);
    clips.push(clip);
    lengths.push(seconds);
    voices.push(voice);
  }

  const starts = lengths.map((_, i) => lengths.slice(0, i).reduce((a, b) => a + b, 0) - i * T);
  const total = starts.at(-1)! + lengths.at(-1)!;

  const inputs = clips.flatMap((c) => ['-i', c]);
  const graph: string[] = [];
  let video = '0:v';
  if (T) {
    for (let i = 1; i < clips.length; i++) {
      graph.push(`[${video}][${i}:v]xfade=transition=${job.transition.type}:duration=${T}:offset=${round(starts[i]!)}[x${i}]`);
      video = `x${i}`;
    }
  } else if (clips.length > 1) {
    graph.push(`${clips.map((_, i) => `[${i}:v]`).join('')}concat=n=${clips.length}:v=1:a=0[x]`);
    video = 'x';
  }

  let n = clips.length;
  const format = 'aresample=48000,aformat=channel_layouts=stereo';
  const spoken: string[] = [];
  for (const [i, voice] of voices.entries()) {
    if (!voice) continue;
    inputs.push(...(voice.uploaded ? safeAudioInput(voice.file) : ['-i', voice.file]));
    graph.push(`[${n}:a]${format},adelay=${Math.round((starts[i]! + T) * 1000)}:all=1[n${i}]`);
    spoken.push(`[n${i}]`);
    n++;
  }
  let audio: string | undefined;
  if (spoken.length) {
    graph.push(`${spoken.join('')}amix=inputs=${spoken.length}:normalize=0,apad,atrim=0:${round(total)}[speech]`);
    audio = 'speech';
  }
  if (job.music) {
    inputs.push('-stream_loop', '-1', ...safeAudioInput(assetPath(job.music.assetId)));
    graph.push(`[${n}:a]${format},volume=${job.music.volume},atrim=0:${round(total)},afade=t=out:st=${round(Math.max(0, total - 1.5))}:d=1.5[music]`);
    if (audio) {
      // Lower the music while someone is speaking.
      graph.push(`[speech]asplit[s1][s2]`, `[music][s1]sidechaincompress=threshold=0.02:ratio=8:attack=50:release=500[ducked]`, `[ducked][s2]amix=inputs=2:normalize=0,alimiter=limit=0.95[mix]`);
      audio = 'mix';
    } else audio = 'music';
  }

  const out = path.join(dir, 'video.mp4');
  const videoArgs = graph.some((g) => g.endsWith(`[${video}]`)) ? ['-map', `[${video}]`] : ['-map', '0:v'];
  await ffmpeg([
    ...inputs,
    ...(graph.length ? ['-filter_complex', graph.join(';')] : []),
    ...videoArgs,
    ...(audio ? ['-map', `[${audio}]`, '-c:a', 'aac', '-b:a', '160k'] : []),
    ...encode, '-movflags', '+faststart', '-t', String(round(total)), out,
  ], signal);
  return { file: out, durationSec: round(total) };
}
