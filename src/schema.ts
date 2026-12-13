/** Zod schemas describing a valid job. They validate requests and generate GET /schema. */

import { z } from 'zod';

/** A Playwright selector string. */
const selector = z.string().min(1).max(500).describe('Playwright selector, e.g. "text=Sign in" or "#chart"');
const httpUrl = z.url({ protocol: /^https?$/ });

/** One browser step, such as click, fill or wait. */
export const actionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('goto'), url: httpUrl }),
  z.strictObject({ type: z.literal('click'), selector }),
  z.strictObject({ type: z.literal('fill'), selector, value: z.string().max(5000) }),
  z.strictObject({ type: z.literal('type'), selector, value: z.string().max(500), delayMs: z.int().min(0).max(500).default(70) }),
  z.strictObject({ type: z.literal('press'), key: z.string().max(50) }),
  z.strictObject({ type: z.literal('hover'), selector }),
  z.strictObject({ type: z.literal('select'), selector, value: z.string().max(500) }),
  z.strictObject({ type: z.literal('scroll'), selector: selector.optional(), y: z.int().optional(), durationMs: z.int().min(0).max(10_000).default(1000) }),
  z.strictObject({ type: z.literal('waitFor'), selector, state: z.enum(['visible', 'hidden']).default('visible') }),
  z.strictObject({ type: z.literal('wait'), ms: z.int().min(0).max(15_000) }),
]);

/** Voiceover: text to be spoken, or the id of an uploaded audio file. */
const narration = z.union([
  z.strictObject({ text: z.string().min(1).max(2000) }),
  z.strictObject({ assetId: z.uuid() }),
]);

/** Fields shared by both scene types. */
const common = {
  url: httpUrl.optional().describe('Navigate here first. Omit to stay on the current page.'),
  caption: z.string().max(200).optional(),
  narration: narration.optional(),
  mask: z.array(selector).max(20).default([]).describe('Elements to blur, for private data'),
};

/** A still capture, optionally zoomed, panned or limited to one element. */
const screenshotScene = z.strictObject({
  type: z.literal('screenshot'),
  ...common,
  actions: z.array(actionSchema).max(50).default([]),
  durationSec: z.number().min(1).max(60).default(4),
  selector: selector.optional().describe('Capture only this element'),
  fullPage: z.boolean().default(false).describe('Capture the whole page and pan down it'),
  zoom: z.strictObject({ selector, scale: z.number().min(1.1).max(4).default(1.8) }).optional(),
});

/** A screen recording of actions as they happen. */
const recordingScene = z.strictObject({
  type: z.literal('recording'),
  ...common,
  setup: z.array(actionSchema).max(50).default([]).describe('Run before recording starts'),
  actions: z.array(actionSchema).max(50).default([]).describe('Run while recording'),
  holdMs: z.int().min(0).max(10_000).default(1000).describe('Keep recording after the last action'),
});

/** The full POST /jobs body. */
export const jobSchema = z
  .strictObject({
    authProfile: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
    viewport: z
      .strictObject({
        width: z.int().min(320).max(1920).multipleOf(2),
        height: z.int().min(240).max(1920).multipleOf(2),
      })
      .default({ width: 1280, height: 720 }),
    mask: z.array(selector).max(20).default([]).describe('CSS selectors to blur in every scene'),
    fps: z.int().min(10).max(60).default(30),
    scenes: z.array(z.discriminatedUnion('type', [screenshotScene, recordingScene])).min(1).max(20),
    transition: z
      .strictObject({
        type: z.enum(['none', 'fade', 'fadeblack', 'wipeleft', 'slideleft', 'circleopen']).default('fade'),
        durationSec: z.number().min(0.2).max(2).default(0.5),
      })
      .default({ type: 'fade', durationSec: 0.5 }),
    music: z.strictObject({ assetId: z.uuid(), volume: z.number().min(0).max(1).default(0.25) }).optional(),
  })
  .superRefine((job, ctx) => {
    if (!job.scenes[0]?.url) ctx.addIssue({ code: 'custom', path: ['scenes', 0, 'url'], message: 'The first scene needs a url' });
    job.scenes.forEach((s, i) => {
      if (s.type === 'screenshot' && [s.selector, s.zoom, s.fullPage || undefined].filter(Boolean).length > 1) {
        ctx.addIssue({ code: 'custom', path: ['scenes', i], message: 'Use only one of selector, zoom, fullPage' });
      }
    });
  });

export type Job = z.infer<typeof jobSchema>;
export type Scene = Job['scenes'][number];
export type Action = z.infer<typeof actionSchema>;
