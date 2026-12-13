/** End-to-end tests: real jobs against a small local demo page. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'capture-test-'));
const KEY = 'test-key-0123456789abcdef';
Object.assign(process.env, {
  API_KEY: KEY, DATA_DIR: path.join(tmp, 'data'), PROFILES_DIR: path.join(tmp, 'profiles'),
  ALLOWED_PRIVATE_HOSTS: 'localhost', LOG_LEVEL: 'silent',
});
const { buildApp } = await import('../src/app.ts');

const page = `<!doctype html><body style="font:20px sans-serif;margin:40px;background:#f4f6fb">
<h1 id="title">Demo dashboard</h1>
<input id="name" placeholder="Your name">
<button id="go" onclick="document.body.style.background='#cdeccd';out.textContent='Saved for '+document.getElementById('name').value">Save</button>
<p id="out"></p><p id="secret">card 4111 1111</p><p id="who"></p>
<script>who.textContent = document.cookie.includes('session=ok') ? 'Signed in' : 'Signed out'</script>
<div style="height:1500px;background:linear-gradient(#fff,#88a)">long content</div></body>`;

let site: http.Server, origin: string, app: Awaited<ReturnType<typeof buildApp>>;
const auth = { authorization: `Bearer ${KEY}` };

before(async () => {
  site = http.createServer((req, res) => {
    // Redirect to an address that is private and not allow-listed.
    if (req.url === '/redirect') return void res.writeHead(302, { location: `http://127.0.0.1:${(site.address() as any).port}/` }).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end(page);
  });
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
  origin = `http://localhost:${(site.address() as any).port}`;
  await mkdir(process.env.PROFILES_DIR!, { recursive: true });
  await writeFile(path.join(process.env.PROFILES_DIR!, 'demo.json'), JSON.stringify({
    cookies: [{ name: 'session', value: 'ok', domain: 'localhost', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
    origins: [],
  }));
  app = await buildApp();
});
after(async () => { await app.close(); site.close(); if (!process.env.KEEP) await rm(tmp, { recursive: true, force: true }); });

/** Submits a job and polls until it is done or failed. */
async function run(payload: object) {
  const res = await app.inject({ method: 'POST', url: '/jobs', headers: auth, payload });
  assert.equal(res.statusCode, 202, res.body);
  const { id } = res.json();
  for (;;) {
    const job = (await app.inject({ url: `/jobs/${id}`, headers: auth })).json();
    if (job.status === 'done' || job.status === 'failed') return job;
    await new Promise((r) => setTimeout(r, 250));
  }
}

test('rejects missing key, bad input and non-audio uploads', async () => {
  assert.equal((await app.inject({ method: 'POST', url: '/jobs', payload: {} })).statusCode, 401);
  const bad = await app.inject({ method: 'POST', url: '/jobs', headers: auth, payload: { scenes: [{ type: 'screenshot', url: 'file:///etc/passwd' }] } });
  assert.equal(bad.statusCode, 400);
  const playlist = await app.inject({ method: 'POST', url: '/assets', headers: { ...auth, 'content-type': 'audio/mpeg' }, payload: Buffer.from('#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n') });
  assert.equal(playlist.statusCode, 400);
});

test('blocks private addresses, including through redirects', async () => {
  for (const url of ['http://169.254.169.254/latest/meta-data', `${origin}/redirect`]) {
    const job = await run({ scenes: [{ type: 'screenshot', url }] });
    assert.equal(job.status, 'failed', url);
  }
});

test('full job: login profile, actions, captions, zoom, pan, narration and music', async () => {
  const wav = path.join(tmp, 'music.wav');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=3', wav]);
  const upload = await app.inject({ method: 'POST', url: '/assets', headers: { ...auth, 'content-type': 'audio/wav' }, payload: execFileSync('cat', [wav]) });
  assert.equal(upload.statusCode, 201, upload.body);

  const job = await run({
    authProfile: 'demo',
    mask: ['#secret'],
    scenes: [
      { type: 'screenshot', url: origin, caption: 'The dashboard, signed in', narration: { text: 'This is the demo dashboard.' }, zoom: { selector: '#title' } },
      { type: 'recording', caption: 'Enter a name and save', actions: [{ type: 'type', selector: '#name', value: 'Ada Lovelace' }, { type: 'click', selector: '#go' }, { type: 'wait', ms: 500 }, { type: 'scroll', y: 500 }] },
      { type: 'screenshot', url: origin, fullPage: true, durationSec: 4 },
    ],
    music: { assetId: upload.json().assetId },
  });
  assert.equal(job.status, 'done', job.error);
  const video = await app.inject({ url: `/jobs/${job.id}/video`, headers: auth });
  const out = path.join(tmp, 'out.mp4');
  await writeFile(out, video.rawPayload);
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', out]).toString());
  assert.deepEqual(probe.streams.map((s: any) => s.codec_type).sort(), ['audio', 'video']);
  assert.ok(Math.abs(Number(probe.format.duration) - job.durationSec) < 0.2);
});
