/** Usage: npm run login -- <profile-name> <login-url>  (run on a machine with a display) */
import { chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { chromium } from 'playwright';
import { config } from './config.ts';

const [name, url] = process.argv.slice(2);
if (!name || !/^[a-zA-Z0-9_-]{1,64}$/.test(name) || !url) {
  console.error('Usage: npm run login -- <profile-name> <login-url>');
  process.exit(1);
}
const browser = await chromium.launch({ channel: config.browserChannel, headless: false });
const context = await browser.newContext();
await (await context.newPage()).goto(url);
const rl = createInterface({ input: process.stdin, output: process.stdout });
await rl.question('Sign in in the browser window, then press Enter here... ');
rl.close();
await mkdir(config.profilesDir, { recursive: true, mode: 0o700 });
const file = path.join(config.profilesDir, `${name}.json`);
await context.storageState({ path: file, indexedDB: true });
await chmod(file, 0o600);
await browser.close();
console.log(`Saved ${file}. It holds live session tokens: treat it like a password.`);
