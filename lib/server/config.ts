import { existsSync, readFileSync } from 'node:fs';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/** Environment shape read by the config loaders (process.env or a test override). */
export type Env = Record<string, string | undefined>;

export type AiProviderName = 'gemini' | 'off';

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  /** Postgres connection string (Neon). Empty: embedded PGlite under dataDir, for local dev only. */
  databaseUrl: string;
  publicBaseUrl: string;
  hmacSecret: string;
  tekionWebhookSecret: string;
  authTestBypass: boolean;
  devTools: boolean;
  /**
   * Public demo mode (DEMO_PUBLIC=1): an explicit, owner-accepted exception for a synthetic-data demo. Allows a public
   * bind without staff login, demo identities and the customer pages, behind the host's TLS. See docs/SECURITY.md.
   */
  demoPublic: boolean;
  /** Take the client IP from the first X-Forwarded-For hop (only behind a trusted proxy such as Render's). */
  trustProxy: boolean;
  oidc: { issuer: string; audience: string; jwksUrl: string };
  /** Google OAuth client id: turns on Sign in with Google for customers and the demo dealer console. */
  googleClientId: string;
  ai: AiConfig;
  email: EmailConfig;
  /** DMS write-back target (Mock Tekion DMS in the demo). Empty url: jobs wait in dms_outbox. */
  dms: { url: string; secret: string };
  recallMode: 'live' | 'mock';
  limits: { jsonBytes: number; imageBytes: number; audioBytes: number };
  quietHours: { startHour: number; endHour: number };
}

/**
 * Model-provider settings. Endpoints are fixed to the vendors' public API hosts: no env override, so a
 * misconfigured variable can never send API keys or customer media to an arbitrary host.
 */
export interface AiConfig {
  provider: AiProviderName;
  timeoutMs: number;
  gemini: { apiKey: string; model: string; embedModel: string; baseUrl: string };
}

/**
 * preview: render and record only (default). smtp: an SMTP account (e.g. Gmail + app password).
 * brevo: Brevo's HTTPS API, for hosts that block outbound SMTP (Render free plan).
 */
export interface EmailConfig {
  mode: 'preview' | 'smtp' | 'brevo';
  smtp: { host: string; port: number; user: string; pass: string; from: string };
  brevo: { apiKey: string; from: string };
}

export function loadEmailConfig(env: Env): EmailConfig {
  const mode = (env.EMAIL_MODE ?? 'preview').trim().toLowerCase();
  if (mode !== 'preview' && mode !== 'smtp' && mode !== 'brevo') throw new Error(`EMAIL_MODE must be preview, smtp or brevo (got "${mode}")`);
  const smtp = {
    host: env.SMTP_HOST ?? 'smtp.gmail.com', port: Number(env.SMTP_PORT ?? 587),
    user: env.SMTP_USER ?? '', pass: env.SMTP_PASS ?? '', from: env.EMAIL_FROM ?? env.SMTP_USER ?? '',
  };
  if (mode === 'smtp' && (!smtp.user || !smtp.pass || !smtp.from)) throw new Error('EMAIL_MODE=smtp requires SMTP_USER, SMTP_PASS and EMAIL_FROM in .env');
  const brevo = { apiKey: env.BREVO_API_KEY ?? '', from: env.EMAIL_FROM ?? '' };
  if (mode === 'brevo' && (!brevo.apiKey || !brevo.from)) throw new Error('EMAIL_MODE=brevo requires BREVO_API_KEY and EMAIL_FROM (a sender verified in Brevo)');
  return { mode, smtp, brevo };
}

export function loadDmsConfig(env: Env): { url: string; secret: string } {
  const url = (env.DMS_WRITEBACK_URL ?? '').trim();
  const secret = env.DMS_WRITEBACK_SECRET ?? '';
  if (url && !/^https?:\/\//.test(url)) throw new Error('DMS_WRITEBACK_URL must be an http(s) URL');
  if (url && secret.length < 32) throw new Error('DMS_WRITEBACK_URL requires DMS_WRITEBACK_SECRET (32+ chars) in .env');
  return { url, secret };
}

export const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

/** Minimal .env reader (no dotenv dependency). Existing env vars win. */
export function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    const val = line.slice(i + 1).trim().replace(/^"(.*)"$/, '$1');
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

function required(env: Env, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`Missing ${name}. Run "npm run init" to create .env, or export it.`);
  return v;
}

export function loadAiConfig(env: Env): AiConfig {
  const raw = (env.AI_PROVIDER ?? 'off').trim().toLowerCase();
  if (raw !== 'gemini' && raw !== 'off') throw new Error(`AI_PROVIDER must be gemini or off (got "${raw}")`);
  const provider = raw as AiProviderName;
  const geminiKey = env.GEMINI_API_KEY ?? '';
  if (provider === 'gemini' && !geminiKey) throw new Error('AI_PROVIDER=gemini requires GEMINI_API_KEY in .env');
  return {
    provider,
    timeoutMs: Number(env.AI_TIMEOUT_MS ?? 30_000),
    gemini: {
      apiKey: geminiKey,
      // gemini-2.5-* is closed to new API keys (Google returns 404 and points to 3.x). Override with GEMINI_MODEL.
      model: env.GEMINI_MODEL ?? 'gemini-3.8-flash',
      embedModel: env.GEMINI_EMBED_MODEL ?? 'gemini-embedding-001',
      baseUrl: GEMINI_BASE,
    },
  };
}

function googleClientId(env: Env): string {
  const id = (env.GOOGLE_CLIENT_ID ?? '').trim();
  if (id && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(id)) throw new Error('GOOGLE_CLIENT_ID must look like 1234-abc.apps.googleusercontent.com');
  return id;
}

export function loadConfig(env: Env = process.env): Config {
  const host = env.HOST ?? '127.0.0.1';
  const issuer = env.OIDC_ISSUER ?? '';
  const demoPublic = env.DEMO_PUBLIC === '1';
  // In the public demo, Sign in with Google replaces the anonymous demo identities as soon as a client id is set.
  const bypass = env.AUTH_TEST_BYPASS === '1' && !(demoPublic && !!env.GOOGLE_CLIENT_ID?.trim());
  // Non-loopback binds need real OIDC with no test bypass, or the explicit public demo mode (owner-accepted, synthetic
  // data only, hosted behind TLS with a persistent Postgres).
  const secured = !bypass && !!issuer && env.ALLOW_NON_LOOPBACK === '1';
  if (!LOOPBACK.has(host) && !secured && !demoPublic) {
    throw new Error(`Refusing to bind ${host}. Loopback only, unless ALLOW_NON_LOOPBACK=1 with OIDC_ISSUER set and AUTH_TEST_BYPASS unset, or DEMO_PUBLIC=1 for the synthetic public demo.`);
  }
  if (demoPublic && !env.DATABASE_URL) throw new Error('DEMO_PUBLIC=1 requires DATABASE_URL (a persistent Postgres such as Neon).');
  const jwksUrl = env.OIDC_JWKS_URL ?? (issuer ? `${issuer.replace(/\/$/, '')}/protocol/openid-connect/certs` : '');
  return {
    host,
    port: Number(env.PORT ?? 8787),
    dataDir: env.DATA_DIR ?? 'data',
    databaseUrl: env.DATABASE_URL ?? '',
    // Render sets RENDER_EXTERNAL_URL (https) for web services; local runs use the bind address.
    publicBaseUrl: env.PUBLIC_BASE_URL || env.RENDER_EXTERNAL_URL || `http://${host.includes(':') ? `[${host}]` : host}:${Number(env.PORT ?? 8787)}`,
    hmacSecret: required(env, 'HMAC_SECRET'),
    tekionWebhookSecret: required(env, 'TEKION_WEBHOOK_SECRET'),
    authTestBypass: bypass,
    // Demo tools (time travel, customer picker) also run in the public demo once visitors sign in with Google.
    devTools: env.DEV_TOOLS === '1' && (bypass || (demoPublic && !!env.GOOGLE_CLIENT_ID?.trim())),
    demoPublic,
    trustProxy: env.TRUST_PROXY === '1',
    oidc: { issuer, audience: env.OIDC_AUDIENCE ?? '', jwksUrl },
    googleClientId: googleClientId(env),
    ai: loadAiConfig(env),
    email: loadEmailConfig(env),
    dms: loadDmsConfig(env),
    recallMode: env.RECALL_MODE === 'live' ? 'live' : 'mock',
    limits: { jsonBytes: 1_000_000, imageBytes: 15 * 1024 * 1024, audioBytes: 10 * 1024 * 1024 },
    quietHours: { startHour: 8, endHour: 21 },
  };
}
