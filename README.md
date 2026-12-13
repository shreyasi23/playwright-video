# capture-service

A REST API that opens pages with Playwright, takes screenshots or screen recordings, and turns them into one MP4 with ffmpeg.

## Run

Needs Node 22+, ffmpeg and (for text narration) espeak-ng.

```bash
npm ci
npx playwright install --with-deps chromium
API_KEY=$(openssl rand -hex 24) npm start      # listens on 127.0.0.1:8080
```

Or with Docker:

```bash
docker build -t capture-service .
docker run -p 8080:8080 -e API_KEY=... -v "$PWD/profiles:/app/profiles:ro" --shm-size=1g capture-service
```

If the Chromium download is blocked, set `BROWSER_CHANNEL=chrome` or `BROWSER_CHANNEL=msedge` to use an installed browser. No other Playwright download is needed.

## API

Every request except `/health` needs `Authorization: Bearer $API_KEY`.

| Method and path | Purpose |
|---|---|
| `GET /schema` | JSON Schema of a job. Give this to your agent as the tool definition. |
| `POST /assets` | Upload music or voiceover (raw body, `Content-Type: audio/*`). Returns `assetId`. |
| `POST /jobs` | Submit a job. Returns `202` and an `id`. |
| `GET /jobs/:id` | `queued`, `capturing`, `rendering`, `done` or `failed` (with `error`). |
| `GET /jobs/:id/video` | The MP4. |
| `GET /jobs/:id/screenshots/:scene` | PNG of a screenshot scene (scene index starts at 0). |
| `DELETE /jobs/:id` | Remove a finished job and its files. |

```bash
curl -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -d @examples/job.json http://127.0.0.1:8080/jobs
```

## Jobs

All scenes share one browser page, so a scene without `url` continues where the previous one stopped.

- **screenshot**: `actions`, `durationSec`, and at most one of `zoom`, `selector` (one element) or `fullPage` (pans down).
- **recording**: `setup` (not recorded), `actions` (recorded), `holdMs`.
- **Actions**: goto, click, fill, type, press, hover, select, scroll, waitFor, wait.
- **Both**: `caption`, `narration` (`{"text": ...}` or `{"assetId": ...}`), `mask`.
- **Job level**: `viewport`, `fps`, `transition`, `music` (lowered automatically under narration), `mask`, `authProfile`.

A scene is lengthened if its narration would not fit.

## Pages behind a login

On a machine with a display:

```bash
npm run login -- staging https://app.example.com/login
```

Sign in, press Enter, copy `profiles/staging.json` to the server, then send `"authProfile": "staging"`. No password passes through the agent. Sessions expire, so add a `waitFor` action on something only a signed-in user sees; the job then fails instead of filming the login page.

## Settings

`PORT`, `HOST`, `API_KEY`, `DATA_DIR`, `PROFILES_DIR`, `CONCURRENCY` (2), `MAX_QUEUED` (50), `JOB_TIMEOUT_MS` (300000), `RETENTION_HOURS` (24), `ALLOWED_PRIVATE_HOSTS` (comma separated, e.g. `localhost,staging.corp`), `TTS_COMMAND` (default `espeak-ng -w {out} --stdin`; any command that reads text on stdin and writes audio to `{out}`).

## Before you expose it

- An agent with the API key can do anything a profile's account can do, including clicking "Delete". Use low-privilege test accounts.
- A prompt-injected agent could film private data. `mask` is a visual blur set by the caller, not a security control, and it takes plain CSS selectors.
- Private network addresses are blocked unless listed in `ALLOWED_PRIVATE_HOSTS`. Also restrict outbound traffic at the network level.
- Chromium runs without its sandbox (Playwright's default). Run the container isolated, especially for untrusted pages.
- The queue is in memory: run one instance. Queued jobs fail on restart.

## Test

```bash
npm test && npm run typecheck
```
