/** Job store and in-memory queue: status, timeouts, persistence and cleanup. */

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { capture } from './capture.ts';
import { config } from './config.ts';
import type { Job } from './schema.ts';
import { compose } from './video.ts';

/** Status of one job, as returned by GET /jobs/:id and saved to job.json. */
export interface JobRecord {
  id: string;
  status: 'queued' | 'capturing' | 'rendering' | 'done' | 'failed';
  createdAt: string;
  finishedAt?: string;
  error?: string;
  durationSec?: number;
  screenshots?: number[];
}

const records = new Map<string, JobRecord>();
const queue: { id: string; job: Job }[] = [];
let running = 0;

/** Folder holding the files of a job. */
export const jobDir = (id: string) => path.join(config.dataDir, 'jobs', id);
/** Path of an uploaded audio asset. */
export const assetPath = (id: string) => path.join(config.dataDir, 'assets', id);
/** Looks up a job record; undefined if unknown. */
export const getJob = (id: string) => records.get(id);
/** True when no more jobs can be accepted. */
export const queueFull = () => queue.length >= config.maxQueued;

/** Writes a job record to disk. */
const save = (r: JobRecord) => writeFile(path.join(jobDir(r.id), 'job.json'), JSON.stringify(r));

/**
 * Creates the data folders and reloads earlier jobs.
 * Jobs interrupted by a restart are marked failed.
 */
export async function initStore() {
  await mkdir(path.join(config.dataDir, 'jobs'), { recursive: true });
  await mkdir(path.join(config.dataDir, 'assets'), { recursive: true });
  for (const id of await readdir(path.join(config.dataDir, 'jobs'))) {
    try {
      const r: JobRecord = JSON.parse(await readFile(path.join(jobDir(id), 'job.json'), 'utf8'));
      if (r.status !== 'done' && r.status !== 'failed') {
        Object.assign(r, { status: 'failed', error: 'Service restarted', finishedAt: new Date().toISOString() });
        await save(r);
      }
      records.set(id, r);
    } catch { /* incomplete job directory */ }
  }
}

/** Saves a new job, adds it to the queue and returns its record. */
export async function submit(job: Job): Promise<JobRecord> {
  const record: JobRecord = { id: randomUUID(), status: 'queued', createdAt: new Date().toISOString() };
  await mkdir(jobDir(record.id), { recursive: true });
  records.set(record.id, record);
  await save(record);
  queue.push({ id: record.id, job });
  pump();
  return record;
}

/** Forgets a job and deletes its files. */
export async function deleteJob(id: string) {
  records.delete(id);
  await rm(jobDir(id), { recursive: true, force: true });
}

/** Removes finished jobs past the retention period. */
export async function sweep() {
  const cutoff = Date.now() - config.retentionHours * 3_600_000;
  for (const r of records.values()) {
    if (r.finishedAt && Date.parse(r.finishedAt) < cutoff) await deleteJob(r.id);
  }
}

/** Starts queued jobs while there is spare concurrency. */
function pump() {
  while (running < config.concurrency && queue.length) {
    const next = queue.shift()!;
    running++;
    void execute(next.id, next.job).finally(() => { running--; pump(); });
  }
}

/** Runs one job: capture, then render. Failures are recorded, not thrown. */
async function execute(id: string, job: Job) {
  const record = records.get(id);
  if (!record) return;
  const signal = AbortSignal.timeout(config.jobTimeoutMs);
  try {
    record.status = 'capturing';
    await save(record);
    const captures = await capture(job, jobDir(id), signal);
    record.screenshots = captures.flatMap((c, i) => (c.shot.kind === 'image' ? [i] : []));
    record.status = 'rendering';
    await save(record);
    const { durationSec } = await compose(job, captures, jobDir(id), assetPath, signal);
    Object.assign(record, { status: 'done', durationSec });
  } catch (e) {
    console.error(`job ${id}:`, e);
    record.status = 'failed';
    // ffmpeg errors contain server paths, so only scene errors are passed on.
    const message = (e as Error).message;
    record.error = signal.aborted ? 'Job timed out'
      : /^(Scene \d|Unknown auth profile)/.test(message) ? message
      : 'Video rendering failed (see server logs)';
  }
  record.finishedAt = new Date().toISOString();
  await save(record).catch(() => {});
}
