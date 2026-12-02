/**
 * Email delivery: rendering, providers and signed unsubscribe links.
 *
 * Providers:
 *   - BrevoEmailProvider: real delivery over HTTPS (Brevo transactional email API). For hosts that block outbound
 *     SMTP ports, such as Render's free plan.
 *   - SmtpEmailProvider: real delivery over SMTP with STARTTLS/TLS (e.g. a Gmail account with an app password).
 *   - PreviewEmailProvider: renders and records, never connects anywhere (local dev, tests).
 * Addresses on reserved test domains (RFC 2606: example.*, *.test, *.invalid) are never sent over SMTP: the synthetic
 * demo customers use them, so only real addresses entered for the demo receive mail.
 *
 * Every email carries a one-click unsubscribe (RFC 8058 List-Unsubscribe + List-Unsubscribe-Post) and a footer link.
 */
import { createHmac } from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import { safeEqual } from './auth.ts';

export interface OutboundEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
  unsubscribeUrl: string;
}

export interface EmailProvider {
  readonly name: string;
  /** Sends the email and returns the provider message id. */
  send(mail: OutboundEmail): Promise<string>;
}

export interface SmtpConfig { host: string; port: number; user: string; pass: string; from: string }

export class SmtpEmailProvider implements EmailProvider {
  readonly name = 'smtp';
  private readonly transport: Transporter;
  private readonly from: string;

  constructor(cfg: SmtpConfig) {
    this.from = cfg.from;
    this.transport = nodemailer.createTransport({
      host: cfg.host, port: cfg.port, secure: cfg.port === 465, requireTLS: cfg.port !== 465,
      auth: { user: cfg.user, pass: cfg.pass },
      connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 20_000,
    });
  }

  async send(mail: OutboundEmail): Promise<string> {
    const info = await this.transport.sendMail({
      from: this.from, to: mail.to, subject: mail.subject, html: mail.html, text: mail.text,
      headers: { 'List-Unsubscribe': `<${mail.unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    });
    return info.messageId;
  }
}

/** Parses `Name <email@host>` or a bare address. */
export function parseFrom(from: string): { name: string; email: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(from);
  return m ? { name: m[1].trim() || m[2].trim(), email: m[2].trim() } : { name: from.trim(), email: from.trim() };
}

/** The Brevo API host is fixed (no override), so a misconfigured variable can never send the API key elsewhere. */
export const BREVO_API = 'https://api.brevo.com/v3/smtp/email';

export class BrevoEmailProvider implements EmailProvider {
  readonly name = 'brevo';
  private readonly apiKey: string;
  private readonly from: { name: string; email: string };
  private readonly fetchImpl: typeof fetch;

  constructor(cfg: { apiKey: string; from: string }, fetchImpl: typeof fetch = fetch) {
    this.apiKey = cfg.apiKey;
    this.from = parseFrom(cfg.from);
    this.fetchImpl = fetchImpl;
  }

  async send(mail: OutboundEmail): Promise<string> {
    const res = await this.fetchImpl(BREVO_API, {
      method: 'POST',
      headers: { 'api-key': this.apiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: this.from, to: [{ email: mail.to }], subject: mail.subject, htmlContent: mail.html, textContent: mail.text,
        headers: { 'List-Unsubscribe': `<${mail.unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    // Only the status is reported: provider error bodies can echo request details.
    if (!res.ok) throw new Error(`brevo responded ${res.status}`);
    const body = (await res.json().catch(() => ({}))) as { messageId?: string };
    return body.messageId ?? 'brevo:accepted';
  }
}

export class PreviewEmailProvider implements EmailProvider {
  readonly name = 'preview';
  readonly sent: OutboundEmail[] = [];
  async send(mail: OutboundEmail): Promise<string> {
    this.sent.push(mail);
    return `preview:${this.sent.length}`;
  }
}

/** True for real-looking addresses; false for RFC 2606 reserved domains used by synthetic data. */
export function isDeliverable(email: string | null | undefined): email is string {
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return false;
  const domain = email.split('@')[1].toLowerCase();
  return !/(^|\.)(example\.(com|net|org)|example|test|invalid|localhost)$/.test(domain);
}

/* ---------- unsubscribe tokens ---------- */

const unsubSig = (secret: string, tenantId: string, customerId: string) =>
  createHmac('sha256', secret).update(`unsubscribe|${tenantId}|${customerId}`).digest('base64url').slice(0, 32);

/** Stateless signed token: it must keep working for as long as the email exists, so it does not expire. */
export function unsubscribeToken(secret: string, tenantId: string, customerId: string): string {
  return `${Buffer.from(`${tenantId}|${customerId}`).toString('base64url')}.${unsubSig(secret, tenantId, customerId)}`;
}

export function verifyUnsubscribeToken(secret: string, token: string): { tenantId: string; customerId: string } | null {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const [tenantId, customerId] = Buffer.from(payload, 'base64url').toString('utf8').split('|');
  if (!tenantId || !customerId) return null;
  return safeEqual(unsubSig(secret, tenantId, customerId), sig) ? { tenantId, customerId } : null;
}

/* ---------- rendering ---------- */

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface EmailContent {
  dealer: { name: string; phone: string };
  firstName: string;
  subject: string;
  /** Plain message text (the approved draft). Rendered as paragraphs, never as HTML. */
  body: string;
  cta: { label: string; url: string } | null;
  unsubscribeUrl: string;
  safety: boolean;
  language: 'en' | 'es';
}

const FOOTER = {
  en: { why: 'You receive this because you own a vehicle serviced by', unsub: 'Unsubscribe', safety: 'Safety notices are sent even if you unsubscribe from other messages.' },
  es: { why: 'Recibe este mensaje porque su vehículo recibe servicio en', unsub: 'Cancelar suscripción', safety: 'Los avisos de seguridad se envían aunque cancele otros mensajes.' },
} as const;

export function renderEmail(c: EmailContent): { html: string; text: string } {
  const f = FOOTER[c.language];
  const accent = c.safety ? '#DC2626' : '#0D9488';
  const paragraphs = c.body.split(/\n{2,}|(?<=[.!?])\s+(?=[A-Z¡¿])/).filter(Boolean).map((p) => `<p style="margin:0 0 14px">${esc(p)}</p>`).join('');
  const button = c.cta
    ? `<p style="margin:24px 0"><a href="${esc(c.cta.url)}" style="background:${accent};color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;display:inline-block">${esc(c.cta.label)}</a></p>`
    : '';
  const html = `<!doctype html><html><body style="margin:0;background:#F1F5F9;font-family:Inter,Segoe UI,Arial,sans-serif;color:#0F172A">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="background:#0B1220;padding:18px 24px;color:#ffffff;font-weight:700;font-size:16px">${esc(c.dealer.name)}${c.safety ? ' <span style="color:#FCA5A5;font-weight:600">· Safety notice</span>' : ''}</td></tr>
<tr><td style="height:4px;background:${accent}"></td></tr>
<tr><td style="padding:24px;font-size:15px;line-height:1.55">${paragraphs}${button}
<p style="margin:0;color:#475569;font-size:13px">${esc(c.dealer.name)} · ${esc(c.dealer.phone)}</p></td></tr>
<tr><td style="padding:16px 24px;background:#F8FAFC;color:#64748B;font-size:12px;line-height:1.5">
${f.why} ${esc(c.dealer.name)}. <a href="${esc(c.unsubscribeUrl)}" style="color:#64748B">${f.unsub}</a>.<br>${f.safety}</td></tr>
</table></td></tr></table></body></html>`;
  const text = [c.body, c.cta ? `${c.cta.label}: ${c.cta.url}` : '', `${c.dealer.name} · ${c.dealer.phone}`, '', `${f.unsub}: ${c.unsubscribeUrl}`]
    .filter((l) => l !== undefined).join('\n');
  return { html, text };
}
