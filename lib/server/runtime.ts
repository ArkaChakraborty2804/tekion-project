/**
 * Process runtime: config, database, providers and the engine context, created once by server.ts (or the CLI/tests)
 * and shared with the Next.js route handlers through shared.ts.
 *
 * The bind check lives here: loadConfig refuses any non-loopback HOST unless real OIDC is configured and the test
 * bypass is off. Route handlers never create the runtime themselves, because only server.ts knows the real bind
 * address. Running plain `next dev` therefore fails closed (503) instead of serving on an unchecked interface.
 */
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig, loadEnvFile, type Config } from './config.ts';
import { openDb, closeDb, type Db } from './db.ts';
import { setLinkTtlCapHours } from './links.ts';
import { RecallService } from './recall.ts';
import { MediaStore } from './media.ts';
import type { Channel } from './channel.ts';
import { BrevoEmailProvider, PreviewEmailProvider, SmtpEmailProvider } from './email.ts';
import { OidcVerifier } from './auth.ts';
import { googleVerifier } from './accounts.ts';
import { createModelProvider, type ModelProvider } from './providers.ts';
import { handleEvent, type Ctx } from './engine.ts';
import { pump } from './events.ts';
import { shared } from './shared.ts';

export interface Runtime {
  root: string;
  cfg: Config;
  db: Db;
  recall: RecallService;
  channel: Channel;
  ai: ModelProvider | null;
  media: MediaStore;
  verifier: OidcVerifier;
  /** Verifies Google ID tokens at sign-in; null when GOOGLE_CLIENT_ID is not set. */
  google: OidcVerifier | null;
  ctx: Ctx;
  /** Customer pages (reply, garage) are served on a loopback bind, or in the public demo mode. See docs/SECURITY.md. */
  customerPagesEnabled: boolean;
}

/** Request header carrying the socket peer address from server.ts to route handlers. server.ts always overwrites it. */
export const PEER_HEADER = 'x-loyalty-peer';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const slot = shared<{ rt: Runtime | null }>('runtime', () => ({ rt: null }));

export async function initRuntime(root: string): Promise<Runtime> {
  if (slot.rt) return slot.rt;
  loadEnvFile(join(root, '.env'));
  const cfg = loadConfig();
  const dataDir = resolve(root, cfg.dataDir);
  mkdirSync(dataDir, { recursive: true });
  const db = await openDb({ url: cfg.databaseUrl || undefined, dataDir: join(dataDir, 'pglite') });
  const channel: Channel = {
    email: cfg.email.mode === 'smtp' ? new SmtpEmailProvider(cfg.email.smtp)
      : cfg.email.mode === 'brevo' ? new BrevoEmailProvider(cfg.email.brevo) : new PreviewEmailProvider(),
    publicBaseUrl: cfg.publicBaseUrl, hmacSecret: cfg.hmacSecret,
  };
  const ai = createModelProvider(cfg.ai);
  // Public demo: customer links expire within 24 hours, whatever the caller asked for.
  if (cfg.demoPublic) setLinkTtlCapHours(24);
  const recall = new RecallService(db, cfg.recallMode);
  slot.rt = {
    root, cfg, db, recall, channel, ai,
    media: new MediaStore(dataDir, db),
    verifier: new OidcVerifier(cfg.oidc),
    google: cfg.googleClientId ? googleVerifier(cfg.googleClientId) : null,
    ctx: { db, cfg, recall, channel, ai },
    customerPagesEnabled: LOOPBACK.has(cfg.host) || cfg.demoPublic,
  };
  return slot.rt;
}

export class RuntimeNotStarted extends Error {
  constructor() {
    super('server runtime not initialised: start the app with "npm run dev" or "npm start" (server.ts), not "next dev"');
  }
}

export function runtime(): Runtime {
  if (!slot.rt) throw new RuntimeNotStarted();
  return slot.rt;
}

export async function closeRuntime(): Promise<void> {
  const db = slot.rt?.db;
  slot.rt = null;
  if (db) await closeDb(db);
}

/** Drains the event inbox through the engine (one transaction per event). */
export function runPump(rt: Runtime = runtime()) {
  return pump(rt.db, (ev) => handleEvent(rt.ctx, ev), 500);
}
