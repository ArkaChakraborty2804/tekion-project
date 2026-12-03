/**
 * Entrypoint: one Node process serves the Next.js app (pages + API route handlers) and runs the background loops.
 *
 * Exposure: binds cfg.host (default 127.0.0.1). loadConfig refuses a non-loopback HOST unless OIDC is configured,
 * ALLOW_NON_LOOPBACK=1 and AUTH_TEST_BYPASS is unset. Do not use `next dev -H ...` instead of this file: the route
 * handlers depend on the runtime created here and return 503 without it.
 */
import { createServer } from 'node:http';
import next from 'next';
import { initRuntime, closeRuntime, PEER_HEADER } from './lib/server/runtime.ts';
import { startScheduler } from './lib/server/scheduler.ts';
import { drainBackground } from './lib/server/background.ts';
import { workersIdle } from './lib/server/workers.ts';
import { clock } from './lib/server/clock.ts';
import { get, resetDb, run } from './lib/server/db.ts';
import { seed } from './lib/server/synth.ts';

// No usage telemetry leaves the machine unless the operator opts in.
process.env.NEXT_TELEMETRY_DISABLED ??= '1';

const ROOT = import.meta.dirname;
const dev = !process.argv.includes('--prod');
const rt = await initRuntime(ROOT);
// Hosted demo dataset. SEED_ON_BOOT=1 seeds an empty database. DEMO_DATA_VERSION reloads the dataset once whenever
// it changes (bump it to reset the demo); the loaded version is remembered in core.meta, so restarts never re-seed.
const DEMO_SIZE = 8;
const wantVersion = process.env.DEMO_DATA_VERSION?.trim();
const hasData = !!(await get(rt.db, 'SELECT 1 FROM tenants LIMIT 1'));
const loaded = hasData ? (await get<{ value: string }>(rt.db, `SELECT value FROM meta WHERE key = 'demo_data_version'`).catch(() => undefined))?.value : undefined;
if ((process.env.SEED_ON_BOOT === '1' && !hasData) || (wantVersion && hasData && loaded !== wantVersion)) {
  if (hasData) { console.log(`[boot] demo data version ${loaded ?? 'none'} -> ${wantVersion}: resetting`); await resetDb(rt.db); }
  console.log('[boot] seeded', JSON.stringify(await seed(rt.db, rt.cfg, rt.recall, rt.channel, DEMO_SIZE)).slice(0, 120));
  if (wantVersion) await run(rt.db, `INSERT INTO meta (key, value) VALUES ('demo_data_version', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, wantVersion);
}
if (rt.cfg.demoPublic) console.warn('[boot] PUBLIC DEMO MODE: no staff login, customer pages public. Synthetic data only.');
const { host, port } = rt.cfg;

const app = next({ dev, dir: ROOT, hostname: host, port, turbopack: false, webpack: true });
const handle = app.getRequestHandler();
await app.prepare();

const server = createServer((req, res) => {
  // Overwrite (never trust) any client-supplied value.
  // Behind a trusted proxy (Render) the client is the first X-Forwarded-For hop; otherwise the socket peer.
  const forwarded = rt.cfg.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '';
  req.headers[PEER_HEADER] = forwarded || req.socket.remoteAddress || '';
  if (rt.cfg.demoPublic) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  handle(req, res).catch((err: unknown) => {
    console.error('[server]', err);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'internal error' }));
  });
});
// Keep slow clients from holding sockets open.
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.maxHeadersCount = 100;
if (dev) {
  const upgrade = app.getUpgradeHandler();
  server.on('upgrade', (req, socket, head) => { void upgrade(req, socket, head); });
}

const stopScheduler = startScheduler(rt);

server.listen(port, host, () => {
  const bypass = rt.cfg.authTestBypass ? ' [AUTH_TEST_BYPASS=1: dev identities enabled, NOT for shared hosts]' : '';
  console.log(`Loyalty orchestrator (${dev ? 'dev' : 'production'}) on http://${host}:${port}${bypass}`);
  console.log(`Clock offset ${clock.offsetMs()} ms · db ${rt.db.kind} · email ${rt.channel.email.name} · recall ${rt.cfg.recallMode} · AI ${rt.ai ? `${rt.ai.name} ${rt.ai.textModel}` : 'off (rules only)'}`);
});

const shutdown = () => {
  stopScheduler();
  setTimeout(() => process.exit(0), 3000).unref();
  // Let in-flight AI and embedding jobs finish before the database closes.
  server.close(() => {
    void Promise.all([drainBackground(), workersIdle()])
      .then(() => closeRuntime())
      .finally(() => process.exit(0));
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
