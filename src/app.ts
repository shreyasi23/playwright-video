/** HTTP API: routes, API key check, audio uploads and file downloads. */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import Fastify from 'fastify';
import { z } from 'zod';
import { config } from './config.ts';
import { assetPath, deleteJob, getJob, initStore, jobDir, queueFull, submit, sweep } from './jobs.ts';
import { duration, safeAudioInput } from './media.ts';
import { jobSchema } from './schema.ts';

/** Hashes a string so API keys can be compared in constant time. */
const digest = (s: string) => createHash('sha256').update(s).digest();

/**
 * Creates the Fastify app with all routes, without listening (tests use it directly).
 * Throws if API_KEY is shorter than 16 characters.
 */
export async function buildApp() {
  if (config.apiKey.length < 16) throw new Error('Set API_KEY to at least 16 characters');
  await initStore();
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' }, bodyLimit: 256 * 1024 });
  const expected = digest(`Bearer ${config.apiKey}`);

  app.addHook('onRequest', async (req, reply) => {
    if (req.routeOptions.url === '/health') return;
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) return reply.code(401).send({ error: 'Unauthorized' });
  });

  app.addContentTypeParser(/^(audio\/|application\/octet-stream)/, { parseAs: 'buffer', bodyLimit: 25 * 1024 * 1024 }, (_req, body, done) => done(null, body));

  app.get('/health', async () => ({ ok: true }));
  /** JSON Schema of a job, ready to use as the agent's tool definition. */
  app.get('/schema', async () => z.toJSONSchema(jobSchema, { io: 'input' }));

  app.post('/assets', async (req, reply) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return reply.code(400).send({ error: 'Send the audio file as the request body' });
    const id = randomUUID();
    await writeFile(assetPath(id), req.body);
    try {
      const whitelists = safeAudioInput('').slice(0, -2); // drop the trailing "-i <file>"
      await duration(assetPath(id), whitelists);
    } catch {
      await rm(assetPath(id), { force: true });
      return reply.code(400).send({ error: 'Not a supported audio file' });
    }
    return reply.code(201).send({ assetId: id });
  });

  app.post('/jobs', async (req, reply) => {
    const parsed = jobSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: z.prettifyError(parsed.error) });
    const job = parsed.data;
    const assets = [job.music?.assetId, ...job.scenes.map((s) => (s.narration && 'assetId' in s.narration ? s.narration.assetId : undefined))];
    for (const id of assets) {
      if (id && !(await access(assetPath(id)).then(() => true, () => false))) return reply.code(400).send({ error: `Unknown asset: ${id}` });
    }
    if (queueFull()) return reply.code(429).send({ error: 'Queue is full, retry later' });
    return reply.code(202).send(await submit(job));
  });

  // Ids are only used in paths after they match a known job record.
  app.get<{ Params: { id: string } }>('/jobs/:id', async (req, reply) =>
    getJob(req.params.id) ?? reply.code(404).send({ error: 'Not found' }));

  /** Streams a file to the client, or replies 404 if it does not exist. */
  const sendFile = async (reply: import('fastify').FastifyReply, file: string, type: string) => {
    const info = await stat(file).catch(() => undefined);
    if (!info) return reply.code(404).send({ error: 'Not found' });
    return reply.header('content-type', type).header('content-length', info.size).send(createReadStream(file));
  };

  app.get<{ Params: { id: string } }>('/jobs/:id/video', async (req, reply) => {
    const job = getJob(req.params.id);
    if (job?.status !== 'done') return reply.code(404).send({ error: 'Video is not available' });
    return sendFile(reply, path.join(jobDir(job.id), 'video.mp4'), 'video/mp4');
  });

  app.get<{ Params: { id: string; index: string } }>('/jobs/:id/screenshots/:index', async (req, reply) => {
    const job = getJob(req.params.id);
    const index = Number(req.params.index);
    if (!job?.screenshots?.includes(index)) return reply.code(404).send({ error: 'Not found' });
    return sendFile(reply, path.join(jobDir(job.id), `scene-${index}.png`), 'image/png');
  });

  app.delete<{ Params: { id: string } }>('/jobs/:id', async (req, reply) => {
    const job = getJob(req.params.id);
    if (!job) return reply.code(404).send({ error: 'Not found' });
    if (!job.finishedAt) return reply.code(409).send({ error: 'Job is still running' });
    await deleteJob(job.id);
    return reply.code(204).send();
  });

  const timer = setInterval(() => void sweep(), 3_600_000).unref();
  app.addHook('onClose', async () => clearInterval(timer));
  return app;
}
