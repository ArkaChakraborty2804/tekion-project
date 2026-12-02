/** Server-side checks for the customer pages (server components only). */
import { runtime } from './runtime.ts';

/** Customer pages render on a loopback bind, or in the public demo mode (capability links are not reviewed customer auth). */
export function customerPagesEnabled(): boolean {
  try {
    return runtime().customerPagesEnabled;
  } catch {
    return false;
  }
}

/** True in the public demo mode (DEMO_PUBLIC=1): pages show the synthetic-data banner. */
export function demoPublic(): boolean {
  try {
    return runtime().cfg.demoPublic;
  } catch {
    return false;
  }
}
