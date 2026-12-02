/** Synthetic people and vehicles. Never real data: fabricated VINs, 555-01xx phones, example.test emails by default. */
import { randomInt } from 'node:crypto';

const FIRST = ['Aarav', 'Maya', 'Liam', 'Sofia', 'Noah', 'Priya', 'Mateo', 'Zara', 'Ethan', 'Ana', 'Kenji', 'Leila', 'Omar', 'Chloe', 'Ravi', 'Grace'];
const LAST = ['Patel', 'Garcia', 'Nguyen', 'Johnson', 'Kim', 'Rossi', 'Haddad', 'Silva', 'Okafor', 'Chen', 'Lopez', 'Singh', 'Brown', 'Ito'];

export const CATALOG: Record<string, string[]> = {
  Toyota: ['Camry', 'RAV4', 'Corolla'],
  Honda: ['Civic', 'CR-V', 'Accord'],
  Ford: ['Escape'],
  Tesla: ['Model 3'],
};

const pick = <T,>(xs: readonly T[]): T => xs[randomInt(xs.length)];

export function personName(): string {
  return `${pick(FIRST)} ${pick(LAST)}`;
}

/** 17-character VIN-shaped id (no I, O, Q), prefixed SIM so it can never match a real vehicle. */
export function vin(): string {
  const chars = 'ABCDEFGHJKLMNPRSTUVWXYZ0123456789';
  let s = 'SIM';
  while (s.length < 17) s += chars[randomInt(chars.length)];
  return s;
}

export const partyId = () => `DMS-${String(randomInt(100000, 999999))}`;
export const phone = () => `+1555010${String(randomInt(1000, 9999)).slice(0, 4)}`;
export const testEmail = (name: string) => `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@example.test`;

export const addMonths = (d: Date, m: number) => { const x = new Date(d); x.setUTCMonth(x.getUTCMonth() + m); return x; };
export const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
export const dateOnly = (d: Date) => d.toISOString().slice(0, 10);
export { pick };
