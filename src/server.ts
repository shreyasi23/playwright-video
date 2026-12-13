/** Entry point: builds the API and starts listening on the configured host and port. */

import { buildApp } from './app.ts';
import { config } from './config.ts';

const app = await buildApp();
await app.listen({ port: config.port, host: config.host });
