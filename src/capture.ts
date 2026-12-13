/** Playwright side: runs scenes in a browser and saves screenshots, recordings and captions. */

import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type Page, type BrowserContext } from 'playwright';
import { config } from './config.ts';
import { ffmpeg } from './media.ts';
import { startGuardProxy } from './proxy.ts';
import type { Action, Job, Scene } from './schema.ts';

/** What one scene produced: a recording, or an image plus how to animate it. */
export type Shot =
  | { kind: 'video'; file: string }
  | { kind: 'image'; file: string; mode: 'still' | 'pan' }
  | { kind: 'image'; file: string; mode: 'zoom'; focus: { x: number; y: number; scale: number } };

/** Performs one scripted action on the page. */
async function runAction(page: Page, a: Action) {
  switch (a.type) {
    case 'goto': await page.goto(a.url); break;
    case 'click': await page.click(a.selector); break;
    case 'fill': await page.fill(a.selector, a.value); break;
    case 'type': await page.locator(a.selector).pressSequentially(a.value, { delay: a.delayMs }); break;
    case 'press': await page.keyboard.press(a.key); break;
    case 'hover': await page.hover(a.selector); break;
    case 'select': await page.selectOption(a.selector, a.value); break;
    case 'waitFor': await page.waitForSelector(a.selector, { state: a.state }); break;
    case 'wait': await page.waitForTimeout(a.ms); break;
    case 'scroll': {
      if (a.selector) {
        await page.locator(a.selector).evaluate((el) => el.scrollIntoView({ behavior: 'smooth', block: 'center' }));
        await page.waitForTimeout(a.durationMs);
      } else {
        const steps = Math.max(1, Math.round(a.durationMs / 16));
        const delta = (a.y ?? page.viewportSize()!.height * 0.8) / steps;
        for (let i = 0; i < steps; i++) {
          await page.mouse.wheel(0, delta);
          await page.waitForTimeout(16);
        }
      }
    }
  }
}

/** Waits for the page and its fonts to finish loading. */
async function settle(page: Page) {
  await page.waitForLoadState('load');
  // Pages that poll never go idle, so this wait is best effort.
  await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
  await page.evaluate(() => document.fonts.ready.then(() => {}));
}

/** Blur through a stylesheet, so it also applies to elements that appear later. CSS selectors only. */
async function applyMask(page: Page, selectors: string[]) {
  for (const s of selectors) {
    // Fail the job rather than publish unmasked data because of a bad selector.
    const valid = await page.evaluate((sel) => { try { document.querySelector(sel); return !/[{}]/.test(sel); } catch { return false; } }, s);
    if (!valid) throw new Error(`mask needs a plain CSS selector, got: ${s}`);
    await page.addStyleTag({ content: `${s} { filter: blur(10px) !important; }` });
  }
}

/**
 * Returns the saved login state file for a profile name, if one was given.
 * Throws if the profile does not exist.
 */
async function loadProfile(name: string | undefined) {
  if (!name) return undefined;
  const file = path.join(config.profilesDir, `${name}.json`);
  await access(file).catch(() => { throw new Error(`Unknown auth profile: ${name}`); });
  return file;
}

/**
 * Records the page while `run` executes. Frames come from the browser and are encoded with the
 * system ffmpeg, so Playwright's own ffmpeg download is not needed.
 */
async function record(page: Page, file: string, size: Job['viewport'], signal: AbortSignal, run: () => Promise<void>) {
  const dir = `${file}.frames`;
  await mkdir(dir, { recursive: true });
  const frames: { name: string; at: number }[] = [];
  const writes: Promise<void>[] = [];
  const add = (data: Buffer) => {
    const name = `${String(frames.length).padStart(6, '0')}.jpg`;
    frames.push({ name, at: performance.now() });
    writes.push(writeFile(path.join(dir, name), data));
  };
  try {
    const start = performance.now();
    await page.screencast.start({ size, quality: 95, onFrame: ({ data }) => add(data) });
    let end: number;
    try {
      await run();
      // A page that never repaints may send no frames at all.
      if (!frames.length) add(await page.screenshot({ type: 'jpeg', quality: 95, scale: 'css' }));
    } finally {
      end = performance.now();
      await page.screencast.stop();
    }
    await Promise.all(writes);
    // The browser sends a frame only when something changes, so each one lasts until the next.
    const list = frames.map((f, i) => {
      const from = i === 0 ? start : f.at;
      const to = frames[i + 1]?.at ?? end;
      return `file '${f.name}'\nduration ${(Math.max(1, to - from) / 1000).toFixed(3)}`;
    });
    // The concat format ignores the last duration unless the file is listed again.
    list.push(`file '${frames.at(-1)!.name}'`);
    await writeFile(path.join(dir, 'frames.txt'), list.join('\n'));
    await ffmpeg([
      '-f', 'concat', '-i', path.join(dir, 'frames.txt'),
      '-vf', `scale=${size.width}:${size.height},fps=30`, '-t', ((end - start) / 1000).toFixed(3),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', file,
    ], signal);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Captures one scene on the shared page. Output files are named from `base`. */
async function captureScene(page: Page, scene: Scene, base: string, job: Job, signal: AbortSignal): Promise<Shot> {
  if (scene.url) {
    const response = await page.goto(scene.url);
    if (response && response.status() >= 400) throw new Error(`${scene.url} returned HTTP ${response.status()}`);
  }
  await settle(page);
  const mask = [...job.mask, ...scene.mask];

  if (scene.type === 'recording') {
    for (const a of scene.setup) await runAction(page, a);
    await settle(page);
    await applyMask(page, mask);
    // Masks must survive navigations that happen during the recording.
    const remask = () => applyMask(page, mask).catch(() => {});
    if (mask.length) page.on('domcontentloaded', remask);
    const file = `${base}.mp4`;
    try {
      await record(page, file, job.viewport, signal, async () => {
        await page.waitForTimeout(300);
        for (const a of scene.actions) await runAction(page, a);
        await page.waitForTimeout(scene.holdMs);
      });
    } finally {
      page.off('domcontentloaded', remask);
    }
    return { kind: 'video', file };
  }

  for (const a of scene.actions) await runAction(page, a);
  await settle(page);
  await applyMask(page, mask);
  const file = `${base}.png`;
  const options = { path: file, animations: 'disabled' as const };
  if (scene.selector) {
    await page.locator(scene.selector).screenshot(options);
    return { kind: 'image', file, mode: 'still' };
  }
  if (scene.zoom) {
    const target = page.locator(scene.zoom.selector);
    await target.scrollIntoViewIfNeeded();
    // Frame the content, not the box: a heading's box is often as wide as the page.
    const box = await target.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const content = range.getBoundingClientRect();
      const r = content.width && content.height ? content : el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    if (!box.width || !box.height) throw new Error(`Zoom target is not visible: ${scene.zoom.selector}`);
    await page.screenshot(options);
    const { width, height } = job.viewport;
    // Never zoom so far that the target itself is cropped.
    const scale = Math.max(1, Math.min(scene.zoom.scale, (0.9 * width) / box.width, (0.9 * height) / box.height));
    return { kind: 'image', file, mode: 'zoom', focus: { x: (box.x + box.width / 2) / width, y: (box.y + box.height / 2) / height, scale } };
  }
  await page.screenshot({ ...options, fullPage: scene.fullPage });
  return { kind: 'image', file, mode: scene.fullPage ? 'pan' : 'still' };
}

/** Draws a caption as a transparent PNG that ffmpeg overlays on the clip. */
async function renderCaption(context: BrowserContext, text: string, file: string, size: Job['viewport']) {
  const page = await context.newPage();
  await page.setViewportSize(size);
  await page.setContent(`<body style="margin:0;height:100vh;display:flex;align-items:flex-end;justify-content:center">
    <div id="c" style="margin-bottom:5vh;max-width:85vw;padding:.5em 1em;border-radius:.4em;background:rgba(0,0,0,.78);color:#fff;
    font:600 ${Math.round(Math.min(size.width, size.height) / 24)}px/1.35 system-ui,sans-serif;text-align:center"></div></body>`);
  await page.locator('#c').evaluate((el, t) => { el.textContent = t; }, text);
  await page.screenshot({ path: file, omitBackground: true });
  await page.close();
}

/**
 * Captures every scene of a job into `dir`, in order, using one browser page.
 * Aborting `signal` closes the browser.
 */
export async function capture(job: Job, dir: string, signal: AbortSignal) {
  const storageState = await loadProfile(job.authProfile);
  const proxy = await startGuardProxy();
  const browser = await chromium
    .launch({ channel: config.browserChannel, proxy: { server: proxy.url, bypass: '<-loopback>' } })
    .catch((e) => { proxy.close(); throw e; });
  const abort = () => void browser.close();
  signal.addEventListener('abort', abort);
  try {
    signal.throwIfAborted();
    // One page for the whole job, so later scenes continue where earlier ones stopped.
    const context = await browser.newContext({ viewport: job.viewport, deviceScaleFactor: 2, storageState, acceptDownloads: false });
    context.setDefaultTimeout(15_000);
    const page = await context.newPage();
    const captionContext = await browser.newContext({ javaScriptEnabled: false });
    const results: { shot: Shot; caption?: string }[] = [];
    for (const [i, scene] of job.scenes.entries()) {
      try {
        const shot = await captureScene(page, scene, path.join(dir, `scene-${i}`), job, signal);
        let caption: string | undefined;
        if (scene.caption) {
          caption = path.join(dir, `caption-${i}.png`);
          await renderCaption(captionContext, scene.caption, caption, job.viewport);
        }
        results.push({ shot, caption });
      } catch (e) {
        throw new Error(`Scene ${i} failed: ${(e as Error).message.split('\n')[0]}`);
      }
    }
    return results;
  } finally {
    signal.removeEventListener('abort', abort);
    await browser.close();
    proxy.close();
  }
}
