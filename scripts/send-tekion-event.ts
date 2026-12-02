/**
 * Sends one signed Tekion-style webhook over HTTP (stand-in until the Mock Tekion DMS app exists).
 * Usage: node scripts/send-tekion-event.ts <file.json | -> [baseUrl]
 * Reads TEKION_WEBHOOK_SECRET from .env; the secret is never printed.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnvFile } from '../lib/server/config.ts';
import { signBody } from '../lib/server/tekion.ts';

loadEnvFile(join(import.meta.dirname, '..', '.env'));
const secret = process.env.TEKION_WEBHOOK_SECRET;
if (!secret) throw new Error('TEKION_WEBHOOK_SECRET missing (run npm run init)');

const [src = '-', base = 'http://127.0.0.1:8787'] = process.argv.slice(2);
const raw = JSON.stringify(JSON.parse(readFileSync(src === '-' ? 0 : src, 'utf8')));
const ts = String(Math.floor(Date.now() / 1000));
const res = await fetch(`${base}/webhooks/tekion`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-tekion-timestamp': ts, 'x-tekion-signature': signBody(secret, ts, raw) },
  body: raw,
});
console.log(res.status, await res.text());
