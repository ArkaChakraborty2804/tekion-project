/**
 * The webhook contract between the DMS and TekOrbit (mirror of TekOrbit's docs/CONTRACT.md).
 * Signature: hex(HMAC_SHA256(secret, "<unix seconds>.<raw body>")), sent in X-Tekion-Timestamp / X-Tekion-Signature.
 * Write-back from TekOrbit is signed the same way (X-TekOrbit-*), with DMS_WRITEBACK_SECRET.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const EVENT_TYPES = ['deal.funded', 'ro.closed', 'vehicle.updated', 'ownership.ended', 'recall.issued'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface Envelope<T = Record<string, unknown>> {
  tenant_id: string;
  event_id: string;
  type: EventType;
  occurred_at: string;
  data: T;
}

export interface CustomerPayload {
  name: string; phone?: string; email?: string; language?: string; tz?: string;
  /** Consent captured at the point of sale. Service and safety messages need service consent; offers need marketing. */
  consents?: { service: boolean; marketing: boolean };
}

export const signBody = (secret: string, timestamp: string, rawBody: string): string =>
  createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');

export function verifySignature(secret: string, timestamp: string, rawBody: string, signature: string, toleranceSec = 300): boolean {
  if (!/^\d{10}$/.test(timestamp)) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > toleranceSec) return false;
  const expected = Buffer.from(signBody(secret, timestamp, rawBody));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
